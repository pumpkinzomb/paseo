import { expect, it, vi } from "vitest";
import { ensureRegisteredDaemon } from "./registered-daemon-start.js";
import type { RegisteredDaemon } from "./registered-daemon.js";
import { mkdtemp, mkdir, writeFile, readFile, realpath, readdir, rm } from "node:fs/promises";
import path from "node:path";
import os from "node:os";
import { registerInstalledColdStart } from "../local-update/installed-registration-cas.js";

const registration: RegisteredDaemon = {
  schemaVersion: 1, approved: true, home: "/existing", serverId: "same",
  pid: 70, startedAt: "previous boot", listen: "127.0.0.1:6768", version: "0.16.57",
};
const instance = {
  uid: 501, pid: 71, startedAt: "current boot",
  serverId: registration.serverId, listen: registration.listen,
};
function fixture() {
  return {
    uid: 501,
    readLive: vi.fn(async (): Promise<typeof instance | null> => null),
    verify: vi.fn(async (_registration: RegisteredDaemon) => {}),
    registerColdStart: vi.fn(async (_previous: RegisteredDaemon, start: () => Promise<RegisteredDaemon>) => start()),
    authorizeColdStart: vi.fn(async () => {}),
    start: vi.fn(async () => ({ spawned: true, instance })),
  };
}

it("connects to an existing daemon without creating a new process or changing registration", async () => {
  const f = fixture();
  f.readLive.mockResolvedValue({ ...instance, pid: registration.pid, startedAt: registration.startedAt });
  await expect(ensureRegisteredDaemon(registration, f)).resolves.toBe(registration);
  expect(f.verify).toHaveBeenCalledWith(registration);
  expect(f.start).not.toHaveBeenCalled();
  expect(f.registerColdStart).not.toHaveBeenCalled();
});

it("starts the registered workspace once, checks readiness, and changes only lifetime identity", async () => {
  const f = fixture();
  const next = { ...registration, pid: instance.pid, startedAt: instance.startedAt };
  await expect(ensureRegisteredDaemon(registration, f)).resolves.toEqual(next);
  expect(f.authorizeColdStart).toHaveBeenCalledOnce();
  expect(f.start).toHaveBeenCalledOnce();
  expect(f.verify).toHaveBeenCalledExactlyOnceWith(next);
});

it("never adopts a competing process or changes registration when authorization fails", async () => {
  const f = fixture();
  f.readLive.mockResolvedValueOnce(null).mockResolvedValueOnce(instance);
  await expect(ensureRegisteredDaemon(registration, f)).rejects.toThrow("Another daemon");
  expect(f.start).not.toHaveBeenCalled();
  f.readLive.mockResolvedValue(null);
  f.authorizeColdStart.mockRejectedValueOnce(new Error("signed app mismatch"));
  await expect(ensureRegisteredDaemon(registration, f)).rejects.toThrow("signed app mismatch");
  expect(f.start).not.toHaveBeenCalled();
});

it("refuses a wrong endpoint, a foreign workspace, or a failed readiness check", async () => {
  const f = fixture();
  for (const wrong of [{ listen: "127.0.0.1:8989" }, { serverId: "different" }, { uid: 502 }]) {
    f.start.mockResolvedValueOnce({ spawned: true, instance: { ...instance, ...wrong } });
    await expect(ensureRegisteredDaemon(registration, f)).rejects.toThrow("registered workspace");
  }
  f.start.mockResolvedValueOnce({ spawned: false, instance });
  await expect(ensureRegisteredDaemon(registration, f)).rejects.toThrow("registered workspace");
  expect(f.verify).not.toHaveBeenCalled();
  f.verify.mockRejectedValueOnce(new Error("wrong daemon version"));
  await expect(ensureRegisteredDaemon(registration, f)).rejects.toThrow("wrong daemon version");
});

it("updates registration atomically without editing the release receipt or bypassing active handoffs", async () => {
  const home = await realpath(await mkdtemp(path.join(os.tmpdir(), "paseo-boot-registration-")));
  const root = path.join(home, ".paseo-installed"), active = path.join(root, "daemon-update-v1");
  const register = path.join(root, "daemon.json"), receipt = path.join(root, "applied-handoff-v1.json");
  const next = { ...registration, pid: 71, startedAt: "restarted" };
  try {
    await mkdir(root, { mode: 0o700 });
    await mkdir(active, { mode: 0o700 });
    await writeFile(register, JSON.stringify(registration), { mode: 0o600 });
    await writeFile(receipt, "immutable release receipt", { mode: 0o600 });
    const spawn = vi.fn(async () => next);
    await writeFile(path.join(active, "approval.json"), "not empty", { mode: 0o600 });
    await expect(registerInstalledColdStart(home, registration, spawn)).rejects.toThrow("still being processed");
    expect(spawn).not.toHaveBeenCalled();
    await rm(path.join(active, "approval.json"));
    await expect(registerInstalledColdStart(home, registration, spawn)).resolves.toEqual(next);
    expect(JSON.parse(await readFile(register, "utf8"))).toEqual(next);
    expect(await readFile(receipt, "utf8")).toBe("immutable release receipt");
    expect((await readdir(root)).sort()).toEqual(["applied-handoff-v1.json", "daemon-update-v1", "daemon.json"]);
  } finally {
    await rm(home, { recursive: true, force: true });
  }
});
