import { isDeepStrictEqual } from "node:util";
import {
  selectNewProjectPlacement,
  sameExternalProjectStorage,
  type ExternalProjectPlacement,
  type ExternalProjectStorage,
} from "./project-worktree-volume.js";
import type { ProjectStorageLocations } from "./project-storage-locations.js";

/** A new-workspace request choice, never an action on an existing task. */
export type NewTaskStorageChoice = "automatic" | "internal";

export interface NativeTaskSource {
  hostId: string;
  projectId: string;
  /** The canonical primary checkout established by native project discovery. */
  repository: string;
  repositoryIdentity: string;
}

interface NativeProjectPlacementState {
  projectId: string;
  rootPath: string;
  kind: "git" | "non_git";
  archivedAt: string | null;
  projectStorageLocations?: ProjectStorageLocations;
}

interface ApprovedProjectDonor {
  hostId: string;
  projectId: string;
  sourceRoot: string;
  repositoryIdentity: string;
  donor: { id: string; digest: string };
}

export interface PreferredExternalTaskPlan {
  kind: "external";
  source: NativeTaskSource;
  locationId: string;
  settingsRevision: number;
  placement: ExternalProjectPlacement;
  donor: ApprovedProjectDonor["donor"];
}
type NewTaskPlacementPlan =
  | { kind: "internal"; reason: "explicit" | "unconfigured" | "external-absent" }
  | PreferredExternalTaskPlan;

interface PlacementPorts {
  authorized(): boolean;
  /** Reads current native project identity and saved owner preference. */
  project(projectId: string): Promise<NativeProjectPlacementState | null>;
  /** Reads the currently approved native recipe, never request-provided data. */
  donor(projectId: string): Promise<ApprovedProjectDonor | null>;
  mountCheck?: typeof selectNewProjectPlacement;
  /** Must verify the actual selected-volume sealed donor, not just mount paths. */
  attest(plan: PreferredExternalTaskPlan): Promise<void>;
}

function requireNativeProject(
  source: NativeTaskSource,
  record: NativeProjectPlacementState | null,
): asserts record is NativeProjectPlacementState {
  if (
    !record ||
    record.archivedAt ||
    record.kind !== "git" ||
    record.projectId !== source.projectId ||
    record.rootPath !== source.repository
  )
    throw Error("The new task is outside its approved canonical Git project");
}

function requireNativeDonor(
  source: NativeTaskSource,
  recipe: ApprovedProjectDonor | null,
): asserts recipe is ApprovedProjectDonor {
  if (
    !recipe ||
    !source.hostId ||
    source.hostId !== recipe.hostId ||
    source.projectId !== recipe.projectId ||
    source.repository !== recipe.sourceRoot ||
    !source.repositoryIdentity ||
    source.repositoryIdentity !== recipe.repositoryIdentity ||
    !/^[A-Za-z0-9_-]{1,160}$/.test(recipe.donor.id) ||
    !/^[a-f0-9]{64}$/.test(recipe.donor.digest)
  )
    throw Error("This project does not have an approved donor for the selected external location");
}

function requirePlacement(placement: ExternalProjectPlacement, approved: ExternalProjectStorage) {
  if (!sameExternalProjectStorage(placement.profile, approved))
    throw Error("The native external volume does not match the project's registered location");
}

/** Only call before a new project-owned task has dispatched or journaled an
 * external intent. A genuinely absent saved volume can use the existing
 * internal allocator; a wrong/late mount or invalid donor is an error.
 * This staged selection returns a candidate, never a task or admission. */
export async function planNewManagedTaskPlacement(
  sourceInput: NativeTaskSource,
  choice: NewTaskStorageChoice,
  ports: PlacementPorts,
): Promise<NewTaskPlacementPlan> {
  const source = Object.freeze({ ...sourceInput });
  if (!ports.authorized()) throw Error("New managed task placement is not authorized");
  const project = await ports.project(source.projectId);
  requireNativeProject(source, project);
  if (!ports.authorized()) throw Error("New managed task placement is not authorized");
  if (choice === "internal") return { kind: "internal", reason: "explicit" };
  if (choice !== "automatic") throw Error("Invalid new-task storage choice");

  const current = structuredClone(project.projectStorageLocations);
  if (!current?.preferredLocationId) return { kind: "internal", reason: "unconfigured" };
  const selected = current.locations.filter(
    (location) => location.id === current.preferredLocationId,
  );
  if (selected.length !== 1)
    throw Error("The saved external storage preference is not uniquely registered");
  const location = selected[0]!;
  const placement = await (ports.mountCheck ?? selectNewProjectPlacement)(location.placement);
  const observed = await ports.project(source.projectId);
  requireNativeProject(source, observed);
  if (!ports.authorized() || !isDeepStrictEqual(observed.projectStorageLocations, current))
    throw Error("The approved project storage preference changed before placement");
  if (placement.kind === "internal") return { kind: "internal", reason: "external-absent" };
  requirePlacement(placement, location.placement);

  const recipe = structuredClone(await ports.donor(source.projectId));
  requireNativeDonor(source, recipe);
  const plan: PreferredExternalTaskPlan = Object.freeze({
    kind: "external",
    source,
    locationId: location.id,
    settingsRevision: current.revision,
    placement: Object.freeze({ ...placement }),
    donor: Object.freeze({ ...recipe.donor }),
  });
  await ports.attest(plan);
  await placement.assertCurrent();
  const latest = await ports.project(source.projectId);
  requireNativeProject(source, latest);
  if (
    !isDeepStrictEqual(latest.projectStorageLocations, current) ||
    !isDeepStrictEqual(await ports.donor(source.projectId), recipe) ||
    !ports.authorized()
  )
    throw Error("The approved external task authority changed before dispatch");
  return plan;
}
