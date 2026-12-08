import { randomUUID } from "node:crypto";
import { execFileSync } from "node:child_process";
import { mkdtemp, realpath, rm, writeFile, readFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, expect, it, vi } from "vitest";
import { createTestLogger } from "../test-utils/test-logger.js";
import { ensureAutonomousTaskDependencies } from "./autonomous-task-dependencies.js";
import {
  TaskDependencySetupError,
  taskDependencyIdentity,
} from "./workspace-managed-dependencies.js";
import {
  createPersistedWorkspaceRecord,
  FileBackedWorkspaceRegistry,
} from "./workspace-registry.js";
import { WorkspaceSetupRuntime } from "./workspace-setup-runtime.js";
import { WorkspaceTaskFinalizationGate } from "./workspace-task-finalization-gate.js";

const roots = new Set<string>();
afterEach(async () => {
  await Promise.all([...roots].map((root) => rm(root, { recursive: true, force: true })));
  roots.clear();
});

async function fixture() {
  const root = await realpath(await mkdtemp(path.join(tmpdir(), "autonomous-deps-")));
  roots.add(root);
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
    projectId: "project",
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
