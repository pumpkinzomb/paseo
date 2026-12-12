import type { RemoteProjectLead } from "@getpaseo/protocol/project-lead-links";

import { countLinkedApprovalStatus, type LinkedApprovalAgent } from "./linked-approval-status";

export function countLinkedRemoteApprovals(
  leads: readonly RemoteProjectLead[],
  sessions: Record<
    string,
    | {
        client?: { isConnected: boolean } | null;
        pendingPermissions: ReadonlyMap<string, { agentId: string }>;
        agents: ReadonlyMap<string, LinkedApprovalAgent>;
      }
    | undefined
  >,
): number[] {
  return leads.map((lead) => {
    const target = sessions[lead.serverId];
    if (
      !target?.client?.isConnected ||
      target.agents.get(lead.agentId)?.workspaceId !== lead.workspaceId
    ) return 0;
    return countLinkedApprovalStatus(
      lead.serverId, [lead.agentId], target.agents, target.pendingPermissions,
    ).get(lead.agentId) ?? 0;
  });
}

/** Owner cards are routed only to the connected host and current linked workspace. */
export function selectLinkedRemoteToolApprovals<
  TPermission extends { agentId: string; request: { kind: string } },
  TClient extends { isConnected: boolean },
>(
  originServerId: string,
  lead: RemoteProjectLead,
  target:
    | {
        client: TClient | null;
        agents: ReadonlyMap<string, { workspaceId?: string; archivedAt?: unknown }>;
        pendingPermissions: ReadonlyMap<string, TPermission>;
      }
    | undefined,
): { client: TClient; permissions: TPermission[] } | null {
  if (lead.serverId === originServerId || !target?.client?.isConnected) return null;
  const agent = target.agents.get(lead.agentId);
  if (!agent || agent.archivedAt || agent.workspaceId !== lead.workspaceId) return null;
  const permissions = [...target.pendingPermissions.values()].filter(
    (item) => item.agentId === lead.agentId && item.request.kind === "tool",
  );
  return permissions.length ? { client: target.client, permissions } : null;
}
