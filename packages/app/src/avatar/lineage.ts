import type { AvatarAgent } from "./model";
/** Missing archived anchors are metadata lookups, never transcript/history subscriptions. */
export async function loadAvatarLineage(input: {
  serverId: string;
  workspaceId: string;
  agentId: string;
  getAgent: (id: string) => AvatarAgent | undefined;
  fetchAgent: (id: string) => Promise<AvatarAgent | undefined>;
}): Promise<AvatarAgent[]> {
  const records: AvatarAgent[] = [];
  const visited = new Set<string>();
  let id: string | undefined = input.agentId;
  while (id && !visited.has(id)) {
    if (visited.size >= 128) throw new Error("Avatar ancestry exceeds the lookup limit.");
    visited.add(id);
    const agent: AvatarAgent | undefined = input.getAgent(id) ?? (await input.fetchAgent(id));
    if (!agent || agent.id !== id || agent.serverId !== input.serverId) break;
    if (!records.length && agent.workspaceId !== input.workspaceId) break;
    records.push(agent);
    if (agent.parent?.serverId !== input.serverId) break;
    id = agent.parent.agentId;
  }
  return records;
}
