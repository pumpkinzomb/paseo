import {
  assertOwnerTaskStorageAdmission,
  type OwnerTaskStorageAdmission,
} from "./owner-task-storage-admission.js";
import path from "node:path";
import { isDeepStrictEqual } from "node:util";
import {
  inspectJournaledExternalEnrollment,
  type ExternalEnrollmentJournalInput,
  type ExternalEnrollmentJournalPorts,
} from "./external-worktree-enrollment-journal.js";
import type { PersistedWorkspaceRecord, WorkspaceRegistry } from "./workspace-registry.js";

interface ExternalTaskAdoptionPorts extends ExternalEnrollmentJournalPorts {
  registry: Pick<WorkspaceRegistry, "commitLeadAssociationMutation">;
  hostId: string;
  /** Native server and caller authorization, not a wire-provided flag. */
  authorized(): boolean;
  ownerAdmission?: OwnerTaskStorageAdmission;
}

function overlap(left: string, right: string): boolean {
  const a = path.resolve(left),
    b = path.resolve(right);
  return a === b || a.startsWith(b + path.sep) || b.startsWith(a + path.sep);
}

function nativeOriginMatches(
  input: ExternalEnrollmentJournalInput,
  record: PersistedWorkspaceRecord,
  hostId: string,
  ownerAdmission?: OwnerTaskStorageAdmission,
) {
  const owner = input.ownerOrigin;
  if (owner) {
    if (
      !ownerAdmission ||
      owner.hostId !== hostId ||
      record.creatorAgent ||
      record.parentWorkspaceId
    )
      return false;
    assertOwnerTaskStorageAdmission(ownerAdmission, input.projectId, input.workspaceId);
  } else if (
    ownerAdmission ||
    record.creatorAgent?.serverId !== hostId ||
    !record.creatorAgent.agentId
  ) {
    return false;
  }
  return true;
}

export function nativeExternalCandidateIsAdmissible(
  input: ExternalEnrollmentJournalInput,
  record: PersistedWorkspaceRecord,
  hostId: string,
  ownerAdmission?: OwnerTaskStorageAdmission,
): boolean {
  const target = path.join(input.enrollment.projectParent, input.enrollment.slug);
  return Boolean(
    hostId &&
    nativeOriginMatches(input, record, hostId, ownerAdmission) &&
    !record.externalOwnerTaskOrigin &&
    record.workspaceId === input.workspaceId &&
    record.projectId === input.projectId &&
    record.mainRepoRoot === input.enrollment.repository &&
    record.branch === input.enrollment.branch &&
    record.worktreeRoot === target &&
    record.cwd === target &&
    record.kind === "worktree" &&
    record.workspacePurpose === "task" &&
    record.isPaseoOwnedWorktree &&
    !record.archivedAt &&
    !record.untrustedSource &&
    !record.externalTaskPlacement &&
    !record.externalDependencyDonor &&
    !record.managedDependencyPreparation &&
    !record.taskCompletion &&
    !record.taskFinalization,
  );
}

/** Staged integration seam. A durable completed journal, exact nonce-locked
 * checkout, sealed donor, fresh owner authority and atomically unclaimed
 * registry identity are all required. Adoption does NOT prepare dependencies,
 * start processes or make this available to the live creation workflow. */
export async function adoptJournaledExternalTask(
  input: ExternalEnrollmentJournalInput,
  record: PersistedWorkspaceRecord,
  ports: ExternalTaskAdoptionPorts,
) {
  const candidate = structuredClone(record);
  if (
    !ports.authorized() ||
    !nativeExternalCandidateIsAdmissible(input, candidate, ports.hostId, ports.ownerAdmission)
  )
    throw Error("The native task is not authorized for external workspace adoption");
  const commit = ports.registry.commitLeadAssociationMutation?.bind(ports.registry);
  if (!commit) throw Error("Atomic workspace registry is unavailable");

  const observed = await inspectJournaledExternalEnrollment(input, ports);
  if (observed.state !== "enrolled")
    throw Error("Only exact completed external enrollment receipts may be adopted");
  const worktreeRoot = observed.binding.worktreeRoot;
  const adopted = {
    ...candidate,
    externalTaskPlacement: observed.binding,
    ...(input.ownerOrigin ? { externalOwnerTaskOrigin: { ...input.ownerOrigin } } : {}),
    externalDependencyDonor: { ...input.donor },
  };
  await commit(
    (records) => {
      if (
        !ports.authorized() ||
        records.has(candidate.workspaceId) ||
        [...records.values()].some((entry) =>
          overlap(entry.worktreeRoot ?? entry.cwd, worktreeRoot),
        )
      )
        throw Error("The external worktree path or workspace is already claimed");
      return [adopted];
    },
    async () => {
      if (!ports.authorized()) throw Error("External enrollment owner authorization changed");
      const current = await inspectJournaledExternalEnrollment(input, ports);
      if (
        current.state !== "enrolled" ||
        !isDeepStrictEqual(current.binding, observed.binding) ||
        !ports.authorized() ||
        !nativeExternalCandidateIsAdmissible(input, candidate, ports.hostId, ports.ownerAdmission)
      )
        throw Error("External task authority changed before registry commit");
    },
  );
  return adopted;
}
