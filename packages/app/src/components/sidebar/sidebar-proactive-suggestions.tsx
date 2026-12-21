import { useCallback, useEffect, useState } from "react";
import { useTranslation } from "react-i18next";
import type { OwnerMemoryOperation, OwnerMemorySnapshot } from "@getpaseo/protocol/messages";
import { Button } from "@/components/ui/button";
import { useHostFeature } from "@/runtime/host-features";
import { useHosts, useHostRuntimeClient, useHostRuntimeIsConnected } from "@/runtime/host-runtime";
import { PersonalMemorySheet } from "./personal-memory-sheet";

const proactiveStatus = (snapshot: OwnerMemorySnapshot) => snapshot.proactive;

export function SidebarProactiveSuggestions() {
  const hosts = useHosts();
  return hosts.map((host) => (
    <HostSuggestion
      key={host.serverId}
      serverId={host.serverId}
      name={host.label || host.serverId}
    />
  ));
}

function HostSuggestion({ serverId, name }: { serverId: string; name: string }) {
  const { t } = useTranslation();
  const supported = useHostFeature(serverId, "ownerMemory");
  const connected = useHostRuntimeIsConnected(serverId);
  const client = useHostRuntimeClient(serverId);
  const [visible, setVisible] = useState(false);
  const [available, setAvailable] = useState(false);
  const manage = useCallback(
    async (op: OwnerMemoryOperation) => {
      if (!client || !connected) throw Error("Host disconnected");
      const snapshot = await client.manageOwnerMemory(op);
      setAvailable(Boolean(proactiveStatus(snapshot)?.current));
      return snapshot;
    },
    [client, connected],
  );
  useEffect(() => {
    setAvailable(false);
    if (!client || !supported || !connected) return;
    let disposed = false;
    let running = false;
    let timer: ReturnType<typeof setInterval> | undefined;
    const poll = async () => {
      if (running || disposed) return;
      running = true;
      try {
        const response = await client.manageOwnerMemory({ kind: "proactive-read" });
        if (disposed) return;
        const status = proactiveStatus(response);
        setAvailable(Boolean(status?.current));
        if (!timer && status) timer = setInterval(() => void poll(), 120_000);
      } catch {
        if (!disposed) {
          setAvailable(false);
          // An older daemon or a non-owner connection must not receive retries.
          if (timer) clearInterval(timer);
          timer = undefined;
        }
      } finally {
        running = false;
      }
    };
    void poll();
    return () => {
      disposed = true;
      if (timer) clearInterval(timer);
    };
  }, [client, connected, supported]);

  const openPanel = useCallback(() => setVisible(true), []);
  const closePanel = useCallback(() => setVisible(false), []);
  if (!connected || !supported) return null;
  return (
    <>
      {available ? (
        <Button variant="outline" onPress={openPanel} testID="sidebar-proactive-badge">
          {t("leadIdentity.proactive.badge")}
        </Button>
      ) : null}
      {visible ? (
        <PersonalMemorySheet showProactive name={name} manage={manage} onClose={closePanel} />
      ) : null}
    </>
  );
}
