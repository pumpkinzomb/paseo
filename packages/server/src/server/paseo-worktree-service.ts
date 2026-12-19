import {
  assertOwnerTaskStorageAdmission,
  type OwnerTaskStorageAdmission,
} from "./owner-task-storage-admission.js";
import type { WorkspacePurpose } from "@getpaseo/protocol/messages";
import type { JsonValue } from "@getpaseo/protocol/agent-types";
import type { PluginLifecycle } from "./plugins/lifecycle/index.js";
import type { PluginWorktreeManagerRuntime } from "./plugins/runtime.js";
import { stat } from "node:fs/promises";
import { shareTaskMedia } from "./task-media.js";
import { resolve } from "node:path";

import { selectNewProjectPlacement } from "./project-worktree-volume.js";
import { resolveTaskWorktreeVolume, type TaskWorktreeVolumePorts } from "./task-worktree-volume.js";
import type { WorkspaceGitService } from "./workspace-git-service.js";
import { getRealpathAwareRelativePath } from "../utils/path.js";
import type { PersistedWorkspaceRecord } from "./workspace-registry.js";
import type { WorkspaceProvisioningService } from "./session/workspace-provisioning/workspace-provisioning-service.js";
import {
  createWorktreeCore,
  resolveWorktreeRepoRoot,
  type CreateWorktreeCoreDeps,
  type CreateWorktreeCoreInput,
} from "./worktree-core.js";
import {
  mapWorkspaceRelativeCwdToWorktree,
  rollbackCreatedPaseoWorktree,
  seedPaseoConfigFile,
  validateBranchSlug,
  type WorktreeConfig,
} from "../utils/worktree.js";
import { getCurrentBranch, localBranchExists, renameCurrentBranch } from "../utils/checkout-git.js";
import {
  markPaseoWorktreeFirstAgentBranchAutoNameAttempted,
  readPaseoWorktreeMetadata,
  writePaseoWorktreeFirstAgentBranchAutoNameMetadata,
  writePaseoWorktreeMetadata,
} from "../utils/worktree-metadata.js";
import type { WorktreeCreationIntent } from "./resolve-worktree-creation-intent.js";
import { resolveFirstAgentPromptTitle } from "./agent/create-agent-title.js";
import { buildAgentBranchNameSeed } from "./agent/prompt-attachments.js";
import type { FirstAgentContext } from "@getpaseo/protocol/messages";
import { runWithGitCommandPriority } from "../utils/run-git-command.js";

export interface FirstAgentSelection {
  provider?: string | null;
  model?: string | null;
  thinkingOptionId?: string | null;
}

export interface CreatePaseoWorktreeInput extends CreateWorktreeCoreInput {
  storageChoice?: "automatic" | "internal";
  /** Non-serializable token issued by the native owner session only. */
  ownerStorageAdmission?: OwnerTaskStorageAdmission;
  firstAgentSelection?: FirstAgentSelection;
  workspaceId?: string;
  projectId?: string;
  title?: string;
  workspacePurpose?: WorkspacePurpose;
  metadata?: Record<string, JsonValue>;
  background?: boolean;
  callerWorkspaceId?: string;
  /** Host-internal provenance, from an authenticated agent tool invocation. */
  delegatedTaskCreatorAgentId?: string;
}

export interface CreatePaseoWorktreeResult {
  worktree: WorktreeConfig;
  intent: WorktreeCreationIntent;
  workspace: PersistedWorkspaceRecord;
  repoRoot: string;
  created: boolean;
}

export type CreatePaseoWorktreeFn = (
  input: CreatePaseoWorktreeInput,
) => Promise<CreatePaseoWorktreeResult>;

export interface AttemptFirstAgentBranchAutoNameResult {
  attempted: boolean;
  renamed: boolean;
  branchName: string | null;
}

export interface CreatePaseoWorktreeDeps extends CreateWorktreeCoreDeps {
  lifecycle?: Pick<PluginLifecycle, "wait" | "before">;
  worktreeManagers?: Pick<
    PluginWorktreeManagerRuntime,
    "hasWorktreeManager" | "createWorktree" | "removeWorktree"
  >;
  workspaceGitService: WorkspaceGitService;
  workspaceProvisioning: Pick<
    WorkspaceProvisioningService,
    "createWorkspaceForWorktree" | "findRegisteredProjectForWorktree"
  >;
  taskWorktreeVolumePorts?: TaskWorktreeVolumePorts;
  probePreferredVolume?: typeof selectNewProjectPlacement;
  /** Native private rollout port; unset until archive/restore and recovery are verified. */
  ownerPlacement?: (
    input: CreatePaseoWorktreeInput & { ownerStorageAdmission: OwnerTaskStorageAdmission },
  ) => Promise<{ kind: "internal" } | { kind: "external"; result: CreatePaseoWorktreeResult }>;
}

export async function createPaseoWorktree(
  input: CreatePaseoWorktreeInput,
  deps: CreatePaseoWorktreeDeps,
): Promise<CreatePaseoWorktreeResult> {
  return runWithGitCommandPriority("high", () => createPaseoWorktreeWithPriority(input, deps));
}

async function createPaseoWorktreeWithPriority(
  input: CreatePaseoWorktreeInput,
  deps: CreatePaseoWorktreeDeps,
): Promise<CreatePaseoWorktreeResult> {
  const external = await placeNativeOwnerWorktree(input, deps.ownerPlacement);
  if (external) return external;
  const placement = await resolveStandardWorktreePlacement(input, deps);
  const workspaceCwdPlan = await planWorkspaceCwdForWorktree(input.cwd, deps.workspaceGitService);
  const createdWorktree = await createWorktreeCore(placement, deps);
  try {
    if (createdWorktree.created) {
      if (
        input.workspacePurpose === "task" &&
        input.delegatedTaskCreatorAgentId &&
        !createdWorktree.untrustedSource &&
        !createdWorktree.worktree.worktreeManagerPluginId
      ) {
        // Unsupported filesystems keep the normal Git checkout.
        await shareTaskMedia(createdWorktree.repoRoot, createdWorktree.worktree.worktreePath).catch(
          () => 0,
        );
      }
      await deps.lifecycle?.wait("worktree.create.after", {
        worktree: {
          path: createdWorktree.worktree.worktreePath,
          branch: createdWorktree.worktree.branchName,
          sourceCheckout: workspaceCwdPlan.sourceCheckout,
          untrusted: Boolean(createdWorktree.untrustedSource),
        },
      });
    }
    await maybeMarkFirstAgentBranchAutoNameEligible({ createdWorktree, input });
    const workspaceCwd = mapWorkspaceRelativeCwdToWorktree({
      relativeWorkspaceCwd: workspaceCwdPlan.relativeWorkspaceCwd,
      targetWorktreePath: createdWorktree.worktree.worktreePath,
    });
    if (!(await isDirectory(workspaceCwd))) {
      throw new Error(`Selected project directory is missing from the worktree: ${workspaceCwd}`);
    }

    if (createdWorktree.created) {
      await seedPaseoConfigFile({
        sourceCwd: workspaceCwdPlan.inputCwd,
        targetCwd: workspaceCwd,
      });
    }
    const workspace = await deps.workspaceProvisioning.createWorkspaceForWorktree({
      sourceCwd: workspaceCwdPlan.inputCwd,
      projectId: input.projectId,
      workspaceId: input.workspaceId,
      repoRoot: createdWorktree.repoRoot,
      cwd: workspaceCwd,
      worktreeRoot: createdWorktree.worktree.worktreePath,
      branch: createdWorktree.worktree.branchName || null,
      baseBranch: createdWorktree.worktree.comparisonBaseRef,
      worktreeManagerPluginId: createdWorktree.worktree.worktreeManagerPluginId ?? null,
      title: input.title?.trim() || resolveFirstAgentPromptTitle(input.firstAgentContext),
      ...(input.workspacePurpose ? { workspacePurpose: input.workspacePurpose } : {}),
      metadata: input.metadata,
      expectsInitialAgent: Boolean(input.firstAgentContext),
      background: input.background,
      callerWorkspaceId: input.callerWorkspaceId,
      delegatedTaskCreatorAgentId: input.delegatedTaskCreatorAgentId,
      untrustedSource: createdWorktree.untrustedSource,
    });

    deps.github.invalidate({ cwd: createdWorktree.worktree.worktreePath });

    return {
      worktree: createdWorktree.worktree,
      intent: createdWorktree.intent,
      workspace,
      repoRoot: createdWorktree.repoRoot,
      created: createdWorktree.created,
    };
  } catch (error) {
    if (!createdWorktree.created) {
      throw error;
    }
    return rollbackCreatedPaseoWorktree(
      {
        cwd: createdWorktree.repoRoot,
        worktreePath: createdWorktree.worktree.worktreePath,
        teardownCwds: [],
        paseoHome: input.paseoHome,
        worktreesBaseRoot: placement.worktreesRoot,
        worktreeManagers: deps.worktreeManagers,
        worktreeManagerPluginId: createdWorktree.worktree.worktreeManagerPluginId ?? null,
        removeReason: "rollback",
        untrusted: Boolean(createdWorktree.untrustedSource),
      },
      error,
    );
  }
}

/** Ordinary delegated worktrees are real Git checkouts, not donor-backed
 * native owner tasks. They can still use the same registered volume. */
async function resolveStandardWorktreePlacement(
  input: CreatePaseoWorktreeInput,
  deps: CreatePaseoWorktreeDeps,
): Promise<CreateWorktreeCoreInput> {
  const repoRoot = await resolveWorktreeRepoRoot(input, deps.workspaceGitService);
  const project =
    input.storageChoice === "internal"
      ? null
      : await deps.workspaceProvisioning.findRegisteredProjectForWorktree({
          sourceCwd: resolve(input.cwd),
          projectId: input.projectId,
          repoRoot,
        });
  const storage = project?.projectStorageLocations;
  const selected = storage?.preferredLocationId
    ? storage.locations.find((location) => location.id === storage.preferredLocationId)
    : undefined;
  if (storage?.preferredLocationId && !selected)
    throw Error(
      "The project's preferred SSD is not registered. Choose a storage location before retrying.",
    );
  const profile = selected?.placement;
  const checked = profile
    ? await (deps.probePreferredVolume ?? selectNewProjectPlacement)(profile).catch((cause) => {
        throw new Error(
          `The project's preferred SSD at ${profile.mount} could not be verified. Reconnect it or choose another storage location. No internal worktree was created.`,
          { cause },
        );
      })
    : null;
  if (profile && checked?.kind !== "external")
    throw Error(
      `The project's preferred SSD at ${profile.mount} is not mounted. Reconnect it or choose another storage location. No internal worktree was created.`,
    );

  const selectedRoot = await resolveTaskWorktreeVolume(
    {
      ...input,
      repoRoot,
      preferredRoot: profile?.worktreesRoot,
    },
    deps.taskWorktreeVolumePorts,
  );
  if (!selectedRoot) {
    if (profile) throw Error("The project's preferred SSD has an invalid worktree root.");
    return input;
  }
  const pinned = checked?.kind === "external" ? checked : null;
  return {
    ...input,
    worktreesRoot: selectedRoot.root,
    taskWorktreeVolume: {
      async assertDirectory(directory) {
        await pinned?.assertCurrent();
        await selectedRoot.volume.assertDirectory(directory);
      },
      async prepareParent(directory) {
        await pinned?.assertCurrent();
        await selectedRoot.volume.prepareParent(directory);
      },
    },
  };
}

async function placeNativeOwnerWorktree(
  input: CreatePaseoWorktreeInput,
  ownerPlacement: CreatePaseoWorktreeDeps["ownerPlacement"],
) {
  const { ownerStorageAdmission, projectId, workspaceId } = input;
  if (!ownerPlacement || !ownerStorageAdmission || !projectId || !workspaceId) return null;
  assertOwnerTaskStorageAdmission(ownerStorageAdmission, projectId, workspaceId);
  const selected = await ownerPlacement({ ...input, ownerStorageAdmission });
  assertOwnerTaskStorageAdmission(ownerStorageAdmission, projectId, workspaceId);
  if (selected.kind === "internal") return null;
  const result = selected.result;
  const { workspace, worktree } = result;
  if (
    !result.created ||
    !workspace.externalOwnerTaskOrigin ||
    !workspace.externalTaskPlacement ||
    workspace.workspaceId !== workspaceId ||
    workspace.projectId !== projectId ||
    workspace.worktreeRoot !== worktree.worktreePath ||
    workspace.externalTaskPlacement.worktreeRoot !== worktree.worktreePath
  ) {
    throw Error("Native owner placement did not return the exact registered result");
  }
  return result;
}

/** Exact pre-adoption portion of the normal worktree lifecycle, for native
 * owner enrollment only. The supplied check reattests Git and selected
 * volume and must remain valid for the subsequent registry adoption. */
export async function completeOwnerExternalCreation(
  input: {
    sourceCwd: string;
    sourceCheckout: string;
    worktree: WorktreeConfig;
    baseRef: string;
    baseCommit: string;
    check(): Promise<void>;
  },
  lifecycle?: Pick<PluginLifecycle, "wait">,
): Promise<void> {
  const { worktree, check } = input;
  if (!input.baseRef || !/^[a-f0-9]{40}(?:[a-f0-9]{24})?$/.test(input.baseCommit)) {
    throw Error("Native external worktree comparison evidence is unavailable");
  }
  await check();
  await writePaseoWorktreeMetadata(worktree.worktreePath, {
    baseRef: input.baseRef,
    baseRefName: input.baseRef,
    reviewBaseSha: input.baseCommit,
  });
  await check();
  await lifecycle?.wait("worktree.create.after", {
    worktree: {
      path: worktree.worktreePath,
      branch: worktree.branchName,
      sourceCheckout: input.sourceCheckout,
      untrusted: false,
    },
  });
  await check();
  await seedPaseoConfigFile({ sourceCwd: input.sourceCwd, targetCwd: worktree.worktreePath });
  await check();
}

async function isDirectory(targetPath: string): Promise<boolean> {
  try {
    return (await stat(targetPath)).isDirectory();
  } catch {
    return false;
  }
}

async function planWorkspaceCwdForWorktree(
  inputCwd: string,
  workspaceGitService: Pick<WorkspaceGitService, "getCheckout">,
): Promise<{ inputCwd: string; relativeWorkspaceCwd: string; sourceCheckout: string }> {
  const normalizedInputCwd = resolve(inputCwd);
  const sourceCheckout = await workspaceGitService.getCheckout(normalizedInputCwd);
  const sourceWorktreePath = sourceCheckout.worktreeRoot ?? normalizedInputCwd;
  const relativeWorkspaceCwd = getRealpathAwareRelativePath(sourceWorktreePath, normalizedInputCwd);
  if (relativeWorkspaceCwd === null) {
    throw new Error(`Workspace cwd is outside its source worktree: ${normalizedInputCwd}`);
  }
  return { inputCwd: normalizedInputCwd, relativeWorkspaceCwd, sourceCheckout: sourceWorktreePath };
}

export async function attemptFirstAgentBranchAutoName(options: {
  cwd: string;
  firstAgentContext: FirstAgentContext | undefined;
  generateBranchNameFromContext: (input: {
    cwd: string;
    firstAgentContext: FirstAgentContext;
  }) => Promise<string | null>;
  getCurrentBranch?: typeof getCurrentBranch;
  renameCurrentBranch?: typeof renameCurrentBranch;
  localBranchExists?: typeof localBranchExists;
}): Promise<AttemptFirstAgentBranchAutoNameResult> {
  const firstAgentContext = options.firstAgentContext;
  if (!firstAgentContext || !buildAgentBranchNameSeed(firstAgentContext)) {
    return { attempted: false, renamed: false, branchName: null };
  }

  let metadata: Awaited<ReturnType<typeof readPaseoWorktreeMetadata>>;
  try {
    metadata = await readPaseoWorktreeMetadata(options.cwd);
  } catch {
    return { attempted: false, renamed: false, branchName: null };
  }
  if (
    !metadata ||
    metadata.version !== 2 ||
    metadata.firstAgentBranchAutoName?.status !== "pending"
  ) {
    return { attempted: false, renamed: false, branchName: null };
  }

  const getCurrentBranchImpl = options.getCurrentBranch ?? getCurrentBranch;
  const placeholderBranchName = metadata.firstAgentBranchAutoName.placeholderBranchName;
  if ((await getCurrentBranchImpl(options.cwd)) !== placeholderBranchName) {
    await markPaseoWorktreeFirstAgentBranchAutoNameAttempted(options.cwd);
    return { attempted: true, renamed: false, branchName: null };
  }

  await markPaseoWorktreeFirstAgentBranchAutoNameAttempted(options.cwd);

  const branchName = await options.generateBranchNameFromContext({
    cwd: options.cwd,
    firstAgentContext,
  });
  if (!branchName) {
    return { attempted: true, renamed: false, branchName: null };
  }
  const validation = validateBranchSlug(branchName);
  if (!validation.valid || branchName === placeholderBranchName) {
    return { attempted: true, renamed: false, branchName: null };
  }
  if ((await getCurrentBranchImpl(options.cwd)) !== placeholderBranchName) {
    return { attempted: true, renamed: false, branchName: null };
  }

  const localBranchExistsImpl = options.localBranchExists ?? localBranchExists;
  const targetName = await findAvailableBranchName({
    cwd: options.cwd,
    desiredName: branchName,
    placeholderBranchName,
    localBranchExists: localBranchExistsImpl,
  });
  if (!targetName) {
    return { attempted: true, renamed: false, branchName: null };
  }

  const renameCurrentBranchImpl = options.renameCurrentBranch ?? renameCurrentBranch;
  const renamedBranch = await renameCurrentBranchImpl(options.cwd, targetName);
  return {
    attempted: true,
    renamed: true,
    branchName: renamedBranch.currentBranch ?? targetName,
  };
}

const MAX_BRANCH_NAME_SUFFIX_ATTEMPTS = 50;

async function findAvailableBranchName(options: {
  cwd: string;
  desiredName: string;
  placeholderBranchName: string;
  localBranchExists: (cwd: string, branchName: string) => Promise<boolean>;
}): Promise<string | null> {
  const { cwd, desiredName, placeholderBranchName } = options;
  if (!(await options.localBranchExists(cwd, desiredName))) {
    return desiredName;
  }
  for (let suffix = 2; suffix <= MAX_BRANCH_NAME_SUFFIX_ATTEMPTS; suffix++) {
    const candidate = `${desiredName}-${suffix}`;
    if (candidate === placeholderBranchName) {
      continue;
    }
    if (!(await options.localBranchExists(cwd, candidate))) {
      return candidate;
    }
  }
  return null;
}

async function maybeMarkFirstAgentBranchAutoNameEligible(options: {
  createdWorktree: Awaited<ReturnType<typeof createWorktreeCore>>;
  input: Pick<CreatePaseoWorktreeInput, "branchName">;
}): Promise<void> {
  const { createdWorktree, input } = options;
  if (!createdWorktree.created || createdWorktree.intent.kind !== "branch-off") {
    return;
  }
  // A worktree manager plugin owns branch and directory naming, so skip silent renames.
  if (createdWorktree.worktree.worktreeManagerPluginId) {
    return;
  }
  // A branch the caller named is their choice; only a placeholder slug is replaced.
  if (input.branchName !== undefined) {
    return;
  }

  await writePaseoWorktreeFirstAgentBranchAutoNameMetadata(createdWorktree.worktree.worktreePath, {
    placeholderBranchName: createdWorktree.worktree.branchName,
  });
}
