import { WSTunnelHandshakeResponseSchema } from "@getpaseo/protocol/messages";
import type { DaemonClient } from "../daemon-client.js";
import type { DaemonTransport } from "../daemon-client-transport-types.js";
import { safeRandomId } from "../daemon-client-transport-utils.js";
import { createHostChannelTransport } from "./index.js";

export interface RoutedNetworkTunnel {
  ready: {
    maxFramePayloadBytes: number;
    initialStreamWindowBytes: number;
    initialConnectionWindowBytes: number;
  };
  send(bytes: Uint8Array): Promise<void>;
  onBinary(callback: (bytes: Uint8Array) => void | Promise<void>): () => void;
  onClose(callback: (error?: Error) => void): () => void;
  close(): void;
}

/** Consume a single-use ticket on the exact already registered destination, not on a new direct socket. */
export async function openRoutedNetworkTunnel(input: {
  origin: DaemonClient;
  destination: DaemonClient;
  targetServerId: string;
  timeoutMs?: number;
}): Promise<RoutedNetworkTunnel> {
  const { origin, destination, targetServerId, timeoutMs } = input;
  if (
    !origin.isConnected ||
    !destination.isConnected ||
    destination.getLastServerInfoMessage()?.serverId !== targetServerId ||
    origin.getLastServerInfoMessage()?.serverId === targetServerId
  )
    throw new Error("The requested remote browser host is not connected.");
  const { ticket } = await destination.createNetworkTunnelTicket();
  // Opening a second logical route is intentional: the normal agent RPC channel
  // must not receive or be replaced by the tunnel handoff.
  const wire = createHostChannelTransport(
    origin,
    targetServerId,
    safeRandomId(),
    null,
  )({
    url: "ws://paseo-host-route/ws",
  });
  return establishRoutedNetworkTunnel(wire, ticket, timeoutMs);
}

export function establishRoutedNetworkTunnel(
  transport: DaemonTransport,
  ticket: string,
  timeoutMs = 10_000,
): Promise<RoutedNetworkTunnel> {
  return new Promise((resolve, reject) => {
    const bytesListeners = new Set<(bytes: Uint8Array) => void | Promise<void>>();
    const closeListeners = new Set<(error?: Error) => void>();
    const unsubscribers: Array<() => void> = [];
    let closed = false;
    let opened = false;
    let handshaken = false;
    const timer = setTimeout(
      () => finish(new Error("Remote browser tunnel did not open.")),
      timeoutMs,
    );
    function finish(error?: Error) {
      if (closed) return;
      closed = true;
      clearTimeout(timer);
      for (const unsubscribe of unsubscribers) unsubscribe();
      transport.close();
      if (!handshaken) reject(error ?? new Error("Remote browser tunnel closed."));
      for (const listener of closeListeners) listener(error);
      bytesListeners.clear();
      closeListeners.clear();
    }
    unsubscribers.push(
      transport.onOpen(() => {
        if (closed || opened) return;
        opened = true;
        void Promise.resolve()
          .then(() => transport.send(JSON.stringify({ type: "tunnel_hello", ticket })))
          .catch(() => finish(new Error("Remote browser tunnel handshake could not be sent.")));
      }),
    );
    unsubscribers.push(transport.onClose(() => finish()));
    unsubscribers.push(transport.onError(() => finish(new Error("Remote browser route failed."))));
    unsubscribers.push(
      transport.onMessage(async (value, binary) => {
        if (closed) return;
        if (!handshaken) {
          if (binary || typeof value !== "string") {
            finish(new Error("Remote browser tunnel returned an invalid handshake."));
            return;
          }
          let raw: unknown;
          try {
            raw = JSON.parse(value);
          } catch {
            raw = null;
          }
          const result = WSTunnelHandshakeResponseSchema.safeParse(raw);
          if (!result.success || result.data.type !== "tunnel_ready") {
            finish(new Error("Remote browser tunnel was not authorized or could not open."));
            return;
          }
          handshaken = true;
          clearTimeout(timer);
          resolve({
            ready: result.data,
            async send(bytes) {
              if (closed) throw new Error("Remote browser tunnel is closed.");
              await transport.send(bytes);
            },
            onBinary(callback) {
              bytesListeners.add(callback);
              return () => bytesListeners.delete(callback);
            },
            onClose(callback) {
              if (closed) {
                callback();
                return () => {};
              }
              closeListeners.add(callback);
              return () => closeListeners.delete(callback);
            },
            close: () => finish(),
          });
          return;
        }
        if (!binary || !(value instanceof Uint8Array)) {
          finish(new Error("Unexpected frame on the remote browser tunnel."));
          return;
        }
        await Promise.all([...bytesListeners].map((callback) => callback(value)));
      }),
    );
  });
}
