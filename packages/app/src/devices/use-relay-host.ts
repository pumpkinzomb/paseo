import { useHostRuntimeClient, useHostRuntimeSnapshot } from "@/runtime/host-runtime";
import { useSessionStore } from "@/stores/session-store";
import { confirmDialog } from "@/utils/confirm-dialog";

export function useRelayHost(serverId: string) {
  const supported = useSessionStore(
    (s) => s.sessions[serverId]?.serverInfo?.features?.relayControls === true,
  );
  const online = useHostRuntimeSnapshot(serverId)?.connectionStatus === "online";
  const client = useHostRuntimeClient(serverId);
  return { supported, online, client, confirmDialog };
}
