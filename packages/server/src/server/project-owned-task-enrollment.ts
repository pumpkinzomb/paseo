import { isDeepStrictEqual } from "node:util";
import {
  planNewManagedTaskPlacement,
  type NewTaskStorageChoice,
  type PreferredExternalTaskPlan,
} from "./project-new-task-placement.js";
import {
  beginJournaledExternalEnrollment,
  type ExternalEnrollmentJournalInput,
} from "./external-worktree-enrollment-journal.js";
import { adoptJournaledExternalTask } from "./external-task-workspace-adoption.js";
import type { PersistedWorkspaceRecord } from "./workspace-registry.js";

interface NativeCreator {
  hostId: string;
  projectId: string;
  workspaceId: string;
  agentId: string;
}
type NewTaskSource = PreferredExternalTaskPlan["source"];
type PlacementPorts = Parameters<typeof planNewManagedTaskPlacement>[2];
type AdoptionPorts = Parameters<typeof adoptJournaledExternalTask>[2];

interface EnrollmentPorts<InternalResult> extends PlacementPorts, AdoptionPorts {
  /** Reconcile this same authenticated caller/parent with current native lead ownership. */
  creatorCurrent(creator: NativeCreator): Promise<boolean>;
  /** Build an uncommitted native record, allocating an exact safe workspace ID. */
  stage(
    plan: PreferredExternalTaskPlan,
    creator: NativeCreator,
  ): Promise<{ journal: ExternalEnrollmentJournalInput; record: PersistedWorkspaceRecord }>;
  /** Existing internal allocator. Never invoked after choosing external. */
  internal(): Promise<InternalResult>;
}

function ensureStagingIdentity(
  plan: PreferredExternalTaskPlan,
  creator: NativeCreator,
  staged: { journal: ExternalEnrollmentJournalInput; record: PersistedWorkspaceRecord },
) {
  const { journal, record } = staged;
  if (
    journal.projectId !== creator.projectId ||
    journal.projectId !== record.projectId ||
    journal.workspaceId !== record.workspaceId ||
    journal.workspaceId === creator.workspaceId ||
    !isDeepStrictEqual(journal.donor, plan.donor) ||
    !isDeepStrictEqual(journal.enrollment.placement.profile, plan.placement.profile) ||
    journal.enrollment.repository !== plan.source.repository ||
    record.parentWorkspaceId !== creator.workspaceId ||
    record.creatorAgent?.agentId !== creator.agentId ||
    record.creatorAgent?.serverId !== creator.hostId
  )
    throw Error(
      "The native new-workspace reservation no longer matches its creator and storage proof",
    );
}

/** Executable orchestration boundary for an agent-scoped native development
 * task. It returns an unprepared external workspace only after fsynced Git
 * and registry enrollment. The user-facing workflow is not hooked up yet;
 * callers must run the existing gated setup, never grant runtime directly. */
export async function enrollProjectOwnedDevelopmentTask<InternalResult>(
  sourceInput: NewTaskSource,
  creatorInput: NativeCreator,
  choice: NewTaskStorageChoice,
  ports: EnrollmentPorts<InternalResult>,
): Promise<
  | { kind: "internal"; result: InternalResult }
  | { kind: "external"; workspace: PersistedWorkspaceRecord }
> {
  const source = Object.freeze({ ...sourceInput });
  const creator = Object.freeze({ ...creatorInput });
  const assertCreator = async () => {
    if (
      !creator.agentId ||
      !creator.workspaceId ||
      creator.hostId !== source.hostId ||
      creator.hostId !== ports.hostId ||
      creator.projectId !== source.projectId ||
      !ports.authorized() ||
      !(await ports.creatorCurrent(creator))
    )
      throw Error("The authenticated native task creator or parent workspace is unavailable");
  };
  await assertCreator();
  const plan = await planNewManagedTaskPlacement(source, choice, ports);
  await assertCreator();
  if (plan.kind === "internal") return { kind: "internal", result: await ports.internal() };
  // From this branch on, every error belongs to selected external storage.
  // It must never trigger another allocation against the internal allocator.
  const staged = await ports.stage(plan, creator);
  ensureStagingIdentity(plan, creator, staged);
  const journal = {
    ...staged.journal,
    enrollment: { ...staged.journal.enrollment, placement: plan.placement },
  };
  await assertCreator();
  const scopedPorts = {
    ...ports,
    attestDonor: async (current: ExternalEnrollmentJournalInput) => {
      await assertCreator();
      await ports.attestDonor(current);
      await assertCreator();
    },
  };
  await beginJournaledExternalEnrollment(journal, scopedPorts);
  await assertCreator();
  const workspace = await adoptJournaledExternalTask(journal, staged.record, scopedPorts);
  return { kind: "external", workspace };
}
