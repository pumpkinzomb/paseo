import path from "node:path";
import { lstat, mkdir, realpath } from "node:fs/promises";
import type { ProjectDependencyRecipe } from "@getpaseo/protocol/messages";
import { attestExternalTaskSealedDonor } from "./external-task-sealed-donor.js";
import { createOwnerWorktreePlacementAdapter } from "./owner-worktree-placement-adapter.js";
import type {
  CreatePaseoWorktreeDeps,
  CreatePaseoWorktreeInput,
} from "./paseo-worktree-service.js";
import type { WorkspaceProvisioningService } from "./session/workspace-provisioning/workspace-provisioning-service.js";
import type { ProjectRegistry, WorkspaceRegistry } from "./workspace-registry.js";
import { runGitCommand } from "../utils/run-git-command.js";
import {
  ensureExternalProjectParent,
  inspectSelectedProjectStorage,
  prepareDefaultProjectStorage,
  type ExternalProjectStorage,
} from "./project-worktree-volume.js";

interface OwnerSessionPlacementOptions {
  hostId: string | undefined;
  isolatedProjectIds: ReadonlySet<string>;
  installedProfileSupported: boolean;
  paseoHome: string;
  projects: Pick<ProjectRegistry, "get">;
  workspaces: WorkspaceRegistry;
  provisioning: WorkspaceProvisioningService;
  configuredRecipe(projectId: string): ProjectDependencyRecipe | null | undefined;
}

export function nativeOwnerSessionPlacement(
  input: CreatePaseoWorktreeInput,
  deps: CreatePaseoWorktreeDeps,
  options: OwnerSessionPlacementOptions,
): CreatePaseoWorktreeDeps["ownerPlacement"] {
  const { hostId, isolatedProjectIds } = options;
  const { projectId, workspaceId, ownerStorageAdmission } = input;
  if (
    !hostId ||
    !projectId ||
    (!isolatedProjectIds.has(projectId) && !options.installedProfileSupported) ||
    !workspaceId ||
    !ownerStorageAdmission ||
    input.storageChoice === "internal" ||
    input.action === "checkout" ||
    input.checkoutSource ||
    input.githubPrNumber
  )
    return undefined;

  const git = runGitCommand;
  const authorized = () => {
    ownerStorageAdmission.assertCurrent();
    return true;
  };
  const approvedRecipe = (id: string) => {
    authorized();
    const recipe = options.configuredRecipe(id);
    return recipe?.serverId === hostId && recipe.projectId === id ? recipe : null;
  };
  const journalRoot = path.join(options.paseoHome, "external-owner-enrollments");
  const adapter = createOwnerWorktreePlacementAdapter({
    hostId,
    journalRoot,
    authority: {
      registry: options.workspaces,
      git,
      authorized,
      project: (id) => options.projects.get(id),
      donor: async (id) => {
        const recipe = approvedRecipe(id);
        return recipe
          ? {
              hostId,
              projectId: id,
              sourceRoot: recipe.sourceRoot,
              repositoryIdentity: recipe.repository,
              donor: recipe.donor,
            }
          : null;
      },
      attest: async (plan) => {
        await plan.placement.assertCurrent();
      },
      attestDonor: (enrollment) =>
        attestExternalTaskSealedDonor(enrollment, {
          git,
          hostId,
          async authority(id) {
            const recipe = approvedRecipe(id);
            const project = await options.projects.get(id);
            const storage = project?.projectStorageLocations;
            const selected = storage?.locations.find(
              (candidate) => candidate.id === storage.preferredLocationId,
            );
            return recipe &&
              project &&
              !project.archivedAt &&
              recipe.sourceRoot === project.rootPath &&
              selected
              ? {
                  hostId,
                  projectId: id,
                  sourceRoot: recipe.sourceRoot,
                  donor: recipe.donor,
                  placement: selected.placement,
                }
              : null;
          },
        }),
    },
    deps,
    provisioning: options.provisioning,
    choice: () => "automatic",
    async projectParent(plan) {
      if (options.installedProfileSupported) requirePaseoRegistrationRoots(plan.placement.profile);
      if (!/^prj_[A-Za-z0-9_-]{1,128}$/.test(projectId))
        throw Error("Registered project ID cannot select an external parent");
      const parent = path.join(plan.placement.profile.worktreesRoot, projectId);
      await plan.placement.assertCurrent(parent);
      await ensureNativeOwnerEnrollmentJournal(journalRoot, options.paseoHome);
      await plan.placement.assertCurrent(parent);
      return parent;
    },
  });
  return async (nativeInput) => {
    if (options.installedProfileSupported && !isolatedProjectIds.has(projectId)) {
      const project = await options.projects.get(projectId);
      if (!project?.projectStorageLocations?.preferredLocationId) return { kind: "internal" };
    }
    return adapter(nativeInput);
  };
}

async function ensureNativeOwnerEnrollmentJournal(journalRoot: string, home: string) {
  if ((await realpath(home)) !== home) throw Error("Native owner enrollment home is not canonical");
  try {
    await mkdir(journalRoot, { mode: 0o700 });
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
  }
  const info = await lstat(journalRoot);
  if (
    !info.isDirectory() ||
    (info.mode & 0o777) !== 0o700 ||
    info.uid !== process.getuid?.() ||
    (await realpath(journalRoot)) !== journalRoot
  ) {
    throw Error("Native owner enrollment journal is not private and physical");
  }
}

function requirePaseoRegistrationRoots(profile: ExternalProjectStorage): void {
  const paseo = path.join(profile.mount, "Paseo") + path.sep;
  if (!profile.worktreesRoot.startsWith(paseo) || !profile.releases.startsWith(paseo))
    throw Error("Select worktrees and donor folders under the mounted volume's Paseo folder");
}

export async function verifyInstalledOwnerProjectSelection(
  input: Parameters<typeof inspectSelectedProjectStorage>[0],
  projectId: string,
  assertAuthorized: () => void,
): Promise<ExternalProjectStorage> {
  if (!/^prj_[A-Za-z0-9_-]{1,128}$/.test(projectId))
    throw Error("Invalid registered project identity");
  const profile = await inspectSelectedProjectStorage(input);
  requirePaseoRegistrationRoots(profile);
  await ensureExternalProjectParent(profile, projectId, assertAuthorized);
  return profile;
}

export async function prepareInstalledOwnerProjectVolume(
  mount: string,
  projectId: string,
  assertAuthorized: () => void,
): Promise<ExternalProjectStorage> {
  if (!/^prj_[A-Za-z0-9_-]{1,128}$/.test(projectId))
    throw Error("Invalid registered project identity");
  const prepared = await prepareDefaultProjectStorage(mount, assertAuthorized);
  requirePaseoRegistrationRoots(prepared);
  await ensureExternalProjectParent(prepared, projectId, assertAuthorized);
  return prepared;
}
