import { getParentAddressFromLabels } from "@getpaseo/protocol/agent-labels";
import { buildHostAgentDetailRoute, buildHostRootRoute } from "@/utils/host-routes";
import {
  WorkspaceTaskFinalizationSchema,
  WorkspaceTaskCompletionSchema,
} from "@getpaseo/protocol/messages";
import type {
  WorkspacePurpose,
  WorkspaceTaskCompletion,
  WorkspaceTaskCompletionReview,
  WorkspaceTaskFinalization,
  TaskCleanupAccounting,
} from "@getpaseo/protocol/messages";

export interface TaskLifecycleInput {
  archivedAt?: string | Date | null;
  workspacePurpose?: WorkspacePurpose;
  leadAssociation?: import("@getpaseo/protocol/messages").WorkspaceLeadAssociation;
  taskCleanupAccounting?: TaskCleanupAccounting;
  taskFinalization?: WorkspaceTaskFinalization;
  taskCompletion?: WorkspaceTaskCompletion;
  taskCompletionReview?: WorkspaceTaskCompletionReview;
}

export function isManagedTask(workspace: TaskLifecycleInput): boolean {
  return (
    workspace.workspacePurpose === "task" ||
    Boolean(
      workspace.taskFinalization || workspace.taskCompletion || workspace.taskCompletionReview,
    )
  );
}
export function isVerifiedRetiredTask(workspace: TaskLifecycleInput): boolean {
  return (
    workspace.taskFinalization?.phase === "retired" ||
    (workspace.taskCompletion?.state === "retired" &&
      workspace.taskCompletion.task.phase === "retired")
  );
}
function pendingStage(state: string): "blocked" | "invalidated" | "pending" {
  if (state === "blocked") return "blocked";
  if (state === "invalidated") return "invalidated";
  return "pending";
}
/** Runtime idle/attention never establishes whole-task completion. */
export function taskLifecyclePresentation(workspace: TaskLifecycleInput) {
  if (!isManagedTask(workspace)) return null;
  if (isVerifiedRetiredTask(workspace)) return { stage: "retired" as const };
  const completion = workspace.taskCompletion;
  if (completion)
    return {
      stage: pendingStage(completion.state),
      reason: completion.reason,
      attempts: completion.attempts,
      nextAttemptAt: completion.nextAttemptAt,
    };
  const task = workspace.taskFinalization;
  if (task)
    return {
      stage: pendingStage(task.phase),
      reason: task.reason,
    };
  const review = workspace.taskCompletionReview;
  if (review?.state === "review-needed")
    return {
      stage: "review" as const,
      reason: [review.reason, review.blocker, review.notificationError].filter(Boolean).join(" · "),
    };
  return workspace.archivedAt
    ? { stage: "archived" as const }
    : { stage: "working" as const };
}

export function isArchivedUnverifiedTask(workspace: TaskLifecycleInput): boolean {
  return taskLifecyclePresentation(workspace)?.stage === "archived";
}

/** UI retirement evidence only; this grants no cleanup or native-history deletion authority. */
export function retiredDelegatedTask(
  task: TaskLifecycleInput,
  serverId: string,
  workspaceId: string,
  parentWorkspaceId?: string,
  authoritativeTask?: TaskLifecycleInput,
): import("@getpaseo/protocol/messages").WorkspaceTaskFinalization | null {
  if (task.workspacePurpose !== undefined && task.workspacePurpose !== "task") return null;
  if (
    authoritativeTask &&
    authoritativeTask !== task &&
    !retiredDelegatedTask(authoritativeTask, serverId, workspaceId, parentWorkspaceId)
  )
    return null;
  if (task.taskCompletion && task.taskCompletion.state !== "retired") return null;
  let proof = task.taskFinalization;
  if (!proof && task.taskCompletion?.state === "retired") proof = task.taskCompletion.task;
  const parsed = WorkspaceTaskFinalizationSchema.safeParse(proof);
  if (!parsed.success) return null;
  const value = parsed.data;
  if (
    !retirementIdentityMatches(
      value,
      serverId,
      workspaceId,
      parentWorkspaceId,
      task.leadAssociation,
    )
  )
    return null;
  if (
    ![
      value.id,
      value.sourceWorkspaceId,
      value.repository,
      value.evidenceId,
      value.ownershipRevision,
      value.approvedAt,
      value.lead.roomWorkspaceId,
      value.lead.logicalId,
      value.lead.anchorAgentId,
    ].every((text) => text.trim())
  )
    return null;
  if (
    ![value.headSha, value.appliedRevision].every((sha) =>
      /^(?:[a-f0-9]{40}|[a-f0-9]{64})$/i.test(sha),
    )
  )
    return null;
  if (task.taskCompletion && !validatedTaskCompletion(task, value)) return null;
  return proof ?? null;
}

export function retiredTaskTarget(
  session:
    | Partial<
        Pick<
          import("@/stores/session-store").SessionState,
          "workspaces" | "agents" | "agentDetails"
        >
      >
    | undefined,
  serverId: string,
  target: { workspaceId?: string; agentId?: string },
) {
  if (!session || (!target.workspaceId && !target.agentId)) return null;
  const agentWorkspace = target.agentId
    ? (session.agents?.get(target.agentId) ?? session.agentDetails?.get(target.agentId))
        ?.workspaceId
    : undefined;
  for (const candidate of retiredTaskCandidates(session)) {
    if (target.workspaceId && candidate.workspaceId !== target.workspaceId) continue;
    if (
      target.agentId &&
      !candidate.agentIds.includes(target.agentId) &&
      agentWorkspace !== candidate.workspaceId
    )
      continue;
    const proof = retiredDelegatedTask(
      candidate.task,
      serverId,
      candidate.workspaceId,
      undefined,
      session.workspaces?.get(candidate.workspaceId),
    );
    if (proof) return proof;
  }
  return archivedDelegatedHelperTarget(session, serverId, target);
}

function archivedDelegatedHelperTarget(
  session: NonNullable<Parameters<typeof retiredTaskTarget>[0]>,
  serverId: string,
  target: { workspaceId?: string; agentId?: string },
) {
  // This hides an explicitly archived child link, never its shared source workspace.
  if (!target.agentId) return null;
  const agent = session.agents?.get(target.agentId) ?? session.agentDetails?.get(target.agentId);
  if (!agent?.archivedAt || !agent.workspaceId || !["closed", "idle"].includes(agent.status))
    return null;
  if (target.workspaceId && target.workspaceId !== agent.workspaceId) return null;
  const workspace = session.workspaces?.get(agent.workspaceId);
  const parent = getParentAddressFromLabels(agent.labels, serverId);
  if (!workspace || !parent) return null;
  return archivedHelperOwner(workspace, serverId, parent, agent.id);
}

function archivedHelperOwner(
  workspace: import("@/stores/session-store").WorkspaceDescriptor,
  serverId: string,
  parent: { serverId: string; agentId: string },
  agentId: string,
) {
  const { leadAssociation: lead, creatorAgent: creator } = workspace;
  if (!lead || !creator || workspace.workspacePurpose !== "source") return null;
  if (
    parent.serverId !== serverId ||
    creator.serverId !== serverId ||
    creator.agentId !== parent.agentId ||
    lead.serverId !== serverId ||
    lead.anchorAgentId !== parent.agentId ||
    workspace.parentWorkspaceId !== lead.roomWorkspaceId ||
    agentId === parent.agentId
  )
    return null;
  return { lead };
}

export function retiredTaskAgentIds(
  session: Parameters<typeof retiredTaskTarget>[0],
  serverId: string,
): Set<string> {
  const ids = new Set<string>();
  for (const agents of [session?.agents, session?.agentDetails])
    for (const agent of agents?.values() ?? [])
      if (retiredTaskTarget(session, serverId, { agentId: agent.id })) ids.add(agent.id);
  if (session)
    for (const candidate of retiredTaskCandidates(session))
      if (
        retiredDelegatedTask(
          candidate.task,
          serverId,
          candidate.workspaceId,
          undefined,
          session.workspaces?.get(candidate.workspaceId),
        )
      )
        for (const id of candidate.agentIds) ids.add(id);
  return ids;
}

export function retiredTaskReturnRoute(
  session: Parameters<typeof retiredTaskTarget>[0],
  serverId: string,
  proof: Pick<WorkspaceTaskFinalization, "lead">,
) {
  const parent = session?.workspaces?.get(proof.lead.roomWorkspaceId);
  if (
    !parent ||
    retiredTaskTarget(session, serverId, { workspaceId: parent.id }) ||
    retiredTaskTarget(session, serverId, { agentId: proof.lead.anchorAgentId })
  )
    return buildHostRootRoute(serverId);
  return buildHostAgentDetailRoute(serverId, proof.lead.anchorAgentId, parent.id);
}

function* retiredTaskCandidates(session: NonNullable<Parameters<typeof retiredTaskTarget>[0]>) {
  for (const workspace of session.workspaces?.values() ?? []) {
    yield {
      task: workspace,
      workspaceId: workspace.id,
      agentIds: completionAgentIds(workspace),
    };
    for (const item of workspace.archivedSubSessions ?? [])
      yield {
        task: item,
        workspaceId: item.workspaceId,
        agentIds: [...(item.agentId ? [item.agentId] : []), ...completionAgentIds(item)],
      };
  }
}

function retirementIdentityMatches(
  value: WorkspaceTaskFinalization,
  serverId: string,
  workspaceId: string,
  parentWorkspaceId?: string,
  association?: import("@getpaseo/protocol/messages").WorkspaceLeadAssociation,
): boolean {
  if (
    value.phase !== "retired" ||
    value.serverId !== serverId ||
    value.workspaceId !== workspaceId ||
    value.lead.serverId !== serverId ||
    value.lead.roomWorkspaceId === workspaceId
  )
    return false;
  if (parentWorkspaceId && value.lead.roomWorkspaceId !== parentWorkspaceId) return false;
  return (
    !association ||
    Object.keys(value.lead).every(
      (key) => Reflect.get(value.lead, key) === Reflect.get(association, key),
    )
  );
}

function validatedTaskCompletion(task: TaskLifecycleInput, proof: WorkspaceTaskFinalization) {
  const parsed = WorkspaceTaskCompletionSchema.safeParse(task.taskCompletion);
  if (!parsed.success || parsed.data.state !== "retired" || !parsed.data.scopeRevision.trim())
    return null;
  // Completion retains the approved capture; finalization emits its own journal.
  // Generated ids, approval dates and applied revisions change during retirement.
  const saved = parsed.data.task;
  if (!saved.approvedAt.trim()) return null;
  const identity = [
    "workspaceId",
    "serverId",
    "headSha",
    "sourceWorkspaceId",
    "repository",
    "evidenceId",
    "ownershipProof",
    "ownershipRevision",
  ];
  if (
    !["pending", "retired"].includes(saved.phase) ||
    !identity.every((key) => Reflect.get(saved, key) === Reflect.get(proof, key))
  )
    return null;
  if (
    !Object.keys(proof.lead).every(
      (key) => Reflect.get(proof.lead, key) === Reflect.get(saved.lead, key),
    )
  )
    return null;
  return parsed.data;
}
function completionAgentIds(task: TaskLifecycleInput): string[] {
  const parsed = WorkspaceTaskCompletionSchema.safeParse(task.taskCompletion);
  return parsed.success ? parsed.data.agentIds.filter((id) => id.trim()) : [];
}
