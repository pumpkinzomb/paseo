import { EventEmitter } from "node:events";
import type { IpcMainInvokeEvent, WebContents } from "electron";
import { expect, test } from "vitest";
import { createRoutedWireBroker, type RoutedWireEvent } from "./routed-wire.js";

function renderer() {
  const frame = {};
  const contents = Object.assign(new EventEmitter(), {
    mainFrame: frame,
    isDestroyed: () => false,
  }) as unknown as WebContents;
  const event = { sender: contents, senderFrame: frame } as unknown as IpcMainInvokeEvent;
  return { contents, event };
}

const target = { type: "routed" as const, serverId: "remote", originServerId: "origin" };
const limits = {
  maxFramePayloadBytes: 65536,
  initialStreamWindowBytes: 524288,
  initialConnectionWindowBytes: 4194304,
};

test("the IPC wire is pinned to the originating main frame and closes on reload", async () => {
  const messages: RoutedWireEvent[] = [];
  const broker = createRoutedWireBroker((_sender, message) => messages.push(message));
  const { contents, event } = renderer();
  const opening = broker.open(contents, target);
  const routeId = messages[0]!.routeId;
  let connected = false;
  void opening.then(() => {
    connected = true;
  });
  broker.accept(renderer().event, { kind: "ready", routeId, limits });
  broker.accept({ ...event, senderFrame: null }, { kind: "ready", routeId, limits });
  await Promise.resolve();
  expect(connected).toBe(false);
  broker.accept(event, { kind: "ready", routeId, limits });
  const wire = await opening;

  const sending = wire.sendBinary(new Uint8Array([2, 9]));
  const send = messages[1]!;
  if (send.kind !== "send") throw new Error("Expected write");
  expect(send.bytes).toEqual(new Uint8Array([2, 9]));
  broker.accept(event, { kind: "ack", routeId, frameId: send.frameId });
  await sending;

  const received: Uint8Array[] = [];
  wire.onBinary((bytes) => received.push(bytes));
  broker.accept(renderer().event, { kind: "data", routeId, bytes: new Uint8Array([0]) });
  broker.accept(event, { kind: "data", routeId, bytes: new Uint8Array([1]) });
  expect(received).toEqual([new Uint8Array([1])]);

  let closed = false;
  wire.onClose(() => {
    closed = true;
  });
  contents.emit("did-start-navigation", {}, "paseo://desktop", false, true);
  expect(closed).toBe(true);
  await expect(wire.sendBinary(new Uint8Array([1]))).rejects.toThrow();
});

test("malformed negotiation closes the channel without creating a fallback", async () => {
  const messages: RoutedWireEvent[] = [];
  const broker = createRoutedWireBroker((_sender, message) => messages.push(message));
  const { contents, event } = renderer();
  const opening = broker.open(contents, target);
  broker.accept(event, {
    kind: "ready",
    routeId: messages[0]!.routeId,
    limits: { ...limits, maxFramePayloadBytes: 0 },
  });
  await expect(opening).rejects.toThrow("Invalid remote browser tunnel limits");
});
