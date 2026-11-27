import { useEffect, useRef } from "react";
import { v4 as uuid } from "uuid";
import { useHostRuntimeClient, useHostRuntimeIsConnected } from "@/runtime/host-runtime";
import { useSessionStore } from "@/stores/session-store";
import type { AvatarScope } from "./model";
import { createAvatarPresenceLease } from "./presence-lease";

export function useAvatarPresence(scope: AvatarScope, supported: boolean) {
  const { serverId, workspaceId, agentId, leadAgentId } = scope;
  const client = useHostRuntimeClient(serverId);
  const connected = useHostRuntimeIsConnected(serverId);
  const generation = useSessionStore((state) => state.sessions[serverId]?.clientGeneration ?? 0);
  // COMPAT(nativeAvatarExpressions): added after v0.15.22; remove gate after 2027-05-18.
  const nativeSupported = useSessionStore(
    (state) => state.sessions[serverId]?.serverInfo?.features?.nativeAvatarExpressions === true,
  );
  // An assigned canvas owns this hook. Visibility gates the lease; legacy opt-in bits do not.
  const active = useRef(false);
  const current = useRef<ReturnType<typeof createAvatarPresenceLease> | null>(null);
  useEffect(() => {
    if (!supported || !connected || !client) return;
    const lease = createAvatarPresenceLease(
      { workspaceId, agentId, leadAgentId },
      uuid(),
      (input) =>
        client.updateAvatarPresence({
          ...input,
          ...(nativeSupported ? { nativeExpressions: true } : {}),
        }),
    );
    current.current = lease;
    lease.setEnabled(active.current);
    return () => {
      current.current = null;
      lease.dispose();
    };
  }, [
    client,
    connected,
    generation,
    supported,
    nativeSupported,
    serverId,
    workspaceId,
    agentId,
    leadAgentId,
  ]);
  return (enabled: boolean) => {
    active.current = enabled;
    current.current?.setEnabled(enabled);
  };
}
