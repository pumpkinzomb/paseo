import { handleWorkspaceSetupRunRequest } from "./worktree-session.js";
import { canRetryNativeTaskSetup } from "./project-dependency-setup.js";
import { createTestProjectConfigStore } from "../test-utils/project-config-store.js";
import { randomUUID } from "node:crypto";
import { execFileSync } from "node:child_process";
import { mkdir, writeFile, readFile } from "node:fs/promises";
import { createTempDir } from "../test-utils/temp-dir.js";
import path from "node:path";
import { expect, it, vi } from "vitest";
import { createTestLogger } from "../test-utils/test-logger.js";
import { buildAutomaticProjectDependencyRecipe } from "./automatic-project-dependency-recipe.js";
import { ensureAutonomousTaskDependencies } from "./autonomous-task-dependencies.js";
import {
  TaskDependencySetupError,
  taskDependencyIdentity,
} from "./workspace-managed-dependencies.js";
import {
  createPersistedWorkspaceRecord,
  createPersistedProjectRecord,
  FileBackedWorkspaceRegistry,
} from "./workspace-registry.js";
import { WorkspaceSetupRuntime } from "./workspace-setup-runtime.js";
import { WorkspaceTaskFinalizationGate } from "./workspace-task-finalization-gate.js";

async function fixture() {
  const root = await createTempDir("autonomous-deps-");
  const source = path.join(root, "source"),
    cwd = path.join(root, "task");
  const git = (directory: string, ...args: string[]) =>
    execFileSync("git", args, { cwd: directory, stdio: "ignore" });
  git(root, "init", "-b", "main", source);
  git(
    source,
    "-c",
    "user.name=Test",
    "-c",
    "user.email=test@example.invalid",
    "commit",
    "--allow-empty",
    "-m",
    "fixture",
  );
  git(source, "worktree", "add", "-b", "test-task", cwd);
  const file = path.join(root, "workspaces.json");
  const registry = new FileBackedWorkspaceRegistry(file, createTestLogger());
  const workspaceId = "task";
  const createdAt = new Date().toISOString();
  const record = createPersistedWorkspaceRecord({
    workspaceId,
    projectId: "prj_test",
    cwd,
    worktreeRoot: cwd,
    mainRepoRoot: source,
    workspacePurpose: "task",
    isPaseoOwnedWorktree: true,
    branch: "test-task",
    parentWorkspaceId: "lead",
    creatorAgent: { serverId: "host", agentId: "lead" },
    kind: "worktree",
    displayName: "Fixture",
    createdAt,
    updatedAt: createdAt,
  });
  await registry.upsert(record);
  const identity = await taskDependencyIdentity(record, "host");
  const prep = {
    ...identity,
    serverId: "host",
    workspaceId,
    preparationId: randomUUID(),
    generation: 1,
    sourceWorkspaceId: "source",
    state: "issued" as const,
    writerState: "closed" as const,
  };
  const runtime = new WorkspaceSetupRuntime();
  const gate = new WorkspaceTaskFinalizationGate();
  runtime.beforeStart = (id) => gate.workspaceActivity(id);
  const verifyReady = vi.fn(async () => {});
  const prepare = vi.fn(async (_id, _signal, validate: () => Promise<void>) => {
    await validate();
    await registry.update(workspaceId, (row) => ({
      ...row,
      managedDependencyPreparation: { ...prep, state: "prepared" as const },
    }));
    return true;
  });
  const knownScope = { workspaceId, cwd };
  const scope = vi.fn<() => typeof knownScope | null>(() => knownScope);
  const options = {
    serverId: "host",
    scope,
    registry,
    runtime,
    prepare,
    verifyReady,
    admit: (id: string) => gate.admitAutonomousSetup(id),
  };
  return { file, registry, gate, runtime, cwd, workspaceId, options, prep };
}

it("recovers a registered legacy task without inventing creator identity", async () => {
  const f = await fixture();
  await f.registry.update(f.workspaceId, (row) => ({ ...row, creatorAgent: undefined }));
  const legacy = (await f.registry.get(f.workspaceId))!;
  expect((await taskDependencyIdentity(legacy, "host")).root).toBe(f.cwd);
  expect(await ensureAutonomousTaskDependencies(f.options)).toMatchObject({ status: "ready" });
  expect((await f.registry.get(f.workspaceId))?.creatorAgent).toBeUndefined();
});

it("still rejects a different host and a legacy record whose Git checkout no longer matches", async () => {
  const f = await fixture();
  await f.registry.update(f.workspaceId, (row) => ({
    ...row,
    creatorAgent: { serverId: "other-host", agentId: "other-lead" },
  }));
  expect(await ensureAutonomousTaskDependencies(f.options)).toMatchObject({
    code: "task_scope_unavailable",
  });
  await f.registry.update(f.workspaceId, (row) => ({
    ...row,
    creatorAgent: undefined,
    branch: "not-the-registered-checkout",
  }));
  expect(await ensureAutonomousTaskDependencies(f.options)).toMatchObject({
    code: "worktree_branch_changed",
  });
  expect(f.options.prepare).not.toHaveBeenCalled();
});

it("joins normal setup and serializes one automatic retry across concurrent requests", async () => {
  const f = await fixture();
  const first = Promise.withResolvers<void>();
  f.runtime.start(f.workspaceId, () => first.promise);
  const results = Promise.all([
    ensureAutonomousTaskDependencies(f.options),
    ensureAutonomousTaskDependencies(f.options),
  ]);
  const bounded = await ensureAutonomousTaskDependencies({ ...f.options, maxWaitMs: 5 });
  expect(bounded.status).toBe("preparing");
  expect(f.options.prepare).not.toHaveBeenCalled();
  first.resolve();
  expect((await results).map((result) => result.status)).toEqual(["ready", "ready"]);
  expect(f.options.prepare).toHaveBeenCalledTimes(1);
  expect(
    (await f.registry.get(f.workspaceId))?.autonomousDependencyRecovery?.attemptId,
  ).toBeTruthy();
});

it("preserves the first typed failure and does not retry after a process restart", async () => {
  const f = await fixture();
  f.options.prepare.mockRejectedValue(
    new TaskDependencySetupError("donor_invalid", "Verified donor is invalid"),
  );
  const result = await ensureAutonomousTaskDependencies(f.options);
  expect(result).toEqual({
    status: "blocked",
    code: "donor_invalid",
    error: "Task dependency preparation: Verified donor is invalid",
  });
  const reopened = new FileBackedWorkspaceRegistry(f.file, createTestLogger());
  expect(
    await ensureAutonomousTaskDependencies({
      ...f.options,
      registry: reopened,
      runtime: new WorkspaceSetupRuntime(),
    }),
  ).toEqual(result);
  expect(f.options.prepare).toHaveBeenCalledTimes(1);
});

it("preserves accepted completion, as well as a currently running finalizer", async () => {
  const f = await fixture();
  f.gate.bindCompletion(f.workspaceId, "accepted");
  const onInvalidated = vi.fn();
  f.gate.onInvalidated = onInvalidated;
  expect(await ensureAutonomousTaskDependencies(f.options)).toMatchObject({ status: "blocked" });
  expect(f.gate.completionId(f.workspaceId)).toBe("accepted");
  expect(f.gate.isCompletionCanceled("accepted")).toBe(false);
  expect(onInvalidated).not.toHaveBeenCalled();
  expect(f.options.prepare).not.toHaveBeenCalled();

  const other = await fixture();
  const finalizer = other.gate.enter(other.workspaceId);
  try {
    expect(await ensureAutonomousTaskDependencies(other.options)).toMatchObject({
      status: "blocked",
    });
    expect(finalizer.signal.aborted).toBe(false);
    expect(other.options.prepare).not.toHaveBeenCalled();
  } finally {
    finalizer.close();
  }
});

it("forbids wrong placement, untrusted scope, unknown writer, and unsafe local partial state", async () => {
  const f = await fixture();
  expect(
    await ensureAutonomousTaskDependencies({
      ...f.options,
      scope: () => ({ workspaceId: f.workspaceId, cwd: "/different" }),
    }),
  ).toMatchObject({ code: "task_scope_unavailable" });
  await f.registry.update(f.workspaceId, (row) => ({
    ...row,
    untrustedSource: {
      kind: "change_request",
      forge: "github",
      number: 42,
      headRepository: "fork/repo",
    },
  }));
  expect(await ensureAutonomousTaskDependencies(f.options)).toMatchObject({
    code: "task_scope_unavailable",
  });
  await f.registry.update(f.workspaceId, (row) => ({
    ...row,
    untrustedSource: undefined,
    managedDependencyPreparation: { ...f.prep, writerState: "unknown" },
  }));
  const finish = Promise.withResolvers<void>();
  f.runtime.start(f.workspaceId, () => finish.promise);
  try {
    expect(await ensureAutonomousTaskDependencies(f.options)).toMatchObject({
      code: "writer_unconfirmed",
    });
  } finally {
    finish.resolve();
    await f.runtime.wait(f.workspaceId, 1_000);
  }
  await f.registry.update(f.workspaceId, (row) => ({
    ...row,
    managedDependencyPreparation: f.prep,
  }));
  const receipt = path.join(f.cwd, ".managed-dependencies.json");
  await writeFile(receipt, "partial");
  expect(await ensureAutonomousTaskDependencies(f.options)).toMatchObject({ code: "prior_tree" });
  expect(await readFile(receipt, "utf8")).toBe("partial");
  expect(f.options.prepare).not.toHaveBeenCalled();
});

it("rejects prepared-but-invalid without trying to replace files", async () => {
  const f = await fixture();
  await f.registry.update(f.workspaceId, (row) => ({
    ...row,
    managedDependencyPreparation: { ...f.prep, state: "prepared" },
  }));
  f.options.verifyReady.mockRejectedValue(new Error("private fixture filesystem path"));
  const result = await ensureAutonomousTaskDependencies(f.options);
  expect(result).toMatchObject({ code: "prepared_invalid" });
  expect(JSON.stringify(result)).not.toContain("private fixture filesystem path");
  expect(f.options.prepare).not.toHaveBeenCalled();
});

it("reuses a closed issued generation without altering its sealed context", async () => {
  const f = await fixture();
  await f.registry.update(f.workspaceId, (row) => ({
    ...row,
    managedDependencyPreparation: f.prep,
  }));
  f.options.prepare.mockImplementation(async (_id, _signal, validate) => {
    expect((await f.registry.get(f.workspaceId))?.managedDependencyPreparation).toEqual(f.prep);
    await validate();
    await f.registry.update(f.workspaceId, (row) => ({
      ...row,
      managedDependencyPreparation: { ...f.prep, state: "prepared" },
    }));
    return true;
  });
  expect(await ensureAutonomousTaskDependencies(f.options)).toMatchObject({ status: "ready" });
  expect(f.options.prepare).toHaveBeenCalledTimes(1);
});

it("after a crash, a durable claim does not permit another autonomous writer", async () => {
  const f = await fixture();
  await f.registry.update(f.workspaceId, (row) => ({
    ...row,
    autonomousDependencyRecovery: { attemptId: randomUUID(), startedAt: new Date().toISOString() },
  }));
  const restarted = new FileBackedWorkspaceRegistry(f.file, createTestLogger());
  expect(
    await ensureAutonomousTaskDependencies({
      ...f.options,
      registry: restarted,
      runtime: new WorkspaceSetupRuntime(),
    }),
  ).toMatchObject({ code: "autonomous_retry_interrupted" });
  expect(f.options.prepare).not.toHaveBeenCalled();
});

it("revalidates assignment before binding setup results and preserves the one-shot hold", async () => {
  const f = await fixture();
  f.options.prepare.mockImplementation(async (_id, _signal, validate) => {
    f.options.scope.mockReturnValue({ workspaceId: "another-task", cwd: f.cwd });
    await validate();
    return true;
  });
  expect(await ensureAutonomousTaskDependencies(f.options)).toMatchObject({
    code: "task_scope_unavailable",
  });
  expect(f.options.verifyReady).not.toHaveBeenCalled();
  expect((await f.registry.get(f.workspaceId))?.managedDependencyPreparation).toBeUndefined();
  expect(
    (await f.registry.get(f.workspaceId))?.autonomousDependencyRecovery?.attemptId,
  ).toBeTruthy();
});

it("rechecks a stale project mismatch exactly once with a new recipe", async () => {
  const f = await fixture();
  const authority = "a".repeat(64);
  await f.registry.update(f.workspaceId, (row) => ({
    ...row,
    autonomousDependencyRecovery: {
      attemptId: randomUUID(),
      startedAt: new Date().toISOString(),
      failure: { code: "project_mismatch", error: "old host routing" },
    },
  }));
  expect(await ensureAutonomousTaskDependencies(f.options)).toMatchObject({
    code: "project_mismatch",
  });
  const options = { ...f.options, recipeAuthority: () => authority };
  expect(
    (
      await Promise.all([
        ensureAutonomousTaskDependencies(options),
        ensureAutonomousTaskDependencies(options),
      ])
    ).map((x) => x.status),
  ).toEqual(["ready", "ready"]);
  expect(f.options.prepare).toHaveBeenCalledTimes(1);
  expect((await f.registry.get(f.workspaceId))?.autonomousDependencyRecovery?.recipeAuthority).toBe(
    authority,
  );
});

it("reports the actual prior tree instead of replaying project mismatch, without writing", async () => {
  const f = await fixture();
  // A symlink or file named node_modules must be preserved just like a populated directory.
  await writeFile(path.join(f.cwd, "node_modules"), "preserve");
  const previous = {
    attemptId: randomUUID(),
    startedAt: new Date().toISOString(),
    failure: { code: "project_mismatch", error: "old host routing" },
  };
  await f.registry.update(f.workspaceId, (row) => ({
    ...row,
    autonomousDependencyRecovery: previous,
  }));
  expect(
    await ensureAutonomousTaskDependencies({
      ...f.options,
      recipeAuthority: () => "b".repeat(64),
    }),
  ).toMatchObject({ code: "prior_tree" });
  expect(await readFile(path.join(f.cwd, "node_modules"), "utf8")).toBe("preserve");
  expect((await f.registry.get(f.workspaceId))?.autonomousDependencyRecovery).toEqual(previous);
  expect(f.options.prepare).not.toHaveBeenCalled();
});

async function staleSetup() {
  const f = await fixture();
  const authority = "c".repeat(64);
  await f.registry.update(f.workspaceId, (row) => ({
    ...row,
    autonomousDependencyRecovery: {
      attemptId: randomUUID(),
      startedAt: new Date().toISOString(),
      recipeAuthority: authority,
      failure: { code: "setup_unavailable", error: "previous host failure" },
    },
  }));
  return {
    ...f,
    options: { ...f.options, recipeAuthority: () => authority, setupVersion: "0.22.3" },
  };
}

it("revalidates a legacy host failure exactly once, even for concurrent callers", async () => {
  const f = await staleSetup();
  const results = await Promise.all([
    ensureAutonomousTaskDependencies(f.options),
    ensureAutonomousTaskDependencies(f.options),
  ]);
  expect(results.map((r) => r.status)).toEqual(["ready", "ready"]);
  expect(f.options.prepare).toHaveBeenCalledTimes(1);
  expect(f.options.verifyReady).toHaveBeenCalled();
  expect(
    (await f.registry.get(f.workspaceId))?.autonomousDependencyRecovery?.failure,
  ).toBeUndefined();
});

it("persists a missing host module without leaking its path and retries after an update", async () => {
  const f = await staleSetup();
  f.options.prepare.mockRejectedValueOnce(
    Object.assign(new Error("Cannot find module /private/test/pinned-pnpm-path.mjs"), {
      code: "ERR_MODULE_NOT_FOUND",
    }),
  );
  const result = await ensureAutonomousTaskDependencies(f.options);
  expect(result).toMatchObject({ code: "setup_module_missing" });
  expect(result.error).not.toContain("/private/");
  const restarted = {
    ...f.options,
    registry: new FileBackedWorkspaceRegistry(f.file, createTestLogger()),
    runtime: new WorkspaceSetupRuntime(),
  };
  expect(await ensureAutonomousTaskDependencies(restarted)).toEqual(result);
  expect(f.options.prepare).toHaveBeenCalledTimes(1);
  // The restarted preparer must publish through the reopened registry too.
  f.options.prepare.mockImplementationOnce(async (_id, _signal, validate) => {
    await validate();
    await restarted.registry.update(f.workspaceId, (row) => ({
      ...row,
      managedDependencyPreparation: { ...f.prep, state: "prepared" },
    }));
    return true;
  });
  expect(
    await ensureAutonomousTaskDependencies({ ...restarted, setupVersion: "0.22.4" }),
  ).toMatchObject({ status: "ready" });
});

it.each(["node_modules", ".managed-dependencies.json", ".managed-dependency-setup.lock"])(
  "preserves %s during host recovery",
  async (name) => {
    const f = await staleSetup();
    await writeFile(path.join(f.cwd, name), "existing");
    expect(await ensureAutonomousTaskDependencies(f.options)).toMatchObject({
      code: name.endsWith("lock") ? "writer_unconfirmed" : "prior_tree",
    });
    expect(await readFile(path.join(f.cwd, name), "utf8")).toBe("existing");
    expect(f.options.prepare).not.toHaveBeenCalled();
  },
);

it("replaces stale host errors with a specific nested project result without retrying root", async () => {
  const f = await staleSetup();
  const record = (await f.registry.get(f.workspaceId))!;
  const web = path.join(f.cwd, "projects", "web");
  await mkdir(web, { recursive: true });
  await writeFile(path.join(web, "pnpm-lock.yaml"), "lockfileVersion: '9.0'");
  await writeFile(path.join(web, "package.json"), "{}");
  execFileSync("git", ["add", "projects"], { cwd: f.cwd });
  const modules = path.join(web, "node_modules");
  await mkdir(modules);
  await writeFile(path.join(modules, "marker"), "preserved");
  const project = createPersistedProjectRecord({
    projectId: record.projectId!,
    rootPath: record.mainRepoRoot!,
    kind: "git",
    displayName: "Example",
    createdAt: record.createdAt,
    updatedAt: record.updatedAt,
  });
  f.options.prepare.mockImplementation(async (_id, signal) => {
    await buildAutomaticProjectDependencyRecipe(record, {
      serverId: "host",
      home: path.dirname(f.file),
      projects: { get: async () => project },
      signal,
    });
    throw Error("Unexpected root installation");
  });
  for (let i = 0; i < 2; i++)
    expect(await ensureAutonomousTaskDependencies(f.options)).toMatchObject({
      status: "blocked",
      code: "nested_project",
    });
  expect(f.options.prepare).toHaveBeenCalledTimes(1);
  expect(f.options.verifyReady).not.toHaveBeenCalled();
  expect(await readFile(path.join(modules, "marker"), "utf8")).toBe("preserved");
});

it("does not reopen issued preparation or retry an unchanged host after failure", async () => {
  const f = await staleSetup();
  f.options.prepare.mockRejectedValue(new Error("unexpected host error"));
  for (let i = 0; i < 2; i++)
    expect(await ensureAutonomousTaskDependencies(f.options)).toMatchObject({
      code: "setup_unavailable",
    });
  await f.registry.update(f.workspaceId, (row) => ({
    ...row,
    managedDependencyPreparation: f.prep,
  }));
  expect(
    await ensureAutonomousTaskDependencies({ ...f.options, setupVersion: "0.22.4" }),
  ).toMatchObject({ code: "setup_unavailable" });
  expect(f.options.prepare).toHaveBeenCalledTimes(1);
});

it.each(["setup_unavailable", "prior_tree", "donor_invalid", "disk_reserve", "recipe_unavailable"])(
  "rechecks %s after repair on the same host only on explicit request",
  async (code) => {
    const f = await fixture();
    const error =
      code === "setup_unavailable"
        ? new Error("old setup")
        : new TaskDependencySetupError(
            code as "prior_tree" | "donor_invalid" | "disk_reserve" | "recipe_unavailable",
            "old setup",
          );
    const options = { ...f.options, setupVersion: "unchanged" };
    f.options.prepare.mockRejectedValueOnce(error);
    const failed = await ensureAutonomousTaskDependencies(options);
    expect(failed).toMatchObject({ status: "blocked", code });
    expect(await ensureAutonomousTaskDependencies(options)).toEqual(failed);
    expect(f.options.prepare).toHaveBeenCalledTimes(1);
    expect(await ensureAutonomousTaskDependencies({ ...options, recheck: true })).toMatchObject({
      status: "ready",
    });
    expect(f.options.prepare).toHaveBeenCalledTimes(2);
  },
);

it("never retries the new failure in a recheck or spends another attempt for its waiter", async () => {
  const f = await staleSetup();
  const options = { ...f.options, recheck: true };
  f.options.prepare.mockRejectedValue(
    new TaskDependencySetupError("donor_invalid", "cache still empty"),
  );
  const results = await Promise.all([
    ensureAutonomousTaskDependencies(options),
    ensureAutonomousTaskDependencies(options),
  ]);
  expect(results.map((r) => r.code)).toEqual(["donor_invalid", "donor_invalid"]);
  expect(f.options.prepare).toHaveBeenCalledTimes(1);
});

it("preserves interrupted and writer-owned attempts even with explicit recheck", async () => {
  const f = await staleSetup();
  const options = { ...f.options, recheck: true };
  await f.registry.update(f.workspaceId, (row) => ({
    ...row,
    managedDependencyPreparation: { ...f.prep, writerState: "unknown" },
  }));
  expect(await ensureAutonomousTaskDependencies(options)).toMatchObject({
    code: "writer_unconfirmed",
  });
  await f.registry.update(f.workspaceId, (row) => ({
    ...row,
    managedDependencyPreparation: undefined,
    autonomousDependencyRecovery: { attemptId: randomUUID(), startedAt: new Date().toISOString() },
  }));
  expect(await ensureAutonomousTaskDependencies(options)).toMatchObject({
    code: "autonomous_retry_interrupted",
  });
  expect(f.options.prepare).not.toHaveBeenCalled();
});

it("manual setup retries the failed dependency phase until verified, without empty bootstrap success", async () => {
  const f = await fixture();
  const { workspaceId, options } = f;
  for (let n = 0; n < 3; n++) options.prepare.mockRejectedValueOnce(new Error("missing module"));
  expect(await ensureAutonomousTaskDependencies(options)).toMatchObject({
    code: "setup_unavailable",
  });
  const progress: string[] = [];
  const responses: { started: boolean; error?: string | null }[] = [];
  const startWorkspaceSetup = vi.fn();
  const retry = () =>
    handleWorkspaceSetupRunRequest(
      {
        getWorkspace: (id) => f.registry.get(id),
        clearAutomationBlock: async () => false,
        canRetryTaskSetup: (workspace) =>
          canRetryNativeTaskSetup({
            workspace,
            serverId: "host",
            running: f.runtime.isRunning(workspaceId),
            status: progress.at(-1) ?? "completed",
          }),
        recheckTaskDependencies: async (workspace) =>
          ensureAutonomousTaskDependencies({
            ...options,
            scope: () => workspace,
            recheck: true,
            report: (_, status) => progress.push(status),
          }),
        startWorkspaceSetup,
        emitWorkspaceUpdateForWorkspaceId: async () => {},
        cacheWorkspaceSetupSnapshot: (_, snapshot) => progress.push(snapshot.status),
        emit: (message) => {
          if (message.type === "workspace.setup.run.response") responses.push(message.payload);
        },
        sessionLogger: createTestLogger(),
        terminalManager: null,
        scriptRuntimeStore: null,
        projectConfigStore: createTestProjectConfigStore(),
        getDaemonTcpPort: null,
        getDaemonTcpHost: null,
        onScriptsChanged: null,
        lifecycle: null,
      },
      { type: "workspace.setup.run.request", workspaceId, requestId: randomUUID() },
    );
  await retry();
  await retry();
  expect(progress).toEqual(["running", "failed", "running", "failed"]);
  expect(responses).toEqual([
    expect.objectContaining({ started: false, error: expect.any(String) }),
    expect.objectContaining({ started: false, error: expect.any(String) }),
  ]);
  expect(options.verifyReady).not.toHaveBeenCalled();
  await retry();
  expect(options.prepare).toHaveBeenCalledTimes(4);
  expect(options.verifyReady).toHaveBeenCalled();
  expect(progress.slice(-2)).toEqual(["running", "completed"]);
  expect(responses.at(-1)).toMatchObject({ started: true, error: null });
  expect(startWorkspaceSetup).not.toHaveBeenCalled();
});
