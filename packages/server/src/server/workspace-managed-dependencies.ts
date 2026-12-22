import { assertWorkspaceTaskStorage } from "./project-worktree-volume.js";
import { isDeepStrictEqual, promisify } from "node:util";
import { execFile } from "node:child_process";
import { fileURLToPath } from "node:url";
import { createHash, randomUUID } from "node:crypto";
import { lstat, realpath } from "node:fs/promises";
import path from "node:path";
import type {
  ManagedDependencyPreparation,
  PersistedWorkspaceRecord,
  WorkspaceRegistry,
} from "./workspace-registry.js";
import { repository } from "./development-review.js";
import { runGitCommand } from "../utils/run-git-command.js";

const hash = (bytes: string) => createHash("sha256").update(bytes).digest("hex");
export type TaskDependencySetupCode =
  | "task_missing"
  | "task_archived"
  | "task_untrusted"
  | "task_not_owned"
  | "task_host_mismatch"
  | "worktree_identity_changed"
  | "worktree_branch_changed"
  | "repository_identity_changed"
  | "recipe_host_mismatch"
  | "project_missing"
  | "project_archived"
  | "project_mismatch"
  | "project_path_mismatch"
  | "donor_path_unavailable"
  | "protected_path_overlap"
  | "protected_path_unavailable"
  | "legacy_source_unavailable"
  | "task_path"
  | "filesystem_permission"
  | "scratch_active"
  | "scratch_probe_failed"
  | "scratch_unconfirmed"
  | "prior_tree"
  | "inputs_changed"
  | "preparation_build_unverified"
  | "donor_invalid"
  | "disk_reserve"
  | "clone_failed"
  | "receipt_publish"
  | "donor_or_clone"
  | "setup_canceled"
  | "setup_timeout"
  | "setup_worker_unavailable"
  | "recipe_changed"
  | "recipe_unavailable"
  | "nested_project"
  | "recipe_invalid"
  | "host_protection_unavailable";

export class TaskDependencySetupError extends Error {
  constructor(
    readonly code: TaskDependencySetupCode,
    message: string,
    options?: ErrorOptions,
  ) {
    super(`Task dependency preparation: ${message}`, options);
    this.name = "TaskDependencySetupError";
  }
}

/** Dependency setup uses the registered local Git checkout, not a historical
 * creator as an authorization token. Do not use this for task ownership or cleanup. */
export function isRegisteredInternalTaskDependencyScope(
  record: PersistedWorkspaceRecord,
  serverId: string,
): boolean {
  return Boolean(
    serverId &&
    !record.externalOwnerTaskOrigin &&
    !record.archivedAt &&
    !record.untrustedSource &&
    record.isPaseoOwnedWorktree &&
    record.workspacePurpose === "task" &&
    record.kind === "worktree" &&
    record.parentWorkspaceId &&
    record.parentWorkspaceId !== record.workspaceId &&
    (!record.creatorAgent || record.creatorAgent.serverId === serverId),
  );
}

function assertOwnedTask(record: PersistedWorkspaceRecord, serverId: string) {
  if (record.archivedAt)
    throw new TaskDependencySetupError(
      "task_archived",
      "The selected task is archived; restore it or start a new registered task workspace.",
    );
  if (record.untrustedSource)
    throw new TaskDependencySetupError(
      "task_untrusted",
      "The selected task source is untrusted. Reopen the task from its registered project; dependencies were not prepared.",
    );
  if (record.externalOwnerTaskOrigin) {
    if (record.externalOwnerTaskOrigin.hostId !== serverId)
      throw new TaskDependencySetupError(
        "task_host_mismatch",
        "The owner-created task is bound to a different host.",
      );
    if (
      record.externalOwnerTaskOrigin.kind !== "authenticated-owner" ||
      !record.externalTaskPlacement ||
      !record.externalDependencyDonor ||
      record.creatorAgent ||
      record.parentWorkspaceId ||
      !record.isPaseoOwnedWorktree ||
      record.workspacePurpose !== "task" ||
      record.kind !== "worktree"
    ) {
      throw new TaskDependencySetupError(
        "task_not_owned",
        "The owner-created task has no verified external scope.",
      );
    }
    return;
  }
  if (record.creatorAgent && record.creatorAgent.serverId !== serverId)
    throw new TaskDependencySetupError(
      "task_host_mismatch",
      "This task is registered to a different host. Retry from its owning host.",
    );
  if (!isRegisteredInternalTaskDependencyScope(record, serverId))
    throw new TaskDependencySetupError(
      "task_not_owned",
      "Dependency preparation requires a Paseo-owned task workspace; select a task, not the project source.",
    );
}

export async function taskDependencyIdentity(record: PersistedWorkspaceRecord, serverId: string) {
  assertOwnedTask(record, serverId);
  if (record.externalOwnerTaskOrigin) await assertWorkspaceTaskStorage(record);
  const root = record.worktreeRoot;
  const sourceRoot = record.mainRepoRoot;
  if (
    !root ||
    !sourceRoot ||
    record.cwd !== root ||
    root === sourceRoot ||
    sourceRoot.startsWith(root + path.sep)
  )
    throw new TaskDependencySetupError(
      "worktree_identity_changed",
      "The registered task path no longer identifies its private worktree. Reopen the registered task without moving the checkout.",
    );
  if (!record.branch || record.branch === "main")
    throw new TaskDependencySetupError(
      "worktree_branch_changed",
      "The registered task branch is missing or points at main. Select the task's own registered branch.",
    );
  let stat;
  try {
    stat = await lstat(root);
    if (!stat.isDirectory() || stat.isSymbolicLink() || (await realpath(root)) !== root)
      throw Error("Not a canonical task directory");
  } catch (cause) {
    throw new TaskDependencySetupError(
      "worktree_identity_changed",
      "The registered task directory is missing or redirected. Reopen its exact original workspace.",
      { cause },
    );
  }
  const branch = await runGitCommand(["symbolic-ref", "--short", "HEAD"], { cwd: root }).catch(
    () => null,
  );
  if (branch?.stdout.trim() !== record.branch)
    throw new TaskDependencySetupError(
      "worktree_branch_changed",
      "The current Git branch does not match the registered task branch. Switch back to the task branch before retrying.",
    );
  const registered = await runGitCommand(["worktree", "list", "--porcelain", "-z"], {
    cwd: sourceRoot,
  }).catch(() => null);
  const match = registered?.stdout.split("\0\0").some((entry) => {
    const lines = entry.split("\0");
    return (
      lines.includes(`worktree ${root}`) && lines.includes(`branch refs/heads/${record.branch}`)
    );
  });
  if (!match)
    throw new TaskDependencySetupError(
      "worktree_identity_changed",
      "Git no longer registers this exact task path and branch in the selected project. Reopen or create a task from that project.",
    );
  const repo = await repository(record).catch((cause) => {
    throw new TaskDependencySetupError(
      "repository_identity_changed",
      "The task's Git repository identity changed; dependency preparation was refused.",
      { cause },
    );
  });
  return {
    root,
    rootDev: stat.dev,
    rootIno: stat.ino,
    sourceRoot,
    repository: repo,
    branch: record.branch,
  };
}
interface NativeReceipt {
  value: {
    schemaVersion: number;
    root: string;
    preparationId: string;
    generation: number;
    donor: unknown;
    inputs: unknown;
    entries: unknown;
  };
  sha256: string;
  dev: number;
  ino: number;
}

export async function readTaskDependencyReceipt(root: string): Promise<NativeReceipt> {
  // Use the same trusted worker module for the input format, bounds and physical
  // file proof. Source execution loads the repository copy used by the builder.
  const modulePath = import.meta.url.endsWith(".ts")
    ? "../../../../scripts/project-dependency-preparation.mjs"
    : "../../scripts/managed-dependencies/project-dependency-preparation.mjs";
  const { readProjectDependencyReceipt } = (await import(
    new URL(modulePath, import.meta.url).href
  )) as {
    readProjectDependencyReceipt(file: string): Promise<NativeReceipt>;
  };
  return readProjectDependencyReceipt(path.join(root, ".managed-dependencies.json"));
}
async function bound(
  registry: WorkspaceRegistry,
  serverId: string,
  record: PersistedWorkspaceRecord,
) {
  const prep = record.managedDependencyPreparation;
  if (!prep || prep.serverId !== serverId || prep.workspaceId !== record.workspaceId)
    throw new Error("Task has no server-issued dependency preparation");
  requireOwnerProjectPreparation(record, prep);
  const actual = await taskDependencyIdentity(record, serverId);
  for (const key of Object.keys(actual) as (keyof typeof actual)[])
    if (prep[key] !== actual[key]) throw new Error("Task dependency preparation identity changed");
  if (prep.projectId !== undefined) {
    if (
      prep.projectId !== record.projectId ||
      (await repository({ cwd: prep.sourceRoot })) !== prep.repository
    )
      throw new Error("Task dependency preparation project changed");
  } else {
    // COMPAT(legacyDependencySource): added after v0.16.11; review after 2027-05-20.
    // Retain until old source-bound receipts are retired; never silently upgrade their proof.
    const source = await registry.get(prep.sourceWorkspaceId);
    if (
      !source ||
      source.archivedAt ||
      source.untrustedSource ||
      source.cwd !== prep.sourceRoot ||
      (await repository(source).catch(() => null)) !== prep.repository
    )
      throw new TaskDependencySetupError(
        "legacy_source_unavailable",
        "This older dependency attempt is bound to its original source workspace, which is no longer available. Restore the exact original source registration and retry, or create a new task from the same project. Existing files and dependency proof were kept.",
      );
  }
  return prep;
}

function assertPreparationBinding(
  preparation: ManagedDependencyPreparation,
  binding?: { recipeFingerprint?: string; sourceWorkspaceId?: string; projectId?: string },
) {
  if (preparation.projectId !== binding?.projectId) {
    if (preparation.projectId === undefined)
      throw new TaskDependencySetupError(
        "legacy_source_unavailable",
        "Dependency preparation scope changed. This legacy attempt cannot adopt a new project recipe: restore the original source binding or create a fresh task from the same project. Existing files were kept.",
      );
    throw new Error(
      "Project dependency preparation scope changed; existing preparation cannot adopt it",
    );
  }
  if (
    preparation.projectId === undefined &&
    binding?.sourceWorkspaceId &&
    preparation.sourceWorkspaceId !== binding.sourceWorkspaceId
  )
    throw new Error("Project recipe source differs from the issued preparation");
  if (preparation.recipeFingerprint !== binding?.recipeFingerprint) {
    if (preparation.projectId === undefined)
      throw new TaskDependencySetupError(
        "legacy_source_unavailable",
        "Project dependency recipe changed. Restore the exact previous recipe and source binding to retry this older attempt, or create a fresh task from the same project. Existing files were kept.",
      );
    throw new Error("Project dependency recipe changed; existing preparation cannot adopt it");
  }
}

function requireOwnerProjectPreparation(
  record: PersistedWorkspaceRecord,
  binding: { recipeFingerprint?: string; projectId?: string } | undefined,
) {
  if (
    record.externalOwnerTaskOrigin &&
    (binding?.projectId !== record.projectId ||
      !/^[a-f0-9]{64}$/.test(binding.recipeFingerprint ?? ""))
  ) {
    throw new TaskDependencySetupError(
      "recipe_invalid",
      "An owner-created external task requires its exact project-bound setup recipe.",
    );
  }
}

/** Invoked under the existing setup admission, before any preparation child starts. */
export async function issueTaskDependencyPreparation(
  registry: WorkspaceRegistry,
  serverId: string,
  workspaceId: string,
  binding?: { recipeFingerprint?: string; sourceWorkspaceId?: string; projectId?: string },
) {
  const recipeFingerprint = binding?.recipeFingerprint;
  const record = await registry.get(workspaceId);
  if (!record) throw new Error("Task workspace missing");
  requireOwnerProjectPreparation(record, binding);
  if (record.managedDependencyPreparation) {
    assertPreparationBinding(record.managedDependencyPreparation, binding);
    if (
      record.managedDependencyPreparation.writerState &&
      record.managedDependencyPreparation.writerState !== "closed"
    )
      throw new Error(
        "Previous dependency writer closure is unconfirmed; task setup remains blocked",
      );
    await bound(registry, serverId, record);
    return record.managedDependencyPreparation;
  }
  const actual = await taskDependencyIdentity(record, serverId);
  let sourceWorkspaceId: string;
  if (binding?.projectId !== undefined) {
    if (
      binding.projectId !== record.projectId ||
      !binding.recipeFingerprint ||
      (await repository({ cwd: actual.sourceRoot })) !== actual.repository
    )
      throw new Error("Task dependency preparation project changed");
    // The configured source ID is retained for old readers, never resolved as authority.
    sourceWorkspaceId = binding.sourceWorkspaceId ?? workspaceId;
  } else {
    const parent = await registry.get(record.parentWorkspaceId!);
    const sources = await registry.listActive();
    const source = sources.find(
      (candidate) =>
        candidate.workspaceId !== workspaceId &&
        (!binding?.sourceWorkspaceId || candidate.workspaceId === binding.sourceWorkspaceId) &&
        candidate.cwd === actual.sourceRoot &&
        ((parent?.developmentSourceIds?.includes(candidate.workspaceId) &&
          parent.developmentSourceIdentities?.[candidate.workspaceId] === actual.repository) ||
          parent?.workspaceId === candidate.workspaceId),
    );
    if (!source || (await repository(source)) !== actual.repository)
      throw new TaskDependencySetupError(
        "legacy_source_unavailable",
        "Legacy dependency configuration requires an active registered source workspace. Configure a project-bound dependency recipe, or reopen the original source registration before retrying.",
      );
    sourceWorkspaceId = source.workspaceId;
  }
  const prep: ManagedDependencyPreparation = {
    ...actual,
    serverId,
    workspaceId,
    sourceWorkspaceId,
    ...(binding?.projectId ? { projectId: binding.projectId } : {}),
    generation: 1,
    preparationId: randomUUID(),
    state: "issued",
    writerState: "closed",
    ...(recipeFingerprint ? { recipeFingerprint } : {}),
  };
  await registry.update(workspaceId, (current) => {
    if (current.managedDependencyPreparation) throw new Error("Task preparation already issued");
    return { ...current, managedDependencyPreparation: prep };
  });
  return (await registry.get(workspaceId))!.managedDependencyPreparation!;
}

/** Only the server calls this after its admitted producer has verified successful CoW preparation. */
export async function finishTaskDependencyPreparation(
  registry: WorkspaceRegistry,
  serverId: string,
  workspaceId: string,
  expected: ManagedDependencyPreparation,
  current?: () => boolean,
) {
  const record = await registry.get(workspaceId);
  if (!record) throw new Error("Task workspace missing");
  const prep = await bound(registry, serverId, record);
  if (!isDeepStrictEqual(prep, expected)) throw new Error("Task preparation generation changed");
  const proof = await readTaskDependencyReceipt(prep.root);
  const value = proof.value;
  if (
    value.schemaVersion !== 1 ||
    value.root !== prep.root ||
    value.preparationId !== prep.preparationId ||
    value.generation !== prep.generation ||
    !value.donor ||
    !value.inputs ||
    !value.entries
  )
    throw new Error("Producer receipt does not match the issued task preparation");
  await registry.update(workspaceId, (currentRecord) => {
    if (current && !current()) throw new Error("Project dependency recipe changed");
    if (!isDeepStrictEqual(currentRecord.managedDependencyPreparation, expected))
      throw new Error("Task preparation changed before publication");
    return {
      ...currentRecord,
      managedDependencyPreparation: {
        ...prep,
        state: "prepared",
        receipt: { sha256: proof.sha256, dev: proof.dev, ino: proof.ino },
      },
    };
  });
}

/** Read an owned prepared receipt; this is not cleanup authority. */
export async function readBoundPreparedTaskDependencyReceipt(
  registry: WorkspaceRegistry,
  serverId: string,
  record: PersistedWorkspaceRecord,
) {
  const preparation = await bound(registry, serverId, record);
  const receipt = await readTaskDependencyReceipt(preparation.root);
  if (
    preparation.state !== "prepared" ||
    !preparation.receipt ||
    preparation.receipt.sha256 !== receipt.sha256 ||
    preparation.receipt.dev !== receipt.dev ||
    preparation.receipt.ino !== receipt.ino
  )
    throw new Error("Dependency receipt differs from the server preparation record");
  return { preparation, receipt };
}

/** Bookkeeping exemption only: normal whole-checkout ownership and retention checks still decide deletion. */
export async function taskDependencyReceiptFingerprint(
  registry: WorkspaceRegistry,
  serverId: string,
  root: string,
) {
  const record = (await registry.listActive()).find((item) => item.worktreeRoot === root);
  if (!record) throw new Error("Dependency receipt has no registered task");
  const { preparation: prep, receipt } = await readBoundPreparedTaskDependencyReceipt(
    registry,
    serverId,
    record,
  );
  return hash(
    JSON.stringify({
      prep,
      receipt: { sha256: receipt.sha256, dev: receipt.dev, ino: receipt.ino },
    }),
  );
}

export interface ProjectDependencyRecipe {
  releases: string;
  donor: { id: string; digest: string };
  metadataEquivalentDependencies?: boolean;
}

/** The host supplies context location and positively closed registered preparation. */
export async function verifyTaskFailedDependencyScratch(
  registry: WorkspaceRegistry,
  serverId: string,
  home: string,
  root: string,
) {
  const record = (await registry.listActive()).find((r) => r.worktreeRoot === root);
  if (!record) throw Error("Registered failed dependency task is unavailable");
  const prep = await bound(registry, serverId, record);
  if (prep.state !== "issued" || prep.writerState !== "closed" || prep.receipt)
    throw Error("Failed dependency writer closure is unconfirmed");
  const modulePath = import.meta.url.endsWith(".ts")
    ? "../../../../scripts/project-dependency-preparation.mjs"
    : "../../scripts/managed-dependencies/project-dependency-preparation.mjs";
  // Keep Electron's physical-files mode inside a short-lived trusted worker,
  // never toggle process.noAsar on the running daemon.
  await promisify(execFile)(
    process.execPath,
    [
      fileURLToPath(new URL(modulePath, import.meta.url)),
      path.join(home, "dependency-preparations", prep.preparationId + ".json"),
      "--inspect-failed-scratch",
      JSON.stringify(prep),
    ],
    { timeout: 300_000, maxBuffer: 8192, env: process.env },
  );
  if (
    !isDeepStrictEqual((await registry.get(record.workspaceId))?.managedDependencyPreparation, prep)
  )
    throw Error("Registered failed preparation changed during inspection");
}
