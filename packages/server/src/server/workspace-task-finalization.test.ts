import { prepareTaskArtifactDirectory } from "@getpaseo/plugin/server";
import { crc32 } from "node:zlib";
import { createHash } from "node:crypto";
import { writePaseoWorktreeMetadata } from "../utils/worktree-metadata.js";
import { WorkspaceSetupRuntime } from "./workspace-setup-runtime.js";
import {
  resolveProjectDependencyRecipe,
  selectProjectDependencyRecipe,
  projectDependencyRecipeAuthority,
  sameResolvedProjectDependencyRecipe,
  runtimeDependencyProtectedRoots,
  runProjectPreparation,
  canFinishIssuedNativeTaskSetup,
  canRetryNativeTaskSetup,
  prepareRegisteredTaskDependencies,
} from "./project-dependency-setup.js";
import {
  issueTaskDependencyPreparation as issueFailedCleanupPreparation,
  finishTaskDependencyPreparation,
  taskDependencyReceiptFingerprint,
} from "./workspace-managed-dependencies.js";
import { inspectManagedReceiptWithHelper } from "./managed-dependency-maintenance.js";
import {
  createAgentMessageDelivery,
  createMemoryAgentMessageQueueStore,
} from "./agent/agent-messages/index.js";
import { MessageReceipts } from "./message-receipts/index.js";
import { hasTaskTempConsumer } from "./task-process-consumers.js";
import {
  prepareTaskCompletionCancellations,
  loadTaskCompletionCancellations,
} from "./private-files.js";
import { AgentManager } from "./agent/agent-manager.js";
import { AgentStorage, parseStoredAgentRecord } from "./agent/agent-storage.js";
import { WorkspaceArchiveOperations } from "./workspace-archive-operations.js";
import { archiveByScope, type ArchiveDependencies } from "./workspace-archive-service.js";
import { expect, it, vi } from "vitest";
import {
  mkdir,
  writeFile,
  readFile,
  rm,
  access,
  symlink,
  link,
  chmod,
  rename,
} from "node:fs/promises";
import { createTempDir } from "../test-utils/temp-dir.js";
import syncFs from "node:fs";
import { syncBuiltinESMExports } from "node:module";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { execFileSync, spawn } from "node:child_process";
import pino from "pino";
import {
  FileBackedWorkspaceRegistry,
  FileBackedProjectRegistry,
  createPersistedProjectRecord,
  createPersistedWorkspaceRecord,
} from "./workspace-registry.js";
import { legacyReview } from "./task-cleanup-evidence.js";
import { DevelopmentReview } from "./development-review.js";
import { recoverTaskCompletion, WorkspaceTaskFinalizer } from "./workspace-task-finalization.js";
import { WorkspaceTaskFinalizationGate } from "./workspace-task-finalization-gate.js";
import { resolveTaskOwnership, type TaskParentRecord } from "./workspace-task-owner.js";
import { rootCertificates } from "node:tls";
import { publicCertificatesOnly, outputSnapshot } from "./task-output-review.js";
import { requiredPermissionForInbound } from "./authorization/operation-permissions.js";

async function fixture(
  legacyLab = true,
  projectId = "project",
  sourceName = "source",
  buildInputs = false,
) {
  const root = await createTempDir("task-finalization-");
  const source = path.join(root, sourceName),
    task = path.join(root, "task");
  await mkdir(source);
  const run = (cwd: string, ...args: string[]) =>
    execFileSync("git", ["-C", cwd, ...args], {
      encoding: "utf8",
      stdio: ["ignore", "pipe", "pipe"],
    }).trim();
  const git = (...args: string[]) => run(source, ...args);
  git("init", "--quiet", "--initial-branch=main");
  git("config", "user.name", "Fixture");
  git("config", "user.email", "fixture@example.test");
  await writeFile(path.join(source, ".git/info/exclude"), ".lab-config.json\n");
  await writeFile(path.join(source, "source.txt"), "retained source\n");
  await writeFile(path.join(source, "package.json"), '{"name":"fixture","version":"1.0.0"}');
  await writeFile(path.join(source, "package-lock.json"), '{"lockfileVersion":3,"packages":{}}');
  // The producer inputs are committed before review capture, just as in managed tasks.
  for (const file of [
    "tsconfig.base.json",
    "packages/app/package.json",
    "packages/app/vitest.config.ts",
    "packages/app/scripts/run-tests.mjs",
    "packages/cli/tsconfig.json",
    "packages/desktop/tsconfig.json",
    "packages/expo-two-way-audio/package.json",
    "packages/expo-two-way-audio/tsconfig.json",
    "packages/protocol/package.json",
    "packages/protocol/scripts/generate-validation-aot.mjs",
  ]) {
    await mkdir(path.dirname(path.join(source, file)), { recursive: true });
    await writeFile(
      path.join(source, file),
      await readFile(fileURLToPath(new URL(`../../../../${file}`, import.meta.url))),
    );
  }
  await mkdir(path.join(source, "packages/expo-two-way-audio/src"), { recursive: true });
  for (const stem of ["ExpoTwoWayAudioModule", "core", "events", "hooks", "index"])
    await writeFile(
      path.join(source, `packages/expo-two-way-audio/src/${stem}.ts`),
      "export {};\n",
    );

  if (buildInputs) {
    await mkdir(path.join(source, "web/public"), { recursive: true });
    await writeFile(
      path.join(source, "web/package.json"),
      JSON.stringify({ scripts: { build: "vite build" }, devDependencies: { vite: "1" } }),
    );
    await writeFile(path.join(source, "web/public/font.woff2"), "font");
    await writeFile(path.join(source, "Cargo.toml"), "[workspace]\n");
  }
  git("add", ".");
  git("commit", "--quiet", "-m", "base");
  const base = git("rev-parse", "HEAD");
  git("worktree", "add", "--quiet", "-b", "task-reviewed", task);
  if (legacyLab)
    await writeFile(
      path.join(task, ".lab-config.json"),
      JSON.stringify({ role: "development-lab", root: task, projectSource: source }),
    );
  await writeFile(path.join(task, "task.txt"), "reviewed work\n");
  run(task, "add", "task.txt");
  run(task, "commit", "--quiet", "-m", "task");
  const head = run(task, "rev-parse", "HEAD");
  git("merge", "--quiet", "--ff-only", head);
  const logger = pino({ level: "silent" }),
    registryPath = path.join(root, "workspaces.json");
  const registry = new FileBackedWorkspaceRegistry(registryPath, logger);
  for (const [id, cwd] of [
    ["room", root],
    ["source", source],
    ["task", task],
  ] as const) {
    await registry.upsert(
      createPersistedWorkspaceRecord({
        workspaceId: id,
        projectId,
        cwd,
        displayName: id,
        kind: id === "task" ? "worktree" : "directory",
        createdAt: "now",
        updatedAt: "now",
        ...(id === "task"
          ? {
              parentWorkspaceId: "room",
              worktreeRoot: task,
              mainRepoRoot: source,
              branch: "task-reviewed",
              isPaseoOwnedWorktree: true,
              workspacePurpose: "task",
              creatorAgent: { serverId: "host", agentId: "lead" },
            }
          : {}),
      }),
    );
  }
  const review = new DevelopmentReview(registry);
  await review.link("room", "source");
  await review.capture("room", "task", "source", base);
  const gate = new WorkspaceTaskFinalizationGate();
  const state = {
    busy: false,
    pendingDelivery: false,
    consumers: false,
    applied: head,
    model: null as string | null,
    segmentIds: ["lead", "continuation"],
    failArchive: false,
    closes: 0,
    archives: 0,
    onClose: () => {},
  };
  const lead = {
    serverId: "host",
    roomWorkspaceId: "room",
    logicalId: "logical",
    anchorAgentId: "lead",
  };
  const parents = new Map<string, TaskParentRecord>([
    [
      "worker",
      {
        id: "worker",
        workspaceId: "task",
        labels: { "paseo.parent-agent-id": "lead", "paseo.parent-server-id": "host" },
      },
    ],
    ["lead", { id: "lead", workspaceId: "room", labels: { "paseo.role": "assistant" } }],
    [
      "continuation",
      { id: "continuation", workspaceId: "room", labels: { "paseo.role": "assistant" } },
    ],
  ]);
  const taskAgents = () => [...parents.values()].filter((agent) => agent.workspaceId === "task");
  const deps = {
    serverId: "host",
    registry,
    gate,
    appliedRevision: async () => {
      if (!state.applied) throw new Error("Applied release authority unavailable");
      return state.applied;
    },
    owner: (record: import("./workspace-registry.js").PersistedWorkspaceRecord) =>
      resolveTaskOwnership(record, taskAgents(), {
        serverId: "host",
        getAgent: async (id) => parents.get(id) ?? null,
        leadForAgent: async () => ({ ...lead }),
        canonical: async () => ({
          logicalId: "logical",
          activeAgentId: state.segmentIds.at(-1)!,
          activeWorkspaceId: "room",
          segments: state.segmentIds.map((agentId) => ({
            agentId,
            workspaceId: "room",
            provider: "codex",
            model: state.model,
            createdAt: "now",
          })),
        }),
      }),
    agents: async () => ({
      ids: taskAgents().map((agent) => agent.id),
      revision: JSON.stringify(taskAgents()),
    }),
    assertIdle: async () => {
      if (state.busy) throw new Error("Task has running work or pending delivery");
      if (state.pendingDelivery) throw new Error("Task completion delivery is pending");
    },
    closeIdle: async (_ids: readonly string[], current: () => boolean) => {
      state.onClose();
      if (!current()) throw new Error("New task activity");
      state.closes++;
    },
    assertNoConsumers: async () => {
      if (state.consumers) throw new Error("Task has external open consumers");
    },
    exclusive: async <T>(_id: string, operation: () => Promise<T>) => operation(),
    archive: async (id: string) => {
      state.archives++;
      git("worktree", "remove", "--force", task);
      await registry.archive(id, new Date().toISOString());
      if (state.failArchive) throw new Error("Archive outcome needs verification");
    },
  };
  const service = new WorkspaceTaskFinalizer(deps);
  return {
    root,
    source,
    task,
    head,
    base,
    registry,
    registryPath,
    review,
    gate,
    state,
    service,
    git,
    run,
    logger,
    deps,
    parents,
    lead,
  };
}

it("allows an empty task only through its verified creator and canonical lead", async () => {
  const f = await fixture();
  f.parents.delete("worker");
  const principal = {};
  const preview = await f.service.inspect(principal, "task");
  expect(preview.blockers).toEqual([]);
  expect(preview.task?.ownershipProof).toBe("creator-and-parent-evidence");
  expect((await f.service.apply(principal, preview.previewToken!, () => true)).phase).toBe(
    "retired",
  );
  expect(f.git("branch", "--list", "task-reviewed")).toBe("");
});

it("accepts completion of an empty task only after the same creator ownership check", async () => {
  const f = await fixture();
  f.parents.delete("worker");
  const completion = await f.service.declareComplete("task", f.head, {
    sourceWorkspaceId: "source",
  });
  expect(completion.task.headSha).toBe(f.head);
  expect((await f.registry.get("task"))?.taskCompletion?.task.headSha).toBe(f.head);
});

it("does not grant an empty task retirement authority from labels or missing creator", async () => {
  const f = await fixture();
  f.parents.delete("worker");
  f.parents.delete("lead");
  expect((await f.service.inspect({}, "task")).blockers.join(" ")).toContain(
    "Task creator authority unavailable",
  );
  await f.registry.update("task", (record) => ({
    ...record,
    creatorAgent: undefined,
    leadAssociation: f.lead,
  }));
  expect((await f.service.inspect({}, "task")).blockers.join(" ")).toContain(
    "Task parent inventory is empty",
  );
  expect(f.state.archives).toBe(0);
  await access(f.task);
});

it("cleans provider sessions only after the exact reviewed task is removed", async () => {
  const f = await fixture();
  const principal = {};
  const clean = vi.fn(async (workspaceId: string, agentIds: readonly string[]) => {
    expect(workspaceId).toBe("task");
    expect(agentIds).toEqual((await f.deps.agents("task")).ids);
    await expect(access(f.task)).rejects.toThrow();
    expect(f.git("branch", "--list", "task-reviewed")).toBe("");
    return ["worker"];
  });
  const purge = vi.fn(async (workspaceId: string, ids: readonly string[]) => {
    expect(ids).toEqual(["worker"]);
    expect((await f.registry.get(workspaceId))?.taskFinalization).toMatchObject({
      phase: "retired",
      pendingWorkerRecordDeletion: ["worker"],
    });
  });
  const service = new WorkspaceTaskFinalizer({
    ...f.deps,
    cleanNativeWorkerSessions: clean,
    purgeWorkerRecords: purge,
  });
  const preview = await service.inspect(principal, "task");
  expect(clean).not.toHaveBeenCalled();
  expect((await service.apply(principal, preview.previewToken!, () => true)).phase).toBe("retired");
  expect(clean).toHaveBeenCalledTimes(1);
  expect(purge).toHaveBeenCalledTimes(1);
  expect(
    (await f.registry.get("task"))?.taskFinalization?.pendingWorkerRecordDeletion,
  ).toBeUndefined();
});

it("retries local cleanup from its retirement journal without replaying native deletion", async () => {
  const f = await fixture();
  const principal = {};
  const native = vi.fn(async () => ["worker"]);
  const purge = vi
    .fn(async (_id: string, _ids: readonly string[]) => {})
    .mockRejectedValueOnce(new Error("local write failed"));
  const service = new WorkspaceTaskFinalizer({
    ...f.deps,
    cleanNativeWorkerSessions: native,
    purgeWorkerRecords: purge,
  });
  const preview = await service.inspect(principal, "task");
  const retired = await service.apply(principal, preview.previewToken!, () => true);
  expect(retired).toMatchObject({
    phase: "retired",
    pendingWorkerRecordDeletion: ["worker"],
    workerRecordDeletionError: "local write failed",
  });
  const restarted = new WorkspaceTaskFinalizer({
    ...f.deps,
    cleanNativeWorkerSessions: native,
    purgeWorkerRecords: purge,
    registry: new FileBackedWorkspaceRegistry(f.registryPath, f.logger),
  });
  await restarted.reconcileCompletions();
  expect(purge).toHaveBeenCalledTimes(1);
  await restarted.reconcileCompletions(Date.now() + 60_000);
  await restarted.reconcileCompletions();
  expect(purge).toHaveBeenCalledTimes(2);
  expect(native).toHaveBeenCalledTimes(1);
});

it("retires only the reviewed applied task; persisted evidence reads survive a fresh store after folder/branch removal", async () => {
  const f = await fixture(),
    principal = {};
  const scopes = await f.review.list("room", { lead: f.lead, agentIds: f.state.segmentIds });
  const pinned = scopes.find((s) => s.workspaceId === "task" && s.evidenceId)!;
  expect(scopes.some((s) => s.workspaceId === "task")).toBe(true); // Integrated does not mean retired.
  const preview = await f.service.inspect(principal, "task");
  expect(preview.blockers).toEqual([]);
  const result = await f.service.apply(principal, preview.previewToken!, () => true);
  expect(result.phase).toBe("retired");
  await expect(access(f.task)).rejects.toThrow();
  expect(f.git("branch", "--list", "task-reviewed")).toBe("");
  expect(f.git("worktree", "list", "--porcelain")).not.toContain(`worktree ${f.task}`);
  expect(await readFile(path.join(f.source, "source.txt"), "utf8")).toBe("retained source\n");
  const fresh = new FileBackedWorkspaceRegistry(f.registryPath, f.logger);
  const review = new DevelopmentReview(fresh);
  const visible = await review.list("room", { lead: f.lead, agentIds: f.state.segmentIds });
  expect(visible.some((s) => s.workspaceId === "task")).toBe(false);
  expect((await fresh.listActive()).some((record) => record.workspaceId === "source")).toBe(true);
  const data = await review.read({
    type: "workspace.development.read.request",
    requestId: "fresh",
    workspaceId: "room",
    scopeWorkspaceId: "task",
    evidenceId: pinned.evidenceId,
    scopeToken: pinned.scopeToken,
    operation: "file",
    path: "task.txt",
  });
  expect(data.content).toBe("reviewed work\n");
  const diff = await review.read({
    type: "workspace.development.read.request",
    requestId: "diff",
    workspaceId: "room",
    scopeWorkspaceId: "task",
    evidenceId: pinned.evidenceId,
    scopeToken: pinned.scopeToken,
    operation: "diff",
  });
  expect(diff.diff).toContain("+reviewed work");
  await expect(
    review.read({
      type: "workspace.development.read.request",
      requestId: "live",
      workspaceId: "room",
      scopeWorkspaceId: "task",
      operation: "tree",
    }),
  ).rejects.toThrow(/retired|unavailable/i);

  expect((await fresh.get("task"))?.developmentEvidence?.headSha).toBe(f.head);
});

it.each(["unchanged", "title", "ownership"] as const)(
  "checks legacy completion scope after the v2 directory default (%s)",
  async (change) => {
    const f = await fixture();
    const intent = await f.service.declareComplete("task", f.head);
    await f.registry.update("task", (r) => {
      const {
        taskCompletion: _completion,
        taskCompletionReview: _review,
        taskFinalization: _journal,
        updatedAt: _updated,
        isPaseoOwnedDirectory: _default,
        ...old
      } = r;
      const scopeRevision = createHash("sha256").update(JSON.stringify(old)).digest("hex");
      return {
        ...r,
        taskCompletion: { ...intent, scopeRevision },
        ...(change === "title" ? { title: "Changed scope" } : {}),
        ...(change === "ownership" ? { isPaseoOwnedDirectory: true } : {}),
      };
    });
    const record = (await f.registry.get("task"))!;
    const invalid = {
      ...record,
      taskCompletion: {
        ...record.taskCompletion!,
        state: "invalidated" as const,
        reason: "Completion scope changed; declare the reviewed task again",
      },
    };
    expect(legacyReview(invalid, f.head, "source")).toBe(change === "unchanged");
    expect(legacyReview(invalid, "wrong", "source")).toBe(false);
    f.state.busy = true;
    await f.service.reconcileCompletions(Date.now() + 60000);
    expect((await f.registry.get("task"))?.taskCompletion?.state).toBe(
      change === "unchanged" ? "blocked" : "invalidated",
    );
    expect(f.state.archives).toBe(0);
  },
);
it.each(["trunk", "integration/custom"])(
  "retires a merged task on the verified integration branch %s",
  async (branch) => {
    const f = await fixture();
    f.git("branch", "-m", branch);
    if (branch.includes("/"))
      f.git("config", "--local", "paseo.developmentBaseRef", "refs/heads/" + branch);
    const service = new WorkspaceTaskFinalizer({
      ...f.deps,
      releaseRepository: path.join(f.root, "other"),
    });
    await service.declareComplete("task", f.head);
    await service.reconcileCompletions();
    expect((await service.status("task"))?.phase).toBe("retired");
    expect(f.git("rev-parse", "HEAD")).toBe(f.head);
  },
);

it("retires a merged standalone task without consulting the installed Neko release", async () => {
  const f = await fixture();
  const appliedRevision = vi.fn(f.deps.appliedRevision);
  const reportCompletion = vi.fn();
  const service = new WorkspaceTaskFinalizer({
    ...f.deps,
    releaseRepository: path.join(f.root, "other"),
    appliedRevision,
    reportCompletion,
  });
  await service.declareComplete("task", f.head);
  f.state.busy = true;
  await service.reconcileCompletions();
  expect(reportCompletion).toHaveBeenCalledWith(
    expect.objectContaining({
      workspaceId: "task",
      state: "blocked",
      reason: expect.stringContaining("running work"),
    }),
  );
  f.state.busy = false;
  await service.reconcileCompletions(Date.now() + 60000);
  expect((await service.status("task"))?.phase).toBe("retired");
  expect(reportCompletion).toHaveBeenLastCalledWith(expect.objectContaining({ state: "retired" }));
  expect((await service.status("task"))?.appliedRevision).toBe(
    f.git("rev-parse", "refs/heads/main"),
  );
  expect(appliedRevision).not.toHaveBeenCalled();
});

it("keeps release authority mandatory for the managed repository", async () => {
  const f = await fixture();
  f.state.applied = "";
  const service = new WorkspaceTaskFinalizer({ ...f.deps, releaseRepository: f.source });
  expect((await service.inspect({}, "task")).blockers).toContain(
    "Applied release authority unavailable",
  );
  expect(f.state.archives).toBe(0);
});

it("does not mistake a standalone completion for integration into main", async () => {
  const f = await fixture();
  const service = new WorkspaceTaskFinalizer({
    ...f.deps,
    releaseRepository: path.join(f.root, "elsewhere"),
  });
  f.git("update-ref", "refs/heads/main", f.base, f.head);
  await service.declareComplete("task", f.head);
  await service.reconcileCompletions();
  expect((await f.registry.get("task"))?.taskCompletion?.state).toBe("blocked");
  expect(f.state.archives).toBe(0);
});

it("removes only ignored build links and leaves their shared targets untouched", async () => {
  const f = await fixture();
  const shared = path.join(f.root, "shared");
  await mkdir(shared);
  await writeFile(path.join(shared, "keep.txt"), "keep");
  await mkdir(path.join(f.task, "web"));
  await writeFile(
    path.join(f.source, ".git/info/exclude"),
    ".lab-config.json\nweb/node_modules\ntarget\nweb/dist\n.audio-cache\n",
  );
  for (const name of ["web/node_modules", "target", "web/dist", ".audio-cache"]) {
    await symlink(shared, path.join(f.task, name));
  }
  const service = new WorkspaceTaskFinalizer({
    ...f.deps,
    releaseRepository: path.join(f.root, "other"),
  });
  await service.declareComplete("task", f.head);
  await service.reconcileCompletions();
  expect((await service.status("task"))?.phase).toBe("retired");
  expect(await readFile(path.join(shared, "keep.txt"), "utf8")).toBe("keep");
});

it("retires only verified Python bytecode after unknown cache data is removed", async () => {
  const f = await fixture();
  await writeFile(path.join(f.source, ".git/info/exclude"), ".lab-config.json\n__pycache__/\n");
  const dir = path.join(f.task, "lib/__pycache__");
  await mkdir(dir, { recursive: true });
  const file = path.join(dir, "config.cpython-315.pyc");
  await writeFile(file, "manual");
  await f.service.declareComplete("task", f.head);
  await f.service.reconcileCompletions();
  expect(await readFile(file, "utf8")).toBe("manual");
  const header = Buffer.alloc(64);
  header.set([0x52, 0x0e, 13, 10]);
  header[16] = 0xe3;
  await writeFile(file, header);
  await writeFile(path.join(dir, "keep.txt"), "keep");
  await f.service.reconcileCompletions(Date.now() + 60000);
  expect(await readFile(path.join(dir, "keep.txt"), "utf8")).toBe("keep");
  await rm(path.join(dir, "keep.txt"));
  await f.service.reconcileCompletions(Date.now() + 120000);
  expect((await f.service.status("task"))?.phase).toBe("retired");
});

it("validates Vite side bundles against a tracked producer and public entry page", async () => {
  const { viteOutput } = await import("./task-vite-output.js");
  const root = await createTempDir("vite-side-");
  const base = path.join(root, "web/dist");
  const page = '<script src="/site/motion.js"></script>';
  const id = createHash("sha1")
    .update("blob " + page.length + "\0" + page)
    .digest("hex");
  const inputs: Record<string, string> = {
    "web/package.json": JSON.stringify({
      scripts: { build: "vite build && node build-site.mjs" },
      devDependencies: { vite: "6", esbuild: "0.25" },
    }),
    "web/build-site.mjs":
      "import {build} from 'esbuild'; await build({bundle:true,minify:true,outfile:'dist/site/motion.js'})",
  };
  const check = () =>
    viteOutput(
      root,
      "web/dist/",
      async (file) => inputs[file],
      async () => "100644 blob " + id + "\tweb/public/site/index.html\0",
    );
  await mkdir(path.join(base, "assets"), { recursive: true });
  await mkdir(path.join(base, "site"));
  await writeFile(path.join(base, "index.html"), '<script src="/assets/app-12345678.js"></script>');
  await writeFile(path.join(base, "assets/app-12345678.js"), "build");
  await writeFile(path.join(base, "site/index.html"), page);
  const file = path.join(base, "site/motion.js");
  await writeFile(file, "custom code");
  expect(await check()).toBe(false);
  await writeFile(
    file,
    "(()=>{var a=Object.defineProperty;})();\n/*! Bundled license information: */",
  );
  expect(await check()).toBe(true);
  await writeFile(path.join(base, "site/notes.txt"), "keep");
  expect(await check()).toBe(false);
});

it("retires verified Cargo and Vite outputs together, preserving mixed data until reviewed", async () => {
  const f = await fixture(true, "project", "source", true);
  await writeFile(
    path.join(f.source, ".git/info/exclude"),
    ".lab-config.json\ntarget\nweb/dist\nweb/.cache\n",
  );
  await mkdir(path.join(f.task, "target/debug/deps"), { recursive: true });
  await writeFile(
    path.join(f.task, "target/CACHEDIR.TAG"),
    "Signature: 8a477f597d28d172789f06886806bc55\n",
  );
  await writeFile(path.join(f.task, "target/debug/.cargo-lock"), "");
  await writeFile(path.join(f.task, "target/debug/deps/libdemo-123456789abcdeff.rlib"), "demo");
  await mkdir(path.join(f.task, "web/dist/assets"), { recursive: true });
  await writeFile(
    path.join(f.task, "web/dist/index.html"),
    '<script src="/assets/index-12345678.js"></script>',
  );
  await writeFile(path.join(f.task, "web/dist/assets/index-12345678.js"), "build");
  await writeFile(path.join(f.task, "web/dist/font.woff2"), "font");
  await mkdir(path.join(f.task, "web/.cache"));
  await writeFile(path.join(f.task, "web/.cache/world.db"), "keep");
  const service = new WorkspaceTaskFinalizer({
    ...f.deps,
    releaseRepository: path.join(f.root, "other"),
  });
  await service.declareComplete("task", f.head);
  await service.reconcileCompletions();
  expect((await f.registry.get("task"))?.taskCompletion?.reason).toContain("web/.cache");
  await rename(path.join(f.task, "web/.cache"), path.join(f.root, "kept"));
  await service.reconcileCompletions(Date.now() + 60000);
  expect((await service.status("task"))?.phase).toBe("retired");
  expect(await readFile(path.join(f.root, "kept/world.db"), "utf8")).toBe("keep");
});

it("stops retrying a manually archived task without claiming retirement", async () => {
  const f = await fixture();
  await f.service.declareComplete("task", f.head);
  await f.registry.update("task", (r) => ({ ...r, archivedAt: new Date().toISOString() }));
  const before = await f.registry.get("task");
  await f.service.reconcileCompletions(Date.now() + 60000);
  expect(await f.registry.get("task")).toEqual(before);
  expect(before?.taskFinalization).toBeFalsy();
});

it("preserves files and real directories with build link names", async () => {
  const f = await fixture();
  await writeFile(
    path.join(f.source, ".git/info/exclude"),
    ".lab-config.json\ntarget\ndist\nnode_modules\n",
  );
  await mkdir(path.join(f.task, "target"));
  await writeFile(path.join(f.task, "target", "notes.txt"), "keep");
  await writeFile(path.join(f.task, "node_modules"), "keep");
  await writeFile(path.join(f.task, "dist"), "keep");
  const result = await f.service.inspect({}, "task");
  expect(result.blockers).toHaveLength(3);
  expect(result.previewToken).toBeUndefined();
});

it("reminds a standalone lead about merged work without claiming a release", async () => {
  const f = await fixture();
  f.state.applied = "";
  const notifyReview = vi.fn(async () => {});
  const service = new WorkspaceTaskFinalizer({
    ...f.deps,
    releaseRepository: path.join(f.root, "other"),
    notifyReview,
  });
  await service.reconcileCompletions();
  expect(notifyReview).toHaveBeenCalledTimes(1);
  expect((await f.registry.get("task"))?.taskCompletionReview?.reason).not.toContain("applied");
  expect(f.state.archives).toBe(0);
});

it("recognizes a managed release clone outside the configured checkout", async () => {
  const f = await fixture();
  await mkdir(path.join(f.source, "scripts"));
  await writeFile(path.join(f.source, "scripts/prepare-managed-local-release.mjs"), "// fixture");
  f.git("add", "scripts");
  f.git("commit", "--quiet", "-m", "release producer");
  f.state.applied = "";
  const service = new WorkspaceTaskFinalizer({
    ...f.deps,
    releaseRepository: path.join(f.root, "other"),
  });
  expect((await service.inspect({}, "task")).blockers).toContain(
    "Applied release authority unavailable",
  );
});

it("requires applied release evidence rather than local merge, idle or matching semantic version", async () => {
  const f = await fixture();
  f.state.applied = f.base;
  expect((await f.service.inspect({}, "task")).previewToken).toBeUndefined();
  f.state.applied = "";
  expect((await f.service.inspect({}, "task")).blockers).toEqual([
    "Applied release authority unavailable",
  ]);
  expect(f.state.archives).toBe(0);
  await access(f.task);
});

it.each(["planned", "source", "preparation"] as const)(
  "never infers completion of %s work from ancestry",
  async (purpose) => {
    const f = await fixture();
    await f.registry.update("task", (r) => ({ ...r, workspacePurpose: purpose }));
    expect((await f.service.inspect({}, "task")).previewToken).toBeUndefined();
    expect(f.state.archives).toBe(0);
  },
);

it("rejects stale tip, dirty checkout, foreign creator and another connection's approval", async () => {
  const f = await fixture(),
    principal = {};
  const preview = await f.service.inspect(principal, "task");
  await expect(f.service.apply({}, preview.previewToken!, () => true)).rejects.toThrow("principal");
  await writeFile(path.join(f.task, "unpublished.txt"), "user work");
  expect((await f.service.inspect(principal, "task")).blockers).toContain(
    "Task checkout contains unpublished files",
  );
  await expect(f.service.apply(principal, preview.previewToken!, () => true)).rejects.toThrow();
  await f.registry.update("task", (r) => ({
    ...r,
    creatorAgent: { serverId: "foreign", agentId: "lead" },
  }));
  expect((await f.service.inspect(principal, "task")).previewToken).toBeUndefined();
  expect(f.state.archives).toBe(0);
});

it("invalidates approved completion when continuation is admitted or deliveries become pending", async () => {
  const f = await fixture(),
    principal = {};
  const preview = await f.service.inspect(principal, "task");
  f.gate.agentActivity("worker");
  await expect(f.service.apply(principal, preview.previewToken!, () => true)).rejects.toThrow(
    "invalidated",
  );
  f.state.busy = true;
  expect((await f.service.inspect(principal, "task")).blockers).toEqual([
    "Task has running work or pending delivery",
  ]);
  expect(f.state.archives).toBe(0);
});

it("rejects own/foreign open consumers and cancels a close racing new work without removing the checkout", async () => {
  const f = await fixture(),
    principal = {};
  f.state.consumers = true;
  const preview = await f.service.inspect(principal, "task");
  const blocked = await f.service.apply(principal, preview.previewToken!, () => true);
  expect(blocked.phase).toBe("blocked");
  expect(blocked.reason).toBe("Task has external open consumers");
  f.state.consumers = false;
  f.state.onClose = () => f.gate.agentActivity("worker");
  const next = await f.service.inspect(principal, "task");
  expect((await f.service.apply(principal, next.previewToken!, () => true)).phase).toBe(
    "invalidated",
  );
  await access(f.task);
  expect(f.state.archives).toBe(0);
});

it("resumes an interrupted archive from durable scope without treating its own journal writes as user changes", async () => {
  const f = await fixture(),
    principal = {};
  f.state.failArchive = true;
  const preview = await f.service.inspect(principal, "task");
  expect((await f.service.apply(principal, preview.previewToken!, () => true)).phase).toBe(
    "blocked",
  );
  expect(f.git("branch", "--list", "task-reviewed")).toContain("task-reviewed");
  const freshRegistry = new FileBackedWorkspaceRegistry(f.registryPath, f.logger);
  const service = new WorkspaceTaskFinalizer({ ...f.deps, registry: freshRegistry });
  const next = await service.inspect(principal, "task");
  expect(next.blockers).toEqual([]);
  expect((await service.apply(principal, next.previewToken!, () => true)).phase).toBe("retired");
  expect(f.state.archives).toBe(1);
});

it("scoped admission blocks finalization while a terminal/setup request is still entering", async () => {
  const f = await fixture();
  const release = f.gate.admit("task");
  expect((await f.service.inspect({}, "task")).blockers).toEqual([
    "Task activity admission is pending",
  ]);
  expect(() => f.gate.enter("task")).toThrow("pending");
  const other = f.gate.enter("other-task");
  other.close();
  release();
  expect((await f.service.inspect({}, "task")).blockers).toEqual([]);
});

it("retires the known CLI incremental compiler cache and hides its task from normal Files", async () => {
  const f = await fixture(),
    principal = {};
  await writeFile(path.join(f.source, ".git/info/exclude"), ".lab-config.json\n*.tsbuildinfo\n");
  await mkdir(path.join(f.task, "packages/cli"), { recursive: true });
  await writeFile(path.join(f.task, "packages/cli/tsconfig.tsbuildinfo"), '{"version":"5.9.3"}');
  const preview = await f.service.inspect(principal, "task");
  expect(preview.blockers).toEqual([]);
  expect(preview.task?.disposableRoots).toContain("packages/cli/tsconfig.tsbuildinfo");
  expect((await f.service.apply(principal, preview.previewToken!, () => true)).phase).toBe(
    "retired",
  );
  expect(
    (await f.review.list("room", { lead: f.lead, agentIds: f.state.segmentIds })).some(
      (scope) => scope.workspaceId === "task",
    ),
  ).toBe(false);
  await expect(access(f.task)).rejects.toThrow();
});

it.each(["notes.txt", "private.tsbuildinfo"])(
  "preserves unknown ignored CLI data %s",
  async (name) => {
    const f = await fixture();
    await writeFile(path.join(f.source, ".git/info/exclude"), `.lab-config.json\n${name}\n`);
    await mkdir(path.join(f.task, "packages/cli"), { recursive: true });
    const file = path.join(f.task, "packages/cli", name);
    await writeFile(file, "private notes");
    expect((await f.service.inspect({}, "task")).blockers).toEqual([
      `Unclassified ignored task data must be reviewed: packages/cli/${name}`,
    ]);
    expect(await readFile(file, "utf8")).toBe("private notes");
    expect(f.state.archives).toBe(0);
  },
);

it.each(["symlink", "hardlink"])("refuses a %s at the known compiler-cache path", async (kind) => {
  const f = await fixture();
  await writeFile(path.join(f.source, ".git/info/exclude"), ".lab-config.json\n*.tsbuildinfo\n");
  await mkdir(path.join(f.task, "packages/cli"), { recursive: true });
  const outside = path.join(f.root, "private.txt");
  await writeFile(outside, "private notes");
  const cache = path.join(f.task, "packages/cli/tsconfig.tsbuildinfo");
  await (kind === "symlink" ? symlink(outside, cache) : link(outside, cache));
  expect((await f.service.inspect({}, "task")).blockers).toEqual([
    "Unsafe compiler cache must be reviewed: packages/cli/tsconfig.tsbuildinfo",
  ]);
  expect(await readFile(outside, "utf8")).toBe("private notes");
  expect(f.state.archives).toBe(0);
});

it("never retires an idle integrated applied task without an explicit completion declaration", async () => {
  const f = await fixture();
  await f.service.reconcileCompletions();
  expect(f.state.archives).toBe(0);
  expect((await f.registry.get("task"))?.taskCompletion).toBeUndefined();
  expect(
    (await f.review.list("room", { lead: f.lead, agentIds: f.state.segmentIds })).some(
      (scope) => scope.workspaceId === "task",
    ),
  ).toBe(true);
  await access(f.task);
});

it("preserves ignored user data rather than classifying every clean worktree as disposable", async () => {
  const f = await fixture();
  await writeFile(
    path.join(f.source, ".git/info/exclude"),
    ".lab-config.json\nprivate-notes.txt\n",
  );
  await writeFile(path.join(f.task, "private-notes.txt"), "user notes");
  expect((await f.service.inspect({}, "task")).blockers).toEqual([
    "Unclassified ignored task data must be reviewed: private-notes.txt",
  ]);
  expect(await readFile(path.join(f.task, "private-notes.txt"), "utf8")).toBe("user notes");
  expect(f.state.archives).toBe(0);
});

it("preserves ignored user work beside disposable output across finalizer restart", async () => {
  const f = await fixture();
  await writeFile(
    path.join(f.source, ".git/info/exclude"),
    ".lab-config.json\npackages/cli/dist/\nprivate-notes.txt\n",
  );
  const generated = path.join(f.task, "packages/cli/dist/index.js");
  const note = path.join(f.task, "private-notes.txt");
  await mkdir(path.dirname(generated), { recursive: true });
  await writeFile(generated, "generated");
  await writeFile(note, "preserve my work");
  const intent = await f.service.declareComplete("task", f.head);
  await f.service.reconcileCompletions();

  const registry = new FileBackedWorkspaceRegistry(f.registryPath, f.logger);
  const restarted = new WorkspaceTaskFinalizer({
    ...f.deps,
    registry,
    archive: async (id) => {
      await f.deps.archive(id);
      await registry.archive(id, new Date().toISOString());
    },
  });
  await restarted.reconcileCompletions(Date.now() + 60_000);
  expect((await registry.get("task"))?.taskCompletion).toMatchObject({
    state: "blocked",
    task: { id: intent.task.id },
    reason: expect.stringContaining("Unclassified ignored task data"),
  });
  expect(f.state.archives).toBe(0);
  expect(await readFile(note, "utf8")).toBe("preserve my work");
  expect(await readFile(generated, "utf8")).toBe("generated");

  const retained = path.join(f.root, "retained-note.txt");
  await rename(note, retained);
  await restarted.reconcileCompletions(Date.now() + 600_000);
  expect((await registry.get("task"))?.taskCompletion).toMatchObject({
    state: "retired",
    task: { id: intent.task.id },
  });
  expect(f.state.archives).toBe(1);
  await expect(access(generated)).rejects.toThrow();
  expect(await readFile(retained, "utf8")).toBe("preserve my work");
});

it("legacy labels alone grant no retirement; reviewed host intent supports unanimous provider-segment and internal-parent evidence", async () => {
  const f = await fixture(),
    principal = {};
  await f.registry.update("task", (r) => ({
    ...r,
    creatorAgent: undefined,
    workspacePurpose: undefined,
  }));
  expect((await f.service.inspect(principal, "task")).blockers[0]).toContain(
    "Legacy task ownership review required",
  );
  expect(requiredPermissionForInbound("update_agent_request")).toBe("workspace.write");
  expect(requiredPermissionForInbound("workspace.leadAssociation.apply.request")).toBe(
    "workspace.manage",
  );
  expect(requiredPermissionForInbound("workspace.taskFinalization.apply.request")).toBe(
    "workspace.manage",
  );
  await f.registry.update("task", (r) => ({
    ...r,
    leadAssociation: f.lead,
    workspacePurpose: "task",
  }));
  f.parents.get("worker")!.labels["paseo.parent-agent-id"] = "continuation";
  f.parents.set("internal-child", {
    id: "internal-child",
    workspaceId: "task",
    labels: { "paseo.parent-agent-id": "worker", "paseo.parent-server-id": "host" },
  });
  const preview = await f.service.inspect(principal, "task");
  expect(preview.blockers).toEqual([]);
  expect(preview.task?.ownershipProof).toBe("reviewed-legacy-intent");
  await expect(f.service.apply(principal, preview.previewToken!, () => false)).rejects.toThrow(
    "principal",
  );
  expect(f.state.archives).toBe(0);
});

it.each(["missing", "unparented", "foreign", "cycle", "conflicting"] as const)(
  "legacy %s parent evidence blocks retirement even with declared intent",
  async (kind) => {
    const f = await fixture();
    await f.registry.update("task", (r) => ({
      ...r,
      creatorAgent: undefined,
      leadAssociation: f.lead,
      workspacePurpose: "task",
    }));
    const worker = f.parents.get("worker")!;
    if (kind === "missing") f.parents.delete("lead");
    if (kind === "unparented") worker.labels = {};
    if (kind === "foreign") worker.labels["paseo.parent-server-id"] = "foreign";
    if (kind === "cycle") worker.labels["paseo.parent-agent-id"] = "worker";
    if (kind === "conflicting") {
      worker.labels["paseo.parent-agent-id"] = "other-lead";
      f.parents.set("other-lead", {
        id: "other-lead",
        workspaceId: "room",
        labels: { "paseo.role": "assistant" },
      });
    }
    expect((await f.service.inspect({}, "task")).previewToken).toBeUndefined();
    expect(f.state.archives).toBe(0);
  },
);

it("source references and contradictory creator authority stay protected without a purpose flag", async () => {
  const f = await fixture();
  await f.registry.update("room", (r) => ({ ...r, developmentSourceIds: ["source", "task"] }));
  await f.registry.update("task", (r) => ({ ...r, workspacePurpose: undefined }));
  expect((await f.service.inspect({}, "task")).blockers[0]).toContain("retained source");
  await f.registry.update("room", (r) => ({ ...r, developmentSourceIds: ["source"] }));
  await f.registry.update("task", (r) => ({
    ...r,
    leadAssociation: { ...f.lead, logicalId: "another-lead" },
  }));
  expect((await f.service.inspect({}, "task")).blockers[0]).toContain("contradicts creator");
});

it("changing parent or full agent inventory after preview invalidates the token before any side effect", async () => {
  const f = await fixture(),
    principal = {};
  const preview = await f.service.inspect(principal, "task");
  f.parents.get("worker")!.labels["paseo.parent-agent-id"] = "continuation";
  await expect(f.service.apply(principal, preview.previewToken!, () => true)).rejects.toThrow(
    "scope or activity changed",
  );
  const next = await f.service.inspect(principal, "task");
  f.parents.set("new-worker", {
    id: "new-worker",
    workspaceId: "task",
    labels: { "paseo.parent-agent-id": "lead", "paseo.parent-server-id": "host" },
  });
  await expect(f.service.apply(principal, next.previewToken!, () => true)).rejects.toThrow(
    "scope or activity changed",
  );
  expect(f.state.closes).toBe(0);
  expect(f.state.archives).toBe(0);
});

it("preserves an advanced branch instead of marking partial retirement successful", async () => {
  const f = await fixture(),
    principal = {};
  const preview = await f.service.inspect(principal, "task");
  const changed = f.git("commit-tree", `${f.head}^{tree}`, "-p", f.head, "-m", "external work");
  const archive = f.deps.archive;
  f.deps.archive = async (id) => {
    await archive(id);
    f.git("update-ref", "refs/heads/task-reviewed", changed);
  };
  const result = await f.service.apply(principal, preview.previewToken!, () => true);
  expect(result.phase).toBe("blocked");
  expect(result.reason).toContain("branch advanced");
  expect(f.git("rev-parse", "refs/heads/task-reviewed")).toBe(changed);
  expect((await f.registry.get("task"))?.taskFinalization?.phase).toBe("blocked");
});

it.each([false, true, "manual", "unmerged"] as const)(
  "composes the real deletion fence, archive queue and worktree removal (cache %s)",
  async (cache) => {
    const f = await fixture();
    const storage = new AgentStorage(path.join(f.root, "agents"), f.logger);
    await storage.initialize();
    await storage.upsert(
      parseStoredAgentRecord({
        id: "worker",
        provider: "codex",
        cwd: f.task,
        workspaceId: "task",
        createdAt: "now",
        updatedAt: "now",
        labels: f.parents.get("worker")!.labels,
      }),
    );
    const manager = new AgentManager({ clients: {}, registry: storage, logger: f.logger });
    const queue = new WorkspaceArchiveOperations();
    f.deps.gate = manager.taskFinalizationGate;
    f.deps.exclusive = (id, operation) => manager.withWorkspaceSessionDeletion(id, operation);
    if (cache === true) {
      const dir = path.join(f.task, "node-compile-cache", "v24.2.0-arm64-7b018323-501");
      await mkdir(dir, { recursive: true });
      const data = Buffer.alloc(128);
      data.writeUInt32LE(0x8adfdbb2, 0);
      data.writeUInt32LE(data.length - 20, 8);
      data.writeUInt16LE(0xc0de, 22);
      data.writeUInt32LE(crc32(data.subarray(20)), 16);
      await writeFile(path.join(dir, "1234abcd"), data);
    }
    const archivePorts: ArchiveDependencies = {
      agentManager: manager,
      agentStorage: storage,
      github: { invalidate: vi.fn() } as unknown as ArchiveDependencies["github"],
      workspaceGitService: {
        getSnapshot: vi.fn(),
        invalidateWorktrees: vi.fn(),
        scheduleRefreshForCwd: vi.fn(),
      },
      findWorkspaceIdForCwd: async () => "task",
      branchRegistry: f.registry,
      getWorkspace: (id) => f.registry.get(id),
      listActiveWorkspaces: async () => (await f.registry.listAll()).filter((r) => !r.archivedAt),
      archiveWorkspaceRecord: async (id) => {
        await f.registry.archive(id, new Date().toISOString());
      },
      emitWorkspaceUpdatesForWorkspaceIds: async () => {},
      markWorkspaceArchiving: () => {},
      clearWorkspaceArchiving: () => {},
      killTerminalsForWorkspace: async () => {},
      sessionLogger: f.logger,
    };
    f.deps.archive = async (id) => {
      const outcome = await queue.archive(id, (signal) =>
        archiveByScope(archivePorts, {
          scope: { kind: "workspace", workspaceId: id },
          requestId: "review",
          signal,
        }),
      );
      expect(outcome.kind, JSON.stringify(outcome)).toBe("archived");
      if (outcome.kind !== "archived" || !outcome.result.removedDirectory)
        throw Error("Task archive did not verify checkout removal: " + JSON.stringify(outcome));
    };
    if (typeof cache === "string") {
      if (cache === "unmerged") f.git("update-ref", "refs/heads/main", f.base, f.head);
      await f.deps.archive("task");
      expect((await f.registry.get("task"))?.pendingTaskBranch).toBeUndefined();
      expect(Boolean(f.git("branch", "--list", "task-reviewed"))).toBe(cache === "unmerged");
      expect(f.git("for-each-ref", "refs/neko/retired/")).toBe("");
      return;
    }
    const service = new WorkspaceTaskFinalizer(f.deps),
      principal = {};
    const preview = await service.inspect(principal, "task");
    expect(preview.blockers).toEqual([]);
    const result = await service.apply(principal, preview.previewToken!, () => true);
    expect(result.phase, result.reason).toBe("retired");
    expect((await storage.get("worker"))?.archivedAt).toBeTruthy();
    expect(f.git("branch", "--list", "task-reviewed")).toBe("");
    await manager.withWorkspaceSessionDeletion("task", async () => {});
  },
);

it("requires fresh review after a newer applied release and same-lead provider continuation for partial retirement", async () => {
  const f = await fixture(),
    principal = {};
  f.state.failArchive = true;
  const old = await f.service.inspect(principal, "task");
  expect((await f.service.apply(principal, old.previewToken!, () => true)).phase).toBe("blocked");
  const newer = f.git(
    "commit-tree",
    `${f.head}^{tree}`,
    "-p",
    f.head,
    "-m",
    "new verified release",
  );
  f.git("update-ref", "refs/heads/main", newer);
  f.state.applied = newer;
  f.parents.set("next-provider", {
    id: "next-provider",
    workspaceId: "room",
    labels: { "paseo.role": "assistant" },
  });
  f.state.segmentIds.push("next-provider");
  await expect(f.service.apply(principal, old.previewToken!, () => true)).rejects.toThrow(
    "expired",
  );
  const reviewed = await f.service.inspect(principal, "task");
  expect(reviewed.blockers).toEqual([]);
  expect(reviewed.task?.appliedRevision).toBe(newer);
  expect(reviewed.task?.ownershipRevision).not.toBe(old.task?.ownershipRevision);
  expect(reviewed.task).toMatchObject({
    root: old.task!.root,
    headSha: f.head,
    branch: "task-reviewed",
    evidenceId: old.task!.evidenceId,
    lead: old.task!.lead,
  });
  expect((await f.service.apply(principal, reviewed.previewToken!, () => true)).phase).toBe(
    "retired",
  );
  expect(f.git("branch", "--list", "task-reviewed")).toBe("");
  expect(f.state.archives).toBe(1);
});

it("persists whole-task completion before apply and recovers it after restart", async () => {
  const f = await fixture();
  f.state.applied = f.base;
  const intent = await f.service.declareComplete("task", f.head);
  expect(intent.state).toBe("pending");
  await f.service.reconcileCompletions();
  expect(f.state.archives).toBe(0);
  expect((await f.registry.get("task"))?.taskCompletion?.state).toBe("blocked");
  const registry = new FileBackedWorkspaceRegistry(f.registryPath, f.logger);
  const recovered = new WorkspaceTaskFinalizer({
    ...f.deps,
    registry,
    archive: async (id) => {
      await f.deps.archive(id);
      await registry.archive(id, new Date().toISOString());
    },
  });
  f.state.applied = f.head; // Fake installed-release port; actual finalizer/Git/registry are used.
  await recovered.reconcileCompletions(Date.now() + 600_000);
  expect((await registry.get("task"))?.taskCompletion?.state).toBe("retired");
  await recovered.reconcileCompletions(Date.now() + 1_200_000);
  expect(f.state.archives).toBe(1);
  await expect(access(f.task)).rejects.toThrow();
});

it("defers busy completed tasks and retires only after idle", async () => {
  const f = await fixture();
  f.state.busy = true;
  await f.service.declareComplete("task", f.head);
  await f.service.reconcileCompletions();
  expect(f.state.archives).toBe(0);
  expect((await f.registry.get("task"))?.taskCompletion?.reason).toMatch(/running|pending/);
  f.state.busy = false;
  await f.service.reconcileCompletions(Date.now() + 600_000);
  expect(f.state.archives).toBe(1);
});

it("does not silently adopt an advanced task tip", async () => {
  const f = await fixture();
  await f.service.declareComplete("task", f.head);
  await writeFile(path.join(f.task, "later.txt"), "new work");
  f.run(f.task, "add", "later.txt");
  f.run(f.task, "commit", "--quiet", "-m", "later work");
  await f.service.reconcileCompletions();
  expect((await f.registry.get("task"))?.taskCompletion?.state).toBe("invalidated");
  expect(f.state.archives).toBe(0);
});

it("keeps duplicate whole-task declarations idempotent and binds the reviewed SHA", async () => {
  const f = await fixture();
  await expect(f.service.declareComplete("task", f.base)).rejects.toThrow(/exact reviewed tip/);
  const intent = await f.service.declareComplete("task", f.head);
  expect((await f.service.declareComplete("task", f.head)).task.id).toBe(intent.task.id);
});

it("preserves unknown files and records a visible retry reason", async () => {
  const f = await fixture();
  await f.service.declareComplete("task", f.head);
  await writeFile(path.join(f.task, "unknown.txt"), "retain");
  await f.service.reconcileCompletions();
  expect((await f.registry.get("task"))?.taskCompletion?.reason).toMatch(/unpublished/);
  expect(f.state.archives).toBe(0);
  expect(await readFile(path.join(f.task, "unknown.txt"), "utf8")).toBe("retain");
});

it("new queued work cancels the declaration before finalizer admission", async () => {
  const f = await fixture();
  await f.service.declareComplete("task", f.head);
  f.gate.agentActivity("worker");
  await f.service.reconcileCompletions();
  expect((await f.registry.get("task"))?.taskCompletion?.state).toBe("invalidated");
  expect(f.state.archives).toBe(0);
});

it("whole-task declaration retains source and planned-work rejection", async () => {
  const f = await fixture();
  await expect(f.service.declareComplete("source", f.head)).rejects.toThrow(/Only verified/);
  await f.registry.update("task", (r) => ({ ...r, workspacePurpose: "planned" }));
  await expect(f.service.declareComplete("task", f.head)).rejects.toThrow(/Only verified/);
});

it("durably cancels approval before admission even if registry persistence is interrupted", async () => {
  const f = await fixture();
  const intent = await f.service.declareComplete("task", f.head);
  const markers = path.join(f.root, "task-completion-cancellations");
  const cancellations = await prepareTaskCompletionCancellations(markers);
  f.gate.onInvalidated = () => cancellations.cancel(intent.task.id);
  f.gate.agentActivity("worker");
  expect(await (await loadTaskCompletionCancellations(markers)).has(intent.task.id)).toBe(true);
  await f.service.reconcileCompletions();
  expect((await f.registry.get("task"))?.taskCompletion?.state).toBe("invalidated");
  expect(f.state.archives).toBe(0);
});

it("marker writer refuses symlinks, partial targets and private-root changes", async () => {
  const f = await fixture();
  const root = path.join(f.root, "task-completion-cancellations");
  const markers = await prepareTaskCompletionCancellations(root);
  const id = "11111111-1111-1111-1111-111111111111";
  const outside = path.join(f.root, "retain.txt");
  await writeFile(outside, "retain");
  await symlink(outside, path.join(root, id));
  expect(() => markers.cancel(id)).toThrow(/Unsafe/);
  expect(await readFile(outside, "utf8")).toBe("retain");
  await rm(path.join(root, id));
  await writeFile(path.join(root, id), "partial", { mode: 0o600 });
  await expect(markers.has(id)).rejects.toThrow(/Unknown/);
  expect(() => markers.cancel(id)).toThrow(/Unknown/);
  await rm(path.join(root, id));
  await chmod(root, 0o755);
  expect(() => markers.cancel(id)).toThrow(/identity/);
  await chmod(root, 0o700);
});

it("failed directory fsync rejects new admission and retries the existing marker flush", async () => {
  const f = await fixture();
  const markers = await prepareTaskCompletionCancellations(
    path.join(f.root, "task-completion-cancellations"),
  );
  const intent = await f.service.declareComplete("task", f.head);
  f.gate.onInvalidated = () => markers.cancel(intent.task.id);
  const originalFlush = syncFs.fsyncSync;
  const flush = vi.spyOn(syncFs, "fsyncSync").mockImplementation((descriptor) => {
    if (syncFs.fstatSync(descriptor).isDirectory()) throw new Error("injected fsync failure");
    originalFlush(descriptor);
  });
  syncBuiltinESMExports();
  try {
    expect(() => f.gate.agentActivity("worker")).toThrow(/injected fsync failure/);
  } finally {
    flush.mockRestore();
    syncBuiltinESMExports();
  }
  f.gate.agentActivity("worker");
  expect(await markers.has(intent.task.id)).toBe(true);
  await f.service.reconcileCompletions();
  expect(f.state.archives).toBe(0);
});

it("restart invalidates the exact intent canceled before registry persistence", async () => {
  const f = await fixture();
  const intent = await f.service.declareComplete("task", f.head);
  const markers = await prepareTaskCompletionCancellations(
    path.join(f.root, "task-completion-cancellations"),
  );
  markers.cancel(intent.task.id);
  const registry = new FileBackedWorkspaceRegistry(f.registryPath, f.logger);
  const record = await registry.get("task");
  if (!record) throw new Error("Missing fixture task");
  await recoverTaskCompletion(record, registry, new WorkspaceTaskFinalizationGate(), markers);
  await new WorkspaceTaskFinalizer({ ...f.deps, registry }).reconcileCompletions();
  expect((await registry.get("task"))?.taskCompletion?.state).toBe("invalidated");
  expect(f.state.archives).toBe(0);
});

it("a cancellation inserted during idle close blocks the destructive checkpoint", async () => {
  const f = await fixture();
  const intent = await f.service.declareComplete("task", f.head);
  const markers = await prepareTaskCompletionCancellations(
    path.join(f.root, "task-completion-cancellations"),
  );
  f.gate.completionCanceled = (id) => markers.has(id);
  f.state.onClose = () => markers.cancel(intent.task.id);
  await f.service.reconcileCompletions();
  expect(f.state.archives).toBe(0);
  await access(f.task);
  expect((await f.registry.get("task"))?.taskCompletion?.reason).toMatch(/durably canceled/);
});

it("file flush failure rejects admission without authorizing cleanup", async () => {
  const f = await fixture();
  const intent = await f.service.declareComplete("task", f.head);
  const markers = await prepareTaskCompletionCancellations(
    path.join(f.root, "task-completion-cancellations"),
  );
  f.gate.onInvalidated = () => markers.cancel(intent.task.id);
  const write = vi.spyOn(syncFs, "writeFileSync").mockImplementationOnce(() => {
    throw new Error("injected file flush failure");
  });
  syncBuiltinESMExports();
  try {
    expect(() => f.gate.agentActivity("worker")).toThrow(/file flush failure/);
  } finally {
    write.mockRestore();
    syncBuiltinESMExports();
  }
  await f.service.reconcileCompletions();
  expect(f.state.archives).toBe(0);
});

it("marker preparation rejects symlink components and never follows an aliased root", async () => {
  const f = await fixture();
  const root = path.join(f.root, "task-completion-cancellations");
  const outside = path.join(f.root, "private-target");
  await mkdir(outside, { mode: 0o700 });
  await symlink(outside, root);
  await expect(prepareTaskCompletionCancellations(root)).rejects.toThrow(/Unsafe/);
  await rm(root);
  const alias = path.join(f.root, "alias");
  await symlink(f.root, alias);
  await expect(
    prepareTaskCompletionCancellations(path.join(alias, "task-completion-cancellations")),
  ).rejects.toThrow(/canonical/);
  expect(await readFile(path.join(f.source, "source.txt"), "utf8")).toBe("retained source\n");
});

it("refuses completion when the host cannot provide durable cancellation storage", async () => {
  const f = await fixture();
  f.gate.assertCompletionSupport = () => {
    throw new Error("unsupported durable cancellation");
  };
  await expect(f.service.declareComplete("task", f.head)).rejects.toThrow(/unsupported/);
  expect((await f.registry.get("task"))?.taskCompletion).toBeUndefined();
  expect(f.state.archives).toBe(0);
});

it("declares once while finishing before apply, then waits for lead delivery without self-invalidation", async () => {
  const f = await fixture();
  f.state.applied = f.base;
  f.state.busy = true;
  f.state.pendingDelivery = true;
  const intent = await f.service.declareComplete("task", f.head);
  await f.service.reconcileCompletions();
  expect(f.state.archives).toBe(0);
  f.state.applied = f.head; // Fake applied-release port.
  f.state.busy = false;
  // The completion message is delivered to the owning lead, outside the task's admission scope.
  f.gate.agentActivity("lead");
  await f.service.reconcileCompletions(Date.now() + 600_000);
  expect((await f.registry.get("task"))?.taskCompletion?.state).toBe("blocked");
  expect((await f.registry.get("task"))?.taskCompletion?.reason).toMatch(/delivery/);
  f.state.pendingDelivery = false;
  await f.service.reconcileCompletions(Date.now() + 1_200_000);
  const result = (await f.registry.get("task"))?.taskCompletion;
  expect(result?.task.id).toBe(intent.task.id);
  expect(result?.state).toBe("retired");
  expect(f.state.archives).toBe(1);
});

it("unsupported startup cancels recovered intent while leaving unrelated workspace admission available", async () => {
  const f = await fixture();
  await f.service.declareComplete("task", f.head);
  const record = await f.registry.get("task");
  if (!record) throw new Error("Missing fixture task");
  const gate = new WorkspaceTaskFinalizationGate();
  await recoverTaskCompletion(record, f.registry, gate, undefined);
  expect((await f.registry.get("task"))?.taskCompletion?.state).toBe("invalidated");
  expect(gate.completionId("task")).toBeUndefined();
  expect(() => gate.workspaceActivity("unrelated-room")).not.toThrow();
  expect((await f.registry.get("source"))?.archivedAt).toBeNull();
});

it("file fsync failure blocks admission before marker publication", async () => {
  const f = await fixture();
  const intent = await f.service.declareComplete("task", f.head);
  const markers = await prepareTaskCompletionCancellations(
    path.join(f.root, "task-completion-cancellations"),
  );
  f.gate.onInvalidated = () => markers.cancel(intent.task.id);
  const originalFlush = syncFs.fsyncSync;
  const flush = vi.spyOn(syncFs, "fsyncSync").mockImplementation((descriptor) => {
    if (syncFs.fstatSync(descriptor).isFile()) throw new Error("injected file fsync failure");
    originalFlush(descriptor);
  });
  syncBuiltinESMExports();
  try {
    expect(() => f.gate.agentActivity("worker")).toThrow(/file fsync failure/);
    expect(await markers.has(intent.task.id)).toBe(false);
  } finally {
    flush.mockRestore();
    syncBuiltinESMExports();
  }
  await f.service.reconcileCompletions();
  expect(f.state.archives).toBe(0);
});

const capturedIgnoredInventories = {
  "task-2ae56144-7f03-4cfe-b21d-e6234fe42979": [
    "!! .lab-config.json",
    "!! .lab/",
    "!! .paseo-task-artifacts/",
    "!! node_modules/",
    "!! packages/app/.expo/",
    "!! packages/app/dist/",
    "!! packages/app/node_modules/",
    "!! packages/cli/dist/",
    "!! packages/cli/node_modules/",
    "!! packages/cli/tsconfig.tsbuildinfo",
    "!! packages/client/dist/",
    "!! packages/desktop/dist/",
    "!! packages/desktop/node_modules/",
    "!! packages/desktop/tsconfig.tsbuildinfo",
    "!! packages/expo-two-way-audio/build/",
    "!! packages/expo-two-way-audio/node_modules/",
    "!! packages/highlight/dist/",
    "!! packages/plugin/dist/",
    "!! packages/plugin/node_modules/",
    "!! packages/protocol/codegen/generated/",
    "!! packages/protocol/dist/",
    "!! packages/protocol/node_modules/",
    "!! packages/protocol/src/generated/validation/ws-outbound-schema-metadata.ts",
    "!! packages/protocol/src/generated/validation/ws-outbound.aot.ts",
    "!! packages/relay/dist/",
    "!! packages/relay/node_modules/",
    "!! packages/server/dist/",
    "!! packages/server/node_modules/",
    "!! packages/website/node_modules/",
    "!! plugin-examples/markdown-panel/node_modules/",
  ],
  "task-4817bf83-ff97-469a-a73a-932b1e0e8c0f": [
    "!! .lab-config.json",
    "!! .lab/",
    "!! .paseo-task-artifacts/",
    "!! node_modules/",
    "!! packages/app/.expo/",
    "!! packages/app/dist/",
    "!! packages/app/node_modules/",
    "!! packages/cli/dist/",
    "!! packages/cli/node_modules/",
    "!! packages/cli/tsconfig.tsbuildinfo",
    "!! packages/client/dist/",
    "!! packages/desktop/dist/",
    "!! packages/desktop/node_modules/",
    "!! packages/desktop/tsconfig.tsbuildinfo",
    "!! packages/expo-two-way-audio/build/",
    "!! packages/expo-two-way-audio/node_modules/",
    "!! packages/highlight/dist/",
    "!! packages/plugin/dist/",
    "!! packages/plugin/node_modules/",
    "!! packages/protocol/codegen/generated/",
    "!! packages/protocol/dist/",
    "!! packages/protocol/node_modules/",
    "!! packages/protocol/src/generated/validation/ws-outbound-schema-metadata.ts",
    "!! packages/protocol/src/generated/validation/ws-outbound.aot.ts",
    "!! packages/relay/dist/",
    "!! packages/relay/node_modules/",
    "!! packages/server/dist/",
    "!! packages/server/node_modules/",
    "!! packages/website/node_modules/",
    "!! plugin-examples/markdown-panel/node_modules/",
  ],
  "task-f90006ee-ed75-4052-b7ae-7e72e59ff50e": [
    "!! .lab-config.json",
    "!! .lab/",
    "!! .paseo-task-artifacts/",
    "!! node_modules/",
    "!! packages/app/.expo/",
    "!! packages/app/dist/",
    "!! packages/app/node_modules/",
    "!! packages/cli/dist/",
    "!! packages/cli/node_modules/",
    "!! packages/cli/tsconfig.tsbuildinfo",
    "!! packages/client/dist/",
    "!! packages/desktop/dist/",
    "!! packages/desktop/node_modules/",
    "!! packages/desktop/tsconfig.tsbuildinfo",
    "!! packages/expo-two-way-audio/build/",
    "!! packages/expo-two-way-audio/node_modules/",
    "!! packages/highlight/dist/",
    "!! packages/plugin/dist/",
    "!! packages/plugin/node_modules/",
    "!! packages/protocol/codegen/generated/",
    "!! packages/protocol/dist/",
    "!! packages/protocol/node_modules/",
    "!! packages/protocol/src/generated/validation/ws-outbound-schema-metadata.ts",
    "!! packages/protocol/src/generated/validation/ws-outbound.aot.ts",
    "!! packages/relay/dist/",
    "!! packages/relay/node_modules/",
    "!! packages/server/dist/",
    "!! packages/server/node_modules/",
    "!! packages/website/node_modules/",
    "!! plugin-examples/markdown-panel/node_modules/",
  ],
  "task-5a60f13c-78a9-447f-b284-b4d204f3c0ba": [
    "!! .lab-config.json",
    "!! .lab/",
    "!! .paseo-task-artifacts/",
    "!! node_modules/",
    "!! packages/app/node_modules/",
    "!! packages/cli/dist/",
    "!! packages/cli/node_modules/",
    "!! packages/cli/tsconfig.tsbuildinfo",
    "!! packages/client/dist/",
    "!! packages/desktop/node_modules/",
    "!! packages/desktop/tsconfig.tsbuildinfo",
    "!! packages/expo-two-way-audio/node_modules/",
    "!! packages/highlight/dist/",
    "!! packages/plugin/dist/",
    "!! packages/plugin/node_modules/",
    "!! packages/protocol/codegen/generated/",
    "!! packages/protocol/dist/",
    "!! packages/protocol/node_modules/",
    "!! packages/protocol/src/generated/validation/ws-outbound-schema-metadata.ts",
    "!! packages/protocol/src/generated/validation/ws-outbound.aot.ts",
    "!! packages/relay/dist/",
    "!! packages/relay/node_modules/",
    "!! packages/server/dist/",
    "!! packages/server/node_modules/",
    "!! packages/website/node_modules/",
    "!! plugin-examples/markdown-panel/node_modules/",
  ],
  "task-54add129-2973-4d3c-89e4-73cc35878d41": [
    "!! .lab-config.json",
    "!! .lab/",
    "!! .paseo-task-artifacts/",
    "!! node_modules/",
    "!! packages/app/.expo/",
    "!! packages/app/dist/",
    "!! packages/app/node_modules/",
    "!! packages/cli/dist/",
    "!! packages/cli/node_modules/",
    "!! packages/cli/tsconfig.tsbuildinfo",
    "!! packages/client/dist/",
    "!! packages/desktop/dist/",
    "!! packages/desktop/node_modules/",
    "!! packages/desktop/tsconfig.tsbuildinfo",
    "!! packages/expo-two-way-audio/build/",
    "!! packages/expo-two-way-audio/node_modules/",
    "!! packages/highlight/dist/",
    "!! packages/plugin/dist/",
    "!! packages/plugin/node_modules/",
    "!! packages/protocol/codegen/generated/",
    "!! packages/protocol/dist/",
    "!! packages/protocol/node_modules/",
    "!! packages/protocol/src/generated/validation/ws-outbound-schema-metadata.ts",
    "!! packages/protocol/src/generated/validation/ws-outbound.aot.ts",
    "!! packages/relay/dist/",
    "!! packages/relay/node_modules/",
    "!! packages/server/dist/",
    "!! packages/server/node_modules/",
    "!! packages/website/node_modules/",
    "!! plugin-examples/markdown-panel/node_modules/",
  ],
  "task-2dde3d49-4892-4b51-9ef0-538a64ea8b2a": [
    "!! .lab-config.json",
    "!! .lab/",
    "!! .paseo-task-artifacts/",
    "!! node_modules/",
    "!! packages/app/.vitest-attachments/",
    "!! packages/app/node_modules/",
    "!! packages/cli/dist/",
    "!! packages/cli/node_modules/",
    "!! packages/cli/tsconfig.tsbuildinfo",
    "!! packages/client/dist/",
    "!! packages/desktop/node_modules/",
    "!! packages/desktop/tsconfig.tsbuildinfo",
    "!! packages/expo-two-way-audio/node_modules/",
    "!! packages/highlight/dist/",
    "!! packages/plugin/dist/",
    "!! packages/plugin/node_modules/",
    "!! packages/protocol/codegen/generated/",
    "!! packages/protocol/dist/",
    "!! packages/protocol/node_modules/",
    "!! packages/protocol/src/generated/validation/ws-outbound-schema-metadata.ts",
    "!! packages/protocol/src/generated/validation/ws-outbound.aot.ts",
    "!! packages/relay/dist/",
    "!! packages/relay/node_modules/",
    "!! packages/server/dist/",
    "!! packages/server/node_modules/",
    "!! packages/website/node_modules/",
    "!! plugin-examples/markdown-panel/node_modules/",
  ],
};

it.each(Object.entries(capturedIgnoredInventories))(
  "admits the entire captured standard build inventory %s",
  async (_task, inventory) => {
    const f = await fixture();
    const names = inventory.map((entry) => entry.slice(3));
    await writeFile(path.join(f.source, ".git/info/exclude"), names.join("\n") + "\n");
    for (const name of names) {
      if (name === ".lab-config.json") continue;
      if (name === ".paseo-task-artifacts/") {
        await prepareTaskArtifactDirectory({ cwd: f.task, workspaceId: "task" });
        continue;
      }
      const target = path.join(f.task, name);
      if (name.endsWith("/")) {
        await mkdir(target, { recursive: true });
        // Git reports ignored empty directories only once they contain data.
        if (
          ![
            "packages/expo-two-way-audio/build/",
            "packages/protocol/codegen/generated/",
            "packages/app/.vitest-attachments/",
          ].includes(name)
        )
          await writeFile(path.join(target, "fixture-output"), "output");
      } else {
        await mkdir(path.dirname(target), { recursive: true });
        await writeFile(
          target,
          name.endsWith("tsbuildinfo")
            ? ' {"version":"5.9.3"}'
            : "// AUTO-GENERATED by generate-validation-aot.mjs — DO NOT EDIT\n",
        );
      }
    }
    if (names.includes("packages/app/.vitest-attachments/")) {
      const image = process.env.PASEO_TEST_REAL_VITEST_ATTACHMENT
        ? await readFile(process.env.PASEO_TEST_REAL_VITEST_ATTACHMENT)
        : Buffer.from(
            "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+aYlsAAAAASUVORK5CYII=",
            "base64",
          );
      await writeFile(
        path.join(
          f.task,
          "packages/app/.vitest-attachments/f69c87f7508e16e4751a645dccb5c2ccdf71f1d8.png",
        ),
        image,
      );
    }
    if (names.includes("packages/expo-two-way-audio/build/"))
      for (const stem of ["ExpoTwoWayAudioModule", "core", "events", "hooks", "index"])
        for (const ext of [".js", ".js.map", ".d.ts", ".d.ts.map"])
          await writeFile(
            path.join(f.task, `packages/expo-two-way-audio/build/${stem}${ext}`),
            "generated",
          );
    await writeFile(
      path.join(f.task, "packages/protocol/codegen/generated/ws-outbound.compile.ts"),
      "// AUTO-GENERATED by generate-validation-aot.mjs — DO NOT EDIT\n",
    );
    await writeFile(
      path.join(f.task, "packages/protocol/src/generated/validation/ws-outbound.aot.ts"),
      "// @ts-nocheck\n// AUTO-GENERATED by zod-aot — DO NOT EDIT\n// Source: ws-outbound-schema-metadata.js\n",
    );
    if (
      process.env.PASEO_TEST_BUILT_TASK_OUTPUTS === "1" &&
      _task === "task-54add129-2973-4d3c-89e4-73cc35878d41"
    ) {
      const files = names.filter((name) => !name.endsWith("/") && name !== ".lab-config.json");
      files.push("packages/protocol/codegen/generated/ws-outbound.compile.ts");
      for (const stem of ["ExpoTwoWayAudioModule", "core", "events", "hooks", "index"])
        for (const ext of [".js", ".js.map", ".d.ts", ".d.ts.map"])
          files.push(`packages/expo-two-way-audio/build/${stem}${ext}`);
      for (const file of files)
        await writeFile(
          path.join(f.task, file),
          await readFile(fileURLToPath(new URL(`../../../../${file}`, import.meta.url))),
        );
    }
    const preview = await f.service.inspect({}, "task");
    expect(preview.blockers).toEqual([]);
    expect(preview.task?.disposableRoots).toEqual([...names].sort());
  },
);

it("detects persistent temp consumers without mistaking sibling paths or unrelated environment values", () => {
  expect(
    hasTaskTempConsumer("/task/owned", "42 node TMPDIR=/task/owned/tmp SECRET=unreported"),
  ).toBe(true);
  expect(hasTaskTempConsumer("/task/owned", "42 node TMP=/task/owned TEMP=/task/other")).toBe(true);
  expect(
    hasTaskTempConsumer("/task/owned", "42 node TMPDIR=/task/owned-other SECRET=/task/owned"),
  ).toBe(false);
});

it.each(["extra", "symlink", "hardlink"])(
  "refuses %s in the known Expo output tree",
  async (kind) => {
    const f = await fixture(),
      dir = path.join(f.task, "packages/expo-two-way-audio/build");
    await writeFile(
      path.join(f.source, ".git/info/exclude"),
      ".lab-config.json\npackages/expo-two-way-audio/build/\n",
    );
    await mkdir(dir, { recursive: true });
    if (kind === "extra") await writeFile(path.join(dir, "notes.txt"), "private");
    else if (kind === "symlink")
      await symlink(path.join(f.task, "task.txt"), path.join(dir, "index.js"));
    else await link(path.join(f.task, "task.txt"), path.join(dir, "index.js"));
    expect((await f.service.inspect({}, "task")).blockers.length).toBeGreaterThan(0);
    expect(await readFile(path.join(f.task, "task.txt"), "utf8")).toBe("reviewed work\n");
  },
);
it("reports every unknown ignored path and refuses an unrecognized protocol header", async () => {
  const f = await fixture();
  await writeFile(
    path.join(f.source, ".git/info/exclude"),
    ".lab-config.json\nnotes.txt\nprivate.txt\npackages/protocol/src/generated/validation/ws-outbound.aot.ts\n",
  );
  for (const file of [
    "notes.txt",
    "private.txt",
    "packages/protocol/src/generated/validation/ws-outbound.aot.ts",
  ]) {
    await mkdir(path.dirname(path.join(f.task, file)), { recursive: true });
    await writeFile(path.join(f.task, file), "private data");
  }
  const result = await f.service.inspect({}, "task");
  expect(result.blockers).toHaveLength(3);
  expect(result.blockers.join(" ")).toContain("Generated protocol header changed");
});

it.skipIf(process.platform !== "darwin")(
  "finds a real process whose only task reference is inherited temp",
  async () => {
    const root = "/private/tmp/task temp consumer fixture";
    const child = spawn(
      process.execPath,
      ["-e", 'process.stdout.write("ready");setTimeout(()=>{},30000)'],
      {
        env: { PATH: "/usr/bin:/bin", TMPDIR: root + "/scratch" },
        stdio: ["ignore", "pipe", "ignore"],
      },
    );
    try {
      await new Promise<void>((resolve, reject) => {
        child.stdout!.once("data", () => resolve());
        child.once("error", reject);
      });
      const output = execFileSync("/bin/ps", ["eww", "-p", String(child.pid), "-o", "command="], {
        encoding: "utf8",
      });
      expect(hasTaskTempConsumer(root, output)).toBe(true);
    } finally {
      child.kill("SIGTERM");
    }
  },
);

it.each(["notes", "subdirectory", "symlink", "hardlink", "not-png"])(
  "refuses unknown or unsafe Vitest attachment %s",
  async (kind) => {
    const f = await fixture(),
      dir = path.join(f.task, "packages/app/.vitest-attachments");
    await writeFile(
      path.join(f.source, ".git/info/exclude"),
      ".lab-config.json\npackages/app/.vitest-attachments/\n",
    );
    await mkdir(dir, { recursive: true });
    const image = path.join(dir, "a".repeat(40) + ".png");
    if (kind === "notes") await writeFile(path.join(dir, "notes.txt"), "private notes");
    else if (kind === "subdirectory") {
      await mkdir(path.join(dir, "private"));
      await writeFile(path.join(dir, "private/notes"), "private notes");
    } else if (kind === "symlink") await symlink(path.join(f.task, "task.txt"), image);
    else if (kind === "hardlink") await link(path.join(f.task, "task.txt"), image);
    else await writeFile(image, "private data with a generated-looking name");
    expect((await f.service.inspect({}, "task")).blockers.length).toBeGreaterThan(0);
    expect(await readFile(path.join(f.task, "task.txt"), "utf8")).toBe("reviewed work\n");
  },
);

it("persists a missing declaration review, notifies once across restart, and never retires it", async () => {
  const f = await fixture();
  const notifyReview = vi.fn(async () => {});
  await new WorkspaceTaskFinalizer({ ...f.deps, notifyReview }).reconcileCompletions();
  const saved = (await f.registry.get("task"))!.taskCompletionReview!;
  expect(saved).toMatchObject({
    state: "review-needed",
    notification: "delivered",
    headSha: f.head,
    lead: f.lead,
  });
  expect((await f.registry.get("task"))!.taskCompletion).toBeUndefined();
  const registry = new FileBackedWorkspaceRegistry(f.registryPath, f.logger);
  await new WorkspaceTaskFinalizer({ ...f.deps, registry, notifyReview }).reconcileCompletions();
  expect(notifyReview).toHaveBeenCalledTimes(1);
  expect(f.state.archives).toBe(0);
  expect(f.state.closes).toBe(0);
});

it("waits for applied evidence and active task delivery to settle before requesting review", async () => {
  const f = await fixture();
  const notifyReview = vi.fn(async () => {});
  f.state.applied = f.base;
  await new WorkspaceTaskFinalizer({ ...f.deps, notifyReview }).reconcileCompletions();
  expect((await f.registry.get("task"))!.taskCompletionReview).toBeUndefined();
  f.state.applied = f.head;
  f.state.busy = true;
  await new WorkspaceTaskFinalizer({ ...f.deps, notifyReview }).reconcileCompletions();
  expect(notifyReview).not.toHaveBeenCalled();
  expect((await f.registry.get("task"))!.taskCompletionReview).toMatchObject({
    state: "review-needed",
    notification: "pending",
    blocker: "Task has running work or pending delivery",
  });
  f.state.busy = false;
  f.state.pendingDelivery = true;
  await new WorkspaceTaskFinalizer({ ...f.deps, notifyReview }).reconcileCompletions();
  expect(notifyReview).not.toHaveBeenCalled();
  f.state.pendingDelivery = false;
  await new WorkspaceTaskFinalizer({ ...f.deps, notifyReview }).reconcileCompletions();
  expect(notifyReview).toHaveBeenCalledTimes(1);
});

it("does not notify unknown owners, retired tasks, or explicitly declared tasks", async () => {
  const f = await fixture();
  const notifyReview = vi.fn(async () => {});
  await f.registry.update("task", (r) => ({ ...r, creatorAgent: undefined }));
  await new WorkspaceTaskFinalizer({ ...f.deps, notifyReview }).reconcileCompletions();
  expect(notifyReview).not.toHaveBeenCalled();
  await f.registry.update("task", (r) => ({
    ...r,
    creatorAgent: { serverId: "host", agentId: "lead" },
  }));
  await f.service.declareComplete("task", f.head);
  await new WorkspaceTaskFinalizer({ ...f.deps, notifyReview }).reconcileCompletions();
  expect((await f.registry.get("task"))!.taskFinalization!.phase).toBe("retired");
  await new WorkspaceTaskFinalizer({ ...f.deps, notifyReview }).reconcileCompletions();
  expect(notifyReview).not.toHaveBeenCalled();
});

it("retains uncertain delivery and suppression across restart without another model turn", async () => {
  const f = await fixture();
  const notifyReview = vi.fn(async () => {
    throw new Error("agent_request_outcome_unknown");
  });
  await new WorkspaceTaskFinalizer({ ...f.deps, notifyReview }).reconcileCompletions();
  expect((await f.registry.get("task"))!.taskCompletionReview).toMatchObject({
    notification: "unknown",
    notificationError: "agent_request_outcome_unknown",
  });
  await new WorkspaceTaskFinalizer({ ...f.deps, notifyReview }).reconcileCompletions();
  expect(notifyReview).toHaveBeenCalledTimes(1);
  await f.registry.update("task", (r) => ({
    ...r,
    taskCompletionReview: {
      ...r.taskCompletionReview!,
      state: "suppressed",
      notification: "pending",
    },
  }));
  await new WorkspaceTaskFinalizer({ ...f.deps, notifyReview }).reconcileCompletions();
  expect(notifyReview).toHaveBeenCalledTimes(1);
  expect(f.state.archives).toBe(0);
});

it("resumes a pending review notification after restart without granting completion", async () => {
  const f = await fixture();
  await f.service.reconcileCompletions();
  expect((await f.registry.get("task"))!.taskCompletionReview!.notification).toBe("pending");
  const notifyReview = vi.fn(async () => {});
  await new WorkspaceTaskFinalizer({ ...f.deps, notifyReview }).reconcileCompletions();
  expect(notifyReview).toHaveBeenCalledTimes(1);
  expect((await f.registry.get("task"))!.taskCompletion).toBeUndefined();
  expect(f.state.archives).toBe(0);
});

it("rechecks a changed applied revision and settled task event on the same service", async () => {
  const f = await fixture();
  const notifyReview = vi.fn(async () => {});
  const service = new WorkspaceTaskFinalizer({ ...f.deps, notifyReview });
  f.state.applied = f.base;
  await service.reconcileCompletions();
  f.state.applied = f.head;
  f.state.busy = true;
  await service.reconcileCompletions();
  expect((await f.registry.get("task"))!.taskCompletionReview!.notification).toBe("pending");
  f.state.busy = false;
  await service.reconcileCompletions(Date.now(), new Set(["task"]));
  await service.reconcileCompletions(Date.now(), new Set(["task"]));
  expect(notifyReview).toHaveBeenCalledTimes(1);
});

it("a fresh capture permits review after continuing work suppressed the previous capture", async () => {
  const f = await fixture();
  const notifyReview = vi.fn(async () => {});
  const service = new WorkspaceTaskFinalizer({ ...f.deps, notifyReview });
  await service.reconcileCompletions();
  await f.registry.update("task", (r) => ({
    ...r,
    taskCompletionReview: { ...r.taskCompletionReview!, state: "suppressed" },
  }));
  await service.reconcileCompletions(Date.now(), new Set(["task"]));
  expect(notifyReview).toHaveBeenCalledTimes(1);
  await f.registry.update("task", (r) => ({
    ...r,
    developmentEvidence: { ...r.developmentEvidence!, id: "fresh-capture" },
  }));
  await service.reconcileCompletions(Date.now(), new Set(["task"]));
  expect(notifyReview).toHaveBeenCalledTimes(2);
});

it("deduplicates a delivered reminder if restart precedes its workspace acknowledgement", async () => {
  const f = await fixture();
  const directory = path.join(f.root, "receipts");
  let receipts = new MessageReceipts(directory);
  const send = vi.fn(async () => {});
  const notifyReview = async (
    review: import("@getpaseo/protocol/messages").WorkspaceTaskCompletionReview,
  ) => {
    await receipts.send({
      agentId: review.lead.anchorAgentId,
      messageId: review.id,
      request: { headSha: review.headSha },
      send,
    });
  };
  await new WorkspaceTaskFinalizer({ ...f.deps, notifyReview }).reconcileCompletions();
  await f.registry.update("task", (r) => ({
    ...r,
    taskCompletionReview: { ...r.taskCompletionReview!, notification: "pending" },
  }));
  receipts = new MessageReceipts(directory);
  const registry = new FileBackedWorkspaceRegistry(f.registryPath, f.logger);
  await new WorkspaceTaskFinalizer({ ...f.deps, registry, notifyReview }).reconcileCompletions();
  expect(send).toHaveBeenCalledTimes(1);
  expect((await registry.get("task"))!.taskCompletionReview!.notification).toBe("delivered");
});

it.each(["capture", "completion", "owner", "suppression"])(
  "checks %s again before queued review dispatch",
  async (change) => {
    const f = await fixture();
    const dispatch = vi.fn(async () => "steered" as const);
    const scheduled = new Set<() => void>();
    const checked = vi.fn();
    const messages = createAgentMessageDelivery({
      store: createMemoryAgentMessageQueueStore(),
      schedule: (_ms, notify) => {
        scheduled.add(notify);
        return () => {
          scheduled.delete(notify);
        };
      },
      dispatch,
      onError: () => {},
    });
    let queued!: () => void;
    const admitted = new Promise<void>((resolve) => {
      queued = resolve;
    });
    const receipts = new MessageReceipts(path.join(f.root, "receipts"));
    const service = new WorkspaceTaskFinalizer({
      ...f.deps,
      notifyReview: async (review, workspaceId, current) => {
        await receipts.send({
          agentId: review.lead.anchorAgentId,
          messageId: review.id,
          request: { workspaceId },
          send: async () => {
            const receipt = await messages.enqueue({
              recipientId: "continuation",
              messageId: review.id,
              source: { kind: "agent-message", agentId: "maintenance" },
              text: review.reason,
              validateBeforeDispatch: async () => {
                checked();
                if (!(await current())) throw new Error("Review changed before dispatch");
              },
            });
            queued();
            await receipt.dispatched;
          },
        });
      },
    });
    const running = service.reconcileCompletions();
    await admitted;
    const mutations = {
      capture: () =>
        f.registry.update("task", (r) => ({
          ...r,
          developmentEvidence: { ...r.developmentEvidence!, id: "new" },
        })),
      completion: () => f.service.declareComplete("task", f.head),
      owner: async () => {
        f.state.segmentIds = ["lead"];
      },
      suppression: () =>
        f.registry.update("task", (r) => ({
          ...r,
          taskCompletionReview: { ...r.taskCompletionReview!, state: "suppressed" },
        })),
    };
    await mutations[change]();
    try {
      const pendingNotifications = [...scheduled];
      for (const notify of pendingNotifications) notify();
      await running;
      expect(checked).toHaveBeenCalledOnce();
      expect(dispatch).not.toHaveBeenCalled();
    } finally {
      await messages.close();
    }
    expect(f.state.archives).toBe(0);
  },
);

it("bounds an unacknowledged notification and leaves no retrying background turn", async () => {
  const f = await fixture();
  let started!: () => void;
  const admitted = new Promise<void>((resolve) => {
    started = resolve;
  });
  const notifyReview = vi.fn(async () => {
    started();
    await new Promise<void>(() => {});
  });
  vi.useFakeTimers();
  try {
    const service = new WorkspaceTaskFinalizer({ ...f.deps, notifyReview });
    const running = service.reconcileCompletions();
    await admitted;
    await vi.advanceTimersByTimeAsync(5_000);
    await running;
    expect((await f.registry.get("task"))!.taskCompletionReview).toMatchObject({
      notification: "unknown",
      notificationError: "Completion review delivery outcome unknown after 5 seconds",
    });
    await service.reconcileCompletions(Date.now(), new Set(["task"]));
    expect(notifyReview).toHaveBeenCalledTimes(1);
    expect(vi.getTimerCount()).toBe(0);
  } finally {
    vi.useRealTimers();
  }
});

it("recovers durable reminder suppression even if shutdown preceded its registry acknowledgement", async () => {
  const f = await fixture();
  await f.service.reconcileCompletions();
  const review = (await f.registry.get("task"))!.taskCompletionReview!;
  const cancellations = await prepareTaskCompletionCancellations(
    path.join(f.root, "task-completion-cancellations"),
  );
  cancellations.cancel(review.id);
  const registry = new FileBackedWorkspaceRegistry(f.registryPath, f.logger);
  const gate = new WorkspaceTaskFinalizationGate();
  await recoverTaskCompletion((await registry.get("task"))!, registry, gate, cancellations);
  const notifyReview = vi.fn(async () => {});
  await new WorkspaceTaskFinalizer({
    ...f.deps,
    registry,
    gate,
    notifyReview,
  }).reconcileCompletions();
  expect((await registry.get("task"))!.taskCompletionReview!.state).toBe("suppressed");
  expect(notifyReview).not.toHaveBeenCalled();
  expect(f.state.archives).toBe(0);
});

async function preparedReceiptFixture(
  registered = false,
  failPublication = false,
  projectScoped = false,
) {
  const f = await fixture(!registered);
  await writeFile(
    path.join(f.source, ".git/info/exclude"),
    ".lab-config.json\nnode_modules/\n.lab/\n",
  );
  const control = path.join(f.root, "control"),
    releases = path.join(f.root, "releases");
  await mkdir(control, { mode: 0o700 });
  const helper = fileURLToPath(
    new URL("../../../../scripts/prepare-managed-worktree.mjs", import.meta.url),
  );
  const context = {
    sourceRoot: f.source,
    releases,
    maintenanceRegistry: path.join(control, "managed-worktrees"),
    protectedRoots: [control, releases],
  };
  const env = {
    ...process.env,
    PASEO_WORKTREE_SETUP_HELPER: helper,
    PASEO_MANAGED_DEPENDENCY_REGISTRY: context.maintenanceRegistry,
    PASEO_WORKTREE_PATH: f.task,
  };
  // Real producer and native CoW copy in a temporary fixture, no installer or live registry.
  const output = execFileSync(
    process.execPath,
    [
      "--input-type=module",
      "-e",
      `
    import fs from 'node:fs/promises';
    import path from 'node:path';
    import {scanRelease,atomicJson,manifestDigest} from ${JSON.stringify(fileURLToPath(new URL("../../../../scripts/dev-update-store.mjs", import.meta.url)))};
    import {prepareManagedWorktree} from ${JSON.stringify(helper)};
    const context = ${JSON.stringify(context)};
    const donorRoot = path.join(context.releases,'donor');
    await fs.mkdir(donorRoot,{recursive:true});
    const files = ${JSON.stringify(f.run(f.task, "ls-files", "-z").split("\0").filter(Boolean))};
    for(const name of files) { await fs.mkdir(path.dirname(path.join(donorRoot,name)),{recursive:true});await fs.copyFile(path.join(${JSON.stringify(f.task)},name),path.join(donorRoot,name)); }
    await fs.mkdir(path.join(donorRoot,'node_modules'));
    await fs.writeFile(path.join(donorRoot,'node_modules/payload'),'dependency');
    const manifest = {schemaVersion:1,id:'donor',sourceRevision:${JSON.stringify(f.head)},stateCompatibility:'preserve',entries:await scanRelease(donorRoot)};
    await atomicJson(path.join(donorRoot,'release.json'),manifest);
    context.donor={id:'donor',digest:manifestDigest(manifest)};
    await atomicJson(path.join(${JSON.stringify(control)},'config.json'),{releases:context.releases});
    if (${registered}) process.stdout.write(JSON.stringify(context));
    else await prepareManagedWorktree({...process.env,PASEO_WORKTREE_DEPENDENCY_CONTEXT:JSON.stringify(context)});
  `,
    ],
    { env, timeout: 30000, stdio: "pipe" },
  );
  const preparationOptions = {
    registry: f.registry,
    serverId: "host",
    workspaceId: "task",
    home: control,
    signal: new AbortController().signal,
    recipe: registered ? JSON.parse(output.toString()) : undefined,
    protectedRoots: [control, releases],
    entry: fileURLToPath(
      new URL("../../../../scripts/project-dependency-preparation.mjs", import.meta.url),
    ),
    ...(projectScoped
      ? { projectId: "project", recipeFingerprint: "c".repeat(64), sourceWorkspaceId: "source" }
      : {}),
  };
  if (registered) {
    if (failPublication) {
      const update = f.registry.update.bind(f.registry);
      const failure = vi.spyOn(f.registry, "update").mockImplementation(async (id, updater) =>
        update(id, (record) => {
          const next = updater(record);
          if (next.managedDependencyPreparation?.state === "prepared")
            throw Error("Simulated registry publication failure");
          return next;
        }),
      );
      await expect(prepareRegisteredTaskDependencies(preparationOptions)).rejects.toThrow(
        "publication failure",
      );
      failure.mockRestore();
    } else await prepareRegisteredTaskDependencies(preparationOptions);
  }
  const deps = {
    ...f.deps,
    validateManagedDependencyReceipt: (root: string) =>
      registered
        ? taskDependencyReceiptFingerprint(f.registry, "host", root)
        : inspectManagedReceiptWithHelper(root, env),
  };
  return {
    ...f,
    env,
    deps,
    service: new WorkspaceTaskFinalizer(deps),
    preparationOptions,
    receipt: path.join(f.task, ".managed-dependencies.json"),
  };
}

it("valid real preparation receipt survives finalizer restart and retires in the existing whole-task archive", async () => {
  const f = await preparedReceiptFixture(),
    principal = {};
  const preview = await f.service.inspect(principal, "task");
  expect(preview.blockers).toEqual([]);
  expect(preview.task?.disposableRoots).toContain(".managed-dependencies.json");
  expect(preview.task?.managedDependencyReceiptDigest).toMatch(/^[a-f0-9]{64}$/);
  const restarted = new WorkspaceTaskFinalizer(f.deps);
  const next = await restarted.inspect(principal, "task");
  expect(next.task?.managedDependencyReceiptDigest).toBe(
    preview.task?.managedDependencyReceiptDigest,
  );
  expect((await restarted.apply(principal, next.previewToken!, () => true)).phase).toBe("retired");
  expect(f.state.archives).toBe(1);
  await expect(access(f.task)).rejects.toThrow();
  expect(await readFile(path.join(f.source, "source.txt"), "utf8")).toBe("retained source\n");
});

it("receipt introduction after a legacy preview and receipt replacement after a new preview both invalidate deletion", async () => {
  const legacy = await fixture(),
    principal = {};
  const original = await legacy.service.inspect(principal, "task");
  expect(original.task?.managedDependencyReceiptDigest).toBeUndefined();
  await writeFile(path.join(legacy.task, ".managed-dependencies.json"), "{}", { mode: 0o600 });
  await expect(legacy.service.apply(principal, original.previewToken!, () => true)).rejects.toThrow(
    "validator is unavailable",
  );
  expect(legacy.state.archives).toBe(0);
  const f = await preparedReceiptFixture();
  const preview = await f.service.inspect(principal, "task");
  const bytes = await readFile(f.receipt);
  await rm(f.receipt);
  await writeFile(f.receipt, bytes, { mode: 0o600 });
  await expect(f.service.apply(principal, preview.previewToken!, () => true)).rejects.toThrow(
    "scope changed",
  );
  expect(f.state.archives).toBe(0);
});

it.each(["permissions", "symlink", "hardlink", "root", "donor", "entries"] as const)(
  "rejects unsafe managed receipt %s before whole-task archive",
  async (kind) => {
    const f = await preparedReceiptFixture();
    const bytes = await readFile(f.receipt, "utf8");
    if (kind === "permissions") await chmod(f.receipt, 0o644);
    else if (kind === "symlink" || kind === "hardlink") {
      const outside = path.join(f.root, "outside.json");
      await writeFile(outside, bytes, { mode: 0o600 });
      await rm(f.receipt);
      if (kind === "symlink") await symlink(outside, f.receipt);
      else await link(outside, f.receipt);
    } else {
      const receipt = JSON.parse(bytes);
      if (kind === "root") receipt.root = f.source;
      if (kind === "donor") receipt.donor.digest = "0".repeat(64);
      if (kind === "entries") receipt.entries = {};
      await writeFile(f.receipt, JSON.stringify(receipt), { mode: 0o600 });
    }
    const preview = await f.service.inspect({}, "task");
    expect(preview.previewToken).toBeUndefined();
    expect(preview.blockers.length).toBeGreaterThan(0);
    expect(f.state.archives).toBe(0);
    expect(await readFile(path.join(f.task, "node_modules/payload"), "utf8")).toBe("dependency");
  },
);

it("a tracked receipt cannot masquerade as absent legacy bookkeeping", async () => {
  const f = await fixture();
  await writeFile(path.join(f.task, ".managed-dependencies.json"), "{}", { mode: 0o600 });
  f.run(f.task, "add", ".managed-dependencies.json");
  // The ordinary staged/unpublished check must keep this source modification visible.
  const preview = await f.service.inspect({}, "task");
  expect(preview.previewToken).toBeUndefined();
  expect(preview.blockers.length).toBeGreaterThan(0);
  expect(f.state.archives).toBe(0);
});

it("retires a registered task that needed no dependency preparation and has no legacy lab manifest", async () => {
  const f = await fixture(false);
  expect((await f.registry.get("task"))!.managedDependencyPreparation).toBeUndefined();
  await expect(access(path.join(f.task, ".lab-config.json"))).rejects.toThrow();
  const principal = {};
  const preview = await f.service.inspect(principal, "task");
  expect(preview.blockers).toEqual([]);
  await f.service.apply(principal, preview.previewToken!, () => true);
  expect(await f.service.status("task")).toMatchObject({ phase: "retired" });
  expect(f.state.archives).toBe(1);
  await expect(access(f.task)).rejects.toThrow();
  expect(await readFile(path.join(f.source, "source.txt"), "utf8")).toBe("retained source\n");
});

it("still retains a registered manifestless task with running work or unpublished data", async () => {
  const f = await fixture(false);
  f.state.busy = true;
  expect((await f.service.inspect({}, "task")).blockers.join(" ")).toContain("running work");
  f.state.busy = false;
  await writeFile(path.join(f.task, "unpublished.txt"), "keep this");
  expect((await f.service.inspect({}, "task")).blockers.join(" ")).toContain("unpublished files");
  expect(f.state.archives).toBe(0);
  expect(await readFile(path.join(f.task, "unpublished.txt"), "utf8")).toBe("keep this");
});

it("does not invent creator proof for a legacy task without a manifest", async () => {
  const f = await fixture(false);
  await f.registry.update("task", (r) => ({
    ...r,
    creatorAgent: undefined,
    leadAssociation: f.lead,
  }));
  expect((await f.service.inspect({}, "task")).blockers.join(" ")).toContain(
    "no registered creator proof",
  );
  expect(f.state.archives).toBe(0);
});

it("server registered project prep archives through the normal finalizer without a legacy helper or host labRoot", async () => {
  const f = await preparedReceiptFixture(true);
  const proof = (await f.registry.get("task"))!.managedDependencyPreparation!;
  expect(proof.state).toBe("prepared");
  await expect(access(path.join(f.task, ".lab-config.json"))).rejects.toThrow();
  expect(await readFile(path.join(f.task, "node_modules/payload"), "utf8")).toBe("dependency");
  const principal = {};
  const preview = await f.service.inspect(principal, "task");
  expect(preview.blockers).toEqual([]);
  const restarted = new WorkspaceTaskFinalizer(f.deps);
  const again = await restarted.inspect(principal, "task");
  expect(again.task?.managedDependencyReceiptDigest).toBe(
    preview.task?.managedDependencyReceiptDigest,
  );
  await restarted.apply(principal, again.previewToken!, () => true);
  expect(f.state.archives).toBe(1);
  await expect(access(f.task)).rejects.toThrow();
  expect(await readFile(path.join(f.source, "source.txt"), "utf8")).toBe("retained source\n");
});

it("publishes and finalizes a native v1 receipt larger than the legacy generated-file limit", async () => {
  const f = await preparedReceiptFixture(true, true);
  const issued = (await f.registry.get("task"))!.managedDependencyPreparation!;
  expect(issued).toMatchObject({ state: "issued", writerState: "closed" });
  // Keep the real worker's verified v1 content and exercise the byte handling
  // with harmless JSON whitespace, without creating a large dependency tree.
  const bytes = await readFile(f.receipt, "utf8");
  const largeReceipt = bytes.trimEnd() + " ".repeat(17 * 1024 ** 2) + "\n";
  await writeFile(f.receipt, largeReceipt);
  await finishTaskDependencyPreparation(f.registry, "host", "task", issued);
  const proof = await taskDependencyReceiptFingerprint(f.registry, "host", f.task);
  const principal = {};
  const preview = await f.service.inspect(principal, "task");
  expect(preview.blockers).toEqual([]);
  expect(preview.task?.managedDependencyReceiptDigest).toBe(proof);
  expect((await f.service.apply(principal, preview.previewToken!, () => true)).phase).toBe(
    "retired",
  );
});

it("keeps the legacy managed receipt size limit without archiving an oversized receipt", async () => {
  const f = await preparedReceiptFixture();
  const bytes = await readFile(f.receipt, "utf8");
  await writeFile(f.receipt, bytes.trimEnd() + " ".repeat(17 * 1024 ** 2) + "\n");
  const preview = await f.service.inspect({}, "task");
  expect(preview.previewToken).toBeUndefined();
  expect(preview.blockers.join("\n")).toMatch(/Unsafe generated task output/);
  expect(f.state.archives).toBe(0);
});

it("native receipt without a lab manifest survives accepted completion and restart", async () => {
  const f = await preparedReceiptFixture(true);
  await expect(access(path.join(f.task, ".lab-config.json"))).rejects.toThrow();
  f.state.applied = f.base;
  const completion = await f.service.declareComplete("task", f.head);
  await f.service.reconcileCompletions();
  expect((await f.registry.get("task"))?.taskCompletion?.state).toBe("blocked");
  expect(f.state.archives).toBe(0);
  f.state.applied = f.head;
  const restarted = new WorkspaceTaskFinalizer(f.deps);
  await restarted.reconcileCompletions(Date.now() + 600_000);
  expect((await f.registry.get("task"))?.taskCompletion).toMatchObject({
    state: "retired",
    task: { id: completion.task.id },
  });
  expect(f.state.archives).toBe(1);
  await expect(access(f.task)).rejects.toThrow();
});

it.each(["issued", "writer", "missing-writer", "root", "source", "branch", "receipt"])(
  "native preparation %s cannot authorize cleanup without its exact closed prepared receipt",
  async (change) => {
    const f = await preparedReceiptFixture(true);
    await f.registry.update("task", (record) => {
      const preparation = { ...record.managedDependencyPreparation! };
      if (change === "issued") preparation.state = "issued";
      if (change === "writer") preparation.writerState = "unknown";
      if (change === "missing-writer") delete preparation.writerState;
      if (change === "root") preparation.rootIno += 1;
      if (change === "source") preparation.sourceWorkspaceId = "room";
      if (change === "branch") preparation.branch = "another-task";
      if (change === "receipt") delete preparation.receipt;
      return { ...record, managedDependencyPreparation: preparation };
    });
    const preview = await f.service.inspect({}, "task");
    expect(preview.previewToken).toBeUndefined();
    expect(preview.blockers.length).toBeGreaterThan(0);
    expect(f.state.archives).toBe(0);
    await access(f.task);
  },
);

it("task purpose without creator proof cannot substitute for legacy lab authority", async () => {
  const f = await fixture(false);
  await f.registry.update("task", (r) => ({
    ...r,
    creatorAgent: undefined,
    leadAssociation: f.lead,
  }));
  const preview = await f.service.inspect({}, "task");
  expect(preview.previewToken).toBeUndefined();
  expect(preview.blockers.length).toBeGreaterThan(0);
  expect(f.state.archives).toBe(0);
});

it("registered preparation retry preserves generation and rejects receipt replacement without a legacy helper", async () => {
  const f = await preparedReceiptFixture(true);
  const before = (await f.registry.get("task"))!.managedDependencyPreparation!;
  const { issueTaskDependencyPreparation } = await import("./workspace-managed-dependencies.js");
  expect(await issueTaskDependencyPreparation(f.registry, "host", "task")).toEqual(before);
  const proof = await taskDependencyReceiptFingerprint(f.registry, "host", f.task);
  const bytes = await readFile(f.receipt);
  await rm(f.receipt);
  await writeFile(f.receipt, bytes, { mode: 0o600 });
  await expect(taskDependencyReceiptFingerprint(f.registry, "host", f.task)).rejects.toThrow(
    "server preparation record",
  );
  expect(proof).toMatch(/^[a-f0-9]{64}$/);
  expect((await f.service.inspect({}, "task")).blockers.length).toBeGreaterThan(0);
  expect(f.state.archives).toBe(0);
});

it("setup admission excludes whole-task removal and cannot start during committed finalization", async () => {
  const f = await fixture();
  const setup = new WorkspaceSetupRuntime();
  setup.beforeStart = (id) => f.gate.workspaceActivity(id);
  let release!: () => void;
  const pending = new Promise<void>((resolve) => {
    release = resolve;
  });
  setup.start("task", async () => pending);
  const service = new WorkspaceTaskFinalizer({
    ...f.deps,
    assertIdle: async (record, ids) => {
      if (setup.isRunning(record.workspaceId)) throw Error("Task setup is still running");
      await f.deps.assertIdle(record, ids);
    },
  });
  expect((await service.inspect({}, "task")).blockers.join(" ")).toContain(
    "setup is still running",
  );
  release();
  await setup.stop("task");
  const admission = f.gate.enter("task");
  admission.commit();
  expect(() => setup.start("task", async () => {})).toThrow("finalization interrupted");
  expect(setup.isRunning("task")).toBe(false);
  admission.close();
  expect(f.state.archives).toBe(0);
});

it("successful project clone with failed server publication retries its exact issued transaction without adopting other trees", async () => {
  const f = await preparedReceiptFixture(true, true);
  const issued = (await f.registry.get("task"))!.managedDependencyPreparation!;
  expect(issued.state).toBe("issued");
  expect((await f.service.inspect({}, "task")).blockers.length).toBeGreaterThan(0);
  await prepareRegisteredTaskDependencies(f.preparationOptions);
  const prepared = (await f.registry.get("task"))!.managedDependencyPreparation!;
  expect(prepared.preparationId).toBe(issued.preparationId);
  expect(prepared.generation).toBe(issued.generation);
  expect(prepared.state).toBe("prepared");
  expect((await f.service.inspect({}, "task")).blockers).toEqual([]);
  await f.registry.update("task", (record) => ({
    ...record,
    managedDependencyPreparation: { ...prepared, sourceRoot: f.root },
  }));
  await expect(taskDependencyReceiptFingerprint(f.registry, "host", f.task)).rejects.toThrow(
    "identity changed",
  );
  expect(f.state.archives).toBe(0);
});

it.each(["extra", "symlink", "hardlink"])(
  "project retry preserves unexpected %s data and remains issued",
  async (kind) => {
    const f = await preparedReceiptFixture(true, true);
    const file = path.join(f.task, "node_modules/original.png");
    if (kind === "extra") await writeFile(file, "user original");
    if (kind === "symlink") await symlink(path.join(f.source, "source.txt"), file);
    if (kind === "hardlink") await link(path.join(f.source, "source.txt"), file);
    await expect(prepareRegisteredTaskDependencies(f.preparationOptions)).rejects.toMatchObject({
      code: "prior_tree",
      message: expect.stringMatching(/Existing dependency check failed/),
    });
    expect((await f.registry.get("task"))!.managedDependencyPreparation!.state).toBe("issued");
    expect(await readFile(file, "utf8")).toContain(
      kind === "extra" ? "user original" : "retained source",
    );
    expect(f.state.archives).toBe(0);
  },
);

it("project retry rejects a replaced root without touching its contents", async () => {
  const f = await preparedReceiptFixture(true, true);
  await rename(f.task, f.task + "-original");
  await mkdir(f.task);
  await writeFile(path.join(f.task, "original.png"), "unowned replacement");
  await expect(prepareRegisteredTaskDependencies(f.preparationOptions)).rejects.toThrow();
  expect(await readFile(path.join(f.task, "original.png"), "utf8")).toBe("unowned replacement");
  expect((await f.registry.get("task"))!.managedDependencyPreparation!.state).toBe("issued");
  expect(f.state.archives).toBe(0);
});

it("unconfirmed dependency writer remains a durable cleanup blocker after restart without a receipt", async () => {
  const f = await fixture();
  const { issueTaskDependencyPreparation } = await import("./workspace-managed-dependencies.js");
  const prep = await issueTaskDependencyPreparation(f.registry, "host", "task");
  await f.registry.update("task", (record) => ({
    ...record,
    managedDependencyPreparation: { ...prep, writerState: "unknown" },
  }));
  const registry = new FileBackedWorkspaceRegistry(f.registryPath, f.logger);
  const restarted = new WorkspaceTaskFinalizer({ ...f.deps, registry });
  expect((await restarted.inspect({}, "task")).blockers.join(" ")).toContain(
    "writer closure is unconfirmed",
  );
  await expect(issueTaskDependencyPreparation(registry, "host", "task")).rejects.toThrow(
    "closure is unconfirmed",
  );
  expect(f.state.archives).toBe(0);
});

async function configuredRecipeFixture(projectId = "project", sourceName = "source") {
  const f = await fixture(false, projectId, sourceName);
  const releases = path.join(f.root, "recipe-releases");
  await mkdir(releases);
  await f.registry.update("source", (record) => ({ ...record, workspacePurpose: "source" }));
  const projects = new FileBackedProjectRegistry(path.join(f.root, "projects.json"), f.logger);
  await projects.upsert(
    createPersistedProjectRecord({
      projectId,
      rootPath: f.source,
      kind: "git",
      displayName: "source",
      createdAt: "now",
      updatedAt: "now",
    }),
  );
  const configured = {
    serverId: "host",
    projectId,
    sourceWorkspaceId: "source",
    sourceRoot: f.source,
    repository: (await f.registry.get("task"))!.developmentEvidence!.repository,
    releases,
    donor: { id: "reviewed", digest: "a".repeat(64) },
  };
  return {
    ...f,
    options: {
      configured,
      registry: f.registry,
      projects,
      workspaceId: "task",
      serverId: "host",
      protectedRoots: [f.root],
    },
  };
}

it.each(["archived", "removed", "unlinked"])(
  "project dependency preparation survives a %s source registration",
  async (change) => {
    const f = await configuredRecipeFixture();
    if (change === "archived") await f.registry.archive("source", new Date().toISOString());
    if (change === "removed") await f.registry.remove("source");
    if (change === "unlinked")
      await f.registry.update("room", (record) => ({
        ...record,
        developmentSourceIds: [],
        developmentSourceIdentities: {},
      }));
    const result = await resolveProjectDependencyRecipe(f.options);
    expect(result?.projectId).toBe("project");
    const { issueTaskDependencyPreparation } = await import("./workspace-managed-dependencies.js");
    const issued = await issueTaskDependencyPreparation(f.registry, "host", "task", {
      projectId: result!.projectId,
      sourceWorkspaceId: result!.sourceWorkspaceId,
      recipeFingerprint: result!.recipeFingerprint,
    });
    expect(issued.projectId).toBe("project");
    expect(issued.root).toBe(f.task);
    expect(issued.branch).toBe("task-reviewed");
    expect((await f.registry.get("task"))?.managedDependencyPreparation).toEqual(issued);
  },
);

it("selects each registered project's own donor and never revives deleted legacy entries", async () => {
  const first = await configuredRecipeFixture("prj_alpha");
  const second = await configuredRecipeFixture("prj_beta", "source with spaces");
  const a = first.options.configured;
  const b = {
    ...second.options.configured,
    donor: { id: "beta", digest: "b".repeat(64) },
  };
  const both = {
    projectDependencyRecipe: a,
    projectDependencyRecipes: { prj_alpha: a, prj_beta: b },
  };
  for (const [f, recipe] of [
    [first, a],
    [second, b],
  ] as const) {
    const selected = selectProjectDependencyRecipe(both, recipe.projectId, "host");
    expect(
      await resolveProjectDependencyRecipe({
        ...f.options,
        configured: selected,
      }),
    ).toMatchObject({
      projectId: recipe.projectId,
      recipe: { donor: recipe.donor, releases: recipe.releases },
    });
  }
  const fallback = {
    projectDependencyRecipe: a,
    projectDependencyRecipes: { prj_beta: b },
  };
  expect(selectProjectDependencyRecipe(fallback, "prj_alpha", "host")).toEqual(a);
  expect(
    selectProjectDependencyRecipe({ projectDependencyRecipe: a }, "prj_alpha", "host"),
  ).toEqual(a);
  expect(
    selectProjectDependencyRecipe({ projectDependencyRecipe: a }, "prj_other", "host"),
  ).toBeNull();
  expect(selectProjectDependencyRecipe(both, "prj_beta", "wrong-host")).toBeNull();
  expect(
    selectProjectDependencyRecipe(
      { ...both, projectDependencyRecipes: { prj_alpha: null } },
      "prj_alpha",
      "host",
    ),
  ).toBeNull();
  expect(selectProjectDependencyRecipe({}, "prj_alpha", "host")).toBeUndefined();
});

it("an explicitly bound project recipe wins over legacy env and null disables it", async () => {
  const f = await configuredRecipeFixture();
  const options = {
    ...f.options,
    env: { PASEO_WORKTREE_DEPENDENCY_CONTEXT: JSON.stringify({ protectedRoots: [f.source] }) },
  };
  const result = await resolveProjectDependencyRecipe(options);
  expect(result).toMatchObject({
    recipe: { donor: f.options.configured.donor },
    sourceWorkspaceId: "source",
  });
  expect(result?.recipeFingerprint).toMatch(/^[a-f0-9]{64}$/);
  expect(await resolveProjectDependencyRecipe({ ...options, configured: null })).toBeUndefined();
  await expect(
    resolveProjectDependencyRecipe({ ...options, configured: undefined }),
  ).rejects.toThrow();
});

it.each([
  ["serverId", "recipe_host_mismatch"],
  ["projectId", "project_mismatch"],
  ["sourceRoot", "project_path_mismatch"],
  ["repository", "repository_identity_changed"],
] as const)(
  "a foreign project recipe %s never falls back to the legacy donor",
  async (field, code) => {
    const f = await configuredRecipeFixture();
    const configured = { ...f.options.configured, [field]: "foreign" };
    await expect(
      resolveProjectDependencyRecipe({
        ...f.options,
        configured,
        env: {
          PASEO_WORKTREE_DEPENDENCY_CONTEXT: JSON.stringify({
            releases: f.root,
            donor: { id: "legacy", digest: "b".repeat(64) },
            protectedRoots: [f.root],
          }),
        },
      }),
    ).rejects.toMatchObject({ code });
    expect((await f.registry.get("task"))?.managedDependencyPreparation).toBeUndefined();
  },
);

it("recipe changes cannot replace an issued preparation generation", async () => {
  const f = await configuredRecipeFixture();
  const first = await resolveProjectDependencyRecipe(f.options);
  const { issueTaskDependencyPreparation } = await import("./workspace-managed-dependencies.js");
  const issued = await issueTaskDependencyPreparation(f.registry, "host", "task", {
    projectId: first!.projectId,
    recipeFingerprint: first!.recipeFingerprint,
    sourceWorkspaceId: first!.sourceWorkspaceId,
  });
  const changed = await resolveProjectDependencyRecipe({
    ...f.options,
    configured: { ...f.options.configured, donor: { id: "another", digest: "b".repeat(64) } },
  });
  await expect(
    issueTaskDependencyPreparation(f.registry, "host", "task", {
      projectId: changed!.projectId,
      recipeFingerprint: changed!.recipeFingerprint,
      sourceWorkspaceId: changed!.sourceWorkspaceId,
    }),
  ).rejects.toThrow("recipe changed");
  expect((await f.registry.get("task"))?.managedDependencyPreparation).toEqual(issued);
});

it("lets the owner finish only an exact idle issued project preparation", async () => {
  const f = await configuredRecipeFixture();
  const configured = await resolveProjectDependencyRecipe(f.options);
  const { issueTaskDependencyPreparation } = await import("./workspace-managed-dependencies.js");
  const preparation = await issueTaskDependencyPreparation(f.registry, "host", "task", {
    projectId: configured!.projectId,
    recipeFingerprint: configured!.recipeFingerprint,
    sourceWorkspaceId: configured!.sourceWorkspaceId,
  });
  const record = (await f.registry.get("task"))!;
  const allows = (workspace = record, running = false) =>
    canFinishIssuedNativeTaskSetup({ workspace, serverId: "host", running });
  expect(allows()).toBe(true);
  expect(allows({ ...record, creatorAgent: undefined })).toBe(true);
  expect(allows(record, true)).toBe(false);
  expect(allows({ ...record, archivedAt: new Date().toISOString() })).toBe(false);
  expect(
    allows({ ...record, managedDependencyPreparation: { ...preparation, projectId: "wrong" } }),
  ).toBe(false);
  expect(
    allows({ ...record, managedDependencyPreparation: { ...preparation, writerState: "unknown" } }),
  ).toBe(false);
  expect(
    allows({ ...record, managedDependencyPreparation: { ...preparation, root: f.source } }),
  ).toBe(false);
});

it("explicit native setup retry preserves active writer and foreign host guards for legacy tasks", async () => {
  const f = await fixture(false);
  const { issueTaskDependencyPreparation } = await import("./workspace-managed-dependencies.js");
  const preparation = await issueTaskDependencyPreparation(f.registry, "host", "task");
  const record = (await f.registry.get("task"))!;
  const retry = (workspace = record, running = false) =>
    canRetryNativeTaskSetup({ workspace, serverId: "host", running });
  expect(retry()).toBe(true);
  expect(() => retry(record, true)).toThrow("still running");
  expect(() =>
    retry({ ...record, managedDependencyPreparation: { ...preparation, writerState: "unknown" } }),
  ).toThrow("closure is unconfirmed");
  expect(() =>
    retry({ ...record, managedDependencyPreparation: { ...preparation, writerState: undefined } }),
  ).toThrow("closure is unconfirmed");
  expect(() =>
    retry({ ...record, managedDependencyPreparation: { ...preparation, root: f.source } }),
  ).toThrow("identity changed");
  expect(retry({ ...record, creatorAgent: undefined })).toBe(true);
  expect(retry({ ...record, creatorAgent: { serverId: "foreign", agentId: "lead" } })).toBe(false);
  expect(
    canRetryNativeTaskSetup({
      workspace: { ...record, creatorAgent: undefined },
      serverId: undefined,
      running: false,
    }),
  ).toBe(false);
  expect(f.state.archives).toBe(0);
  await access(f.source);
  await access(f.task);
});

it("source registration hints cannot rebind or invalidate an issued project preparation", async () => {
  const f = await configuredRecipeFixture();
  const first = await resolveProjectDependencyRecipe(f.options);
  const { issueTaskDependencyPreparation } = await import("./workspace-managed-dependencies.js");
  const binding = {
    projectId: first!.projectId,
    recipeFingerprint: first!.recipeFingerprint,
    sourceWorkspaceId: first!.sourceWorkspaceId,
  };
  const issued = await issueTaskDependencyPreparation(f.registry, "host", "task", binding);
  await f.registry.archive("source", new Date().toISOString());
  const second = await resolveProjectDependencyRecipe({
    ...f.options,
    configured: { ...f.options.configured, sourceWorkspaceId: "no-longer-registered" },
  });
  expect(second!.recipeFingerprint).toBe(first!.recipeFingerprint);
  const changedHint = { ...f.options.configured, sourceWorkspaceId: "no-longer-registered" };
  expect(projectDependencyRecipeAuthority(changedHint, true)).toBe(
    projectDependencyRecipeAuthority(f.options.configured, true),
  );
  expect(projectDependencyRecipeAuthority(changedHint)).not.toBe(
    projectDependencyRecipeAuthority(f.options.configured),
  );
  expect(sameResolvedProjectDependencyRecipe(first, second)).toBe(true);
  expect(
    sameResolvedProjectDependencyRecipe(first, {
      ...second!,
      recipe: { ...second!.recipe, donor: { id: "different", digest: "d".repeat(64) } },
    }),
  ).toBe(false);
  expect(
    await issueTaskDependencyPreparation(f.registry, "host", "task", {
      projectId: second!.projectId,
      recipeFingerprint: second!.recipeFingerprint,
      sourceWorkspaceId: second!.sourceWorkspaceId,
    }),
  ).toEqual(issued);
  expect((await f.registry.get("task"))?.managedDependencyPreparation).toEqual(issued);
});

it.each(["project", "branch", "creator", "root", "ownership", "purpose", "archived"])(
  "project preparation rejects changed task %s before issuing any generation",
  async (change) => {
    const f = await configuredRecipeFixture();
    await f.registry.update("task", (record) => ({
      ...record,
      ...(change === "project" ? { projectId: "foreign" } : {}),
      ...(change === "branch" ? { branch: "another-branch" } : {}),
      ...(change === "creator" ? { creatorAgent: { serverId: "foreign", agentId: "lead" } } : {}),
      ...(change === "root" ? { worktreeRoot: f.source } : {}),
      ...(change === "ownership" ? { isPaseoOwnedWorktree: false } : {}),
      ...(change === "purpose" ? { workspacePurpose: "source" as const } : {}),
      ...(change === "archived" ? { archivedAt: new Date().toISOString() } : {}),
    }));
    await expect(resolveProjectDependencyRecipe(f.options)).rejects.toThrow();
    expect((await f.registry.get("task"))?.managedDependencyPreparation).toBeUndefined();
    await access(f.source);
    await access(f.task);
  },
);

it("project-scoped real preparation and retry survive source archival without granting cleanup", async () => {
  const f = await preparedReceiptFixture(true, true, true);
  const issued = (await f.registry.get("task"))!.managedDependencyPreparation!;
  expect(issued).toMatchObject({ projectId: "project", state: "issued", writerState: "closed" });
  const source = (await f.registry.get("source"))!;
  await f.registry.archive("source", new Date().toISOString());
  await prepareRegisteredTaskDependencies(f.preparationOptions);
  const prepared = (await f.registry.get("task"))!.managedDependencyPreparation!;
  expect(prepared).toMatchObject({
    projectId: "project",
    state: "prepared",
    preparationId: issued.preparationId,
  });
  expect(await readFile(path.join(f.task, "node_modules/payload"), "utf8")).toBe("dependency");
  await expect(taskDependencyReceiptFingerprint(f.registry, "host", f.task)).resolves.toMatch(
    /^[a-f0-9]{64}$/,
  );
  expect((await f.service.inspect({}, "task")).blockers.length).toBeGreaterThan(0);
  expect(f.state.archives).toBe(0);
  await f.registry.upsert(source);
  const principal = {};
  const preview = await f.service.inspect(principal, "task");
  expect(preview.blockers).toEqual([]);
  expect((await f.service.apply(principal, preview.previewToken!, () => true)).phase).toBe(
    "retired",
  );
  expect(f.state.archives).toBe(1);
});

it("reports canceled versus timed-out setup only after the fixed fixture worker closes", async () => {
  const f = await fixture(false);
  const worker = path.join(f.root, "hold-dependency-worker.mjs");
  await writeFile(worker, "setInterval(() => {}, 1000);");
  const controller = new AbortController();
  const stopped = runProjectPreparation(
    worker,
    "synthetic-context",
    controller.signal,
    () => {},
    10_000,
  );
  const aborted = expect(stopped).rejects.toMatchObject({ code: "setup_canceled" });
  controller.abort();
  await aborted;
  await expect(
    runProjectPreparation(worker, "synthetic-context", new AbortController().signal, () => {}, 50),
  ).rejects.toMatchObject({ code: "setup_timeout" });
});

it("archived project and previously issued legacy source provide distinct safe recovery", async () => {
  const f = await configuredRecipeFixture();
  const { issueTaskDependencyPreparation } = await import("./workspace-managed-dependencies.js");
  const legacy = await issueTaskDependencyPreparation(f.registry, "host", "task");
  await f.registry.archive("source", "now");
  await expect(issueTaskDependencyPreparation(f.registry, "host", "task")).rejects.toMatchObject({
    code: "legacy_source_unavailable",
    message: expect.stringMatching(
      /Restore the exact original source registration.*create a new task/,
    ),
  });
  expect((await f.registry.get("task"))?.managedDependencyPreparation).toEqual(legacy);
  await f.options.projects.archive("project", "now");
  await expect(resolveProjectDependencyRecipe(f.options)).rejects.toMatchObject({
    code: "project_archived",
    message: expect.stringMatching(/Restore the project/),
  });
  await access(f.task);
  expect(f.state.archives).toBe(0);
});

it("project receipt rejects a changed task project and legacy receipts cannot be silently adopted", async () => {
  const f = await preparedReceiptFixture(true, false, true);
  await f.registry.update("task", (record) => ({ ...record, projectId: "foreign" }));
  await expect(taskDependencyReceiptFingerprint(f.registry, "host", f.task)).rejects.toThrow(
    "project changed",
  );
  expect((await f.service.inspect({}, "task")).blockers.length).toBeGreaterThan(0);
  expect(f.state.archives).toBe(0);
  const legacy = await fixture(false);
  const { issueTaskDependencyPreparation } = await import("./workspace-managed-dependencies.js");
  const issued = await issueTaskDependencyPreparation(legacy.registry, "host", "task");
  await expect(
    issueTaskDependencyPreparation(legacy.registry, "host", "task", {
      projectId: "project",
      recipeFingerprint: "c".repeat(64),
      sourceWorkspaceId: "source",
    }),
  ).rejects.toThrow("scope changed");
  expect((await legacy.registry.get("task"))?.managedDependencyPreparation).toEqual(issued);
});

it("native configured recipes preserve available host protections without legacy source equality", async () => {
  const f = await configuredRecipeFixture();
  const control = path.join(f.root, "control");
  await mkdir(control, { mode: 0o700 });
  const home = path.join(f.root, "profile"),
    userData = path.join(f.root, "user-data"),
    policyRoot = path.join(f.root, "runtime");
  for (const root of [home, userData, policyRoot]) await mkdir(root);
  await writeFile(
    path.join(control, "config.json"),
    JSON.stringify({
      home,
      userData,
      releases: f.options.configured.releases,
      selfDevelopmentPolicy: { labRoot: "/unrelated/legacy/lab", protectedRoots: [policyRoot] },
    }),
    { mode: 0o600 },
  );
  const env = {
    PASEO_MANAGED_DEPENDENCY_REGISTRY: path.join(control, "managed-worktrees"),
    PASEO_WORKTREE_DEPENDENCY_CONTEXT: JSON.stringify({ protectedRoots: [f.source] }),
  };
  const result = await resolveProjectDependencyRecipe({ ...f.options, env });
  expect(result?.protectedRoots).toEqual(
    expect.arrayContaining([home, userData, control, policyRoot, f.source, f.root]),
  );
  expect(await runtimeDependencyProtectedRoots({})).toEqual([]);
  expect((await resolveProjectDependencyRecipe({ ...f.options, env: {} }))?.protectedRoots).toEqual(
    [f.root],
  );
  await expect(
    resolveProjectDependencyRecipe({
      ...f.options,
      env: { PASEO_WORKTREE_DEPENDENCY_CONTEXT: JSON.stringify({ protectedRoots: [f.task] }) },
    }),
  ).rejects.toMatchObject({ code: "protected_path_overlap" });
  await chmod(control, 0o777);
  await expect(resolveProjectDependencyRecipe({ ...f.options, env })).rejects.toMatchObject({
    code: "host_protection_unavailable",
  });
});

it("one reviewed acceptance atomically captures missing evidence and survives lost response after retirement", async () => {
  const f = await fixture();
  await f.registry.update("task", (r) => ({ ...r, developmentEvidence: undefined }));
  await writePaseoWorktreeMetadata(f.task, { baseRefName: "main", reviewBaseSha: f.base });
  const accepted = await f.service.declareComplete("task", f.head, { sourceWorkspaceId: "source" });
  expect((await f.registry.get("task"))?.developmentEvidence?.id).toBe(accepted.task.evidenceId);
  expect(
    (
      await f.service.declareComplete("task", f.head, {
        sourceWorkspaceId: "source",
        evidenceId: accepted.task.evidenceId,
      })
    ).task.id,
  ).toBe(accepted.task.id);
  await f.service.reconcileCompletions();
  expect((await f.registry.get("task"))?.taskCompletion?.state).toBe("retired");
  const fresh = new FileBackedWorkspaceRegistry(f.registryPath, f.logger);
  const restarted = new WorkspaceTaskFinalizer({ ...f.deps, registry: fresh });
  expect(
    (await restarted.declareComplete("task", f.head, { sourceWorkspaceId: "source" })).task.id,
  ).toBe(accepted.task.id);
  await expect(
    restarted.declareComplete("task", f.base, { sourceWorkspaceId: "source" }),
  ).rejects.toThrow("scope changed");
  await expect(
    restarted.declareComplete("task", f.head, { sourceWorkspaceId: "other" }),
  ).rejects.toThrow("scope changed");
  await expect(restarted.declareComplete("task", f.head, { evidenceId: "other" })).rejects.toThrow(
    "scope changed",
  );
});

it("accepts an explicit reviewed base for older tasks without changing scope on rejection", async () => {
  const f = await fixture();
  await f.registry.update("task", (r) => ({ ...r, developmentEvidence: undefined }));
  await writePaseoWorktreeMetadata(f.task, { baseRefName: "main" });
  await expect(
    f.service.declareComplete("task", f.head, { reviewedBaseSha: f.base }),
  ).rejects.toThrow("requires sourceWorkspaceId");
  await expect(
    f.service.declareComplete("task", f.head, {
      sourceWorkspaceId: "source",
      reviewedBaseSha: "f".repeat(40),
    }),
  ).rejects.toThrow();
  expect((await f.registry.get("task"))?.developmentEvidence).toBeUndefined();
  expect((await f.registry.get("task"))?.taskCompletion).toBeUndefined();
  const accepted = await f.service.declareComplete("task", f.head, {
    sourceWorkspaceId: "source",
    reviewedBaseSha: f.base,
  });
  expect((await f.registry.get("task"))?.developmentEvidence?.baseSha).toBe(f.base);
  expect(accepted.state).toBe("pending");
  await expect(
    f.service.declareComplete("task", f.head, {
      sourceWorkspaceId: "source",
      reviewedBaseSha: f.head,
    }),
  ).rejects.toThrow("scope changed");
});

it("recovers a diverged creation pin only for an integrated exact tip without an explicit base", async () => {
  const f = await fixture();
  await f.registry.update("task", (r) => ({ ...r, developmentEvidence: undefined }));
  const pin = f.git(
    "commit-tree",
    f.git("rev-parse", f.base + "^{tree}"),
    "-p",
    f.base,
    "-m",
    "upstream",
  );
  await writePaseoWorktreeMetadata(f.task, { baseRefName: "main", reviewBaseSha: pin });
  const accept = (reviewedBaseSha?: string) =>
    f.service.declareComplete("task", f.head, { sourceWorkspaceId: "source", reviewedBaseSha });
  await expect(accept(f.base)).rejects.toThrow("pinned task base");
  f.git("update-ref", "refs/heads/main", f.base);
  await expect(accept()).rejects.toThrow();
  f.git("update-ref", "refs/heads/main", f.head);
  expect((await accept()).state).toBe("pending");
  expect((await f.registry.get("task"))?.developmentEvidence?.baseSha).toBeUndefined();
  await f.service.reconcileCompletions();
  expect((await f.service.status("task"))?.phase).toBe("retired");
});

it("accepts and retires integrated legacy work even when no reviewed base is known", async () => {
  const f = await fixture();
  await f.registry.update("task", (r) => ({ ...r, developmentEvidence: undefined }));
  await writePaseoWorktreeMetadata(f.task, { baseRefName: "main" });
  const outcome = await f.service.declareComplete("task", f.head, { sourceWorkspaceId: "source" });
  expect(outcome.state).toBe("pending");
  expect((await f.registry.get("task"))?.developmentEvidence).toMatchObject({ headSha: f.head });
  expect((await f.registry.get("task"))?.developmentEvidence?.baseSha).toBeUndefined();
  await f.service.reconcileCompletions();
  expect((await f.registry.get("task"))?.taskCompletion?.state).toBe("retired");
});

it("preserves unpublished files when a legacy task without a base is accepted", async () => {
  const f = await fixture();
  await f.registry.update("task", (r) => ({ ...r, developmentEvidence: undefined }));
  const userFile = path.join(f.task, "unpublished-note.txt");
  await writeFile(userFile, "not part of the reviewed tip");
  await f.service.declareComplete("task", f.head, { sourceWorkspaceId: "source" });
  await f.service.reconcileCompletions();
  expect((await f.registry.get("task"))?.taskCompletion?.reason).toMatch(/unpublished/);
  expect(await readFile(userFile, "utf8")).toBe("not part of the reviewed tip");
  expect(f.state.archives).toBe(0);
});

it("acceptance never overwrites mismatched capture or captures an unreviewed tip", async () => {
  const f = await fixture();
  const before = (await f.registry.get("task"))!.developmentEvidence!;
  await expect(
    f.service.declareComplete("task", f.base, { sourceWorkspaceId: "source" }),
  ).rejects.toThrow("exact reviewed tip");
  await expect(
    f.service.declareComplete("task", f.head, {
      sourceWorkspaceId: "source",
      evidenceId: "changed",
    }),
  ).rejects.toThrow("capture changed");
  await f.registry.update("task", (r) => ({
    ...r,
    developmentEvidence: { ...before, headSha: f.base },
  }));
  await expect(
    f.service.declareComplete("task", f.head, { sourceWorkspaceId: "source" }),
  ).rejects.toThrow("cannot overwrite");
  expect((await f.registry.get("task"))?.taskCompletion).toBeUndefined();
  expect((await f.registry.get("task"))?.developmentEvidence?.headSha).toBe(f.base);
});

it("preaccept unknown user data persists a blocked acceptance across restart without adoption", async () => {
  const f = await fixture();
  await writeFile(path.join(f.task, "private-note.txt"), "keep user data");
  const accepted = await f.service.declareComplete("task", f.head, { sourceWorkspaceId: "source" });
  const fresh = new FileBackedWorkspaceRegistry(f.registryPath, f.logger);
  const restarted = new WorkspaceTaskFinalizer({ ...f.deps, registry: fresh });
  await restarted.reconcileCompletions();
  const blocked = (await fresh.get("task"))!.taskCompletion!;
  expect(blocked).toMatchObject({
    state: "blocked",
    inventoryPending: true,
    task: { id: accepted.task.id, disposableRoots: [] },
  });
  expect(blocked.reason).toMatch(/unpublished/);
  expect(
    (await restarted.declareComplete("task", f.head, { sourceWorkspaceId: "source" })).task.id,
  ).toBe(accepted.task.id);
  await restarted.reconcileCompletions(Date.now() + 600000);
  expect(f.state.archives).toBe(0);
  expect(await readFile(path.join(f.task, "private-note.txt"), "utf8")).toBe("keep user data");
});

it("acceptance atomically refuses a source registry change without publishing capture or intent", async () => {
  const f = await fixture();
  await f.registry.update("task", ({ developmentEvidence: _evidence, ...record }) => record);
  await writePaseoWorktreeMetadata(f.task, { baseRefName: "main", reviewBaseSha: f.base });
  const commit = f.registry.commitLeadAssociationMutation.bind(f.registry);
  vi.spyOn(f.registry, "commitLeadAssociationMutation").mockImplementationOnce(
    async (stage, validate) => {
      await f.registry.update("source", (r) => ({ ...r, title: "changed source" }));
      return commit(stage, validate);
    },
  );
  await expect(
    f.service.declareComplete("task", f.head, { sourceWorkspaceId: "source" }),
  ).rejects.toThrow("owning room changed during acceptance");
  expect((await f.registry.get("task"))?.developmentEvidence).toBeUndefined();
  expect((await f.registry.get("task"))?.taskCompletion).toBeUndefined();
  expect(f.state.archives).toBe(0);
});

async function failedIssuedCleanupFixture(manifest = false) {
  const f = await fixture(manifest);
  f.parents.delete("worker");
  await writeFile(
    path.join(f.source, ".git/info/exclude"),
    ".lab-config.json\n.lab/\nnode_modules/\n.managed-dependencies.json\n",
  );
  const preparation = await issueFailedCleanupPreparation(f.registry, "host", "task");
  const fence = path.join(
    f.task,
    ".lab/dependency-writer-fences-v1",
    preparation.preparationId + ".json",
  );
  await mkdir(path.dirname(fence), { recursive: true });
  await writeFile(
    fence,
    JSON.stringify({
      schemaVersion: 1,
      kind: "project-dependency-kernel-writer",
      binding: {
        preparationId: preparation.preparationId,
        generation: preparation.generation,
        root: preparation.root,
        dev: preparation.rootDev,
        ino: preparation.rootIno,
        contextDigest: "a".repeat(64),
        donorDigest: "b".repeat(64),
        inputsDigest: "c".repeat(64),
      },
    }),
    { mode: 0o600 },
  );
  return { ...f, preparation, fence };
}
it.each([false, true])(
  "issued cleanup retires an empty failed setup with its exact private fence, manifest=%s",
  async (manifest) => {
    const f = await failedIssuedCleanupFixture(manifest);
    const principal = {};
    const preview = await f.service.inspect(principal, "task");
    expect(preview.blockers).toEqual([]);
    expect(preview.task?.disposableRoots).toContain(".lab/");
    expect((await f.service.apply(principal, preview.previewToken!, () => true)).phase).toBe(
      "retired",
    );
    await expect(access(f.task)).rejects.toThrow();
    expect(f.git("branch", "--list", "task-reviewed")).toBe("");
    expect(await readFile(path.join(f.source, "source.txt"), "utf8")).toBe("retained source\n");
  },
);
it("issued cleanup accepts a whole-task declaration without pretending installation succeeded", async () => {
  const f = await failedIssuedCleanupFixture();
  const completion = await f.service.declareComplete("task", f.head, {
    sourceWorkspaceId: "source",
  });
  expect(completion.task.headSha).toBe(f.head);
  expect((await f.registry.get("task"))?.managedDependencyPreparation?.state).toBe("issued");
});
it.each(["running", "unknown"] as const)(
  "issued cleanup preserves tasks with %s writers",
  async (writerState) => {
    const f = await failedIssuedCleanupFixture();
    await f.registry.update("task", (record) => ({
      ...record,
      managedDependencyPreparation: { ...f.preparation, writerState },
    }));
    expect((await f.service.inspect({}, "task")).blockers.join(" ")).toContain(
      "writer closure is unconfirmed",
    );
    await access(f.task);
  },
);
it.each([
  ".lab/notes.txt",
  "node_modules/user-file",
  ".managed-dependencies.json",
  "unpublished.txt",
])("issued cleanup preserves unverified output %s", async (name) => {
  const f = await failedIssuedCleanupFixture();
  const file = path.join(f.task, name);
  await mkdir(path.dirname(file), { recursive: true });
  await writeFile(file, "user data");
  expect((await f.service.inspect({}, "task")).previewToken).toBeUndefined();
  expect(await readFile(file, "utf8")).toBe("user data");
  expect(f.state.archives).toBe(0);
});
it.each(["binding", "permissions", "symlink", "hardlink"])(
  "issued cleanup rejects substituted fence %s",
  async (kind) => {
    const f = await failedIssuedCleanupFixture();
    if (kind === "permissions") await chmod(f.fence, 0o644);
    else if (kind === "binding") {
      const value = JSON.parse(await readFile(f.fence, "utf8"));
      value.binding.generation++;
      await writeFile(f.fence, JSON.stringify(value));
    } else {
      const outside = path.join(f.root, "outside.json");
      await rename(f.fence, outside);
      if (kind === "symlink") await symlink(outside, f.fence);
      else await link(outside, f.fence);
    }
    expect((await f.service.inspect({}, "task")).previewToken).toBeUndefined();
    expect(f.state.archives).toBe(0);
  },
);
it("issued cleanup rechecks all ignored files immediately before applying a preview", async () => {
  const f = await failedIssuedCleanupFixture();
  const principal = {};
  const preview = await f.service.inspect(principal, "task");
  await writeFile(path.join(f.task, ".lab/new-user-file"), "keep me");
  await expect(f.service.apply(principal, preview.previewToken!, () => true)).rejects.toThrow(
    "Unknown generated task data",
  );
  expect(f.state.archives).toBe(0);
  expect(await readFile(path.join(f.task, ".lab/new-user-file"), "utf8")).toBe("keep me");
});
it.each(["serverId", "repository", "projectId"] as const)(
  "issued cleanup rejects changed %s ownership",
  async (field) => {
    const f = await failedIssuedCleanupFixture();
    await f.registry.update("task", (record) => ({
      ...record,
      managedDependencyPreparation: { ...f.preparation, [field]: "foreign" },
    }));
    expect((await f.service.inspect({}, "task")).previewToken).toBeUndefined();
    expect(f.state.archives).toBe(0);
  },
);

it("issued cleanup permits only a host-verified exact failed scratch and revalidates before removal", async () => {
  const f = await failedIssuedCleanupFixture();
  const scratch = path.join(f.task, ".lab", `dependency-scratch-${f.preparation.preparationId}`);
  await mkdir(scratch);
  let checks = 0;
  const service = new WorkspaceTaskFinalizer({
    ...f.deps,
    validateFailedDependencyScratch: async (root) => {
      expect(root).toBe(f.task);
      checks++;
    },
  });
  const principal = {};
  const preview = await service.inspect(principal, "task");
  expect(preview.blockers).toEqual([]);
  expect((await service.apply(principal, preview.previewToken!, () => true)).phase).toBe("retired");
  expect(checks).toBeGreaterThan(1);
});
it.each(["missing", "rejected", "foreign-scratch", "other-data"])(
  "issued cleanup preserves %s failed scratch",
  async (change) => {
    const f = await failedIssuedCleanupFixture();
    await mkdir(path.join(f.task, ".lab", `dependency-scratch-${f.preparation.preparationId}`));
    if (change === "foreign-scratch")
      await mkdir(path.join(f.task, ".lab/dependency-scratch-foreign"));
    if (change === "other-data") await writeFile(path.join(f.task, ".lab/notes.txt"), "keep");
    const service = new WorkspaceTaskFinalizer({
      ...f.deps,
      validateFailedDependencyScratch:
        change === "missing"
          ? undefined
          : async () => {
              if (change === "rejected") throw Error("Donor subset changed");
            },
    });
    const preview = await service.inspect({}, "task");
    expect(preview.blockers.length).toBeGreaterThan(0);
    expect(f.state.archives).toBe(0);
    await access(f.task);
  },
);
it("issued cleanup preserves scratch when the host proof changes after preview", async () => {
  const f = await failedIssuedCleanupFixture();
  await mkdir(path.join(f.task, ".lab", `dependency-scratch-${f.preparation.preparationId}`));
  let valid = true;
  const service = new WorkspaceTaskFinalizer({
    ...f.deps,
    validateFailedDependencyScratch: async () => {
      if (!valid) throw Error("Scratch owner changed");
    },
  });
  const principal = {};
  const preview = await service.inspect(principal, "task");
  expect(preview.blockers).toEqual([]);
  valid = false;
  await expect(service.apply(principal, preview.previewToken!, () => true)).rejects.toThrow(
    "Scratch owner changed",
  );
  expect(f.state.archives).toBe(0);
  await access(f.task);
});

it("retires a new build format selected in the clone without matching siblings", async () => {
  const f = await fixture();
  await writeFile(
    path.join(f.source, ".git/info/exclude"),
    ".lab-config.json\ngame/output\ngame/outputs\n",
  );
  f.git("config", "--local", "--add", "neko.disposableOutput", "game/output");
  for (const name of ["output", "outputs"]) {
    await mkdir(path.join(f.task, "game", name), { recursive: true });
    await writeFile(path.join(f.task, "game", name, "generated.xyz"), "build");
  }
  const service = new WorkspaceTaskFinalizer({
    ...f.deps,
    releaseRepository: path.join(f.root, "other"),
  });
  await service.declareComplete("task", f.head);
  await service.reconcileCompletions();
  expect((await f.registry.get("task"))?.taskCompletion?.reason).toContain("game/outputs/");
  const now = Date.now();
  for (const seconds of [60, 120, 240]) await service.reconcileCompletions(now + seconds * 1000);
  expect((await f.registry.get("task"))?.taskCompletion?.attempts).toBe(1);
  f.git("config", "--local", "--add", "neko.disposableOutput", "game/outputs");
  await service.reconcileCompletions(now + 360000);
  expect((await service.status("task"))?.phase).toBe("retired");
});

it.each(["current", "history", "edited", "replaced", "link"])(
  "rechecks service config copies before retirement (%s)",
  async (kind) => {
    const f = await fixture();
    const service = new WorkspaceTaskFinalizer({
      ...f.deps,
      releaseRepository: path.join(f.root, "other"),
    });
    const file = path.join(f.task, "paseo.json");
    const original = path.join(f.source, "paseo.json");
    for (const value of ["old", "current"]) {
      await writeFile(original, JSON.stringify({ scripts: [value] }));
      f.git("add", "paseo.json");
      f.git("commit", "--quiet", "-m", value);
    }
    if (kind === "link") await symlink(original, file);
    else
      await writeFile(
        file,
        JSON.stringify({
          scripts: [{ current: "current", edited: "draft", history: "old", replaced: "old" }[kind]],
        }),
      );
    await service.declareComplete("task", f.head);
    if (kind === "replaced") {
      f.state.busy = true;
      await service.reconcileCompletions();
      f.state.busy = false;
      await writeFile(file, await readFile(original));
    }
    await service.reconcileCompletions(Date.now() + 60000);
    const retired = kind === "current" || kind === "history";
    expect((await f.registry.get("task"))?.taskCompletion?.state).toBe(
      {
        current: "retired",
        history: "retired",
        replaced: "invalidated",
        edited: "blocked",
        link: "blocked",
      }[kind],
    );
    expect(f.state.archives).toBe(retired ? 1 : 0);
    if (!retired) expect(await readFile(file, "utf8")).toContain("scripts");
  },
);

it("recovers a legacy completion only after the lead rechecks the integrated tip", async () => {
  const f = await fixture();
  const service = new WorkspaceTaskFinalizer({
    ...f.deps,
    releaseRepository: path.join(f.root, "other"),
  });
  const intent = await service.declareComplete("task", f.head);
  await f.registry.update("task", (r) => {
    const {
      taskCompletion: _completion,
      taskCompletionReview: _review,
      taskFinalization: _journal,
      updatedAt: _updated,
      isPaseoOwnedDirectory: _default,
      ...old
    } = r;
    const scopeRevision = createHash("sha256").update(JSON.stringify(old)).digest("hex");
    return {
      ...r,
      taskCompletion: {
        ...intent,
        scopeRevision,
        state: "invalidated",
        reason: "Completion scope changed; declare the reviewed task again",
      },
    };
  });
  await service.reconcileCompletions();
  expect(f.state.archives).toBe(0);
  const current = (await f.registry.get("task"))!;
  expect(legacyReview(current, f.head, "source")).toBe(true);
  await expect(
    service.declareComplete("task", f.base, { sourceWorkspaceId: "source" }),
  ).rejects.toThrow();
  await service.declareComplete("task", f.head, { sourceWorkspaceId: "source" });
  await service.reconcileCompletions(Date.now() + 60000);
  expect((await service.status("task"))?.phase).toBe("retired");
});
it("keeps a declared task across model changes", async () => {
  const f = await fixture();
  f.state.model = "first";
  await f.service.declareComplete("task", f.head);
  f.state.model = "second";
  await f.service.reconcileCompletions();
  expect((await f.registry.get("task"))?.taskCompletion?.state).toBe("retired");
});

it("binds agent output review to arbitrary ignored paths and their exact inventory", async () => {
  const f = await fixture(false);
  const service = new WorkspaceTaskFinalizer({
    ...f.deps,
    releaseRepository: path.join(f.root, "other"),
  });
  await writeFile(path.join(f.source, ".git/info/exclude"), "tools/odd name/\nreports.xyz\n");
  const folder = path.join(f.task, "tools/odd name");
  await mkdir(folder, { recursive: true });
  await writeFile(path.join(folder, "a"), "generated");
  await symlink(f.source, path.join(folder, "shared"));
  await writeFile(path.join(f.task, "reports.xyz"), "generated");
  const request = async () => {
    const result = await service.declareComplete("task", f.head, { reviewOutputs: true });
    if (!("reviewRequired" in result)) throw Error("Expected ignored output review");
    return result.reviewRequired;
  };
  const first = await request();
  const before = await f.registry.get("task");
  await expect(service.inspectAcceptedOutputs("task", f.head)).resolves.toEqual({
    reviewRequired: first,
  });
  await expect(service.inspectAcceptedOutputs("task", "0".repeat(40))).rejects.toThrow(
    "scope changed",
  );
  await expect(service.retryAcceptedCleanup("task", f.head)).rejects.toThrow("Inspect ignored");
  expect(await f.registry.get("task")).toEqual(before);
  expect(first.paths.sort()).toEqual(["reports.xyz", "tools/odd name/"]);
  await service.reconcileCompletions();
  expect(f.state.archives).toBe(0);
  const accept = (snapshot: string) =>
    service.declareComplete("task", f.head, {
      reviewOutputs: true,
      outputReview: {
        snapshot,
        evidence: "Test fixture regenerates files and links to the source.",
      },
    });
  await writeFile(path.join(folder, "a"), "regenerated");
  await expect(accept(first.snapshot)).rejects.toThrow("changed");
  const refreshed = await request();
  const update = f.registry.update.bind(f.registry);
  const concurrent = vi.spyOn(f.registry, "update").mockImplementationOnce(async (id, fn) => {
    await update(id, (r) => ({
      ...r,
      taskCompletion: {
        ...r.taskCompletion!,
        attempts: 8,
        reason: "retry",
        nextAttemptAt: new Date().toISOString(),
      },
    }));
    return update(id, fn);
  });
  await accept(refreshed.snapshot);
  expect(concurrent).toHaveBeenCalled();
  concurrent.mockRestore();
  expect((await f.registry.get("task"))?.taskCompletion?.attempts).toBe(0);
  await writeFile(path.join(folder, "extra"), "generated after inspection");
  await service.reconcileCompletions();
  expect(f.state.archives).toBe(0);
  await service.retryAcceptedCleanup("task", f.head, {
    snapshot: (await request()).snapshot,
    evidence: "Regenerated fixture with verified shared link.",
  });
  const done = (await f.registry.get("task"))?.taskCompletion;
  expect(done?.state, done?.reason).toBe("retired");
  expect(await readFile(path.join(f.source, "source.txt"), "utf8")).toContain("retained");
});

it("preserves a completed task when its lead becomes a subagent in the same room", async () => {
  const f = await fixture();
  await f.registry.update("task", (r) => ({ ...r, leadAssociation: { ...f.lead } }));
  const initial = await f.service.declareComplete("task", f.head);
  f.parents.get("lead")!.labels = {
    "paseo.parent-agent-id": "continuation",
    "paseo.parent-server-id": "host",
  };
  f.lead.anchorAgentId = "continuation";
  f.lead.logicalId = "replacement";
  f.state.segmentIds = ["continuation"];
  expect((await f.service.declareComplete("task", f.head)).task.id).toBe(initial.task.id);
  await f.service.reconcileCompletions();
  const result = (await f.registry.get("task"))?.taskCompletion;
  expect(result?.state, result?.reason).toBe("retired");
  expect(result?.task.lead.anchorAgentId).toBe("continuation");
});

it("accepts only complete public certificate bundles for agent output review", async () => {
  const cert = rootCertificates[0]!.trim();
  const bundle = "# Label: Public CA\n" + cert + "\n" + cert + "\n";
  expect(publicCertificatesOnly(Buffer.from(bundle))).toBe(true);
  for (const extra of [
    "-----BEGIN PRIVATE KEY-----",
    "-----BEGIN CERTIFICATE-----",
    "unparsed",
    "-----BEGIN CERTIFICATE-----\nAAAA\n-----END CERTIFICATE-----",
  ]) {
    expect(publicCertificatesOnly(Buffer.from(bundle + extra))).toBe(false);
  }
  const f = await fixture();
  await writeFile(path.join(f.task, "test.pem"), bundle);
  await expect(outputSnapshot(f.task, "id", ["test.pem"])).resolves.toMatchObject({ entries: 1 });
  await writeFile(path.join(f.task, "test.pem"), bundle + "-----BEGIN PRIVATE KEY-----");
  await expect(outputSnapshot(f.task, "id", ["test.pem"])).rejects.toThrow("owner review");
  await writeFile(path.join(f.task, ".env"), "test");
  await expect(outputSnapshot(f.task, "id", [".env"])).rejects.toThrow("separate review");
});

it("requires matching distribution evidence for credential-named library code", async () => {
  const f = await fixture();
  const code = "class Credentials: pass";
  const lib = path.join(f.task, "custom", "lib");
  const info = path.join(f.task, "custom", "example.dist-info");
  await mkdir(lib, { recursive: true });
  await mkdir(info);
  await mkdir(path.join(f.task, "custom", "missing.dist-info"));
  const file = path.join(lib, "credentials.py");
  await writeFile(file, code);
  await writeFile(
    path.join(info, "RECORD"),
    "lib/credentials.py,sha256=" + createHash("sha256").update(code).digest("base64url") + ",23",
  );
  const check = () => outputSnapshot(f.task, "id", ["custom/"]);
  expect((await check()).verifiedModules).toEqual(["custom/lib/credentials.py"]);
  await writeFile(file, "local edits");
  await expect(check()).rejects.toThrow("separate review");
});

it("keeps an accepted task when the provider continues under another segment", async () => {
  const f = await fixture();
  await f.service.declareComplete("task", f.head);
  f.parents.set("third", {
    id: "third",
    workspaceId: "room",
    labels: { "paseo.role": "assistant" },
  });
  f.state.segmentIds.push("third");
  await f.service.reconcileCompletions();
  expect((await f.registry.get("task"))?.taskCompletion?.state).toBe("retired");
});

it("accepts only the exact workspace's marked task artifacts and protects sibling data", async () => {
  const f = await fixture();
  const directory = await prepareTaskArtifactDirectory({ cwd: f.task, workspaceId: "task" });
  await writeFile(path.join(directory, "output.txt"), "output");
  expect((await f.service.inspect({}, "task")).task?.disposableRoots).toContain(
    ".paseo-task-artifacts/",
  );
  await prepareTaskArtifactDirectory({ cwd: f.task, workspaceId: "other" });
  expect((await f.service.inspect({}, "task")).blockers).toContain(
    "Task artifacts have missing or mixed ownership",
  );
});

it("automatically retires accepted tasks with only intact Node cache after restart", async () => {
  const f = await fixture(false);
  const service = new WorkspaceTaskFinalizer({
    ...f.deps,
    releaseRepository: path.join(f.root, "other"),
  });
  const dir = path.join(f.task, "node-compile-cache", "v24.2.0-arm64-7b018323-501");
  await mkdir(dir, { recursive: true });
  const file = path.join(dir, "1234abcd");
  const data = Buffer.alloc(128);
  data.writeUInt32LE(0x8adfdbb2, 0);
  data.writeUInt32LE(data.length - 20, 8);
  data.writeUInt16LE(0xc0de, 22);
  data.writeUInt32LE(crc32(data.subarray(20)), 16);
  await writeFile(file, data);
  await service.declareComplete("task", f.head);
  expect(await service.inspectAcceptedOutputs("task", f.head)).toEqual({ readyForRetry: true });
  await writeFile(path.join(dir, "notes"), "do not discard");
  expect(await service.inspectAcceptedOutputs("task", f.head)).toHaveProperty("inventoryBlocker");
  await rename(path.join(dir, "notes"), path.join(f.root, "kept"));
  await writeFile(file, Buffer.concat([data, Buffer.of(0)]));
  expect(await service.inspectAcceptedOutputs("task", f.head)).toHaveProperty("inventoryBlocker");
  await writeFile(file, data);
  const restarted = new WorkspaceTaskFinalizer({
    ...f.deps,
    releaseRepository: path.join(f.root, "other"),
  });
  await restarted.reconcileCompletions(Date.now() + 60000);
  const done = (await f.registry.get("task"))?.taskCompletion;
  expect(done?.state, done?.reason).toBe("retired");
  expect(await readFile(path.join(f.root, "kept"), "utf8")).toBe("do not discard");
});

it("reviews legacy test caches as a single inventory, protecting mixed data and edits", async () => {
  const f = await fixture(false);
  const service = new WorkspaceTaskFinalizer({
    ...f.deps,
    releaseRepository: path.join(f.root, "other"),
  });
  const key = "XyZ0123456789abcdef012";
  const dir = path.join(f.task, key, "ssr");
  await mkdir(dir, { recursive: true });
  const compiled = path.join(dir, "d".repeat(40));
  await writeFile(compiled, "const __vite_ssr_import_0__ = await __vite_ssr_import__('test');");
  const map = "esbuild-" + "a".repeat(64) + ".map";
  const json = JSON.stringify({
    version: 3,
    sources: ["x.js"],
    sourcesContent: ["x"],
    names: [],
    mappings: "AAAA",
  });
  await writeFile(path.join(f.task, map), json);
  await service.declareComplete("task", f.head);
  const inspect = () => service.inspectAcceptedOutputs("task", f.head);
  const first = await inspect();
  if (!("reviewRequired" in first)) throw Error("Expected snapshot review");
  expect(first.reviewRequired.paths.sort()).toEqual([key + "/", map].sort());
  await writeFile(path.join(dir, "notes"), "keep");
  expect(await inspect()).toHaveProperty("inventoryBlocker");
  await rm(path.join(dir, "notes"));
  await writeFile(path.join(f.task, map), "unrelated");
  expect(await inspect()).toHaveProperty("inventoryBlocker");
  await writeFile(path.join(f.task, map), json + " ");
  await expect(
    service.retryAcceptedCleanup("task", f.head, {
      snapshot: first.reviewRequired.snapshot,
      evidence: "Verified test outputs",
    }),
  ).rejects.toThrow("changed");
  const last = await inspect();
  if (!("reviewRequired" in last)) throw Error("Expected fresh inventory");
  const done = await service.retryAcceptedCleanup("task", f.head, {
    snapshot: last.reviewRequired.snapshot,
    evidence: "Verified both generated outputs after the final test run",
  });
  expect(done.state, done.reason).toBe("retired");
});

it("does not retry unchanged unpublished files on repeated idle events and notices removal", async () => {
  const f = await fixture(false);
  const service = new WorkspaceTaskFinalizer({
    ...f.deps,
    releaseRepository: path.join(f.root, "other"),
  });
  const file = path.join(f.task, "notes.txt");
  await writeFile(file, "retain");
  await service.declareComplete("task", f.head);
  const now = Date.now() + 1000;
  await service.reconcileCompletions(now);
  const before = (await f.registry.get("task"))!.taskCompletion!;
  expect(before.reason).toMatch(/unpublished/);
  for (const seconds of [5, 15, 65, 90])
    await service.reconcileCompletions(now + seconds * 1000, new Set(["task"]));
  expect((await f.registry.get("task"))!.taskCompletion!.attempts).toBe(before.attempts);
  await rename(file, path.join(f.root, "saved.txt"));
  await service.reconcileCompletions(now + 130000);
  expect((await f.registry.get("task"))!.taskCompletion!.state).toBe("retired");
});

it("retires exact cherry-picks only after completion, without keeping a recovery ref", async () => {
  const f = await fixture();
  const next = f.git(
    "commit-tree",
    f.head + "^{tree}",
    "-p",
    f.base,
    "-m",
    "independent integration",
  );
  f.git("update-ref", "refs/heads/main", next, f.head);
  const service = new WorkspaceTaskFinalizer({
    ...f.deps,
    releaseRepository: path.join(f.root, "other"),
  });
  await service.reconcileCompletions();
  expect(f.state.archives).toBe(0);
  await service.declareComplete("task", f.head);
  await service.reconcileCompletions();
  const result = await service.status("task");
  expect(result?.phase, result?.reason).toBe("retired");
  expect(f.git("branch", "--list", "task-reviewed")).toBe("");
  expect(f.git("for-each-ref", "refs/neko/retired/")).toBe("");
  expect(f.git("rev-parse", "main")).toBe(next);
});
it("does not treat changed whitespace as an exact replay", async () => {
  const f = await fixture();
  f.git("update-ref", "refs/heads/main", f.base, f.head);
  await writeFile(path.join(f.source, "task.txt"), "reviewed  work\n");
  f.git("add", "task.txt");
  f.git("commit", "-m", "task");
  const service = new WorkspaceTaskFinalizer({
    ...f.deps,
    releaseRepository: path.join(f.root, "other"),
  });
  await service.declareComplete("task", f.head);
  await service.reconcileCompletions();
  expect(f.state.archives).toBe(0);
});
it("probes an open consumer without repeatedly closing sessions and resumes on release", async () => {
  const f = await fixture();
  let busy = true;
  const service = new WorkspaceTaskFinalizer({
    ...f.deps,
    assertNoConsumers: async () => {
      if (busy) throw Error("Task checkout still has an open process or file consumer");
    },
  });
  const now = Date.now();
  await service.declareComplete("task", f.head);
  await service.reconcileCompletions(now + 1000);
  await service.reconcileCompletions(now + 400000);
  expect(f.state.closes).toBe(1);
  expect((await f.registry.get("task"))?.taskCompletion?.attempts).toBe(1);
  busy = false;
  await service.reconcileCompletions(now + 800000);
  expect((await service.status("task"))?.phase).toBe("retired");
});

it.each(["removed", "retained", "advanced"])(
  "resumes manual branch cleanup after restart (%s)",
  async (state) => {
    const f = await fixture();
    await f.registry.archive("task", new Date().toISOString());
    const { stageBranchRemoval } = await import("./task-integration.js");
    const pending = await stageBranchRemoval({ branchRegistry: f.registry }, ["task"], f.task);
    expect(pending).toBeTruthy();
    if (state !== "retained") f.git("worktree", "remove", "--force", f.task);
    if (state === "advanced") f.git("update-ref", "refs/heads/task-reviewed", f.base, f.head);
    await new WorkspaceTaskFinalizer(f.deps).reconcileCompletions(Date.now() + 90000);
    expect((await f.registry.get("task"))?.pendingTaskBranch).toBeUndefined();
    expect(Boolean(f.git("branch", "--list", "task-reviewed"))).toBe(state !== "removed");
    expect(f.git("for-each-ref", "refs/neko/retired/")).toBe("");
  },
);
