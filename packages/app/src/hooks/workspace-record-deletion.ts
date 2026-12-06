import type { DaemonClient } from "@getpaseo/client/internal/daemon-client";
import type { WorkspaceHistoryScope } from "@getpaseo/protocol/messages";
import { closeSessionTabs } from "@/default-assistant/lifecycle-layout";

type Client = Pick<DaemonClient, "inspectWorkspaceSessionDeletion" | "deleteWorkspaceSessions">;
type DeleteResult = Awaited<ReturnType<Client["deleteWorkspaceSessions"]>>;

interface WorkspaceRecordDeletion {
  workspaceId: string;
  workspaceIds: string[];
  baseAgentIds: string[];
  affectedAgentIds: string[];
  runningAgentIds: string[];
  token: string;
  history?: { scope: WorkspaceHistoryScope; revision: string };
}

export async function inspectWorkspaceRecordDeletion(
  client: Client,
  workspaceId: string,
  historyScope: WorkspaceHistoryScope | undefined,
  scopeError: string,
): Promise<WorkspaceRecordDeletion> {
  const preview = await client.inspectWorkspaceSessionDeletion(workspaceId, historyScope, {
    cascadeRecordsOnly: true,
  });
  if (preview.error !== null) throw new Error(preview.error || scopeError);
  const { workspaceIds, workspaceRevision, agentIds: baseAgentIds, deletePlan } = preview;
  if (!workspaceIds?.includes(workspaceId) || !deletePlan?.token) throw new Error(scopeError);
  if (historyScope && (!workspaceRevision || workspaceIds.length !== 1))
    throw new Error(scopeError);
  const affected = new Set(deletePlan.agentIds);
  if (new Set(workspaceIds).size !== workspaceIds.length || !isRelatedSet(baseAgentIds, affected))
    throw new Error(scopeError);
  if (
    affected.size !== deletePlan.agentIds.length ||
    deletePlan.runningAgentIds.length !== deletePlan.activeDescendantCount ||
    !isRelatedSet(deletePlan.runningAgentIds, affected)
  )
    throw new Error(scopeError);
  return {
    workspaceId,
    workspaceIds,
    baseAgentIds,
    affectedAgentIds: deletePlan.agentIds,
    runningAgentIds: deletePlan.runningAgentIds,
    token: deletePlan.token,
    ...(historyScope && workspaceRevision
      ? { history: { scope: historyScope, revision: workspaceRevision } }
      : {}),
  };
}

export function deletePreparedWorkspaceRecords(client: Client, scope: WorkspaceRecordDeletion) {
  return client.deleteWorkspaceSessions(
    scope.workspaceId,
    scope.baseAgentIds,
    scope.workspaceIds,
    false,
    scope.history,
    { deletePlanToken: scope.token },
  );
}

function isRelatedSet(ids: readonly string[], allowed: ReadonlySet<string>): boolean {
  return new Set(ids).size === ids.length && ids.every((id) => allowed.has(id));
}

/** Scoped partial receipts can remove known deleted tabs, but do not hide the group. */
export function inspectWorkspaceRecordDeletionResult(
  scope: WorkspaceRecordDeletion,
  result: DeleteResult,
) {
  const relatedAgents = isRelatedSet(result.agentIds, new Set(scope.affectedAgentIds));
  const relatedWorkspaces = isRelatedSet(result.workspaceIds ?? [], new Set(scope.workspaceIds));
  const complete =
    result.error === null &&
    relatedAgents &&
    relatedWorkspaces &&
    result.agentIds.length === scope.affectedAgentIds.length &&
    result.workspaceIds?.length === scope.workspaceIds.length;
  return {
    complete,
    agentIds:
      relatedAgents && relatedWorkspaces && (complete || result.error !== null)
        ? result.agentIds
        : [],
    workspaceIds: complete ? scope.workspaceIds : [],
    error: relatedAgents && relatedWorkspaces ? result.error : null,
  };
}

export function closeWorkspaceRecordDeletionTabs(
  serverId: string,
  fallbackWorkspaceId: string,
  ids: string[],
  ownedWorkspaces: ReadonlyMap<string, string>,
) {
  if (ids.length === 0) return;
  closeSessionTabs(
    serverId,
    ids,
    new Map(ids.map((id) => [id, ownedWorkspaces.get(id) ?? fallbackWorkspaceId])),
  );
}
