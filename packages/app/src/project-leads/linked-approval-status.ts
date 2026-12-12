import { getParentAddressFromLabels } from "@getpaseo/protocol/agent-labels";
import { isIndependentLead } from "@getpaseo/protocol/project-lead-links";

export type LinkedApprovalAgent = Parameters<typeof isIndependentLead>[0] & { serverId: string };

export function countLinkedApprovalStatus(
  serverId: string,
  linkedIds: readonly string[],
  directory: ReadonlyMap<string, LinkedApprovalAgent> | undefined,
  pending: ReadonlyMap<string, { agentId: string }> | undefined,
): ReadonlyMap<string, number> {
  // Presentation only. Use the connected owner's existing directory and return no request fields.
  const counts = new Map<string, number>();
  if (!directory || !pending?.size) return counts;
  const visible = (id: string) => {
    const agent = directory.get(id);
    return agent?.serverId === serverId &&
      agent.workspaceId &&
      !agent.internal &&
      !agent.background &&
      !agent.archivedAt
      ? agent
      : undefined;
  };
  const roots = new Set(
    linkedIds.filter((id) => {
      const lead = visible(id);
      return lead && isIndependentLead(lead);
    }),
  );
  if (!roots.size) return counts;
  const resolved = new Map<string, string | null>();
  const resolve = (id: string): string | null => {
    const visited = new Set<string>();
    let current = id;
    let root: string | null = null;
    while (!visited.has(current)) {
      if (roots.has(current)) {
        root = current;
        break;
      }
      const cached = resolved.get(current);
      if (cached !== undefined) {
        root = cached;
        break;
      }
      visited.add(current);
      const agent = visible(current);
      if (!agent) break;
      const parent = getParentAddressFromLabels(agent.labels, serverId);
      if (parent?.serverId !== serverId) break;
      current = parent.agentId;
    }
    for (const member of visited) resolved.set(member, root);
    return root;
  };
  for (const entry of pending.values()) {
    const lead = resolve(entry.agentId);
    if (lead) counts.set(lead, (counts.get(lead) ?? 0) + 1);
  }
  return counts;
}
