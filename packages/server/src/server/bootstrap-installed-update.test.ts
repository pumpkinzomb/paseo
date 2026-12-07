import { mkdir, mkdtemp, readFile, realpath, rm, writeFile } from "node:fs/promises";
import { randomUUID } from "node:crypto";
import { homedir, tmpdir } from "node:os";
import path from "node:path";
import pino from "pino";
import { expect, test, vi } from "vitest";
import { createPaseoDaemon, formatListenTarget } from "./bootstrap.js";
import { loadConfig } from "./config.js";
import { acquirePidLock, getPidLockInfo, releasePidLock } from "./pid-lock.js";
import { BuiltinPluginLoader } from "./plugins/builtin/index.js";
import { createTestAgentClients } from "./test-utils/fake-agent-client.js";

test("real daemon start publishes the exact new installed generation after replacement", async () => {
  const outer = await realpath(await mkdtemp(path.join(tmpdir(), "neko-updater-daemon-start-")));
  const paseoHome = path.join(outer, "daemon");
  const installed = path.join(outer, ".paseo-installed");
  const registration = path.join(installed, "daemon.json");
  const descriptor = path.join(installed, "update-control", "descriptor.json");
  vi.stubEnv("HOME", outer);
  vi.stubEnv("PASEO_INSTALLED_UPDATE_CONTROL", "1");
  await mkdir(paseoHome, { mode: 0o700 });
  await mkdir(installed, { mode: 0o700 });
  const readDescriptor = async () => JSON.parse(await readFile(descriptor, "utf8"));
  let current: Awaited<ReturnType<typeof createPaseoDaemon>> | undefined;
  let locked = false;
  try {
    // Never write into the operator's real installed state.
    expect(homedir()).toBe(outer);
    async function start(version: string) {
      const config = loadConfig(paseoHome, { env: {} });
      config.listen = "127.0.0.1:0";
      config.relayEnabled = false;
      config.daemonVersion = version;
      config.agentClients = createTestAgentClients();
      config.agentStoragePath = path.join(paseoHome, "agents");
      config.onLifecycleIntent = vi.fn();
      await acquirePidLock(paseoHome, null);
      locked = true;
      const lock = await getPidLockInfo(paseoHome);
      expect(lock).not.toBeNull();
      const daemon = await createPaseoDaemon(config, pino({ level: "silent" }), {
        builtinPlugins: new BuiltinPluginLoader(undefined, []),
        lazyTerminalWorker: true,
      });
      current = daemon;
      await daemon.start();
      const listen = formatListenTarget(daemon.getListenTarget()!);
      return {
        schemaVersion: 1, approved: true, home: paseoHome, listen,
        pid: lock!.pid, startedAt: lock!.startedAt, serverId: daemon.getServerId(), version,
      };
    }
    const old = await start("0.19.1");
    await expect(readDescriptor()).rejects.toMatchObject({ code: "ENOENT" });
    await writeFile(registration, JSON.stringify(old), { mode: 0o600 });
    await expect.poll(readDescriptor, { timeout: 5500 }).toMatchObject({
      instance: { pid: old.pid, startedAt: old.startedAt },
      serverId: old.serverId,
    });
    const before = await readDescriptor();
    await current!.stop();
    current = undefined;
    await releasePidLock(paseoHome);
    locked = false;

    const next = await start("0.19.3");
    expect(next.serverId).toBe(old.serverId);
    expect(next.startedAt).not.toBe(old.startedAt);
    expect(await readDescriptor()).toEqual(before);
    await writeFile(registration, JSON.stringify(next), { mode: 0o600 });
    await expect.poll(readDescriptor, { timeout: 5500 }).toMatchObject({
      instance: { pid: next.pid, startedAt: next.startedAt },
      serverId: next.serverId,
    });
    const live = await readDescriptor();
    expect(live.generation).not.toBe(before.generation);
    const requestId = randomUUID();
    const generationHome = path.join(installed, "update-control", live.generation);
    await writeFile(path.join(generationHome, "requests", requestId + ".json"), JSON.stringify({
      version: 1, id: requestId, operation: "prepare",
      binding: { mode: "renderer", daemonIdentity: live.daemonIdentity, candidateDigest: "a".repeat(64) },
    }), { mode: 0o600 });
    await expect.poll(async () =>
      JSON.parse(await readFile(path.join(generationHome, "responses", requestId + ".json"), "utf8")),
      { timeout: 5500 },
    ).toMatchObject({ id: requestId, ok: false });
  } finally {
    try { await current?.stop(); } finally {
      if (locked) await releasePidLock(paseoHome);
      vi.unstubAllEnvs();
      await rm(outer, { recursive: true, force: true });
    }
  }
}, 30_000);
