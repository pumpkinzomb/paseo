import { afterEach, expect, it, vi } from "vitest";
import type { WorkspaceScriptPayload } from "@getpaseo/protocol/messages";
import { watchRestoredManagedServicePage } from "./restore-managed-service-page";

const service: WorkspaceScriptPayload = {
  scriptName: "dev",
  hostname: "project--dev.localhost",
  localProxyUrl: "http://project--dev.localhost:6767",
  proxyUrl: null,
  port: 8115,
  type: "service",
  lifecycle: "running",
  health: "healthy",
  terminalId: "same-terminal",
  exitCode: null,
};
const saved = `${service.localProxyUrl}/deep?q=1#section`;
function fixture(initialUrl = saved) {
  vi.useFakeTimers();
  const guest = Object.assign(new EventTarget(), {
    isConnected: true,
    loadURL: vi.fn(async (_url: string) => undefined),
  });
  const readScripts = vi.fn<() => Promise<readonly WorkspaceScriptPayload[]>>();
  readScripts.mockResolvedValue([service]);
  const isCurrent = vi.fn(() => true);
  const stop = watchRestoredManagedServicePage({
    guest: guest as unknown as HTMLElement,
    initialUrl,
    readScripts,
    isCurrent,
  });
  function emit(type: string, fields: Record<string, unknown>) {
    guest.dispatchEvent(Object.assign(new Event(type), fields));
  }
  function fail(errorCode = -102, validatedURL = initialUrl, isMainFrame = true) {
    emit("did-fail-load", { errorCode, validatedURL, isMainFrame });
  }
  return { guest, readScripts, isCurrent, stop, fail, emit };
}
afterEach(() => vi.useRealTimers());

it("reloads the existing failed tab once after the exact managed proxy becomes healthy", async () => {
  const f = fixture();
  f.readScripts.mockResolvedValueOnce([]).mockResolvedValueOnce([{ ...service, health: null }]);
  f.emit("did-start-navigation", { url: saved, isMainFrame: true });
  f.fail();
  f.emit("did-navigate", { url: "chrome-error://chromewebdata/" });
  await vi.advanceTimersByTimeAsync(500);
  expect(f.guest.loadURL).not.toHaveBeenCalled();
  await vi.advanceTimersByTimeAsync(500);
  expect(f.guest.loadURL).toHaveBeenCalledExactlyOnceWith(saved);
  f.fail();
  await vi.advanceTimersByTimeAsync(12_000);
  expect(f.guest.loadURL).toHaveBeenCalledOnce();
});

it.each(["http://127.0.0.1:8115/", "https://example.test/"])(
  "does not inspect or reload an unrecognized %s",
  async (url) => {
    const f = fixture(url);
    f.fail();
    await vi.advanceTimersByTimeAsync(12_000);
    expect(f.readScripts).not.toHaveBeenCalled();
    expect(f.guest.loadURL).not.toHaveBeenCalled();
  },
);

it("does not reload a healthy document, a failed subframe or an unrelated transport error", async () => {
  const f = fixture();
  f.fail(-102, saved, false);
  f.emit("did-navigate", { url: saved, httpResponseCode: 502 });
  f.fail();
  expect(f.readScripts).not.toHaveBeenCalled();
  const next = fixture();
  next.fail(-105);
  expect(next.readScripts).not.toHaveBeenCalled();
  await vi.runAllTimersAsync();
  expect(f.guest.loadURL).not.toHaveBeenCalled();
  expect(next.guest.loadURL).not.toHaveBeenCalled();
});

it("cancels a pending recovery when the user navigates or the renderer closes", async () => {
  for (const cancel of ["navigation", "closed", "disposed"]) {
    const f = fixture();
    const resolve = Promise.withResolvers<readonly WorkspaceScriptPayload[]>();
    f.readScripts.mockReturnValueOnce(resolve.promise);
    f.fail();
    if (cancel === "navigation")
      f.emit("did-start-navigation", { url: "https://example.test", isMainFrame: true });
    if (cancel === "closed") f.isCurrent.mockReturnValue(false);
    if (cancel === "disposed") f.stop();
    resolve.resolve([service]);
    await vi.runAllTimersAsync();
    expect(f.guest.loadURL).not.toHaveBeenCalled();
  }
});

it("never reloads for stale, foreign, or ambiguous routes within the bounded window", async () => {
  const f = fixture();
  f.readScripts
    .mockResolvedValueOnce([{ ...service, lifecycle: "stopped" }])
    .mockResolvedValueOnce([{ ...service, localProxyUrl: "http://other.localhost:6767" }])
    .mockResolvedValueOnce([{ ...service, terminalId: null }])
    .mockResolvedValue([service, { ...service, scriptName: "other" }]);
  f.fail();
  await vi.advanceTimersByTimeAsync(13_000);
  const calls = f.readScripts.mock.calls.length;
  expect(calls).toBeGreaterThan(3);
  await vi.advanceTimersByTimeAsync(13_000);
  expect(f.readScripts).toHaveBeenCalledTimes(calls);
  expect(f.guest.loadURL).not.toHaveBeenCalled();
});
