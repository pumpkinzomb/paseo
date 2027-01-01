import { EventEmitter } from "node:events";
import { PassThrough } from "node:stream";
import { it, expect, vi } from "vitest";
import { windowBroker, windowImageResult } from "./window-assist.js";

function fixture(timeout?: number | null) {
  const child = Object.assign(new EventEmitter(), {
    stdin: new PassThrough(),
    stdout: new PassThrough(),
    kill: vi.fn(),
  });
  const broker = windowBroker(async () => child as never, timeout);
  return { child, broker };
}
it("binds one window to the requesting conversation and cancels outstanding work on stop", async () => {
  const { child, broker } = fixture();
  const owner = {};
  const ready = broker(owner, { action: "start" });
  await new Promise((resolve) => setImmediate(resolve));
  child.stdout.write('{"controls":[]}\n');
  expect(await ready).toEqual({ controls: [] });
  await expect(broker(owner, { action: "screenshot" })).rejects.toThrow(/No window was shared/);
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

it("requires coordinator binding and fresh window refs; fill is separate from sending", async () => {
  const { child, broker } = fixture();
  const owner = {};
  await expect(broker(owner, { action: "desktop" })).rejects.toThrow();
  const ready = broker(owner, { action: "desktop" }, "a".repeat(64));
  await new Promise((resolve) => setImmediate(resolve));
  child.stdout.write('{"windows":[]}\n');
  await ready;
  const ref = "12345678-1234-4234-8234-123456789012";
  await expect(broker({}, { action: "select", ref })).rejects.toThrow();
  await expect(broker(owner, { action: "open", bundleId: "/tmp/other" })).rejects.toThrow();
  await expect(broker(owner, { action: "fill", ref })).rejects.toThrow();
  await expect(broker(owner, { action: "press", ref, text: "other" })).rejects.toThrow();
  const fill = broker(owner, { action: "fill", ref, text: "안녕" });
  expect(JSON.parse(child.stdin.read().toString())).toEqual({ action: "fill", ref, text: "안녕" });
  child.stdout.write('{"filled":true}\n');
  expect(await fill).toMatchObject({ filled: true });
  expect(child.stdin.readableLength).toBe(0);
  await broker(owner, { action: "stop" });
});

it("a persistent conversation survives elapsed days but a disconnect stops it", async () => {
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
  try {
    const { child, broker } = fixture(null);
    const owner = {};
    const ready = broker(owner, { action: "start" });
    await new Promise((resolve) => setImmediate(resolve));
    child.stdout.write("{}\n");
    await ready;
    await vi.advanceTimersByTimeAsync(7 * 86400000);
    expect(child.kill).not.toHaveBeenCalled();
    const stop = broker(owner, { action: "stop" }, undefined, true);
    expect(JSON.parse(child.stdin.read().toString())).toEqual({ action: "stop" });
    child.stdout.write('{"stopped":true}\n');
    await expect(stop).resolves.toEqual({ stopped: true });
    expect(child.kill).toHaveBeenCalledOnce();
  } finally {
    vi.useRealTimers();
  }
});

it.each(["desktop", "start"] as const)(
  "captures only for the %s owner and keeps AX available on denial",
  async (action) => {
    const { child, broker } = fixture();
    const owner = {};
    const ready = broker(owner, { action }, "a".repeat(64));
    await new Promise((resolve) => setImmediate(resolve));
    child.stdout.write(
      JSON.stringify(action === "start" ? { windowCapture: "permission_required" } : {}) + "\n",
    );
    await ready;
    await expect(broker({}, { action: "screenshot" })).rejects.toThrow();
    const denied = broker(owner, { action: "screenshot" });
    child.stdout.write('{"capture":"permission_required"}\n');
    expect(await denied).toEqual({ capture: "permission_required" });
    const ax = broker(owner, { action: "snapshot" });
    child.stdout.write('{"controls":[]}\n');
    expect(await ax).toEqual({ controls: [] });
    const frame = broker(owner, { action: "screenshot" });
    child.stdout.write('{"jpeg":"/9j/2Q==","width":300,"height":120}\n');
    expect(windowImageResult(await frame)).toEqual({
      content: [{ type: "image", mimeType: "image/jpeg", data: "/9j/2Q==" }],
      structuredContent: { width: 300, height: 120 },
    });
    expect(() => windowImageResult({ jpeg: "bad" })).toThrow();
    await broker(owner, { action: "stop" });
  },
);

it("keeps a pending screenshot alive through system consent but cancels it on stop", async () => {
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
  try {
    const { child, broker } = fixture();
    const owner = {};
    const ready = broker(owner, { action: "desktop" }, "a".repeat(64));
    await new Promise((resolve) => setImmediate(resolve));
    child.stdout.write("{}\n");
    await ready;
    const shot = broker(owner, { action: "screenshot" });
    await vi.advanceTimersByTimeAsync(61000);
    expect(child.kill).not.toHaveBeenCalled();
    child.stdout.write('{"capture":"window_changed"}\n');
    await expect(shot).resolves.toEqual({ capture: "window_changed" });
    const cancelled = expect(broker(owner, { action: "screenshot" })).rejects.toThrow(/ended/);
    await broker(owner, { action: "stop" });
    await cancelled;
    expect(child.kill).toHaveBeenCalledOnce();
  } finally {
    vi.useRealTimers();
  }
});

it.each(["start", "desktop"] as const)(
  "grants 30 minutes after %s is ready, excluding picker time",
  async (action) => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    try {
      const { child, broker } = fixture();
      const owner = {};
      const ready = broker(owner, { action }, "a".repeat(64));
      await new Promise((resolve) => setImmediate(resolve));
      await vi.advanceTimersByTimeAsync(action === "start" ? 120_000 : 45_000);
      expect(child.kill).not.toHaveBeenCalled();
      child.stdout.write("{}\n");
      await ready;
      await vi.advanceTimersByTimeAsync(30 * 60_000 - 1);
      expect(child.kill).not.toHaveBeenCalled();
      await vi.advanceTimersByTimeAsync(1);
      expect(child.kill).toHaveBeenCalledOnce();
      await expect(broker(owner, { action: "snapshot" })).rejects.toThrow();
    } finally {
      vi.useRealTimers();
    }
  },
);

it("keeps chat-only connections out of the single-window screenshot path", async () => {
  const { child, broker } = fixture(null);
  const owner = {};
  const start = broker(owner, { action: "start" });
  await new Promise((resolve) => setImmediate(resolve));
  child.stdout.write('{"windowCapture":"ready"}\n');
  await start;
  await expect(broker(owner, { action: "screenshot" })).rejects.toThrow(/No window/);
  expect(child.stdin.readableLength).toBe(0);
  await broker(owner, { action: "stop" });
});

it.each(["start", "desktop"] as const)(
  "keeps recording scoped to the selected %s owner and returns the saved movie",
  async (action) => {
    const { broker, child } = fixture();
    const owner = {};
    const ready = broker(owner, { action }, "pin");
    await new Promise((resolve) => setImmediate(resolve));
    child.stdout.write('{"windowCapture":"ready"}\n');
    await ready;
    for (const cmd of ["record_start", "record_stop"] as const) {
      await expect(broker({}, { action: cmd })).rejects.toThrow(/sharing/);
      const request = broker(owner, { action: cmd });
      expect(JSON.parse(child.stdin.read().toString())).toEqual({ action: cmd });
      const response =
        cmd === "record_start"
          ? { recording: "started" }
          : { recording: "saved", bytes: 1234, seconds: 1, path: "Window.mp4" };
      child.stdout.write(JSON.stringify(response) + "\n");
      expect(await request).toEqual(response);
      if (cmd === "record_start") {
        const ref = "12345678-1234-4234-8234-123456789012";
        const press = broker(owner, { action: "press", ref });
        expect(JSON.parse(child.stdin.read().toString())).toEqual({ action: "press", ref });
        const outcome = {
          dispatched: true,
          unconfirmed: true,
          retryAutomatically: false,
          refreshRequired: true,
        };
        child.stdout.write(JSON.stringify(outcome) + "\n");
        expect(await press).toEqual(outcome);
        const snapshot = broker(owner, { action: "snapshot" });
        expect(JSON.parse(child.stdin.read().toString())).toEqual({ action: "snapshot" });
        child.stdout.write('{"title":"Social channels"}\n');
        expect(await snapshot).toEqual({ title: "Social channels" });
        expect(child.stdin.readableLength).toBe(0);
        expect(child.kill).not.toHaveBeenCalled();
      }
    }
    await broker(owner, { action: "stop" });
  },
);

it.each(["start", "desktop"] as const)(
  "keeps %s usable during consent without extending sharing",
  async (action) => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    try {
      const { child, broker } = fixture();
      const owner = {};
      const ready = broker(owner, { action }, "a".repeat(64));
      await new Promise((resolve) => setImmediate(resolve));
      child.stdout.write('{"windowCapture":"permission_required"}\n');
      await ready;
      await vi.advanceTimersByTimeAsync(15 * 60000);
      const shot = broker(owner, { action: "screenshot" });
      child.stdout.write('{"capture":"waiting_for_permission"}\n');
      await expect(shot).resolves.toMatchObject({ capture: "waiting_for_permission" });
      const snapshot = broker(owner, { action: "snapshot" });
      child.stdout.write('{"controls":[]}\n');
      await expect(snapshot).resolves.toEqual({ controls: [] });
      await vi.advanceTimersByTimeAsync(14 * 60000);
      await expect(broker({}, { action: "capture_status" })).rejects.toThrow();
      const result = broker(owner, { action: "capture_status" });
      child.stdout.write('{"jpeg":"/9j/AA==","width":1,"height":1}\n');
      expect(windowImageResult(await result).content[0].type).toBe("image");
      await vi.advanceTimersByTimeAsync(60000);
      expect(child.kill).toHaveBeenCalledOnce();
      await expect(broker(owner, { action: "capture_status" })).rejects.toThrow();
    } finally {
      vi.useRealTimers();
    }
  },
);
