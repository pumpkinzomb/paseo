import { isDeepStrictEqual } from "node:util";
import {
  inspectJournaledExternalOwnerRetention,
  type ExternalEnrollmentJournalInput,
} from "./external-worktree-enrollment-journal.js";
import type { ExternalTaskGitRunner } from "./external-task-worktree.js";
import type { PersistedWorkspaceRecord, WorkspaceRegistry } from "./workspace-registry.js";

interface ExternalOwnerRetentionPorts {
  hostId: string;
  registry: Pick<WorkspaceRegistry, "get" | "commitLeadAssociationMutation">;
  git: ExternalTaskGitRunner;
  authorized(): boolean;
  /** Read exact native persisted enrollment identity and create a fresh mount fence. */
  readEnrollment(record: PersistedWorkspaceRecord): Promise<ExternalEnrollmentJournalInput>;
  /** Archive/restore must not race a writer or alter unrelated workspaces. */
  whileQuiesced<T>(
    workspaceId: string,
    operation: (assertHeld: () => void) => Promise<T>,
  ): Promise<T>;
}

function requireExactOwnerRecord(record: PersistedWorkspaceRecord | null, hostId: string) {
  if (
    !record ||
    record.externalOwnerTaskOrigin?.kind !== "authenticated-owner" ||
    record.externalOwnerTaskOrigin.hostId !== hostId ||
    !record.externalTaskPlacement ||
    !record.externalDependencyDonor ||
    record.untrustedSource ||
    record.parentWorkspaceId ||
    record.creatorAgent ||
    !record.isPaseoOwnedWorktree ||
    record.workspacePurpose !== "task" ||
    record.managedDependencyPreparation?.writerState === "running" ||
    record.managedDependencyPreparation?.writerState === "unknown"
  ) {
    throw Error("External owner archive/restore requires the exact registered quiescent task");
  }
  return record;
}

/** Scoped, archive-only registry state change. Never unlocks, prunes, removes
 * or recreates a checkout. Production may expose this only as a distinct
 * archive/restore operation with fully proven daemon writer admission. */
export async function setExternalOwnerTaskRetainedArchive(
  request: { workspaceId: string; operation: "archive" | "restore" },
  ports: ExternalOwnerRetentionPorts,
) {
  if (!ports.authorized()) throw Error("External owner archive/restore is not authorized");
  return ports.whileQuiesced(request.workspaceId, async (assertHeld) => {
    const record = requireExactOwnerRecord(
      await ports.registry.get(request.workspaceId),
      ports.hostId,
    );
    if (Boolean(record.archivedAt) === (request.operation === "archive"))
      throw Error("External owner archive state changed");
    const check = async () => {
      assertHeld();
      if (!ports.authorized()) throw Error("External owner archive/restore authorization changed");
      const enrollment = await ports.readEnrollment(record);
      if (
        enrollment.workspaceId !== record.workspaceId ||
        enrollment.projectId !== record.projectId ||
        enrollment.enrollment.branch !== record.branch ||
        enrollment.enrollment.repository !== record.mainRepoRoot ||
        !isDeepStrictEqual(enrollment.ownerOrigin, record.externalOwnerTaskOrigin) ||
        !isDeepStrictEqual(enrollment.donor, record.externalDependencyDonor)
      ) {
        throw Error("External owner task enrollment differs from its registry binding");
      }
      const pin = await inspectJournaledExternalOwnerRetention(enrollment, ports.git);
      if (
        !isDeepStrictEqual(pin, record.externalTaskPlacement) ||
        pin.worktreeRoot !== record.cwd ||
        pin.worktreeRoot !== record.worktreeRoot
      )
        throw Error("External owner task storage identity changed");
      assertHeld();
      if (!ports.authorized()) throw Error("External owner archive/restore authorization changed");
    };
    await check();
    const time = new Date().toISOString();
    const commit = ports.registry.commitLeadAssociationMutation?.bind(ports.registry);
    if (!commit) throw Error("Atomic workspace registry is unavailable");
    const next = {
      ...record,
      updatedAt: time,
      archivedAt: request.operation === "archive" ? time : null,
    };
    await commit((snapshot) => {
      if (!isDeepStrictEqual(snapshot.get(request.workspaceId), record))
        throw Error("External owner archive/restore registry record changed");
      return [next];
    }, check);
    return next;
  });
}
