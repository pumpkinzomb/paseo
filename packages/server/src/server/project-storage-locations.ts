import { randomUUID } from "node:crypto";
import {
  inspectSelectedProjectStorage,
  canonicalExternalProjectStorage,
  selectNewProjectPlacement,
  type ExternalProjectStorage,
  type PinnedExternalTaskPlacement,
} from "./project-worktree-volume.js";

export const projectStorageLimit = 4;
export interface ProjectStorageLocation {
  id: string;
  placement: ExternalProjectStorage;
}

export interface ProjectStorageLocations {
  revision: number;
  preferredLocationId: string | null;
  locations: ProjectStorageLocation[];
}
interface Project {
  projectId: string;
  rootPath: string;
  kind: "git" | "non_git";
  archivedAt: string | null;
  projectStorageLocations?: ProjectStorageLocations;
}
interface StoragePorts<P extends Project = Project> {
  get(id: string): Promise<P | null>;
  update(id: string, apply: (project: P) => P): Promise<P | null>;
  listWorkspaceBindings(projectId: string): Promise<readonly PinnedExternalTaskPlacement[]>;
  canManage(): boolean;
  resolveSelection?: (
    input: Pick<ExternalProjectStorage, "worktreesRoot" | "releases">,
    assertAuthorized: () => void,
  ) => Promise<Readonly<ExternalProjectStorage>>;
  prepareVolume?: (mount: string, assertAuthorized: () => void) => Promise<ExternalProjectStorage>;
  mountCheck?: typeof selectNewProjectPlacement;
  newId?: () => string;
}

export type StorageOperation =
  | { kind: "list" }
  | { kind: "register"; revision: number; worktreesRoot: string; releases: string }
  | { kind: "registerVolume"; revision: number; mount: string }
  | { kind: "prefer"; revision: number; locationId: string | null }
  | { kind: "remove"; revision: number; locationId: string };

class ProjectStorageError extends Error {}

export function projectStorageError(error: unknown): string {
  return error instanceof ProjectStorageError
    ? error.message
    : "The selected storage could not be verified or saved";
}

function blank(): ProjectStorageLocations {
  return { revision: 0, preferredLocationId: null, locations: [] };
}

function requireAllowed(allowed: () => boolean) {
  if (!allowed())
    throw new ProjectStorageError("Only an authorized host manager may manage project storage");
}
function active(record: Project | null, id: string): asserts record is Project {
  if (!record || record.archivedAt || record.kind !== "git" || record.projectId !== id)
    throw new ProjectStorageError("Active Git project not found");
}
function sameVolume(a: ExternalProjectStorage, b: ExternalProjectStorage) {
  return a.volumeUuid.toLowerCase() === b.volumeUuid.toLowerCase();
}
function sameLocation(a: ExternalProjectStorage, b: ExternalProjectStorage) {
  return sameVolume(a, b) && a.worktreesRoot === b.worktreesRoot && a.releases === b.releases;
}

async function resolveRegistration<P extends Project>(
  ports: StoragePorts<P>,
  operation: Extract<StorageOperation, { kind: "register" | "registerVolume" }>,
): Promise<ExternalProjectStorage> {
  if (operation.kind === "registerVolume") {
    const { mount } = operation;
    if (!ports.prepareVolume || typeof mount !== "string" || mount.length > 1024)
      throw new ProjectStorageError("Select an external volume on the installed host");
    return canonicalExternalProjectStorage(
      await ports.prepareVolume(mount, () => requireAllowed(ports.canManage)),
    );
  } else {
    const { worktreesRoot, releases } = operation;
    if ([worktreesRoot, releases].some((v) => typeof v !== "string" || v.length > 1024))
      throw new ProjectStorageError("Invalid selected storage paths");
    return canonicalExternalProjectStorage(
      ports.resolveSelection
        ? await ports.resolveSelection({ worktreesRoot, releases }, () =>
            requireAllowed(ports.canManage),
          )
        : await inspectSelectedProjectStorage({ worktreesRoot, releases }),
    );
  }
}

async function planMutation<P extends Project>(
  ports: StoragePorts<P>,
  projectId: string,
  current: ProjectStorageLocations,
  operation: Exclude<StorageOperation, { kind: "list" }>,
): Promise<ProjectStorageLocations> {
  switch (operation.kind) {
    case "register":
    case "registerVolume": {
      if (current.locations.length >= projectStorageLimit)
        throw new ProjectStorageError("Project storage location limit reached");
      const placement = await resolveRegistration(ports, operation);
      if (current.locations.some((loc) => sameLocation(loc.placement, placement)))
        throw new ProjectStorageError("Storage location already registered");
      // Re-read the native mount before the exact registry comparison-and-swap.
      if ((await (ports.mountCheck ?? selectNewProjectPlacement)(placement)).kind !== "external")
        throw new ProjectStorageError(
          "The selected external volume was disconnected before registration",
        );
      const location = { id: (ports.newId ?? randomUUID)(), placement };
      return { ...current, locations: [...current.locations, location] };
    }
    case "prefer": {
      if (
        operation.locationId !== null &&
        !current.locations.some((loc) => loc.id === operation.locationId)
      )
        throw new ProjectStorageError("Unknown storage location");
      return { ...current, preferredLocationId: operation.locationId };
    }
    case "remove": {
      const location = current.locations.find((loc) => loc.id === operation.locationId);
      if (!location) throw new ProjectStorageError("Unknown storage location");
      const bindings = await ports.listWorkspaceBindings(projectId);
      if (
        bindings.some(
          (binding) =>
            sameVolume(binding.storage, location.placement) &&
            binding.storage.worktreesRoot === location.placement.worktreesRoot,
        )
      )
        throw new ProjectStorageError(
          "Storage location is bound to existing workspaces; migrate them separately",
        );
      return {
        ...current,
        preferredLocationId:
          current.preferredLocationId === location.id ? null : current.preferredLocationId,
        locations: current.locations.filter((loc) => loc.id !== location.id),
      };
    }
  }
}

/** Host-owned config only. The preferred location is deliberately not used for
 * dispatch yet: supported creation/migration must first publish durable pins. */
export async function manageProjectStorage<P extends Project>(
  ports: StoragePorts<P>,
  projectId: string,
  operation: StorageOperation,
) {
  requireAllowed(ports.canManage);
  if (typeof projectId !== "string" || projectId.length === 0 || projectId.length > 128)
    throw new ProjectStorageError("Invalid project identity");
  const observed = await ports.get(projectId);
  active(observed, projectId);
  const stored = observed.projectStorageLocations ?? blank();
  const current = {
    ...stored,
    locations: stored.locations.map((entry) => ({
      id: entry.id,
      placement: canonicalExternalProjectStorage(entry.placement),
    })),
  };
  if (operation.kind === "list") {
    const locations = await Promise.all(
      current.locations.map(async (location) => {
        let state: "connected" | "disconnected" | "unavailable";
        try {
          const check = await (ports.mountCheck ?? selectNewProjectPlacement)(location.placement);
          state = check.kind === "external" ? "connected" : "disconnected";
        } catch {
          state = "unavailable";
        }
        return { ...location, state };
      }),
    );
    requireAllowed(ports.canManage);
    return { ...current, locations, placementEnabled: false as const };
  }
  if (!Number.isSafeInteger(current.revision + 1))
    throw new ProjectStorageError("Storage revision limit reached");
  if (operation.revision !== current.revision)
    throw new ProjectStorageError(
      "Storage settings changed; refresh the project before trying again",
    );

  const next = await planMutation(ports, projectId, current, operation);

  const revised = { ...next, revision: current.revision + 1 };
  const committed = await ports.update(projectId, (record) => {
    requireAllowed(ports.canManage);
    active(record, projectId);
    if (
      record.rootPath !== observed.rootPath ||
      (record.projectStorageLocations ?? blank()).revision !== current.revision
    )
      throw new ProjectStorageError(
        "Storage settings changed; refresh the project before trying again",
      );
    return { ...record, projectStorageLocations: revised };
  });
  if (!committed) throw new ProjectStorageError("Active Git project not found");
  return { ...revised, placementEnabled: false as const };
}
