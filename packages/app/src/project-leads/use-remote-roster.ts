import type { RemoteProjectLead } from "@getpaseo/protocol/project-lead-links";
import { useSyncExternalStore } from "react";
import { useFetchQueries } from "@/data/query";
import { getHostRuntimeStore, useHosts } from "@/runtime/host-runtime";
import type { useSessionStore } from "@/stores/session-store";
import { resolveRemoteLeadRosterRow } from "./remote-roster";

type Sessions = ReturnType<typeof useSessionStore.getState>["sessions"];

export function useRemoteRoster(links: readonly RemoteProjectLead[], sessions: Sessions) {
  const runtime = getHostRuntimeStore();
  const hostList = useHosts();
  // React subscribes to a scalar signature to distinguish reconnections even
  // when the runtime reuses its client and the cached directory has not changed.
  const getSignature = () =>
    JSON.stringify(
      links.map(({ serverId }) => {
        const state = runtime.getSnapshot(serverId);
        return state
          ? [
              state.connectionEpoch,
              state.clientGeneration,
              state.connectionStatus,
              state.agentDirectoryStatus,
            ]
          : null;
      }),
    );
  useSyncExternalStore((notify) => runtime.subscribeAll(notify), getSignature, getSignature);

  const sources = links.map((link) => {
    const session = sessions[link.serverId];
    const snapshot = runtime.getSnapshot(link.serverId);
    const client = session?.client;
    const connected = Boolean(
      client?.isConnected &&
      snapshot?.client === client &&
      snapshot.connectionStatus === "online" &&
      client.getLastServerInfoMessage()?.serverId === link.serverId,
    );
    return {
      link,
      client,
      snapshot,
      connected,
      directoryReady: connected && snapshot?.agentDirectoryStatus === "ready",
      current: session?.agents.get(link.agentId),
    };
  });
  const lookups = useFetchQueries(
    sources.map(({ link, client, snapshot, current, directoryReady }) => ({
      queryKey: [
        "linked-remote-lead-lookup",
        link.serverId,
        link.agentId,
        snapshot?.clientGeneration,
        snapshot?.connectionEpoch,
      ],
      enabled: Boolean(directoryReady && !current),
      dataShape: "value",
      staleTimeMs: 0,
      retry: 1,
      queryFn: async () => {
        if (!client || !snapshot) throw Error("Linked host is not connected");
        // Active lists exclude archived records. Only an exact successful
        // read (or positive invalid record) can establish a stale link.
        const result = await client.fetchAgent({ agentId: link.agentId, timeout: 5000 });
        const now = runtime.getSnapshot(link.serverId);
        if (
          now?.client !== client ||
          now.connectionStatus !== "online" ||
          now.connectionEpoch !== snapshot.connectionEpoch ||
          now.clientGeneration !== snapshot.clientGeneration
        ) {
          throw Error("Linked host changed during lookup");
        }
        return result?.agent ?? null;
      },
    })),
  );

  return sources.map(({ link, connected, directoryReady, current }, index) => {
    const lookup = lookups[index];
    const row = resolveRemoteLeadRosterRow({
      link,
      connected,
      directoryReady,
      current,
      lookup: lookup?.isSuccess ? lookup.data : undefined,
      hostLabel: hostList.find((host) => host.serverId === link.serverId)?.label,
    });
    return { link, state: row.state, title: row.title };
  });
}
