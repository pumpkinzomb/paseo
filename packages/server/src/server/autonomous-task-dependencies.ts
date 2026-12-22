import { randomUUID } from "node:crypto";
import { lstat } from "node:fs/promises";
import path from "node:path";
import { type PersistedWorkspaceRecord, type WorkspaceRegistry } from "./workspace-registry.js";
import {
  isRegisteredInternalTaskDependencyScope,
  TaskDependencySetupError,
  taskDependencyIdentity,
} from "./workspace-managed-dependencies.js";
import type { WorkspaceSetupRuntime } from "./workspace-setup-runtime.js";

type Result =
  | { status: "ready" | "preparing"; code: null; error: null }
  | { status: "blocked"; code: string; error: string };
export type AutonomousTaskDependencyResult = Result;
type Blocked = Extract<Result, { status: "blocked" }>;

const ready: Result = { status: "ready", code: null, error: null };
const preparing: Result = { status: "preparing", code: null, error: null };
const blocked = (code: string, error: string): Blocked => ({ status: "blocked", code, error });
const scopeFailure = () =>
  blocked(
    "task_scope_unavailable",
    "No matching registered task checkout for the selected session. Check the assigned worker agentId, host, archive state and workspace path.",
  );
const finalizationFailure = () =>
  blocked(
    "task_finalizing",
    "Task completion or finalization is in progress. Setup did not invalidate it.",
  );
const finalizing = (workspace: PersistedWorkspaceRecord) =>
  Boolean(
    (workspace.taskFinalization && workspace.taskFinalization.phase !== "invalidated") ||
    (workspace.taskCompletion && workspace.taskCompletion.state !== "invalidated"),
  );
const writerFailure = () =>
  blocked(
    "writer_unconfirmed",
    "The previous preparation writer has not confirmed closure. Preserve this task and check setup before any retry.",
  );

export function persistedAutonomousDependencyFailure(
  workspace: Pick<
    PersistedWorkspaceRecord,
    "autonomousDependencyRecovery" | "managedDependencyPreparation"
  >,
): Blocked | null {
  const recovery = workspace.autonomousDependencyRecovery;
  if (!recovery || workspace.managedDependencyPreparation?.state === "prepared") return null;
  if (recovery.failure) return blocked(recovery.failure.code, recovery.failure.error);
  return blocked(
    "autonomous_retry_interrupted",
    "Task dependency preparation: the automatic retry was interrupted or never confirmed. Its quota was not reset. Inspect setup before retrying the same task.",
  );
}

interface EnsureOptions {
  serverId: string;
  refreshScope?: () => Promise<void>;
  scope: () => { workspaceId: string; cwd: string } | null;
  registry: Pick<WorkspaceRegistry, "get" | "update">;
  runtime: WorkspaceSetupRuntime;
  prepare: (
    workspaceId: string,
    signal: AbortSignal,
    validateScope: () => Promise<void>,
  ) => Promise<boolean>;
  admit: (workspaceId: string) => () => void;
  verifyReady: (workspaceId: string) => Promise<void>;
  report?: (
    workspace: PersistedWorkspaceRecord,
    status: "running" | "completed" | "failed",
    error: string | null,
  ) => void;
  log?: (error: unknown) => void;
  setupVersion?: string;
  recheck?: boolean;
  maxWaitMs?: number;
  signal?: AbortSignal;
  recipeAuthority?: (record: PersistedWorkspaceRecord) => string | undefined;
}

type RetryOptions = EnsureOptions & { recheckAttempt?: string };

function setupFailure(error: unknown): Blocked {
  if (error instanceof TaskDependencySetupError) return blocked(error.code, error.message);
  if (
    error instanceof Error &&
    ["ERR_MODULE_NOT_FOUND", "MODULE_NOT_FOUND"].includes(
      (error as NodeJS.ErrnoException).code ?? "",
    )
  ) {
    return blocked(
      "setup_module_missing",
      "Task dependency preparation: the host could not load a required setup module. Check the host installation and daemon logs before retrying.",
    );
  }
  const unavailable =
    "Task dependency preparation unavailable: register a verified project donor recipe before setup";
  if (error instanceof Error && error.message === unavailable)
    return blocked("recipe_unavailable", unavailable);
  return blocked(
    "setup_unavailable",
    "Task dependency preparation: the host could not confirm setup. The task was preserved; check the Setup panel or host logs for the underlying error.",
  );
}

async function hasEntry(file: string) {
  try {
    await lstat(file);
    return true;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return false;
    throw error;
  }
}

function refreshTarget(options: EnsureOptions) {
  return options.refreshScope?.();
}
type Scope = NonNullable<ReturnType<EnsureOptions["scope"]>>;
type Match = (record: PersistedWorkspaceRecord | null) => record is PersistedWorkspaceRecord;

function matcher(options: EnsureOptions, { workspaceId, cwd }: Scope): Match {
  return (record): record is PersistedWorkspaceRecord => {
    const scope = options.scope();
    return Boolean(
      record &&
      scope?.workspaceId === workspaceId &&
      scope.cwd === cwd &&
      record.workspaceId === workspaceId &&
      record.cwd === cwd &&
      record.worktreeRoot === cwd &&
      isRegisteredInternalTaskDependencyScope(record, options.serverId),
    );
  };
}

function writerUnconfirmed(record: PersistedWorkspaceRecord) {
  return Boolean(
    record.managedDependencyPreparation &&
    record.managedDependencyPreparation.writerState !== "closed",
  );
}

async function checkCandidate(record: PersistedWorkspaceRecord, options: RetryOptions) {
  try {
    await taskDependencyIdentity(record, options.serverId);
    if (await hasEntry(path.join(record.cwd, ".managed-dependency-setup.lock")))
      return writerFailure();
    if (
      canRevalidateFailure(record, options) &&
      (await hasEntry(path.join(record.cwd, "node_modules")))
    )
      return blocked(
        "prior_tree",
        "Task dependency preparation: existing node_modules has no verified receipt. Its files were preserved; inspect this task before preparing dependencies.",
      );
    if (await hasEntry(path.join(record.cwd, ".managed-dependencies.json")))
      return blocked(
        "prior_tree",
        "Task dependency preparation: an existing receipt has not been bound to a completed setup. Preserve this task and inspect its receipt; it was not overwritten.",
      );
  } catch (error) {
    options.log?.(error);
    return setupFailure(error);
  }
  return null;
}

async function verifyPrepared(
  options: EnsureOptions,
  workspaceId: string,
  match: Match,
): Promise<Result> {
  try {
    await options.verifyReady(workspaceId);
    const record = await options.registry.get(workspaceId);
    await refreshTarget(options);
    if (!match(record)) return scopeFailure();
    return finalizing(record) ? finalizationFailure() : ready;
  } catch (error) {
    options.log?.(error);
    return blocked(
      "prepared_invalid",
      "Task dependency preparation: the existing receipt or task-local paths no longer verify. Preserve the files and inspect setup; no replacement was attempted.",
    );
  }
}

// A failed import may have happened before any writer was issued. Re-run the
// normal preparation gate once after a host upgrade, including pre-version records.
// Interrupted claims and issued writers must never be reopened by this path.
function canRevalidateFailure(
  record: PersistedWorkspaceRecord,
  options: RetryOptions,
  authority = options.recipeAuthority?.(record),
) {
  const recovery = record.autonomousDependencyRecovery;
  if (!recovery?.failure || record.managedDependencyPreparation || record.externalOwnerTaskOrigin)
    return false;
  const code = recovery.failure.code;
  // Only the failure observed at the start of an explicit request is eligible.
  // A waiter must not spend a second retry after joining another request.
  if (
    options.recheckAttempt === recovery.attemptId &&
    [
      "setup_unavailable",
      "setup_module_missing",
      "recipe_unavailable",
      "donor_invalid",
      "donor_path_unavailable",
      "disk_reserve",
      "setup_timeout",
      "setup_canceled",
      "filesystem_permission",
      "inputs_changed",
      "prior_tree",
      "nested_project",
    ].includes(code)
  )
    return true;
  if (code === "setup_unavailable" || code === "setup_module_missing") {
    return Boolean(options.setupVersion && recovery.setupVersion !== options.setupVersion);
  }
  return Boolean(
    authority &&
    ["project_mismatch", "recipe_unavailable", "nested_project"].includes(code) &&
    recovery.recipeAuthority !== authority,
  );
}

async function runRetry(
  options: RetryOptions,
  workspaceId: string,
  match: Match,
  signal: AbortSignal,
) {
  await refreshTarget(options);
  const attemptId = randomUUID();
  let claimed = false;
  const row = await options.registry.update(workspaceId, (latest) => {
    const authority = match(latest) ? options.recipeAuthority?.(latest) : undefined;
    if (
      !match(latest) ||
      finalizing(latest) ||
      (latest.autonomousDependencyRecovery && !canRevalidateFailure(latest, options, authority)) ||
      latest.managedDependencyPreparation?.state === "prepared" ||
      writerUnconfirmed(latest)
    )
      return latest;
    claimed = true;
    return {
      ...latest,
      autonomousDependencyRecovery: {
        attemptId,
        startedAt: new Date().toISOString(),
        ...(options.setupVersion ? { setupVersion: options.setupVersion } : {}),
        ...(authority ? { recipeAuthority: authority } : {}),
      },
    };
  });
  if (!claimed || !row) return;
  try {
    const validateScope = async () => {
      await refreshTarget(options);
      const latest = await options.registry.get(workspaceId);
      if (
        !match(latest) ||
        finalizing(latest) ||
        latest.autonomousDependencyRecovery?.attemptId !== attemptId
      )
        throw new TaskDependencySetupError(
          "task_not_owned",
          "The exact task scope changed during setup. Its files were preserved.",
        );
    };
    await validateScope();
    options.report?.(row, "running", null);
    if (!(await options.prepare(workspaceId, signal, validateScope)))
      throw Error("Task scope changed");
    await options.verifyReady(workspaceId);
    await validateScope();
    options.report?.(row, "completed", null);
  } catch (error) {
    options.log?.(error);
    const failure = setupFailure(error);
    const latest = await options.registry.update(workspaceId, (record) => {
      const recovery = record.autonomousDependencyRecovery;
      if (!match(record) || recovery?.attemptId !== attemptId) return record;
      return {
        ...record,
        autonomousDependencyRecovery: {
          ...recovery,
          failure: { code: failure.code, error: failure.error },
        },
      };
    });
    if (match(latest)) options.report?.(row, "failed", failure.error);
  }
}

function startRetry(options: RetryOptions, workspaceId: string, match: Match) {
  try {
    options.runtime.start(
      workspaceId,
      (signal) => runRetry(options, workspaceId, match, signal),
      () => options.admit(workspaceId),
    );
  } catch (error) {
    if (options.runtime.isRunning(workspaceId)) return null;
    options.log?.(error);
    return blocked(
      "setup_admission_blocked",
      "Task dependency preparation: the host or task cannot admit setup right now. No completion was canceled or setup files changed.",
    );
  }
  return null;
}

function currentBlocker(record: PersistedWorkspaceRecord) {
  if (finalizing(record)) return finalizationFailure();
  if (record.managedDependencyPreparation?.writerState === "unknown") return writerFailure();
  return null;
}

function retryForObservation(
  options: EnsureOptions,
  record: PersistedWorkspaceRecord,
  index: number,
): RetryOptions {
  const recovery = record.autonomousDependencyRecovery;
  if (index === 0 && options.recheck && recovery?.failure)
    return { ...options, recheckAttempt: recovery.attemptId };
  return options;
}

export async function ensureAutonomousTaskDependencies(options: EnsureOptions): Promise<Result> {
  await refreshTarget(options);
  const initial = options.scope();
  if (!initial) return scopeFailure();
  const { workspaceId } = initial;
  const until = Date.now() + (options.maxWaitMs ?? 12_000);
  const match = matcher(options, initial);
  const wait = () => options.runtime.wait(workspaceId, until - Date.now(), options.signal);
  const deadlineReached = () => options.signal?.aborted || Date.now() >= until;
  // Wait once for ordinary creation and once (with the same total budget) for our retry.
  for (let index = 0; index < 3; index++) {
    const record = await options.registry.get(workspaceId);
    await refreshTarget(options);
    if (!match(record)) return scopeFailure();
    const blocker = currentBlocker(record);
    if (blocker) return blocker;
    if (options.runtime.isRunning(workspaceId)) {
      if (!(await wait())) return preparing;
      continue;
    }
    if (record.managedDependencyPreparation?.state === "prepared")
      return verifyPrepared(options, workspaceId, match);
    if (writerUnconfirmed(record)) return writerFailure();
    const retry = retryForObservation(options, record, index);
    const persisted = persistedAutonomousDependencyFailure(record);
    if (persisted && !canRevalidateFailure(record, retry)) return persisted;
    if (deadlineReached()) return preparing;

    // Scope and exact worktree registration must be checked before claiming work.
    const failure = await checkCandidate(record, retry);
    if (failure) return failure;
    if (deadlineReached()) return preparing;
    await refreshTarget(options);
    const admissionFailure = startRetry(retry, workspaceId, match);
    if (admissionFailure) return admissionFailure;
    if (!(await wait())) return preparing;
  }
  return preparing;
}
