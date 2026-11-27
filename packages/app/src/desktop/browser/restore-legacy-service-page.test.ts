import type { WorkspaceScriptPayload } from "@getpaseo/protocol/messages";
import { afterEach, expect, it, vi } from "vitest";
import {
  cancelLegacyServiceMigration,
  watchRestoredLegacyServicePage,
} from "./restore-legacy-service-page";

const rawOrigin = "http://127.0.0.1:8115";
const managedOrigin = "http://project--dev.localhost:6768";
const path = "//safe-path?q=%2Fview#photo";
const raw = rawOrigin + path;
const target = managedOrigin + path;
const ready: WorkspaceScriptPayload & { legacyBrowserOrigin?: string } = {
  type: "service",
  scriptName: "sunny-avatar-preview",
  hostname: "project--dev.localhost",
  localProxyUrl: managedOrigin,
  proxyUrl: null,
  lifecycle: "running",
  health: "healthy",
  port: 40300,
  terminalId: "supervised",
  exitCode: null,
  legacyBrowserOrigin: rawOrigin,
};
const pending = { ...ready, lifecycle: "stopped" as const, health: null, terminalId: null };

function fixture(savedUrl = raw) {
  vi.useFakeTimers();
  const guest = Object.assign(new EventTarget(), {
    isConnected: true,
    loadURL: vi.fn(async (_url: string) => undefined),
  });
  const readScripts = vi.fn<() => Promise<readonly (typeof ready)[]>>();
  readScripts.mockResolvedValue([ready]);
  const onCommitted = vi.fn();
  const isCurrent = vi.fn(() => true);
  const dispose = watchRestoredLegacyServicePage({
    guest: guest as unknown as HTMLElement,
    url: savedUrl,
    daemonPort: 6768,
    readScripts,
    onCommitted,
    isCurrent,
  });
  function emit(type: string, fields: Record<string, unknown>) {
    guest.dispatchEvent(Object.assign(new Event(type), fields));
  }
  const start = (url: string) => emit("did-start-navigation", { url, isMainFrame: true });
  const commit = (url: string) => emit("did-navigate", { url });
  const refused = (url: string) =>
    emit("did-fail-load", { errorCode: -102, isMainFrame: true, validatedURL: url });
  return { guest, readScripts, onCommitted, isCurrent, dispose, start, commit, refused };
}
afterEach(() => vi.useRealTimers());

it.each(["working", "refused"])(
  "migrates explicitly configured %s legacy page only when ready, then persists exact commit",
  async (kind) => {
    const f = fixture();
    f.readScripts.mockResolvedValueOnce([pending]);
    f.start(raw);
    if (kind === "working") f.commit(raw);
    else {
      f.refused(raw);
      f.commit("chrome-error://chromewebdata/");
    }
    await vi.advanceTimersByTimeAsync(999);
    expect(f.guest.loadURL).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(1);
    expect(f.guest.loadURL).toHaveBeenCalledExactlyOnceWith(target);
    expect(f.onCommitted).not.toHaveBeenCalled();
    f.start(target);
    f.commit(target);
    expect(f.onCommitted).toHaveBeenCalledExactlyOnceWith(target);
  },
);

it.each([
  "http://127.1:8115/",
  "http://0x7f000001:8115/",
  "http://127.0.0.1:08115/",
  "http://localhost:8115/",
  "http://127.0.0.1:8115/other/../path",
  "http://127.0.0.1:8115@example.test/",
  "https://127.0.0.1:8115/",
  "http://example.test:8115/",
])("does not inspect a noncanonical or non-raw %s", async (url) => {
  const f = fixture(url);
  f.start(url);
  f.commit(url);
  await vi.runAllTimersAsync();
  expect(f.readScripts).not.toHaveBeenCalled();
  expect(f.guest.loadURL).not.toHaveBeenCalled();
});

it.each(
  [
    [],
    [{ ...ready, legacyBrowserOrigin: "http://127.0.0.1:5555" }],
    [ready, { ...ready, scriptName: "ambiguous" }],
    [{ ...ready, localProxyUrl: "https://external.example" }],
    [{ ...ready, localProxyUrl: "http://unrelated.localhost:9999" }],
  ].map((values) => ({ values })),
)("leaves nonmatching or unsafe projections untouched ($values)", async ({ values }) => {
  const f = fixture();
  f.readScripts.mockResolvedValue(values);
  f.start(raw);
  f.commit(raw);
  await vi.runAllTimersAsync();
  expect(f.readScripts).toHaveBeenCalledOnce();
  expect(f.guest.loadURL).not.toHaveBeenCalled();
});

it("cancels changed recipes, nonmatching commits, replaced tabs and manual navigation", async () => {
  const f = fixture();
  f.readScripts.mockResolvedValueOnce([pending]);
  f.readScripts.mockResolvedValue([{ ...ready, scriptName: "changed" }]);
  f.commit(raw);
  await vi.advanceTimersByTimeAsync(1000);
  expect(f.guest.loadURL).not.toHaveBeenCalled();

  const redirected = fixture();
  redirected.commit(raw);
  await vi.advanceTimersByTimeAsync(0);
  redirected.start(target);
  redirected.commit(managedOrigin + "/redirect");
  expect(redirected.onCommitted).not.toHaveBeenCalled();

  for (const cancel of ["navigation", "reload", "replaced", "disposed"]) {
    const tab = fixture();
    const response = Promise.withResolvers<readonly (typeof ready)[]>();
    tab.readScripts.mockReturnValueOnce(response.promise);
    tab.commit(raw);
    if (cancel === "navigation") tab.start("https://example.test/");
    if (cancel === "reload") cancelLegacyServiceMigration(tab.guest as unknown as HTMLElement);
    if (cancel === "replaced") tab.isCurrent.mockReturnValue(false);
    if (cancel === "disposed") tab.dispose();
    response.resolve([ready]);
    await vi.advanceTimersByTimeAsync(0);
    expect(tab.guest.loadURL).not.toHaveBeenCalled();
  }
});

it("does not continue polling a configured route after the deadline", async () => {
  const f = fixture();
  f.readScripts.mockResolvedValue([pending]);
  f.commit(raw);
  await vi.advanceTimersByTimeAsync(181_000);
  const calls = f.readScripts.mock.calls.length;
  expect(calls).toBeGreaterThan(1);
  f.readScripts.mockResolvedValue([ready]);
  await vi.advanceTimersByTimeAsync(1000);
  expect(f.readScripts).toHaveBeenCalledTimes(calls);
  expect(f.guest.loadURL).not.toHaveBeenCalled();
});
