import { useMemo } from "react";
import { useShallow } from "zustand/shallow";
import { useFetchQueries } from "@/data/query";
import { selectHostFeature } from "@/runtime/host-features";
import {
  getHostRuntimeStore,
  useHostRuntimeConnectionStatuses,
  type useHosts,
} from "@/runtime/host-runtime";
import { useSessionStore } from "@/stores/session-store";

async function readStatus(serverId: string) {
  const client = getHostRuntimeStore().getClient(serverId);
  if (!client) throw Error("Offline");
  const snapshot = await client.manageOwnerMemory({ kind: "proactive-read" });
  if (getHostRuntimeStore().getClient(serverId) !== client) throw Error("Host changed");
  return snapshot.proactive ? { ...snapshot.proactive, memoryEnabled: snapshot.enabled } : null;
}

// One observer per connected host for both the badge and the open briefing.
export function useCoordinatorFollowUps(hosts: ReturnType<typeof useHosts>, enabled: boolean) {
  const ids = useMemo(() => hosts.map((h) => h.serverId), [hosts]);
  const statuses = useHostRuntimeConnectionStatuses(ids);
  const supported = useSessionStore(
    useShallow((state) => ids.map((id) => selectHostFeature(state, id, "ownerMemory"))),
  );
  const active = hosts.filter(
    ({ serverId }, i) => enabled && supported[i] && statuses.get(serverId) === "online",
  );
  const results = useFetchQueries<Awaited<ReturnType<typeof readStatus>>>(
    active.map(({ serverId }) => ({
      queryKey: ["coordinator-follow-up", serverId],
      queryFn: () => readStatus(serverId),
      dataShape: "value",
      staleTimeMs: 0,
      gcTime: 0,
      retry: false,
      // Keep the existing low-frequency poll alive across reconnects and failed reads.
      refetchInterval: 120_000,
    })),
  );
  return active.map(({ serverId, label }, i) => ({
    serverId,
    label: label || serverId,
    query: results[i]!,
  }));
}
export type HostFollowUp = ReturnType<typeof useCoordinatorFollowUps>[number];
