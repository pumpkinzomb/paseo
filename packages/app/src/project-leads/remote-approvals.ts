import type { RemoteProjectLead } from "@getpaseo/protocol/project-lead-links";

export function countLinkedRemoteApprovals(
  leads: readonly RemoteProjectLead[],
  sessions: Record<string, {
    client?: { isConnected: boolean } | null;
    pendingPermissions: ReadonlyMap<string, { agentId: string }>;
  } | undefined>,
): number[] {
  return leads.map((lead) => {
    const target = sessions[lead.serverId];
    if (!target?.client?.isConnected) return 0;
    return [...target.pendingPermissions.values()].filter((item) => item.agentId === lead.agentId)
      .length;
  });
}
