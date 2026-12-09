import { beforeEach, describe, expect, it, vi } from "vitest";
import type { LocalUpdateDriver } from "./ipc.js";
import { openInstalledRendererUpdates } from "./installed-renderer-update.js";

const m = vi.hoisted(() => ({
  appPath: vi.fn(),
  isTrial: false,
  markReady: vi.fn(),
  stage: vi.fn(),
  discard: vi.fn(),
  record: vi.fn(),
  socket: vi.fn(),
}));
vi.mock("electron", () => ({
  app: { isPackaged: true, getAppPath: m.appPath, getVersion: () => "1.2.3" },
}));
vi.mock("node:os", () => ({ homedir: () => "/test-user" }));
vi.mock("node:fs/promises", () => ({ lstat: async () => ({}) }));
vi.mock("@getpaseo/server/daemon-control", () => ({
  INSTALLED_MAINTENANCE_TRUST: { teamId: "test" },
}));
vi.mock("./installed-maintenance.js", () => ({
  maintenancePrivateDirectory: async () => undefined,
  maintenanceRecord: m.record,
}));
vi.mock("./renderer-request-socket.js", () => ({ startRendererRequestSocket: m.socket }));
vi.mock("./signed-installed-bundle.js", () => ({
  inspectSignedInstalledBundle: async () => ({
    rendererUpdateEvidence: { runtimeDigest: "a".repeat(64) },
  }),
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

const installedBundle = "/test-user/Documents/Paseo/Paseo.app";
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

  it("does not claim an update socket from another packaged copy", async () => {
    m.appPath.mockReturnValue("/Applications/Paseo.app/Contents/Resources/app.asar");
    await fixture();
    expect(m.socket).not.toHaveBeenCalled();
  });
});
