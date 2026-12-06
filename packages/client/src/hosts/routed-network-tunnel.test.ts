import { expect, it, vi } from "vitest";
import type { DaemonTransport } from "../daemon-client-transport-types.js";
import { establishRoutedNetworkTunnel } from "./routed-network-tunnel.js";

vi.mock("./index.js", () => ({ createHostChannelTransport: vi.fn() }));
vi.mock("@getpaseo/protocol/messages", async () => {
  const { WSTunnelHandshakeResponseSchema } = await import("../../../protocol/src/messages.js");
  return { WSTunnelHandshakeResponseSchema };
});
function fixture() {
  let onOpen = () => {};
  let onClose = () => {};
  let onMessage: (value: unknown, binary: boolean) => void | Promise<void> = () => {};
  const unsubscribe = () => {};
  const transport: DaemonTransport = {
    send: vi.fn(),
    close: vi.fn(),
    onOpen: (callback) => {
      onOpen = callback;
      return unsubscribe;
    },
    onClose: (callback) => {
      onClose = callback;
      return unsubscribe;
    },
    onError: () => unsubscribe,
    onMessage: (callback) => {
      onMessage = callback;
      return unsubscribe;
    },
  };
  return {
    transport,
    open: () => onOpen(),
    disconnect: () => onClose(),
    message: (message: unknown, binary: boolean) => onMessage(message, binary),
  };
}
it("binds a one-use ticket once to the local-to-remote route and stops sending on disconnect", async () => {
  const f = fixture();
  const opening = establishRoutedNetworkTunnel(f.transport, "ticket-from-the-exact-host");
  f.open();
  f.open();
  await Promise.resolve();
  expect(f.transport.send).toHaveBeenCalledExactlyOnceWith(
    JSON.stringify({
      type: "tunnel_hello",
      ticket: "ticket-from-the-exact-host",
    }),
  );
  await f.message(
    JSON.stringify({
      type: "tunnel_ready",
      protocolVersion: 1,
      maxFramePayloadBytes: 16384,
      initialStreamWindowBytes: 32768,
      initialConnectionWindowBytes: 65536,
    }),
    false,
  );
  const tunnel = await opening;
  const reader = vi.fn();
  const closed = vi.fn();
  tunnel.onBinary(reader);
  tunnel.onClose(closed);
  const bytes = new Uint8Array([1, 2, 3]);
  await tunnel.send(bytes);
  await f.message(bytes, true);
  expect(reader).toHaveBeenCalledExactlyOnceWith(bytes);
  f.disconnect();
  expect(closed).toHaveBeenCalledTimes(1);
  await expect(tunnel.send(bytes)).rejects.toThrow("closed");
});
it("rejects a non-ready reply without opening a fallback transport", async () => {
  const f = fixture();
  const opening = establishRoutedNetworkTunnel(f.transport, "ticket");
  await f.message(JSON.stringify({ type: "not_a_tunnel" }), false);
  await expect(opening).rejects.toThrow("not authorized or could not open");
  expect(f.transport.close).toHaveBeenCalledTimes(1);
});
