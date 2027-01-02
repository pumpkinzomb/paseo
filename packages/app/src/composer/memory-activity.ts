import { useEffect, useState } from "react";
import { useHostRuntimeClient, useHostRuntimeIsConnected } from "@/runtime/host-runtime";
import { useSessionStore } from "@/stores/session-store";
import type { StreamItem } from "@/types/stream";

export function currentCompaction(items?: readonly StreamItem[]) {
  if (!items) return false;
  for (let i = items.length - 1; i >= 0; i--) {
    const row = items[i];
    if (row?.kind === "compaction") return row.status === "loading";
    if (row?.kind === "user_message" || row?.kind === "turn_summary") return false;
  }
  return false;
}

export function useMemoryActivity(serverId: string, agentId: string, panelOpen: boolean) {
  const client = useHostRuntimeClient(serverId);
  const connected = useHostRuntimeIsConnected(serverId);
  const compacting = useSessionStore((s) =>
    currentCompaction(s.sessions[serverId]?.agentStreamTail?.get(agentId)),
  );
  const running = useSessionStore(
    (s) => s.sessions[serverId]?.agents?.get(agentId)?.status === "running",
  );
  const [busy, setBusy] = useState(false);
  useEffect(() => {
    if (!client || !connected) {
      setBusy(false);
      return;
    }
    let live = true;
    let timer: ReturnType<typeof setTimeout>;
    async function refresh() {
      let delay = 15000;
      try {
        const result = await client!.manageOwnerMemory(
          { kind: "read", progressOnly: true },
          agentId,
        );
        if (!live) return;
        const working = result.context?.repair?.running === true;
        setBusy(working);
        if (working || panelOpen || running) delay = 2500;
      } catch {
        if (live) setBusy(false);
      }
      if (live) timer = setTimeout(refresh, delay);
    }
    void refresh();
    return () => {
      live = false;
      clearTimeout(timer);
    };
  }, [client, connected, agentId, serverId, panelOpen, running, compacting]);
  if (!connected) return null;
  if (compacting) return "message.compaction.loading";
  return busy ? "leadIdentity.history.working" : null;
}
