import { beforeEach, describe, expect, it, vi } from "vitest";
import type { LocalUpdateDriver } from "./ipc.js";
import { openInstalledRendererUpdates } from "./installed-renderer-update.js";

const m = vi.hoisted(() => ({
  appPath: vi.fn(),
  isTrial: false,
  markReady: vi.fn(),
  stage: vi.fn(),
  mkdir: vi.fn(),
  privateDir: vi.fn(),
  verifyInstalled: vi.fn(),
  inspectInstalled: vi.fn(),
  discard: vi.fn(),
  record: vi.fn(),
  socket: vi.fn(),
}));
vi.mock("electron", () => ({
  app: { isPackaged: true, getAppPath: m.appPath, getVersion: () => "1.2.3" },
}));
vi.mock("node:os", () => ({ homedir: () => "/test-user" }));
vi.mock("node:fs/promises", () => ({ lstat: async () => ({}), mkdir: m.mkdir }));
vi.mock("@getpaseo/server/daemon-control", () => ({
  INSTALLED_MAINTENANCE_TRUST: { teamId: "test" },
}));
vi.mock("./installed-maintenance.js", () => ({
  maintenancePrivateDirectory: m.privateDir,
  maintenanceRecord: m.record,
}));
vi.mock("./renderer-request-socket.js", () => ({ startRendererRequestSocket: m.socket }));
vi.mock("./signed-installed-bundle.js", () => ({
  inspectSignedInstalledBundle: m.inspectInstalled,
  verifyInstalledRendererBase: m.verifyInstalled,
}));
vi.mock("./renderer-generation-store.js", () => ({
  createRendererGenerationStore: async () => ({
    selectForBoot: async () => ({
      directory: null,
      isTrial: m.isTrial,
      markReady: m.markReady,
    }),
    stage: m.stage,
    discardUnclaimed: m.discard,
  }),
}));

const installedBundle = "/test-user/Documents/Paseo/Neko Agent.app";
const digest = "b".repeat(64);
const offer = {
  schemaVersion: 1,
  baseRuntime: "a".repeat(64),
  renderer: digest,
  bundleDigest: "c".repeat(64),
};
const record = { bytes: JSON.stringify(offer) };

describe.skipIf(process.platform !== "darwin")("installed button-free renderer update", () => {
  beforeEach(() => {
    vi.resetAllMocks();
    m.appPath.mockReturnValue(installedBundle + "/Contents/Resources/app.asar");
    m.isTrial = false;
    m.markReady.mockResolvedValue(true);
    m.stage.mockResolvedValue(true);
    m.record.mockResolvedValue(record);
    m.socket.mockResolvedValue(() => undefined);
    m.mkdir.mockResolvedValue(undefined);
    m.verifyInstalled.mockResolvedValue(undefined);
    m.inspectInstalled.mockResolvedValue({
      rendererUpdateEvidence: { runtimeDigest: offer.baseRuntime },
    });
  });

  async function fixture() {
    const relaunch = vi.fn(() => true);
    const update = (await openInstalledRendererUpdates({ requestUiRelaunch: relaunch }))!;
    const status = vi.fn<LocalUpdateDriver["readStatus"]>(async () => ({
      currentVersion: "1.2.3",
      phase: "idle",
    }));
    const requestFull = vi.fn<LocalUpdateDriver["requestUpdate"]>();
    const full = { readStatus: status, requestUpdate: requestFull };
    await update.startRequestSocket(full);
    const requestLocal = m.socket.mock.calls[0]?.[1] as
      | ((digest: string) => Promise<void>)
      | undefined;
    return { update, status, requestFull, requestLocal: requestLocal!, relaunch };
  }

  it("rejects the wrong digest and never falls back to a full update", async () => {
    const f = await fixture();
    await expect(f.requestLocal("d".repeat(64))).rejects.toThrow(/Unapproved/);
    f.status.mockResolvedValue({
      currentVersion: "1.2.3",
      phase: "idle",
      candidate: { version: "2.0.0", token: digest },
    });
    await expect(f.requestLocal(digest)).rejects.toThrow(/unavailable/);
    expect(f.requestFull).not.toHaveBeenCalled();
    expect(f.relaunch).not.toHaveBeenCalled();
    expect(m.stage).not.toHaveBeenCalled();
  });

  it("accepts consecutive update launches after the running trial promotes", async () => {
    m.isTrial = true;
    const f = await fixture();
    await expect(f.requestLocal(digest)).rejects.toThrow(/unavailable/);
    expect(m.stage).not.toHaveBeenCalled();
    expect(await f.update.selected.markReady()).toBe(true);
    await f.requestLocal(digest);
    expect(m.socket).toHaveBeenCalledTimes(1);
    expect(m.stage).toHaveBeenCalledExactlyOnceWith(
      { baseRuntime: offer.baseRuntime, renderer: digest },
      offer.baseRuntime,
    );
    expect(f.relaunch).toHaveBeenCalledTimes(1);
    expect(f.requestFull).not.toHaveBeenCalled();
  });

  it("rejects a replaced offer before app relaunch and discards the staged trial", async () => {
    const f = await fixture();
    m.record
      .mockResolvedValueOnce(record)
      .mockResolvedValueOnce(record)
      .mockResolvedValueOnce({ bytes: JSON.stringify({ ...offer, renderer: "d".repeat(64) }) });
    await expect(f.requestLocal(digest)).rejects.toThrow(/offer changed/);
    expect(m.discard).toHaveBeenCalledExactlyOnceWith({
      baseRuntime: offer.baseRuntime,
      renderer: digest,
    });
    expect(f.relaunch).not.toHaveBeenCalled();
  });

  it.each([
    installedBundle,
    "/Applications/Neko Agent.app",
    "/test-user/Applications/Neko Agent.app",
  ])("starts the same UI-only lane from %s on first use", async (bundle) => {
    m.appPath.mockReturnValue(bundle + "/Contents/Resources/app.asar");
    const f = await fixture();
    expect(m.verifyInstalled).toHaveBeenCalledExactlyOnceWith(bundle, "test");
    expect(m.mkdir.mock.calls.map(([dir]) => dir)).toEqual([
      "/test-user/.paseo-installed",
      "/test-user/.paseo-installed/renderer-updates-v1",
      "/test-user/.paseo-installed/renderer-updates-v1/artifacts",
    ]);
    expect(m.inspectInstalled).not.toHaveBeenCalled();
    await f.requestLocal(digest);
    expect(m.inspectInstalled).toHaveBeenCalledExactlyOnceWith(bundle, "test", {
      rendererSystemBase: true,
    });
    expect(f.relaunch).toHaveBeenCalledOnce();
    expect(f.requestFull).not.toHaveBeenCalled();
  });

  it.each([
    "/test-user/Downloads/Neko Agent.app",
    "/private/var/AppTranslocation/Neko Agent.app",
    "/Applications/Paseo Copy.app",
  ])("does not claim shared state or a socket from %s", async (bundle) => {
    m.appPath.mockReturnValue(bundle + "/Contents/Resources/app.asar");
    expect(await openInstalledRendererUpdates({ requestUiRelaunch: () => true })).toBeNull();
    expect(m.verifyInstalled).not.toHaveBeenCalled();
    expect(m.mkdir).not.toHaveBeenCalled();
    expect(m.socket).not.toHaveBeenCalled();
  });

  it("does not provision anything when the installed signature is rejected", async () => {
    m.verifyInstalled.mockRejectedValueOnce(new Error("Wrong signing identity"));
    await expect(openInstalledRendererUpdates({ requestUiRelaunch: () => true })).rejects.toThrow(
      "Wrong signing identity",
    );
    expect(m.mkdir).not.toHaveBeenCalled();
    expect(m.socket).not.toHaveBeenCalled();
  });

  it("stops at an unsafe existing store without fixing its mode or following it", async () => {
    m.mkdir.mockRejectedValueOnce(Object.assign(new Error("exists"), { code: "EEXIST" }));
    m.privateDir.mockRejectedValueOnce(new Error("Untrusted maintenance directory"));
    await expect(openInstalledRendererUpdates({ requestUiRelaunch: () => true })).rejects.toThrow(
      "Untrusted maintenance directory",
    );
    expect(m.mkdir).toHaveBeenCalledTimes(1);
    expect(m.socket).not.toHaveBeenCalled();
  });
});
