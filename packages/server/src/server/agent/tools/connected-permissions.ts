import type { ToolHosts } from "../host-operations/index.js";
import type { AgentSnapshotPayload } from "@getpaseo/protocol/messages";
import { isActiveProjectAgent } from "@getpaseo/protocol/project-lead-links";

function summaries(serverId: string, agent: AgentSnapshotPayload) {
  if (!isActiveProjectAgent(agent)) return [];
  return agent.pendingPermissions.map(({ id, provider, name, kind, metadata }) => ({
    serverId,
    agentId: agent.id,
    status: agent.status,
    reviewScope:
      ((provider === "codex" &&
        name === "CodexBash" &&
        metadata?.nekoCommandReview === "manager_once") ||
        metadata?.nekoToolReview === "manager_once") &&
      agent.currentModeId !== "read-only" &&
      agent.currentModeId !== "plan"
        ? ("manager_once" as const)
        : ("check_on_host" as const),
    request: { id, provider, name, kind },
  }));
}

export async function connectedPermissions(hosts: ToolHosts, signal?: AbortSignal) {
  const directory = await hosts.directory();
  const targets = new Set<string>();
  const unavailable = new Set<string>();
  for (const host of directory.hosts) {
    if (!host.enabled || host.serverId === directory.self.serverId) continue;
    if (host.serverId && host.status === "online") targets.add(host.serverId);
    else unavailable.add(host.serverId ?? host.registrationId);
  }
  const lists = await Promise.all(
    [...targets].map(async (serverId) => {
      unavailable.delete(serverId);
      try {
        return await hosts.use(
          serverId,
          async (client) => {
            const rows: ReturnType<typeof summaries> = [];
            const visited = new Set<string>();
            let cursor: string | undefined;
            do {
              signal?.throwIfAborted();
              const page = await client.fetchAgents({
                filter: { includeArchived: false },
                page: { limit: 200, ...(cursor ? { cursor } : {}) },
              });
              for (const { agent } of page.entries) rows.push(...summaries(serverId, agent));
              if (!page.pageInfo.hasMore) break;
              cursor = page.pageInfo.nextCursor ?? undefined;
              if (!cursor || visited.has(cursor)) throw Error("Invalid host cursor");
              visited.add(cursor);
            } while (cursor);
            return rows;
          },
          signal,
        );
      } catch {
        signal?.throwIfAborted();
        unavailable.add(serverId);
        return [];
      }
    }),
  );
  return { rows: lists.flat(), unavailable: [...unavailable] };
}
