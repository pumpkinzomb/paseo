import { inspectAssistantStorage } from "./assistant-cleanup.js";
import { exactTaskReplay } from "../../task-integration.js";
import { resolveTrackedBaseRef, taskIntegrationRef } from "../../../utils/worktree-base-ref.js";
import { WorkspaceCleanupCandidateSchema } from "@getpaseo/protocol/messages";
import { isRegisteredProjectRoot } from "../../workspace-registry.js";
import { legacyReview, retainedTaskConfig } from "../../task-cleanup-evidence.js";
import { managementRecord } from "../session-role.js";
import { lstat, realpath } from "node:fs/promises";
import { z } from "zod";
import { isRealpathInsideRoot } from "../../../utils/path.js";
import { runGitCommand, type RunGitCommand } from "../../../utils/run-git-command.js";
import type { AgentManager } from "../agent-manager.js";
import type { AgentStorage } from "../agent-storage.js";
import type { TerminalManager } from "../../../terminal/terminal-manager.js";
import type {
  PersistedWorkspaceRecord,
  ProjectRegistry,
  WorkspaceRegistry,
} from "../../workspace-registry.js";

export const cleanupSha = z.string().regex(/^(?:[a-f0-9]{40}|[a-f0-9]{64})$/);
export const cleanupCandidate = WorkspaceCleanupCandidateSchema;

type Candidate = z.infer<typeof cleanupCandidate>;
type RecordForCleanup = Pick<
  PersistedWorkspaceRecord,
  | "workspaceId"
  | "projectId"
  | "archivedAt"
  | "kind"
  | "displayName"
  | "title"
  | "cwd"
  | "worktreeRoot"
  | "baseBranch"
  | "branch"
  | "workspacePurpose"
  | "isPaseoOwnedWorktree"
  | "untrustedSource"
  | "background"
>;
export function isCleanupTask(workspace: RecordForCleanup, source: RecordForCleanup): boolean {
  if (
    workspace.workspaceId === source.workspaceId ||
    workspace.projectId !== source.projectId ||
    workspace.archivedAt !== null ||
    workspace.kind !== "worktree" ||
    workspace.untrustedSource ||
    workspace.background
  )
    return false;
  return isRegisteredCleanupTask(workspace);
}

function isRegisteredCleanupTask(workspace: RecordForCleanup) {
  // New managed task rows carry their purpose. Old rows also need the explicit
  // registered worktree owner; a title or a task-looking branch is not authority.
  return (
    workspace.workspacePurpose === "task" ||
    (!workspace.workspacePurpose &&
      workspace.isPaseoOwnedWorktree &&
      workspace.branch?.startsWith("task-") === true)
  );
}

async function trackingBase(worktree: string, registeredBase: string | null, git: RunGitCommand) {
  if (!registeredBase) return "refs/remotes/origin/main";
  if (registeredBase.startsWith("refs/remotes/")) {
    return /^refs\/remotes\/[A-Za-z0-9][A-Za-z0-9._/-]+$/.test(registeredBase)
      ? registeredBase
      : null;
  }
  const branch = registeredBase.replace(/^refs\/heads\//, "");
  if (!/^[A-Za-z0-9][A-Za-z0-9._/-]*$/.test(branch)) return null;
  // Resolve only a configured, same-name upstream. Never fetch or assume a
  // deployment branch was pushed just because a local branch exists.
  const tracked = await resolveTrackedBaseRef(worktree, branch, git);
  return tracked ?? (branch === "main" ? "refs/remotes/origin/main" : null);
}

function createGitRead(git: RunGitCommand, signal?: AbortSignal) {
  const read = (cwd: string, args: string[], acceptExitCodes?: number[]) => {
    signal?.throwIfAborted();
    return git(["--no-optional-locks", "--no-replace-objects", ...args], {
      cwd,
      timeout: 5_000,
      maxOutputBytes: 64 * 1024,
      envOverlay: { GIT_OPTIONAL_LOCKS: "0", GIT_TERMINAL_PROMPT: "0", GIT_NO_LAZY_FETCH: "1" },
      acceptExitCodes,
    });
  };
  const value = async (cwd: string, ...args: string[]) => {
    const reply = await read(cwd, args);
    if (reply.truncated || reply.stderr || reply.exitCode !== 0) throw Error("Git read failed");
    return reply.stdout.trim();
  };
  return { read, value };
}

async function hasSameCheckoutRepository(
  worktree: string,
  source: string,
  value: ReturnType<typeof createGitRead>["value"],
): Promise<boolean> {
  if (source === worktree) return false;
  const [root, taskCommon, sourceCommon] = await Promise.all([
    value(worktree, "rev-parse", "--show-toplevel"),
    value(worktree, "rev-parse", "--path-format=absolute", "--git-common-dir"),
    value(source, "rev-parse", "--path-format=absolute", "--git-common-dir"),
  ]);
  return (
    (await realpath(root)) === worktree &&
    (await realpath(taskCommon)) === (await realpath(sourceCommon))
  );
}

async function applyMergeEvidence(
  candidate: Candidate,
  worktree: string,
  { read, value }: ReturnType<typeof createGitRead>,
  signal?: AbortSignal,
): Promise<Candidate> {
  const baseRef = candidate.baseRef;
  if (!baseRef || !candidate.headSha) return { ...candidate, status: "base_unavailable" };
  let baseSha: string;
  try {
    baseSha = cleanupSha.parse(
      await value(worktree, "rev-parse", "--verify", baseRef + "^{commit}"),
    );
  } catch {
    signal?.throwIfAborted();
    return { ...candidate, status: "base_unavailable" };
  }
  const ancestry = await read(
    worktree,
    ["merge-base", "--is-ancestor", candidate.headSha, baseSha],
    [0, 1],
  );
  if (ancestry.stderr || ancestry.truncated || ancestry.signal || ancestry.exitCode === null) {
    return { ...candidate, baseSha, status: "checkout_unavailable" };
  }
  return {
    ...candidate,
    baseSha,
    status:
      ancestry.exitCode === 0 ||
      (await exactTaskReplay(worktree, candidate.headSha, baseSha, signal).catch(() => false))
        ? "merged_clean"
        : "not_proven_merged",
  };
}

async function localIntegrationStatus(
  worktree: string,
  head: string,
  reader: ReturnType<typeof createGitRead>,
  signal?: AbortSignal,
) {
  const ancestry = await taskIntegrationRef(worktree)
    .then((integration) =>
      reader.read(worktree, ["merge-base", "--is-ancestor", head, integration], [0, 1]),
    )
    .catch(() => undefined);
  signal?.throwIfAborted();
  let localMain: NonNullable<Candidate["taskReview"]>["localMain"] = "unavailable";
  if (ancestry && !ancestry.stderr && !ancestry.truncated && !ancestry.signal) {
    if (ancestry.exitCode === 0) localMain = "integrated";
    if (ancestry.exitCode === 1) {
      localMain = "not_integrated";
      const target = await taskIntegrationRef(worktree)
        .then((ref) => reader.value(worktree, "rev-parse", "--verify", ref + "^{commit}"))
        .catch(() => null);
      if (target && (await exactTaskReplay(worktree, head, target, signal).catch(() => false)))
        localMain = "integrated";
      signal?.throwIfAborted();
    }
  }
  return localMain;
}
async function inspectTaskReview(
  workspace: PersistedWorkspaceRecord,
  sourceWorkspaceId: string,
  worktree: string,
  head: string,
  changes: string,
  reader: ReturnType<typeof createGitRead>,
  signal?: AbortSignal,
) {
  const localMain = await localIntegrationStatus(worktree, head, reader, signal);
  const declaration = legacyReview(workspace, head, sourceWorkspaceId)
    ? "legacy_recheck"
    : (workspace.taskCompletion?.state ?? "missing");
  const config =
    changes === "?? paseo.json\0"
      ? ((await retainedTaskConfig(worktree, signal))?.config ?? "unverified")
      : undefined;
  return {
    sourceWorkspaceId,
    localMain,
    declaration,
    config,
    ...(declaration === "missing" && changes && !config
      ? {
          blocker:
            localMain === "integrated"
              ? "No completion declaration. Only committed HEAD is integrated. Local changes remain. Compare staged, unstaged and untracked files with the integration history before reporting completion."
              : "No completion declaration. Local changes remain and integration is unverified.",
        }
      : {}),
    ...(declaration === "blocked"
      ? {
          blocker: workspace.taskCompletion?.reason?.slice(0, 512),
          attempts: workspace.taskCompletion?.attempts,
        }
      : {}),
  } satisfies NonNullable<Candidate["taskReview"]>;
}

export async function inspectCleanupCandidate(input: {
  reviewRecord?: PersistedWorkspaceRecord;
  workspace: RecordForCleanup;
  source: RecordForCleanup;
  getRuntimeStatus: (workspace: RecordForCleanup) => Promise<"idle" | "busy" | "protected">;
  signal?: AbortSignal;
  git?: RunGitCommand;
}): Promise<Candidate> {
  const { workspace, source, getRuntimeStatus, signal, git = runGitCommand } = input;
  const result: Candidate = {
    workspaceId: workspace.workspaceId,
    title: workspace.title ?? workspace.displayName,
    status: "protected",
    baseRef: null,
    baseSha: null,
    headSha: null,
  };
  if (!isCleanupTask(workspace, source)) return result;
  try {
    signal?.throwIfAborted();
    const runtime = await getRuntimeStatus(workspace);
    if (runtime !== "idle") return { ...result, status: runtime };
    const [worktree, sourcePath] = await Promise.all([
      realpath(workspace.worktreeRoot ?? workspace.cwd),
      realpath(source.worktreeRoot ?? source.cwd),
    ]);
    const reader = createGitRead(git, signal);
    if (!(await hasSameCheckoutRepository(worktree, sourcePath, reader.value))) return result;
    const status = await reader.read(worktree, [
      "status",
      "--porcelain=v1",
      "-z",
      "--untracked-files=normal",
      "--ignore-submodules=none",
    ]);
    if (status.stderr || status.signal || status.exitCode !== 0)
      return { ...result, status: "checkout_unavailable" };
    if (status.truncated) return { ...result, status: "dirty" };
    const headSha = cleanupSha.parse(
      await reader.value(worktree, "rev-parse", "--verify", "HEAD^{commit}"),
    );
    if (input.reviewRecord) {
      result.taskReview = await inspectTaskReview(
        input.reviewRecord,
        source.workspaceId,
        worktree,
        headSha,
        status.stdout,
        reader,
        signal,
      );
    }
    if (status.stdout) return { ...result, headSha, status: "dirty" };
    return await applyMergeEvidence(
      { ...result, headSha, baseRef: await trackingBase(worktree, workspace.baseBranch, git) },
      worktree,
      reader,
      signal,
    );
  } catch {
    signal?.throwIfAborted();
    return { ...result, status: "checkout_unavailable" };
  }
}

type CleanupRuntime = "idle" | "busy" | "protected";

export function createCleanupRuntimeStatus(input: {
  agentManager: Pick<AgentManager, "listAgents" | "hasInFlightRun" | "listAgentBackgroundWork">;
  agentStorage: Pick<AgentStorage, "listByWorkspace">;
  terminalManager?: Pick<TerminalManager, "getTerminals"> | null;
  isCheckoutUntrusted?: (path: string) => Promise<boolean>;
}) {
  return async (workspace: RecordForCleanup): Promise<CleanupRuntime> => {
    const { agentManager, agentStorage, terminalManager, isCheckoutUntrusted } = input;
    if (!terminalManager || !isCheckoutUntrusted) return "protected";
    const cwd = workspace.worktreeRoot ?? workspace.cwd;
    if (await isCheckoutUntrusted(cwd)) return "protected";
    const live = agentManager
      .listAgents({ includeInternal: true })
      .filter((agent) => agent.workspaceId === workspace.workspaceId);
    const stored = await agentStorage.listByWorkspace(workspace.workspaceId);
    // A handoff can leave old role labels in storage until the next flush.
    // Prefer the live role for the same session. Keep offline leads protected.
    const liveIds = new Set(live.map((agent) => agent.id));
    if (
      live.some(managementRecord) ||
      stored.some((agent) => !liveIds.has(agent.id) && managementRecord(agent))
    )
      return "protected";
    if (
      live.some(
        (agent) =>
          agent.lifecycle === "initializing" ||
          agent.activeForegroundTurnId ||
          agent.pendingPermissions.size > 0 ||
          agentManager.hasInFlightRun(agent.id) ||
          agentManager.listAgentBackgroundWork(agent.id).length > 0,
      )
    )
      return "busy";
    return (await terminalManager.getTerminals(cwd)).length ? "busy" : "idle";
  };
}

export async function resolveRegisteredCleanupScope(
  {
    workspaceRegistry,
    projectRegistry,
  }: {
    workspaceRegistry: Pick<WorkspaceRegistry, "get">;
    projectRegistry: Pick<ProjectRegistry, "get">;
  },
  { projectId, sourceWorkspaceId }: { projectId: string; sourceWorkspaceId: string },
) {
  const [project, source] = await Promise.all([
    projectRegistry.get(projectId),
    workspaceRegistry.get(sourceWorkspaceId),
  ]);
  if (!project || project.archivedAt !== null)
    throw new Error("Cleanup project is missing or archived. Refresh list_workspaces.");
  if (!source || source.archivedAt !== null || source.background)
    throw new Error("Choose an active visible source workspace from list_workspaces.");
  if (source.projectId !== project.projectId)
    throw new Error("The cleanup source belongs to another project.");
  if (source.untrustedSource)
    throw new Error("The registered cleanup source is explicitly marked untrusted.");

  // A local repository adopted for a task can itself own the project's worktrees.
  // Its creation purpose does not make the repository a disposable task checkout.
  const localProjectRoot =
    project.kind === "git" &&
    source.kind === "local_checkout" &&
    isRegisteredProjectRoot(source, project);
  if (isRegisteredCleanupTask(source) && !localProjectRoot)
    throw new Error(
      "Choose the project root as sourceWorkspaceId. Use reviewWorkspaceId for the task.",
    );
  return source;
}

export async function inspectWorkspaceCleanupPage(input: {
  paseoHome?: string;
  registry: Pick<WorkspaceRegistry, "listActive">;
  source: RecordForCleanup;
  afterWorkspaceId?: string;
  limit: number;
  getRuntimeStatus: (workspace: RecordForCleanup) => Promise<CleanupRuntime>;
  signal?: AbortSignal;
}) {
  const { registry, source, afterWorkspaceId, limit, getRuntimeStatus, signal } = input;
  const rows = (await registry.listActive())
    .filter((item) => isCleanupTask(item, source))
    .filter((item) => !afterWorkspaceId || item.workspaceId > afterWorkspaceId)
    .sort((a, b) => (a.workspaceId < b.workspaceId ? -1 : Number(a.workspaceId > b.workspaceId)));
  const page = rows.slice(0, limit);
  const candidates = [];
  for (const workspace of page) {
    candidates.push(
      await inspectCleanupCandidate({
        workspace,
        reviewRecord: workspace,
        source,
        getRuntimeStatus,
        signal,
      }),
    );
  }
  if (!source.projectId) throw Error("Cleanup requires a registered project");
  const assistantStorage =
    input.paseoHome && !afterWorkspaceId && !source.untrustedSource && source.kind === "directory"
      ? await inspectAssistantStorage(input.paseoHome, source.cwd, signal)
      : undefined;
  return {
    ...(assistantStorage ? { assistantStorage } : {}),
    projectId: source.projectId,
    sourceWorkspaceId: source.workspaceId,
    baseline: "local_remote_tracking_ref" as const,
    candidates,
    nextAfterWorkspaceId: rows.length > page.length ? page.at(-1)!.workspaceId : null,
  };
}

/** Archive just the workspace record, using the authority and checkout of the destination. */
export async function archiveVerifiedCleanupConversation(input: {
  registry: Pick<WorkspaceRegistry, "get" | "archive">;
  workspaceId: string;
  headSha: string;
  baseSha: string;
  resolveSource: () => Promise<RecordForCleanup>;
  getRuntimeStatus: (workspace: RecordForCleanup) => Promise<CleanupRuntime>;
  withCheckout: <T>(checkout: string, run: () => Promise<T>) => Promise<T>;
  markArchiving: (workspaceIds: string[], archivedAt: string) => void;
  clearArchiving: (workspaceIds: string[]) => void;
  publishUpdates: (workspaceIds: string[]) => Promise<void>;
  assertCurrentGrant: () => void;
  signal?: AbortSignal;
}) {
  const { registry, workspaceId, resolveSource, assertCurrentGrant, signal } = input;
  assertCurrentGrant();
  const source = await resolveSource();
  const target = await registry.get(workspaceId);
  if (!target || !isCleanupTask(target, source))
    throw Error("Choose a task in this cleanup scope.");
  const checkout = target.worktreeRoot ?? target.cwd;
  const archivedAt = new Date().toISOString();
  return input.withCheckout(checkout, async () => {
    input.markArchiving([workspaceId], archivedAt);
    try {
      assertCurrentGrant();
      const freshSource = await resolveSource();
      const workspace = await registry.get(workspaceId);
      if (
        !workspace ||
        !isCleanupTask(workspace, freshSource) ||
        (workspace.worktreeRoot ?? workspace.cwd) !== checkout ||
        freshSource.workspaceId !== source.workspaceId ||
        freshSource.projectId !== source.projectId ||
        freshSource.cwd !== source.cwd ||
        freshSource.worktreeRoot !== source.worktreeRoot
      )
        throw Error("Cleanup scope changed; inspect it again.");
      const inspected = await inspectCleanupCandidate({
        workspace,
        source: freshSource,
        getRuntimeStatus: input.getRuntimeStatus,
        signal,
      });
      if (
        inspected.status !== "merged_clean" ||
        inspected.headSha !== input.headSha ||
        inspected.baseSha !== input.baseSha ||
        (await input.getRuntimeStatus(workspace)) !== "idle"
      )
        throw Error("Workspace is not idle with matching merge evidence; inspect it again.");
      const commit = (existing: PersistedWorkspaceRecord) => {
        signal?.throwIfAborted();
        assertCurrentGrant();
        return (
          isCleanupTask(existing, freshSource) &&
          (existing.worktreeRoot ?? existing.cwd) === checkout
        );
      };
      if (!(await registry.archive(workspaceId, archivedAt, { head: input.headSha }, commit))) {
        throw Error("Workspace record changed before it could be archived.");
      }
      return { workspaceId, archived: true as const, removedDirectory: false as const };
    } finally {
      input.clearArchiving([workspaceId]);
      await input.publishUpdates([workspaceId]);
    }
  });
}

/** Exact scoped checkout disposal: deliberately no teardown, plugin hooks or force. */
export async function archiveVerifiedCleanupCheckout(input: {
  registry: Pick<WorkspaceRegistry, "get" | "listActive" | "archive">;
  workspaceId: string;
  headSha: string;
  baseSha: string;
  resolveSource: () => Promise<RecordForCleanup>;
  getRuntimeStatus: (workspace: RecordForCleanup) => Promise<CleanupRuntime>;
  withCheckout: <T>(checkout: string, run: () => Promise<T>) => Promise<T>;
  markArchiving: (workspaceIds: string[], archivedAt: string) => void;
  clearArchiving: (workspaceIds: string[]) => void;
  publishUpdates: (workspaceIds: string[]) => Promise<void>;
  assertCurrentGrant: () => void;
  /** Additional daemon-wide setup and physical-consumer check. */
  assertNoConsumers: (workspace: PersistedWorkspaceRecord) => Promise<void>;
  signal?: AbortSignal;
  git?: RunGitCommand;
}) {
  const { registry, workspaceId, resolveSource, signal, git = runGitCommand } = input;
  const assertCurrent = () => {
    signal?.throwIfAborted();
    input.assertCurrentGrant();
  };
  const assertEligible = (workspace: PersistedWorkspaceRecord | null, source: RecordForCleanup) => {
    if (
      !workspace ||
      !isCleanupTask(workspace, source) ||
      !workspace.isPaseoOwnedWorktree ||
      workspace.worktreeManagerPluginId ||
      !workspace.mainRepoRoot ||
      workspace.pinnedAt
    )
      throw Error("Choose an unpinned, native-managed task checkout in the delegated scope.");
    return workspace;
  };
  assertCurrent();
  const initialSource = await resolveSource();
  const initialTask = assertEligible(await registry.get(workspaceId), initialSource);
  const checkout = initialTask.worktreeRoot ?? initialTask.cwd;
  const archivedAt = new Date().toISOString();
  return input.withCheckout(checkout, async () => {
    input.markArchiving([workspaceId], archivedAt);
    try {
      assertCurrent();
      const source = await resolveSource();
      const task = assertEligible(await registry.get(workspaceId), source);
      async function resolveSafeCheckout() {
        const repo = await realpath(task.mainRepoRoot!);
        const checkoutReal = await realpath(checkout);
        const sourceRoot = await realpath(source.worktreeRoot ?? source.cwd);
        if (
          (task.worktreeRoot ?? task.cwd) !== checkout ||
          source.cwd !== initialSource.cwd ||
          source.worktreeRoot !== initialSource.worktreeRoot ||
          source.workspaceId !== initialSource.workspaceId ||
          source.projectId !== initialSource.projectId ||
          isRealpathInsideRoot(checkoutReal, sourceRoot) ||
          isRealpathInsideRoot(checkoutReal, repo)
        )
          throw Error("Cleanup scope changed or the checkout contains the protected source.");
        const active = await registry.listActive();
        if (
          active.some(
            (record) =>
              record.workspaceId !== workspaceId &&
              (isRealpathInsideRoot(checkoutReal, record.cwd) ||
                (record.worktreeRoot && isRealpathInsideRoot(checkoutReal, record.worktreeRoot))),
          )
        )
          throw Error("Another registered workspace uses this checkout.");
        return { checkoutReal, repo };
      }
      const { checkoutReal, repo } = await resolveSafeCheckout();
      await input.assertNoConsumers(task);
      const reader = createGitRead(git, signal);
      // A normal Git status/removal ignores arbitrary ignored user files. Never
      // discard them implicitly under a delegated maintenance grant.
      const extra = await reader.read(checkoutReal, [
        "status",
        "--porcelain=v1",
        "-z",
        "--untracked-files=all",
        "--ignored=matching",
        "--ignore-submodules=none",
      ]);
      if (extra.stdout || extra.stderr || extra.truncated || extra.signal || extra.exitCode !== 0)
        throw Error("Checkout has ignored or uncommitted contents, or Git could not verify it.");
      const inspected = await inspectCleanupCandidate({
        workspace: task,
        source,
        getRuntimeStatus: input.getRuntimeStatus,
        signal,
        git,
      });
      if (
        inspected.status !== "merged_clean" ||
        inspected.headSha !== input.headSha ||
        inspected.baseSha !== input.baseSha ||
        (await input.getRuntimeStatus(task)) !== "idle"
      )
        throw Error("Checkout is not idle with matching merge evidence; inspect it again.");
      await input.assertNoConsumers(task);
      // Only a durable branch owns the reviewed HEAD. A detached checkout
      // could hold a newly committed object without any surviving reference.
      const branchRef = await reader.value(checkoutReal, "symbolic-ref", "--quiet", "HEAD");
      if (
        !branchRef.startsWith("refs/heads/") ||
        (await reader.value(repo, "rev-parse", "--verify", branchRef + "^{commit}")) !==
          input.headSha
      )
        throw Error("Checkout HEAD is detached or no longer matches the retained branch.");
      assertCurrent();
      // Git does its final non-forced cleanliness/ref check. No shell or
      // recursive filesystem fallback; submodule/plugin checkouts remain intact.
      try {
        await git(["-c", "core.hooksPath=/dev/null", "worktree", "remove", "--", checkoutReal], {
          cwd: repo,
          timeout: 30_000,
          maxOutputBytes: 8192,
          envOverlay: { GIT_TERMINAL_PROMPT: "0", GIT_NO_LAZY_FETCH: "1" },
        });
      } catch {
        throw Error("Git declined safe checkout removal; no forced fallback was used.");
      }
      const absent = await lstat(checkoutReal).then(
        () => false,
        (error: NodeJS.ErrnoException) => {
          if (error.code !== "ENOENT") throw error;
          return true;
        },
      );
      if (!absent)
        throw Error("Git did not remove the checkout; its workspace record was not archived.");
      // Reconcile the already authorized destructive action even if the grant
      // is revoked after Git starts. Never mark a changed or reassigned row.
      const archived = await registry
        .archive(
          workspaceId,
          archivedAt,
          { head: input.headSha },
          (record) =>
            record.projectId === task.projectId &&
            record.updatedAt === task.updatedAt &&
            (record.worktreeRoot ?? record.cwd) === checkout,
        )
        .catch(() => false);
      return { workspaceId, archived, removedDirectory: true as const };
    } finally {
      input.clearArchiving([workspaceId]);
      await input.publishUpdates([workspaceId]);
    }
  });
}
