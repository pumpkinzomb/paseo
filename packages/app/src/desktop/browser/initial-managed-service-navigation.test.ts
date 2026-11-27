import type { WorkspaceScriptPayload } from "@getpaseo/protocol/messages";
import { afterEach, expect, it, vi } from "vitest";
import {
  cancelHeldManagedNavigation,
  holdInitialManagedNavigation,
} from "./initial-managed-service-navigation";

const origin = "http://project--dev.localhost:6768";
const url = `${origin}/character-preview.html?q=1#view`;
const waiting: WorkspaceScriptPayload = {
  scriptName: "dev",
  type: "service",
  hostname: "project--dev.localhost",
  port: 43221,
  localProxyUrl: origin,
  proxyUrl: null,
  lifecycle: "running",
  health: null,
  terminalId: "fixture-id",
  exitCode: null,
};

function fixture(saved = url) {
  vi.useFakeTimers();
  const attrs = new Map([["src", saved]]);
  const guest = {
    isConnected: true,
    hasAttribute: (attr: string) => attrs.has(attr),
    removeAttribute: (attr: string) => attrs.delete(attr),
    setAttribute: vi.fn((attr: string, value: string) => attrs.set(attr, value)),
  } as unknown as HTMLElement;
  const readScripts =
    vi.fn<() => Promise<readonly (WorkspaceScriptPayload & { restorePending?: true })[]>>();
  readScripts.mockResolvedValue([waiting]);
  const isCurrent = vi.fn(() => true);
  const onManualNavigation = vi.fn();
  const dispose = holdInitialManagedNavigation({
    guest,
    url: saved,
    daemonPort: 6768,
    readScripts,
    isCurrent,
    onManualNavigation,
  });
  return { guest, readScripts, isCurrent, attrs, onManualNavigation, dispose };
}

afterEach(() => vi.useRealTimers());

it("prevents the first HTTP request while the exact route is running but not yet healthy", async () => {
  const f = fixture();
  f.readScripts
    .mockResolvedValueOnce([waiting])
    .mockResolvedValue([{ ...waiting, health: "healthy" }]);
  expect(f.attrs.has("src")).toBe(false);
  await vi.advanceTimersByTimeAsync(299);
  expect(f.attrs.has("src")).toBe(false);
  await vi.advanceTimersByTimeAsync(1);
  expect(f.guest.setAttribute).toHaveBeenCalledExactlyOnceWith("src", url);
});

it.each(["http://127.0.0.1:8115", "https://external.example", "http://other.localhost:3333"])(
  "leaves %s untouched",
  async (saved) => {
    const f = fixture(saved);
    await vi.runAllTimersAsync();
    expect(f.attrs.get("src")).toBe(saved);
    expect(f.readScripts).not.toHaveBeenCalled();
  },
);

it("falls through normally if unknown, ambiguous, or stopped", async () => {
  for (const scripts of [[], [waiting, waiting], [{ ...waiting, lifecycle: "stopped" }] as const]) {
    const f = fixture();
    f.readScripts.mockResolvedValue(scripts);
    await vi.advanceTimersByTimeAsync(0);
    expect(f.attrs.get("src")).toBe(url);
    expect(f.readScripts).toHaveBeenCalledOnce();
  }
});

it("uses a brief discovery deadline and bounded warmup without waiting forever", async () => {
  const unknown = fixture();
  unknown.readScripts.mockReturnValue(new Promise(() => {}));
  await vi.advanceTimersByTimeAsync(350);
  expect(unknown.attrs.get("src")).toBe(url);
  const stillWarming = fixture();
  await vi.advanceTimersByTimeAsync(5999);
  expect(stillWarming.attrs.has("src")).toBe(false);
  await vi.advanceTimersByTimeAsync(1);
  expect(stillWarming.attrs.get("src")).toBe(url);
});

it("never overwrites closed or manually navigated tabs and unmount falls back for a live tab", async () => {
  const f = fixture();
  expect(cancelHeldManagedNavigation(f.guest)).toBe(true);
  expect(f.onManualNavigation).toHaveBeenCalledOnce();
  f.guest.setAttribute("src", "https://external.example");
  const closed = fixture();
  closed.isCurrent.mockReturnValue(false);
  const teardown = fixture();
  teardown.dispose();
  await vi.runAllTimersAsync();
  expect(f.attrs.get("src")).toBe("https://external.example");
  expect(closed.guest.setAttribute).not.toHaveBeenCalled();
  expect(teardown.attrs.get("src")).toBe(url);
});

it("holds a projected stopped route only when daemon reports its exact recovery is pending", async () => {
  const f = fixture();
  f.readScripts.mockResolvedValueOnce([
    { ...waiting, lifecycle: "stopped", terminalId: null, restorePending: true },
  ]);
  f.readScripts.mockResolvedValueOnce([waiting]);
  f.readScripts.mockResolvedValue([{ ...waiting, health: "healthy" }]);
  await vi.advanceTimersByTimeAsync(300);
  expect(f.attrs.has("src")).toBe(false);
  await vi.advanceTimersByTimeAsync(300);
  expect(f.guest.setAttribute).toHaveBeenCalledExactlyOnceWith("src", url);
});

it("releases normally when daemon clears its signed pending status without starting a service", async () => {
  const f = fixture();
  const idle = { ...waiting, lifecycle: "stopped", terminalId: null } as const;
  f.readScripts.mockResolvedValueOnce([{ ...idle, restorePending: true }]);
  f.readScripts.mockResolvedValue([idle]);
  await vi.advanceTimersByTimeAsync(299);
  expect(f.attrs.has("src")).toBe(false);
  await vi.advanceTimersByTimeAsync(1);
  expect(f.guest.setAttribute).toHaveBeenCalledExactlyOnceWith("src", url);
});

it("allows short discovery only for a unique configured idle origin, then a longer signed wait", async () => {
  const f = fixture();
  const idle = { ...waiting, lifecycle: "stopped", terminalId: null } as const;
  f.readScripts.mockResolvedValue([idle]);
  await vi.advanceTimersByTimeAsync(1600);
  expect(f.attrs.has("src")).toBe(false);
  f.readScripts.mockResolvedValue([{ ...idle, restorePending: true }]);
  await vi.advanceTimersByTimeAsync(10000);
  expect(f.attrs.has("src")).toBe(false);
  f.readScripts.mockResolvedValue([{ ...waiting, health: "healthy" }]);
  await vi.advanceTimersByTimeAsync(300);
  expect(f.guest.setAttribute).toHaveBeenCalledExactlyOnceWith("src", url);

  const ordinary = fixture();
  ordinary.readScripts.mockResolvedValue([idle]);
  await vi.advanceTimersByTimeAsync(2000);
  expect(ordinary.guest.setAttribute).toHaveBeenCalledExactlyOnceWith("src", url);
});
