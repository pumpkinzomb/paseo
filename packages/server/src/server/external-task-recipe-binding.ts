import { createHash } from "node:crypto";
import { isDeepStrictEqual } from "node:util";
import {
  sameExternalProjectStorage,
  type PinnedExternalTaskPlacement,
  type ExternalProjectStorage,
} from "./project-worktree-volume.js";

interface SealedDonor {
  id: string;
  digest: string;
}

interface TaskBinding {
  workspaceId: string;
  projectId: string;
  worktreeRoot: string | null;
  externalTaskPlacement?: PinnedExternalTaskPlacement;
  externalDependencyDonor?: SealedDonor;
  externalOwnerTaskOrigin?: { kind: "authenticated-owner"; hostId: string };
  managedDependencyPreparation?: { projectId?: string };
}

interface ApprovedRecipe {
  hostId: string;
  projectId: string;
  donor: SealedDonor;
  /** Exactly the already-issued internal/project recipe fingerprint. */
  internalFingerprint: string;
}

/** Resolve only if an actual task has a durable external pin. The caller must
 * still attest the mount, repository and receipt before dispatch. No preference
 * lookup, mount probing fallback, or new donor adoption is performed here. */
export function resolvePinnedExternalTaskRecipe(
  task: TaskBinding,
  approved: ApprovedRecipe,
  registeredLocations: readonly ExternalProjectStorage[],
) {
  const {
    externalTaskPlacement: pin,
    externalDependencyDonor: donor,
    externalOwnerTaskOrigin: origin,
  } = task;
  if (!pin) {
    if (donor || origin) throw Error("External donor record has no pinned workspace volume");
    return null;
  }
  if (
    !approved.hostId ||
    (origin && (origin.kind !== "authenticated-owner" || origin.hostId !== approved.hostId)) ||
    task.projectId !== approved.projectId ||
    !/^[a-f0-9]{64}$/.test(approved.internalFingerprint) ||
    pin.worktreeRoot !== task.worktreeRoot ||
    !donor ||
    !isDeepStrictEqual(approved.donor, donor) ||
    (task.managedDependencyPreparation &&
      task.managedDependencyPreparation.projectId !== task.projectId)
  )
    throw Error("The approved donor does not match this task’s external workspace binding");
  const matching = registeredLocations.filter((storage) =>
    sameExternalProjectStorage(storage, pin.storage),
  );
  if (matching.length !== 1)
    throw Error("Reconnect or restore the exact registered external storage location");
  return {
    releases: pin.storage.releases,
    donor: { ...donor },
    recipeFingerprint: createHash("sha256")
      .update(origin ? "paseo-external-owner-task-recipe-v1\0" : "paseo-external-task-recipe-v1\0")
      .update(
        JSON.stringify([
          approved.internalFingerprint,
          approved.hostId,
          task.projectId,
          task.workspaceId,
          pin.storage.volumeUuid,
          pin.storage.mount,
          pin.storage.worktreesRoot,
          pin.storage.releases,
          pin.projectParent,
          pin.worktreeRoot,
          donor.id,
          donor.digest,
        ]),
      )
      .digest("hex"),
  };
}
