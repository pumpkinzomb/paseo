import { mkdtemp, mkdir, readFile, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { expect, it, vi } from "vitest";
import { startInstalledUpdateRuntime } from "./installed-update-runtime.js";
import { UpdateAdmissionFence } from "./update-quiescence.js";

it("publishes the next exact installed generation only after successor registration, not from stale metadata", async () => {
  const userHome = await realpath(await mkdtemp(path.join(tmpdir(), "paseo-installed-runtime-")));
  const root = path.join(userHome, ".paseo-installed");
  const home = path.join(userHome, "daemon");
  const descriptor = path.join(root, "update-control", "descriptor.json");
  const uid = process.getuid!();
  const first = { uid, home, serverId: "fixture", pid: 101, startedAt: "first", listen: "127.0.0.1:55123", version: "0.19.1" };
  const next = { ...first, pid: 202, startedAt: "next", version: "0.19.3" };
  await mkdir(root, { mode: 0o700 });
  await mkdir(home, { mode: 0o700 });
  async function register({ uid: _, ...value }: typeof first) {
    await writeFile(path.join(root, "daemon.json"), JSON.stringify({ schemaVersion: 1, approved: true, ...value }), { mode: 0o600 });
  }
  let live = first.pid;
  const stop = vi.fn(async () => {});
  const launch = (expected: typeof first, workerPid: number) =>
    startInstalledUpdateRuntime({
      userHome, expected, workerPid, hostname: "fixture", bootId: null, pollMs: 0,
      ownsInstance: async () => live === expected.pid,
      quiescence: { fence: new UpdateAdmissionFence(), runtimes: () => [], blockers: () => [], missingIngressCoverage: () => [], stop },
    });
  const original = launch(first, 111);
  const successor = launch(next, 222);
  try {
    await register(first);
    expect(await original.poll()).toBe(true);
    const a = JSON.parse(await readFile(descriptor, "utf8"));
    expect(a).toMatchObject({ workerPid: 111, instance: { pid: 101 } });
    await original.close();
    live = next.pid;
    expect(await successor.poll()).toBe(false);
    expect(JSON.parse(await readFile(descriptor, "utf8"))).toEqual(a);
    await register(next);
    live = 999;
    expect(await successor.poll()).toBe(false);
    live = next.pid;
    expect(await successor.poll()).toBe(true);
    const b = JSON.parse(await readFile(descriptor, "utf8"));
    expect(b).toMatchObject({ workerPid: 222, instance: { pid: 202, startedAt: "next" } });
    expect(a.generation).not.toBe(b.generation);
    expect(stop).not.toHaveBeenCalled();
  } finally {
    await successor.close();
    await original.close();
    await rm(userHome, { recursive: true, force: true });
  }
});
