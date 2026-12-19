import { EventEmitter } from "node:events";
import { PassThrough } from "node:stream";
import { it, expect, vi } from "vitest";
import { windowBroker } from "./window-assist.js";

function fixture() {
  const child = Object.assign(new EventEmitter(), {
    stdin: new PassThrough(),
    stdout: new PassThrough(),
    kill: vi.fn(),
  });
  const broker = windowBroker(async () => child as never);
  return { child, broker };
}
it("binds one window to the requesting conversation and cancels outstanding work on stop", async () => {
  const { child, broker } = fixture();
  const owner = {};
  const ready = broker(owner, { action: "start" });
  await new Promise((resolve) => setImmediate(resolve));
  child.stdout.write('{"controls":[]}\n');
  expect(await ready).toEqual({ controls: [] });
  await expect(broker({}, { action: "snapshot" })).rejects.toThrow();
  await expect(broker(owner, { action: "start" })).rejects.toThrow();
  await expect(broker(owner, { action: "press" })).rejects.toThrow();
  const snapshot = broker(owner, { action: "snapshot" });
  await expect(broker(owner, { action: "snapshot" })).rejects.toThrow();
  expect(await broker(owner, { action: "stop" })).toEqual({ stopped: true });
  await expect(snapshot).rejects.toThrow();
  expect(child.kill).toHaveBeenCalledOnce();
});
it("never restarts a closed window or retries an action", async () => {
  const { child, broker } = fixture();
  const owner = {};
  const start = broker(owner, { action: "start" });
  await new Promise((resolve) => setImmediate(resolve));
  child.emit("exit", 0);
  await expect(start).rejects.toThrow();
  await expect(
    broker(owner, { action: "press", ref: "12345678-1234-4234-8234-123456789012" }),
  ).rejects.toThrow();
  expect(child.stdin.readableLength).toBe(0);
});
