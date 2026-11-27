import { useHostRuntimeClient, useHostRuntimeIsConnected } from "@/runtime/host-runtime";
import { useFetchQuery, useFetchQueries } from "@/data/query";
import { useSessionStore } from "@/stores/session-store";
import { normalizeAgentSnapshot } from "@/utils/agent-snapshots";
import { toAvatarAgent } from "./binding";
import { loadAvatarLineage } from "./lineage";
import { resolveAvatarScope, type AvatarAgent, type AvatarConversation } from "./model";

export function useAvatarLineage(
  serverId: string,
  workspaceId: string,
  agentId: string,
  getAgent: (id: string) => AvatarAgent | undefined,
) {
  const client = useHostRuntimeClient(serverId);
  const connected = useHostRuntimeIsConnected(serverId);
  const generation = useSessionStore((state) => state.sessions[serverId]?.clientGeneration ?? 0);
  const missing =
    resolveAvatarScope({ serverId, workspaceId, agentId, getAgent }).reason === "missing";
  return useFetchQuery({
    queryKey: ["avatarLineage", serverId, workspaceId, agentId, generation],
    enabled: Boolean(agentId && client && connected && missing),
    queryFn: async () => {
      if (!client) return [];
      return loadAvatarLineage({
        serverId,
        workspaceId,
        agentId,
        getAgent,
        fetchAgent: async (id) => {
          const result = await client.fetchAgent({ agentId: id });
          return result ? toAvatarAgent(normalizeAgentSnapshot(result.agent, serverId)) : undefined;
        },
      });
    },
    retry: false,
    dataShape: "value",
    staleTimeMs: 1000,
  });
}
export function useAvatarConversationRecords(
  serverId: string,
  conversation: AvatarConversation | null | undefined,
  getAgent: (id: string) => AvatarAgent | undefined,
) {
  const client = useHostRuntimeClient(serverId);
  const connected = useHostRuntimeIsConnected(serverId);
  const generation = useSessionStore((state) => state.sessions[serverId]?.clientGeneration ?? 0);
  const ids = new Set(
    [conversation?.segments[0]?.agentId, conversation?.activeAgentId].filter((id): id is string =>
      Boolean(id),
    ),
  );
  const results = useFetchQueries(
    [...ids]
      .filter((id) => !getAgent(id))
      .map((agentId) => ({
        queryKey: [
          "avatarConversationAgent",
          serverId,
          conversation?.segments[0]?.agentId,
          agentId,
          generation,
        ],
        enabled: Boolean(client && connected),
        queryFn: async () => {
          if (!client) return null;
          const result = await client.fetchAgent({ agentId });
          return result?.agent.id === agentId
            ? (toAvatarAgent(normalizeAgentSnapshot(result.agent, serverId)) ?? null)
            : null;
        },
        retry: false,
        dataShape: "value" as const,
        staleTimeMs: 1000,
      })),
  );
  return {
    records: results.flatMap((result) => (result.data ? [result.data] : [])),
    loading: results.some((result) => result.isPending && result.isFetching),
  };
}
