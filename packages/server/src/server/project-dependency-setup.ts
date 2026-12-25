import { hostWorkload } from "./host-workload.js";
import { constants } from "node:fs";
import { isDeepStrictEqual } from "node:util";
import { createHash } from "node:crypto";
import {
  ProjectDependencyRecipeSchema,
  type MutableDaemonConfig,
  type ProjectDependencyRecipe as BoundProjectDependencyRecipe,
} from "@getpaseo/protocol/messages";
import { assertWorkspaceTaskStorage } from "./project-worktree-volume.js";
import { resolvePinnedExternalTaskRecipe } from "./external-task-recipe-binding.js";
import { repository } from "./development-review.js";
import { spawn } from "node:child_process";
import { setTimeout as wait } from "node:timers/promises";
import { mkdir, open, readFile, realpath, rename, lstat } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import type {
  WorkspaceRegistry,
  ProjectRegistry,
  PersistedWorkspaceRecord,
  PersistedProjectRecord,
} from "./workspace-registry.js";
import {
  issueTaskDependencyPreparation,
  isRegisteredInternalTaskDependencyScope,
  taskDependencyIdentity,
  TaskDependencySetupError,
  finishTaskDependencyPreparation,
  taskDependencyReceiptFingerprint,
  type ProjectDependencyRecipe,
} from "./workspace-managed-dependencies.js";
const workerFailures = {
  protected_path_unavailable:
    "Host protection check failed: a required local protection path is missing, redirected, or cannot be read. Restore the original host storage and retry; no dependency files were copied.",
  task_path:
    "Task path check failed: the registered worktree or host protection changed. Reopen the exact task.",
  filesystem_permission:
    "Filesystem access was denied. Check permissions on the exact task and sealed donor storage. No privilege change or install was attempted.",
  scratch_active:
    "A process may still be using the exact private dependency scratch. Keep the task files and close the using process before retrying; no data was removed.",
  scratch_probe_failed:
    "Private dependency consumer check failed. Keep the exact scratch and claim; inspect the recorded probe before resuming the original preparation.",
  scratch_unconfirmed:
    "Private dependency retry could not verify exact ownership, writer closure, or use. Keep these files; the task needs its original preparation or a fresh task.",
  prior_tree:
    "Existing dependency check failed: an earlier or unverified dependency tree or writer is present. Keep the files and use the exact earlier preparation, or start a fresh task.",
  inputs_changed:
    "Dependency input check failed: package manifests, lockfiles, or install hooks differ from the verified donor. Use a donor sealed for these inputs; no install was started.",
  preparation_build_unverified:
    "Dependency reuse could not verify the exact committed server packaging script (packages/server/scripts/build-managed-dependencies.mjs). Use a Paseo version that recognizes this script or a donor sealed for the task's inputs. No install was started.",
  donor_invalid:
    "Dependency donor verification failed: the sealed donor or its digest/contents do not match. Restore or reselect the verified donor.",
  disk_reserve:
    "Dependency clone could not start or complete because disk space is below its safety reserve. Free space and retry this task.",
  clone_failed:
    "Independent dependency copy failed. Keep the existing task files, check that this volume supports the verified copy, and retry without installing over the tree.",
  receipt_publish:
    "Dependency receipt could not be saved. Keep the current worktree and retry the same preparation; do not adopt its files from another task.",
  donor_or_clone:
    "Verified dependency preparation failed while reading the sealed donor or creating the independent copy. Check the donor and local filesystem, then retry.",
} as const;

const workerStages = {
  context: "Task and host protection check",
  "prior-tree": "Existing dependency tree check",
  reuse: "Managed dependency reuse admission",
  donor: "Sealed donor verification",
  inputs: "Frozen dependency input check",
  scratch: "Private scratch ownership and recovery",
  clone: "Independent dependency copy",
  publish: "Dependency and receipt publication",
} as const;

function describeWorkerFailure(
  code: keyof typeof workerFailures | undefined,
  stage: keyof typeof workerStages | undefined,
) {
  if (!code)
    return "The dependency preparation worker exited without a verified result. No dependency readiness was recorded.";
  if (code === "filesystem_permission" && stage)
    return `${workerStages[stage]}: ${workerFailures[code]}`;
  return workerFailures[code];
}

const provedInterruption = Symbol("proved managed dependency worker interruption");

async function probeKernelWriter(
  entry: string,
  context: string,
): Promise<"closed" | "active" | "unknown"> {
  let finish!: (status: "closed" | "active" | "unknown") => void;
  const settled = new Promise<"closed" | "active" | "unknown">((done) => {
    finish = done;
  });
  const child = spawn(process.execPath, [entry, context, "--probe-kernel-writer"], {
    stdio: "ignore",
  });
  let failed = false;
  const stop = setTimeout(() => {
    failed = true;
    child.kill("SIGKILL");
  }, 3000);
  child.once("error", () => {
    failed = true;
  });
  child.once("close", (code) => {
    clearTimeout(stop);
    const statuses = new Map<number, "closed" | "active">([
      [0, "closed"],
      [75, "active"],
    ]);
    const result = failed ? undefined : statuses.get(code ?? -1);
    finish(result ?? "unknown");
  });
  return settled;
}
async function reconcileAfterWorkerExit(entry: string, context: string): Promise<boolean> {
  for (let i = 0; i < 4; i++) {
    const result = await probeKernelWriter(entry, context);
    if (result !== "active") return result === "closed";
    await wait(250 * (i + 1));
  }
  return false;
}

export async function runProjectPreparation(
  entry: string,
  context: string,
  signal: AbortSignal,
  onBlocked: (reason: string) => void,
  timeoutMs = 120_000,
  kernelRecovery?: () => Promise<void>,
) {
  try {
    await runProjectPreparationAttempt(
      entry,
      context,
      signal,
      onBlocked,
      timeoutMs,
      kernelRecovery,
    );
  } catch (error) {
    if (error !== provedInterruption) throw error;
    if (signal.aborted)
      throw new TaskDependencySetupError(
        "setup_canceled",
        "Dependency setup canceled after checked writer closure.",
      );
    await kernelRecovery?.();
    try {
      await runProjectPreparationAttempt(
        entry,
        context,
        signal,
        onBlocked,
        timeoutMs,
        kernelRecovery,
      );
    } catch (retryError) {
      if (retryError !== provedInterruption) throw retryError;
      throw new TaskDependencySetupError(
        "setup_worker_unavailable",
        "Dependency setup worker stopped twice; exact scratch was preserved.",
      );
    }
  }
}

function runProjectPreparationAttempt(
  entry: string,
  context: string,
  signal: AbortSignal,
  onBlocked: (reason: string) => void,
  timeoutMs: number,
  kernelRecovery?: () => Promise<void>,
) {
  if (signal.aborted)
    return Promise.reject(
      new TaskDependencySetupError(
        "setup_canceled",
        "Dependency setup was canceled before starting its worker.",
      ),
    );
  return new Promise<void>((resolve, reject) => {
    const child = spawn(process.execPath, [entry, context], {
      stdio: ["ignore", "ignore", "pipe", "ipc"],
    });
    let writer = false;
    let workerFailure: keyof typeof workerFailures | undefined;
    let workerStage: keyof typeof workerStages | undefined;
    let workerProbe: string | undefined;
    let launchError: unknown;
    let canceled: "user" | "timeout" | undefined;
    let pending: ReturnType<typeof setTimeout> | undefined;
    const blocked = () =>
      onBlocked(
        "Task dependency preparation: Writer lifetime is unknown. Keep this task in setup until writer closure is confirmed.",
      );
    const cancel = (reason: "user" | "timeout") => {
      if (canceled) return;
      canceled = reason;
      child.kill("SIGTERM");
      pending = setTimeout(blocked, 5_000);
    };
    const onAbort = () => cancel("user");
    const timeout = setTimeout(() => cancel("timeout"), timeoutMs);
    signal.addEventListener("abort", onAbort, { once: true });
    if (signal.aborted) onAbort();
    child.stderr!.resume();
    child.on("message", (message) => {
      const value = message as {
        type?: string;
        state?: string;
        code?: string;
        stage?: string;
        probe?: { command?: string; reason?: string };
      } | null;
      if (!value) return;
      if (
        value.type === "dependency-failure" &&
        value.code &&
        Object.hasOwn(workerFailures, value.code)
      ) {
        if (!workerFailure) {
          workerFailure = value.code as keyof typeof workerFailures;
          const probe = value.probe;
          if (
            value.code === "scratch_probe_failed" &&
            probe &&
            ["ps", "lsof"].includes(probe.command ?? "") &&
            ["timeout", "permission", "process_error"].includes(probe.reason ?? "")
          )
            workerProbe = `${probe.command}: ${probe.reason}`;
          if (value.stage && Object.hasOwn(workerStages, value.stage))
            workerStage = value.stage as keyof typeof workerStages;
        }
        return;
      }
      if (value.type !== "dependency-writer") return;
      if (value.state === "starting") writer = true;
      if (value.state === "closed") writer = false;
      if (value.state === "blocked") blocked();
    });
    child.once("error", (error) => {
      launchError = error;
    });
    child.once("close", (code, exitSignal) => {
      void finishWorker(code, exitSignal);
    });
    async function finishWorker(code: number | null, exitSignal: NodeJS.Signals | null) {
      clearTimeout(timeout);
      clearTimeout(pending);
      signal.removeEventListener("abort", onAbort);
      if (kernelRecovery && exitSignal && !canceled) {
        const proved = await reconcileAfterWorkerExit(entry, context).catch(() => false);
        if (proved) {
          reject(provedInterruption);
          return;
        }
      }
      if (writer) {
        blocked();
        return;
      } // Keep the setup admission, never infer writer closure from parent exit.
      if (canceled === "user") {
        reject(
          new TaskDependencySetupError(
            "setup_canceled",
            "Dependency setup was canceled; its writer has closed. Retry this task if needed.",
          ),
        );
      } else if (canceled === "timeout") {
        reject(
          new TaskDependencySetupError(
            "setup_timeout",
            "Dependency setup timed out and its writer has closed. Check the verified donor and retry this task.",
          ),
        );
      } else if (launchError) {
        reject(
          new TaskDependencySetupError(
            "setup_worker_unavailable",
            "The fixed dependency preparation worker could not start. Verify the Paseo installation before retrying.",
            { cause: launchError },
          ),
        );
      } else if (code === 0 && !workerFailure) {
        resolve();
      } else {
        const failure = workerFailure ?? "setup_worker_unavailable";
        reject(
          new TaskDependencySetupError(
            failure,
            describeWorkerFailure(workerFailure, workerStage) +
              (workerProbe ? ` (${workerProbe})` : ""),
          ),
        );
      }
    }
  });
}

/** Uses the supervisor's donor recipe as data, never its labRoot as project authority. */
export function configuredProjectDependencyRecipe(
  env: NodeJS.ProcessEnv = process.env,
): { recipe: ProjectDependencyRecipe; protectedRoots: string[] } | undefined {
  if (!env.PASEO_WORKTREE_DEPENDENCY_CONTEXT) return;
  const value = JSON.parse(env.PASEO_WORKTREE_DEPENDENCY_CONTEXT);
  if (
    !value.releases ||
    !value.donor?.id ||
    !/^[a-f0-9]{64}$/.test(value.donor.digest) ||
    !Array.isArray(value.protectedRoots)
  )
    throw new Error("Verified project dependency recipe unavailable");
  return {
    recipe: {
      releases: value.releases,
      donor: value.donor,
      metadataEquivalentDependencies: value.metadataEquivalentDependencies,
    },
    protectedRoots: value.protectedRoots,
  };
}

/** Runtime-issued protections remain independent of the selected project's recipe. */
export async function runtimeDependencyProtectedRoots(env: NodeJS.ProcessEnv = process.env) {
  const roots: string[] = [];
  if (env.PASEO_WORKTREE_DEPENDENCY_CONTEXT) {
    const context = JSON.parse(env.PASEO_WORKTREE_DEPENDENCY_CONTEXT);
    if (
      !Array.isArray(context.protectedRoots) ||
      context.protectedRoots.some(
        (root: unknown) => typeof root !== "string" || !path.isAbsolute(root),
      )
    )
      throw new Error("Invalid runtime dependency protections");
    roots.push(...context.protectedRoots);
  }
  if (env.PASEO_MANAGED_DEPENDENCY_REGISTRY)
    roots.push(...(await maintenanceProtectedRoots(env.PASEO_MANAGED_DEPENDENCY_REGISTRY)));
  return [...new Set(roots)];
}
async function maintenanceProtectedRoots(registry: string): Promise<string[]> {
  if (
    !path.isAbsolute(registry) ||
    path.resolve(registry) !== registry ||
    path.basename(registry) !== "managed-worktrees"
  )
    throw new Error("Invalid runtime maintenance registry");
  const control = path.dirname(registry);
  const directory = await lstat(control);
  if (
    !directory.isDirectory() ||
    directory.isSymbolicLink() ||
    directory.uid !== process.getuid?.() ||
    directory.mode & 0o077 ||
    (await realpath(control)) !== control
  )
    throw new Error("Unsafe runtime maintenance control");
  const file = await open(
    path.join(control, "config.json"),
    constants.O_RDONLY | constants.O_NOFOLLOW,
  );
  try {
    const stat = await file.stat();
    if (
      !stat.isFile() ||
      stat.nlink !== 1 ||
      stat.uid !== process.getuid?.() ||
      stat.mode & 0o077 ||
      (await realpath(path.join(control, "config.json"))) !== path.join(control, "config.json")
    )
      throw new Error("Unsafe runtime maintenance configuration");
    const config = JSON.parse(await file.readFile("utf8"));
    const available = [
      config.home,
      config.userData,
      config.releases,
      control,
      ...(config.selfDevelopmentPolicy?.protectedRoots ?? []),
    ];
    if (available.some((root) => typeof root !== "string" || !path.isAbsolute(root)))
      throw new Error("Invalid runtime maintenance protections");
    return available as string[];
  } finally {
    await file.close();
  }
}

function validateRecipeRecords(options: {
  configured: BoundProjectDependencyRecipe;
  serverId: string;
  task: PersistedWorkspaceRecord | null;
  project: PersistedProjectRecord | null;
}) {
  const { configured, task, project } = options;
  if (!task)
    throw new TaskDependencySetupError(
      "task_missing",
      "The selected task is no longer registered. Reopen it or create a new task from the project.",
    );
  if (task.archivedAt)
    throw new TaskDependencySetupError(
      "task_archived",
      "The selected task is archived. Restore the task or create a new one; the original source can remain archived.",
    );
  if (task.untrustedSource)
    throw new TaskDependencySetupError(
      "task_untrusted",
      "The selected task is marked untrusted. Open a task from the registered project before preparing dependencies.",
    );
  if (task.workspacePurpose !== "task")
    throw new TaskDependencySetupError(
      "task_not_owned",
      "Select the Paseo task workspace, not the project's source workspace.",
    );
  if (options.serverId !== configured.serverId)
    throw new TaskDependencySetupError(
      "recipe_host_mismatch",
      "The dependency recipe belongs to another Paseo host. Use the owning host or configure this host's project recipe.",
    );
  if (task.projectId !== configured.projectId)
    throw new TaskDependencySetupError(
      "project_mismatch",
      "The task and dependency recipe belong to different projects. Select the matching project recipe.",
    );
  if (!project)
    throw new TaskDependencySetupError(
      "project_missing",
      "The task's original project is not registered. Restore that project registration and retry; a source conversation is not required.",
    );
  if (project.archivedAt)
    throw new TaskDependencySetupError(
      "project_archived",
      "The project itself is archived. Restore the project before preparing a task; its original source workspace or conversation need not be restored.",
    );
  if (task.mainRepoRoot !== configured.sourceRoot || project.rootPath !== configured.sourceRoot)
    throw new TaskDependencySetupError(
      "project_path_mismatch",
      "The registered project path and recipe source path differ. Open the original project or revalidate its dependency recipe before retrying.",
    );
  return task;
}

// Mutable source workspace inventory is not project identity. Old wire/config readers
// still require sourceWorkspaceId; keep accepting it, but exclude it from new binding digests.
export function projectDependencyRecipeAuthority(
  configured: BoundProjectDependencyRecipe | null | undefined,
  projectScoped = false,
) {
  if (configured == null) return configured;
  const { sourceWorkspaceId: _legacySource, ...projectRecipe } = configured;
  return createHash("sha256")
    .update(JSON.stringify(projectScoped ? projectRecipe : configured))
    .digest("hex");
}

export function sameResolvedProjectDependencyRecipe(
  expected: Awaited<ReturnType<typeof resolveProjectDependencyRecipe>>,
  observed: Awaited<ReturnType<typeof resolveProjectDependencyRecipe>>,
) {
  if (!expected?.projectId || !observed?.projectId) return isDeepStrictEqual(expected, observed);
  const { sourceWorkspaceId: _expectedHint, ...expectedScope } = expected;
  const { sourceWorkspaceId: _observedHint, ...observedScope } = observed;
  return isDeepStrictEqual(expectedScope, observedScope);
}

async function exactRecipeProtection(
  sourceRoot: string,
  releases: string,
  cwd: string,
  env?: NodeJS.ProcessEnv,
) {
  for (const directory of [sourceRoot, releases]) {
    if (!path.isAbsolute(directory) || (await realpath(directory).catch(() => null)) !== directory)
      throw new TaskDependencySetupError(
        "donor_path_unavailable",
        "The verified dependency donor or source path is missing or redirected. Reconnect the original donor and retry.",
      );
  }
  const protectionFailure = () =>
    new TaskDependencySetupError(
      "host_protection_unavailable",
      "The host's dependency protection paths could not be verified. Reconnect the configured host storage before retrying; no files were prepared.",
    );
  const runtimeRoots = await runtimeDependencyProtectedRoots(env).catch(() => {
    throw protectionFailure();
  });
  for (const root of runtimeRoots) {
    const canonical = await realpath(root).catch(() => {
      throw protectionFailure();
    });
    if (
      canonical !== sourceRoot &&
      (cwd === canonical ||
        cwd.startsWith(canonical + path.sep) ||
        canonical.startsWith(cwd + path.sep))
    )
      throw new TaskDependencySetupError(
        "protected_path_overlap",
        "The task overlaps protected host data. Create a registered task in the separate task workspace location.",
      );
  }
  return runtimeRoots;
}

function scopedRecipeAuthority(
  configured: BoundProjectDependencyRecipe,
  record: PersistedWorkspaceRecord,
  externalFingerprint?: string,
) {
  // Existing issued generations are never silently converted to project scope.
  return record.managedDependencyPreparation && !record.managedDependencyPreparation.projectId
    ? { recipeFingerprint: projectDependencyRecipeAuthority(configured) ?? undefined }
    : {
        projectId: configured.projectId,
        recipeFingerprint:
          externalFingerprint ?? projectDependencyRecipeAuthority(configured, true) ?? undefined,
      };
}

function rejectMissingPinnedTaskRecipe(record: PersistedWorkspaceRecord | null): void {
  if (
    record?.externalTaskPlacement ||
    record?.externalDependencyDonor ||
    record?.externalOwnerTaskOrigin
  )
    throw new TaskDependencySetupError(
      "recipe_invalid",
      "This task is bound to external storage and needs its registered project donor; no internal or legacy fallback was used.",
    );
}

/** Undefined permits pre-registry lab configuration only on hosts without any registered recipes. */
export function selectProjectDependencyRecipe(
  config: Pick<MutableDaemonConfig, "projectDependencyRecipe" | "projectDependencyRecipes">,
  projectId: string | undefined,
  serverId: string | undefined,
): BoundProjectDependencyRecipe | null | undefined {
  const { projectDependencyRecipes: recipes, projectDependencyRecipe: legacy } = config;
  const recipe =
    projectId && recipes && Object.hasOwn(recipes, projectId) ? recipes[projectId] : legacy;
  if (recipe && serverId && recipe.projectId === projectId && recipe.serverId === serverId)
    return recipe;
  return recipes === undefined && legacy === undefined ? undefined : null;
}

/** Donor data is project-bound; the registered task and canonical repository grant scope. */
export async function resolveProjectDependencyRecipe(options: {
  configured: BoundProjectDependencyRecipe | null | undefined;
  registry: WorkspaceRegistry;
  projects: ProjectRegistry;
  workspaceId: string;
  serverId: string;
  protectedRoots: string[];
  env?: NodeJS.ProcessEnv;
}): Promise<
  | {
      recipe: ProjectDependencyRecipe;
      protectedRoots: string[];
      sourceWorkspaceId?: string;
      recipeFingerprint?: string;
      projectId?: string;
    }
  | undefined
> {
  if (options.configured == null)
    rejectMissingPinnedTaskRecipe(await options.registry.get(options.workspaceId));
  if (options.configured === undefined) {
    try {
      return configuredProjectDependencyRecipe(options.env);
    } catch {
      throw new TaskDependencySetupError(
        "recipe_invalid",
        "The host's legacy dependency recipe is malformed. Configure a verified donor for the registered project before retrying.",
      );
    }
  }
  if (options.configured === null) return;
  const parsed = ProjectDependencyRecipeSchema.safeParse(options.configured);
  if (!parsed.success)
    throw new TaskDependencySetupError(
      "recipe_invalid",
      "The selected project dependency recipe is malformed. Reconfigure its host, project, source and sealed donor; no fallback was used.",
    );
  const configured = parsed.data;
  const task = await options.registry.get(options.workspaceId);
  const project = await options.projects.get(configured.projectId);
  const record = validateRecipeRecords({ configured, serverId: options.serverId, task, project });
  await assertWorkspaceTaskStorage(record);
  const pinnedExternal = resolvePinnedExternalTaskRecipe(
    { ...record, projectId: configured.projectId },
    {
      projectId: configured.projectId,
      hostId: configured.serverId,
      donor: configured.donor,
      internalFingerprint: projectDependencyRecipeAuthority(configured, true)!,
    },
    (project?.projectStorageLocations?.locations ?? []).map(({ placement }) => placement),
  );
  const releases = pinnedExternal?.releases ?? configured.releases;

  // Check the mount separately so a disconnected SSD is not reported as a bad Git identity.
  for (const directory of [configured.sourceRoot, releases]) {
    const volume = /^\/Volumes\/([^/]+)\//.exec(directory)?.[1];
    if (!volume) continue;
    await lstat(path.join("/Volumes", volume)).catch((cause: NodeJS.ErrnoException) => {
      if (cause.code !== "ENOENT") throw cause;
      throw new TaskDependencySetupError(
        "donor_path_unavailable",
        "Reconnect the project's registered external volume before preparing dependencies.",
        { cause },
      );
    });
  }

  const actual = await taskDependencyIdentity(record, options.serverId);
  const sourceRepository = await repository({ cwd: configured.sourceRoot }).catch((cause) => {
    throw new TaskDependencySetupError(
      "repository_identity_changed",
      "The original project repository cannot be verified at its configured path. Restore the exact repository before retrying.",
      { cause },
    );
  });
  if (actual.repository !== configured.repository || sourceRepository !== configured.repository)
    throw new TaskDependencySetupError(
      "repository_identity_changed",
      "The task or project Git identity no longer matches the verified recipe. Revalidate the recipe for the original project; no dependencies were prepared.",
    );
  const runtimeRoots = await exactRecipeProtection(
    configured.sourceRoot,
    releases,
    record.cwd,
    options.env,
  );
  return {
    recipe: {
      releases,
      donor: pinnedExternal?.donor ?? configured.donor,
      metadataEquivalentDependencies: configured.metadataEquivalentDependencies,
    },
    protectedRoots: [...new Set([...options.protectedRoots, ...runtimeRoots])],
    sourceWorkspaceId: configured.sourceWorkspaceId,
    ...scopedRecipeAuthority(configured, record, pinnedExternal?.recipeFingerprint),
  };
}

/** Owner's existing setup action can finish an issued preparation even if a
 * restart lost its status. This admits the verified dependency phase only. */
export function canFinishIssuedNativeTaskSetup(options: {
  workspace: PersistedWorkspaceRecord;
  serverId: string | undefined;
  running: boolean;
}) {
  const { workspace, serverId, running } = options;
  const preparation = workspace.managedDependencyPreparation;
  return Boolean(
    !running &&
    serverId &&
    isRegisteredInternalTaskDependencyScope(workspace, serverId) &&
    !workspace.taskCompletion &&
    !workspace.taskFinalization &&
    preparation?.state === "issued" &&
    preparation.writerState === "closed" &&
    preparation.serverId === serverId &&
    preparation.workspaceId === workspace.workspaceId &&
    preparation.projectId === workspace.projectId &&
    preparation.root === workspace.worktreeRoot &&
    preparation.root === workspace.cwd,
  );
}

export function canRetryNativeTaskSetup(options: {
  workspace: PersistedWorkspaceRecord;
  serverId: string | undefined;
  running: boolean;
}) {
  const { workspace, serverId, running } = options;
  if (!serverId || !isRegisteredInternalTaskDependencyScope(workspace, serverId)) return false;
  if (
    (workspace.taskCompletion && workspace.taskCompletion.state !== "invalidated") ||
    (workspace.taskFinalization && workspace.taskFinalization.phase !== "invalidated")
  )
    throw new Error("Task completion or finalization is in progress");
  const preparation = workspace.managedDependencyPreparation;
  if (running || (preparation && preparation.writerState !== "closed"))
    throw new Error("Task setup is still running or dependency writer closure is unconfirmed");
  if (
    preparation &&
    (preparation.workspaceId !== workspace.workspaceId ||
      preparation.serverId !== serverId ||
      preparation.root !== workspace.worktreeRoot)
  )
    throw new Error("Task dependency preparation identity changed");
  return true; // Execution still revalidates source, recipe, root identity and the issued generation.
}

function assertCurrentRecipe(current?: () => boolean) {
  if (current && !current())
    throw new TaskDependencySetupError(
      "recipe_changed",
      "The verified project dependency recipe changed during setup. Recheck the matching project and donor before retrying.",
    );
}

function assertPreparationNotCanceled(signal: AbortSignal, writerClosed = false) {
  if (signal.aborted)
    throw new TaskDependencySetupError(
      "setup_canceled",
      writerClosed
        ? "Dependency setup was canceled before its result could be recorded. The writer has closed; retry the same task."
        : "Dependency setup was canceled before preparation started.",
    );
}

function matchesIssuedPreparation(
  observed: PersistedWorkspaceRecord["managedDependencyPreparation"],
  expected: NonNullable<PersistedWorkspaceRecord["managedDependencyPreparation"]>,
) {
  if (!observed || observed.state !== "issued") return false;
  return isDeepStrictEqual(
    { ...observed, writerState: undefined },
    { ...expected, writerState: undefined },
  );
}

function trustedKernelRecovery(
  options: Parameters<typeof prepareRegisteredTaskDependencies>[0],
  preparation: NonNullable<PersistedWorkspaceRecord["managedDependencyPreparation"]>,
) {
  if (process.platform !== "darwin" || options.entry !== undefined) return undefined;
  return async () => {
    assertPreparationNotCanceled(options.signal, true);
    await options.validateCurrent?.();
    assertCurrentRecipe(options.current);
    const record = await options.registry.get(options.workspaceId);
    if (
      !record ||
      record.archivedAt ||
      record.untrustedSource ||
      !matchesIssuedPreparation(record.managedDependencyPreparation, preparation) ||
      record.managedDependencyPreparation?.writerState !== "running"
    )
      throw new Error("Exact dependency setup admission changed before retry");
  };
}

export async function prepareRegisteredTaskDependencies(options: {
  registry: WorkspaceRegistry;
  serverId: string;
  workspaceId: string;
  home: string;
  signal: AbortSignal;
  recipe: ProjectDependencyRecipe;
  protectedRoots: string[];
  sourceWorkspaceId?: string;
  projectId?: string;
  recipeFingerprint?: string;
  current?: () => boolean;
  validateCurrent?: () => Promise<void>;
  entry?: string;
  onBlocked?: (reason: string) => void;
}) {
  assertPreparationNotCanceled(options.signal);
  await options.validateCurrent?.();
  const preparation = await issueTaskDependencyPreparation(
    options.registry,
    options.serverId,
    options.workspaceId,
    {
      recipeFingerprint: options.recipeFingerprint,
      sourceWorkspaceId: options.sourceWorkspaceId,
      projectId: options.projectId,
    },
  );
  if (
    !preparation.projectId &&
    options.sourceWorkspaceId &&
    preparation.sourceWorkspaceId !== options.sourceWorkspaceId
  )
    throw new Error("Project recipe source differs from the issued preparation");
  assertCurrentRecipe(options.current);
  if (preparation.state === "prepared") {
    await taskDependencyReceiptFingerprint(options.registry, options.serverId, preparation.root);
    await options.validateCurrent?.();
    assertCurrentRecipe(options.current);
    return;
  }
  const context = {
    preparation,
    recipe: options.recipe,
    protectedRoots: [
      ...new Set([options.home, options.recipe.releases, ...options.protectedRoots]),
    ],
  };
  const directory = path.join(options.home, "dependency-preparations");
  await mkdir(directory, { recursive: true, mode: 0o700 });
  if ((await realpath(directory)) !== directory)
    throw new Error("Preparation context directory must not be an alias");
  const file = path.join(directory, preparation.preparationId + ".json");
  const bytes = JSON.stringify(context);
  try {
    try {
      const existing = await lstat(file);
      if (
        !existing.isFile() ||
        existing.isSymbolicLink() ||
        existing.nlink !== 1 ||
        (existing.mode & 0o777) !== 0o600 ||
        (await readFile(file, "utf8")) !== bytes
      )
        throw new Error("Server preparation context changed");
      throw Object.assign(new Error("Existing context"), { code: "EEXIST" });
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
    }
    const handle = await open(file + ".pending", "wx", 0o600);
    try {
      await handle.writeFile(bytes);
      await handle.sync();
    } finally {
      await handle.close();
    }
    await rename(file + ".pending", file);
    const directoryHandle = await open(directory, "r");
    try {
      await directoryHandle.sync();
    } finally {
      await directoryHandle.close();
    }
  } catch (error) {
    if (
      (error as NodeJS.ErrnoException).code !== "EEXIST" ||
      (await readFile(file, "utf8")) !== bytes
    )
      throw error;
  }
  // Fixed build-emitted entry; repository contents cannot choose executable code.
  const entry =
    options.entry ??
    fileURLToPath(
      new URL(
        "../../scripts/managed-dependencies/project-dependency-preparation.mjs",
        import.meta.url,
      ),
    );
  await hostWorkload.run(
    "dependencies",
    options.signal,
    async () => {
      await options.validateCurrent?.();
      assertCurrentRecipe(options.current);
      assertPreparationNotCanceled(options.signal);
      await runAdmittedKernelWorker(options, preparation, entry, file);
    },
    { cwd: preparation.root },
  );
  assertPreparationNotCanceled(options.signal, true);
  await options.validateCurrent?.();
  assertCurrentRecipe(options.current);
  await publishPreparedDependencyReceipt(options, preparation);
}

async function runAdmittedKernelWorker(
  options: Parameters<typeof prepareRegisteredTaskDependencies>[0],
  preparation: NonNullable<PersistedWorkspaceRecord["managedDependencyPreparation"]>,
  entry: string,
  file: string,
) {
  const updateWriter = (
    state: "running" | "unknown" | "closed",
    prior: "running" | "closed" | "unknown",
  ) =>
    options.registry.update(options.workspaceId, (record) =>
      matchesIssuedPreparation(record.managedDependencyPreparation, preparation) &&
      (record.managedDependencyPreparation?.writerState ?? "closed") === prior
        ? { ...record, managedDependencyPreparation: { ...preparation, writerState: state } }
        : record,
    );
  let didClaim = false;
  const started = await options.registry.update(options.workspaceId, (record) => {
    if (
      !matchesIssuedPreparation(record.managedDependencyPreparation, preparation) ||
      (record.managedDependencyPreparation?.writerState ?? "closed") !== "closed"
    )
      return record;
    didClaim = true;
    return { ...record, managedDependencyPreparation: { ...preparation, writerState: "running" } };
  });
  if (
    !didClaim ||
    !matchesIssuedPreparation(started?.managedDependencyPreparation, preparation) ||
    started?.managedDependencyPreparation?.writerState !== "running"
  )
    throw new Error("Dependency writer admission changed");
  let blockedWrite: Promise<unknown> | undefined;
  try {
    await runProjectPreparation(
      entry,
      file,
      options.signal,
      (reason) => {
        blockedWrite ??= updateWriter("unknown", "running").catch(() => {});
        options.onBlocked?.(reason);
      },
      undefined,
      trustedKernelRecovery(options, preparation),
    );
  } finally {
    // An unproved native lifetime never settles the runner. Wait for any
    // delivered notice before attempting the scoped, non-overwriting CAS.
    await blockedWrite;
    await updateWriter("closed", blockedWrite ? "unknown" : "running");
  }
}

async function publishPreparedDependencyReceipt(
  options: Parameters<typeof prepareRegisteredTaskDependencies>[0],
  preparation: Awaited<ReturnType<typeof issueTaskDependencyPreparation>>,
) {
  try {
    await finishTaskDependencyPreparation(
      options.registry,
      options.serverId,
      options.workspaceId,
      preparation,
      options.current,
    );
  } catch (cause) {
    if (cause instanceof TaskDependencySetupError) throw cause;
    throw new TaskDependencySetupError(
      "receipt_publish",
      "Server receipt publication failure: the exact prepared generation could not be recorded. Preserve the checkout and retry the same task without copying or reinstalling dependencies.",
      { cause },
    );
  }
}
