import { createHash } from "node:crypto";

export interface AgentBrowserScope {
  serverId: string;
  workspaceId: string;
  agentId: string;
  networkMode?: "remote-loopback" | "remote-public";
}

export function readAgentBrowserScope(value: unknown): AgentBrowserScope | null {
  if (!value || typeof value !== "object") return null;
  const { serverId, workspaceId, agentId, networkMode } = value as Partial<AgentBrowserScope>;
  const valid = (id: unknown): id is string =>
    typeof id === "string" && /^[A-Za-z0-9_-]{1,256}$/.test(id);
  return valid(serverId) &&
    valid(workspaceId) &&
    valid(agentId) &&
    (networkMode === undefined ||
      networkMode === "remote-loopback" ||
      networkMode === "remote-public")
    ? { serverId, workspaceId, agentId, ...(networkMode ? { networkMode } : {}) }
    : null;
}

export function agentBrowserPartition(scope: AgentBrowserScope): string {
  return (
    "paseo-agent-browser-" +
    createHash("sha256")
      .update(
        JSON.stringify([
          scope.serverId,
          scope.workspaceId,
          scope.agentId,
          ...(scope.networkMode ? [scope.networkMode] : []),
        ]),
      )
      .digest("hex")
  );
}

export class AgentBrowserProfileGrants {
  private readonly partitions = new Map<number, Set<string>>();

  grant(hostId: number, scope: AgentBrowserScope): string {
    const partition = agentBrowserPartition(scope);
    const registered = this.partitions.get(hostId) ?? new Set<string>();
    if (registered.size >= 128 && !registered.has(partition))
      throw new Error("Agent browser profile limit reached for this window");
    registered.add(partition);
    this.partitions.set(hostId, registered);
    return partition;
  }

  allows(hostId: number, partition: string | undefined): boolean {
    return Boolean(partition && this.partitions.get(hostId)?.has(partition));
  }

  drop(hostId: number): void {
    this.partitions.delete(hostId);
  }
}
