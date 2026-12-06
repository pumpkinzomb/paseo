import { sameExternalProjectStorage } from "./project-worktree-volume.js";
import { isDeepStrictEqual } from "node:util";
import { prepareOwnerNewTaskPlacement } from "./owner-new-task-placement.js";
import { assertOwnerTaskStorageAdmission } from "./owner-task-storage-admission.js";
import {
  beginJournaledExternalEnrollment,
  type ExternalEnrollmentJournalInput,
} from "./external-worktree-enrollment-journal.js";
import {
  adoptJournaledExternalTask,
  nativeExternalCandidateIsAdmissible,
} from "./external-task-workspace-adoption.js";
import type { PersistedWorkspaceRecord } from "./workspace-registry.js";

type OwnerInput = Parameters<typeof prepareOwnerNewTaskPlacement>[0];
type OwnerPlanningPorts = Parameters<
  typeof prepareOwnerNewTaskPlacement<ExternalEnrollmentJournalInput>
>[1];
type NativeOwnerPorts<InternalResult> = OwnerPlanningPorts &
  Parameters<typeof adoptJournaledExternalTask>[2] & {
    candidate(input: ExternalEnrollmentJournalInput): Promise<PersistedWorkspaceRecord>;
    /** Product adapter must run normal post-create hook and config seed here. */
    afterGit(record: PersistedWorkspaceRecord): Promise<void>;
    /** Product adapter must emit normal workspace-observed lifecycle after exact adoption. */
    publish(record: PersistedWorkspaceRecord): Promise<void>;
    internal(): Promise<InternalResult>;
  };

/** Staged JS orchestration only. Never retry on another path after external selection. */
export async function enrollNativeOwnerTask<InternalResult>(
  input: OwnerInput,
  ports: NativeOwnerPorts<InternalResult>,
) {
  const current = () => {
    assertOwnerTaskStorageAdmission(input.admission, input.source.projectId, input.workspaceId);
    if (ports.hostId !== input.source.hostId) throw Error("Owner reservation host changed");
    return ports.authorized();
  };
  const selected = await prepareOwnerNewTaskPlacement(input, { ...ports, authorized: current });
  if (!current()) throw Error("Owner reservation authorization changed");
  if (selected.kind === "internal") {
    return { kind: "internal" as const, result: await ports.internal() };
  }
  const supplied = selected.branch;
  if (
    supplied.workspaceId !== input.workspaceId ||
    supplied.projectId !== input.source.projectId ||
    supplied.ownerOrigin !== undefined ||
    supplied.enrollment.repository !== input.source.repository ||
    !isDeepStrictEqual(supplied.donor, selected.donor) ||
    !sameExternalProjectStorage(supplied.enrollment.placement.profile, selected.placement.profile)
  ) {
    throw Error("External owner enrollment disagrees with the approved native plan");
  }
  const journal: ExternalEnrollmentJournalInput = {
    ...supplied,
    ownerOrigin: { kind: "authenticated-owner", hostId: input.source.hostId },
    enrollment: { ...supplied.enrollment, placement: selected.placement },
  };
  const candidate = await ports.candidate(journal);
  if (
    !current() ||
    !nativeExternalCandidateIsAdmissible(journal, candidate, ports.hostId, input.admission)
  ) {
    throw Error("Owner task candidate is not authorized before Git dispatch");
  }
  const guarded = {
    ...ports,
    ownerAdmission: input.admission,
    authorized: current,
    async attestDonor(generation: ExternalEnrollmentJournalInput) {
      if (!current()) throw Error("Owner reservation authorization changed");
      const saved = await ports.project(input.source.projectId);
      const locations = saved?.projectStorageLocations;
      const exact = locations?.locations.filter((entry) => entry.id === selected.locationId);
      if (
        !saved ||
        saved.archivedAt ||
        saved.rootPath !== input.source.repository ||
        locations?.revision !== selected.settingsRevision ||
        locations.preferredLocationId !== selected.locationId ||
        exact?.length !== 1 ||
        !sameExternalProjectStorage(exact[0]?.placement, selected.placement.profile)
      ) {
        throw Error("The owner's exact registered storage preference changed");
      }
      await ports.attestDonor(generation);
      if (!current()) throw Error("Owner reservation authorization changed");
    },
  };
  await beginJournaledExternalEnrollment(journal, guarded);
  if (!current()) throw Error("Owner reservation authorization changed");
  await ports.afterGit(candidate);
  const adopted = await adoptJournaledExternalTask(journal, candidate, guarded);
  if (!current()) throw Error("Owner reservation authorization changed");
  await ports.publish(adopted);
  return { kind: "external" as const, workspace: adopted };
}
