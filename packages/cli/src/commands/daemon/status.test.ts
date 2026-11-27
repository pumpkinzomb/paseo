import { Command } from "commander";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { runStatusCommand } from "./status.js";
const state = vi.hoisted(() => ({ read: vi.fn(), status: vi.fn(), close: vi.fn() }));
vi.mock("@getpaseo/client/internal/daemon-client", () => ({
  DaemonConnectionError: class extends Error {},
}));
vi.mock("@getpaseo/server/daemon-control", () => ({
  readDaemonInstance: state.read,
  daemonLogPath: () => "/test/daemon.log",
  isSameDaemonInstance: (a: { pid: number }, b: { pid: number }) => a.pid === b.pid,
  DaemonInstanceError: class extends Error {
    constructor(_code: string, message: string) {
      super(message);
    }
  },
}));
vi.mock("@getpaseo/server/configuration", () => ({
  readPersistedConfig: () => ({}),
  resolveConfigFromPersisted: () => ({ listen: "127.0.0.1:6768" }),
}));
vi.mock("../../utils/client.js", () => ({
  connectToDaemon: async () => ({
    getDaemonStatus: state.status,
    close: state.close,
    isConnected: true,
    getLastServerInfoMessage: () => ({ serverId: "server", version: "0.16.29" }),
  }),
  buildDaemonConnectionCommandError: (error: unknown) => error,
}));
const instance = {
  pid: 100,
  startedAt: "2026-11-22T00:00:00Z",
  listen: "127.0.0.1:6768",
  serverId: "server",
};
const status = {
  version: "0.16.29",
  pid: 200,
  nodePath: "/signed/helper",
  providers: [],
  relay: null,
};
const options = { daemonTarget: { kind: "instance" as const, home: "/test" } };
beforeEach(() => {
  vi.useFakeTimers();
  vi.clearAllMocks();
  state.read.mockResolvedValue(instance);
  state.close.mockResolvedValue(undefined);
});
afterEach(() => vi.useRealTimers());
it("retains the verified worker when provider probes exceed the handshake budget", async () => {
  state.status.mockImplementation(
    ({ timeout }: { timeout: number }) =>
      new Promise((resolve, reject) => {
        setTimeout(() => resolve(status), 2_100);
        setTimeout(() => reject(new Error("status timed out")), timeout);
      }),
  );
  const pending = runStatusCommand(options, new Command());
  await vi.advanceTimersByTimeAsync(2_100);
  const result = await pending;
  expect(result.data).toMatchObject({
    pid: 100,
    workerPid: 200,
    daemonVersion: "0.16.29",
    connectedDaemon: "reachable",
  });
  expect(state.status).toHaveBeenCalledWith({ timeout: 15_000 });
  expect(state.close).toHaveBeenCalledOnce();
});
it("still rejects a replaced supervisor after receiving status", async () => {
  state.status.mockResolvedValue(status);
  state.read.mockResolvedValueOnce(instance).mockResolvedValueOnce({ ...instance, pid: 999 });
  await expect(runStatusCommand(options, new Command())).rejects.toThrow(
    "Supervisor exited or was replaced",
  );
  expect(state.close).toHaveBeenCalledOnce();
});
