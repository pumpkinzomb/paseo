import { openRoutedNetworkTunnel, type RoutedNetworkTunnel } from "@getpaseo/client/internal/hosts";
import { getDesktopHost, type RoutedBrowserProxyEvent } from "@/desktop/host";
import { getHostRuntimeStore } from "@/runtime/host-runtime";
import { readHostBrowserRouting } from "./bridge";

const tunnels = new Map<string, RoutedNetworkTunnel | null>();
const FRAME_LIMIT = 256 * 1024;

export async function handleRoutedBrowserWireEvent(event: RoutedBrowserProxyEvent): Promise<void> {
  if (!event || typeof event.routeId !== "string") return;
  const { routeId } = event;
  const reply = getDesktopHost()?.browser?.replyToRoutedProxy;
  if (!reply) return;
  const close = () => {
    const wire = tunnels.get(routeId);
    tunnels.delete(routeId);
    wire?.close();
  };
  if (event.kind === "close") {
    close();
    return;
  }
  try {
    if (event.kind === "open") {
      if (tunnels.size >= 32 || tunnels.has(routeId)) throw new Error("Browser tunnel limit");
      const { originServerId, serverId } = event.target;
      const store = getHostRuntimeStore();
      const routing = readHostBrowserRouting(serverId);
      const destinationSnapshot = store.getSnapshot(serverId);
      const destination = destinationSnapshot?.client;
      const origin = store.getSnapshot(originServerId)?.client;
      if (
        !origin ||
        !destination ||
        origin.getLastServerInfoMessage()?.serverId !== originServerId ||
        routing.kind !== "remote" ||
        routing.support !== "supported" ||
        destinationSnapshot?.activeConnection?.type !== "routed" ||
        destinationSnapshot.activeConnection.endpoint !== originServerId
      ) {
        throw new Error("The registered browser route is no longer active");
      }
      tunnels.set(routeId, null);
      const wire = await openRoutedNetworkTunnel({ origin, destination, targetServerId: serverId });
      if (!tunnels.has(routeId)) {
        wire.close();
        return;
      }
      tunnels.set(routeId, wire);
      wire.onBinary(async (bytes) => {
        if (bytes.byteLength > FRAME_LIMIT) {
          close();
          return;
        }
        await reply({ kind: "data", routeId, bytes });
      });
      wire.onClose(() => {
        tunnels.delete(routeId);
        void reply({ kind: "close", routeId }).catch(() => {});
      });
      await reply({ kind: "ready", routeId, limits: wire.ready });
    } else if (event.kind === "send") {
      const wire = tunnels.get(routeId);
      if (!wire || !(event.bytes instanceof Uint8Array) || event.bytes.byteLength > FRAME_LIMIT)
        throw new Error("Invalid remote browser frame");
      await wire.send(event.bytes);
      await reply({ kind: "ack", routeId, frameId: event.frameId });
    }
  } catch {
    close();
    await reply({ kind: "close", routeId }).catch(() => {});
  }
}
