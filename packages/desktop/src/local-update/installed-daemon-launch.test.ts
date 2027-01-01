import { beforeEach, describe, expect, it, vi } from "vitest";
import os from "node:os";
import path from "node:path";
import { startFromInstalledApp, runInstalledDaemonLauncher } from "./installed-daemon-launch.js";

const mocks = vi.hoisted(() => ({
  launch: vi.fn(),
  lock: vi.fn(),
  ready: vi.fn(),
  verify: vi.fn(),
  start: vi.fn(),
  record: vi.fn(),
  invocation: vi.fn(),
}));
vi.mock("node:child_process", () => ({ execFile: mocks.launch }));
vi.mock("@getpaseo/server/daemon-control", () => ({
  readDaemonInstance: mocks.lock,
  waitForDaemonReady: mocks.ready,
  verifyInstalledMaintenanceContinuation: mocks.verify,
  startDaemonInstance: mocks.start,
}));
vi.mock("../daemon/runtime-paths.js", () => ({
  createNodeEntrypointInvocation: mocks.invocation,
  resolveDaemonRunnerEntrypoint: () => ({}),
}));
vi.mock("./installed-daemon-env.js", () => ({
  installedDaemonEnv: (env: unknown) => env,
}));
vi.mock("./installed-maintenance.js", () => ({
  maintenancePaths: () => ({ control: "/control" }),
  maintenanceRecord: mocks.record,
}));

const installed = path.join(os.homedir(), "Documents/Paseo/Neko Agent.app");
const lock = { pid: 12345, startedAt: "now" };
const grant = Buffer.from(JSON.stringify({ payload: { generation: "test" } })).toString("base64");
describe("installed daemon handoff", () => {
  beforeEach(() => {
    vi.resetAllMocks();
    mocks.lock.mockResolvedValue(lock);
  });
  function output(value: string) {
    mocks.launch.mockImplementationOnce((_file, _args, _opts, done) =>
      done(null, { stdout: value }),
    );
  }
  it("binds the lock to the installed launcher before readiness", async () => {
    output("321\n");
    output("321");
    const capture = vi.fn();
    await startFromInstalledApp(installed, "/home", grant, capture);
    expect(mocks.launch.mock.calls[0].slice(0, 2)).toEqual([
      installed + "/Contents/Helpers/paseo-installed-daemon",
      [],
    ]);
    expect(capture).toHaveBeenCalledWith(lock);
    expect(mocks.ready).toHaveBeenCalledWith("/home", expect.objectContaining({ instance: lock }));
  });
  it("refuses an unrelated supervisor", async () => {
    output("321");
    output("987");
    const capture = vi.fn();
    await expect(startFromInstalledApp(installed, "/home", grant, capture)).rejects.toThrow(
      "parent",
    );
    expect(capture).not.toHaveBeenCalled();
    expect(mocks.ready).not.toHaveBeenCalled();
  });
  it("does not fall back to candidate when launch fails", async () => {
    output("-1");
    await expect(startFromInstalledApp(installed, "/home", grant, vi.fn())).rejects.toThrow("PID");
    expect(mocks.start).not.toHaveBeenCalled();
  });
  it("only spawns from the installed application during verified startup", async () => {
    const original = process.execPath;
    vi.stubEnv("PASEO_HOME", "/home");
    vi.stubEnv("PASEO_INSTALLED_MAINTENANCE_GRANT", grant);
    try {
      process.execPath = "/candidate.app/Contents/MacOS/Neko Agent";
      await expect(runInstalledDaemonLauncher()).rejects.toThrow("Expected installed");
      process.execPath = installed + "/Contents/MacOS/Neko Agent";
      mocks.record.mockResolvedValueOnce({
        bytes: '{"phase":"started","generation":"test"}',
      });
      await expect(runInstalledDaemonLauncher()).rejects.toThrow("phase");
      expect(mocks.start).not.toHaveBeenCalled();
      mocks.record
        .mockResolvedValueOnce({
          bytes: '{"phase":"starting","generation":"test"}',
        })
        .mockResolvedValueOnce({ bytes: JSON.stringify(lock) });
      mocks.start.mockResolvedValue({ spawned: true, instance: lock });
      await runInstalledDaemonLauncher();
      expect(mocks.verify).toHaveBeenCalledWith("/home", grant);
      expect(mocks.start).toHaveBeenCalledOnce();
    } finally {
      process.execPath = original;
      vi.unstubAllEnvs();
    }
  });
});
