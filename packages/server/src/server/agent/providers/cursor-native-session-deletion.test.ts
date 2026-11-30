import { spawn } from "node:child_process";
import { once } from "node:events";
import {
  access,
  link,
  mkdir,
  mkdtemp,
  readdir,
  realpath,
  rm,
  symlink,
  writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, expect, test, vi } from "vitest";
import { createTestLogger } from "../../../test-utils/test-logger.js";
import { buildProviderRegistry } from "../provider-registry.js";
import {
  assertCursorStorageIdle,
  deleteCursorNativeSession,
  inspectCursorNativeTaskDeletion,
} from "./cursor-native-session-deletion.js";

const id = "9258a1c6-9bff-4d2d-85ff-90630b37bb02";
const otherId = "ba583a8a-8c87-4f88-9dee-ccfb3ce4339f";
const handle = { provider: "acp", sessionId: id, nativeHandle: id };
const roots: string[] = [];
afterEach(async () => {
  await Promise.all(roots.splice(0).map((root) => rm(root, { recursive: true, force: true })));
});

async function fixture() {
  const home = await realpath(await mkdtemp(path.join(tmpdir(), "paseo-cursor-store-")));
  roots.push(home);
  const cwd = path.join(home, "a workspace with spaces");
  const root = path.join(home, ".cursor", "acp-sessions");
  const session = async (sessionId: string) => {
    const dir = path.join(root, sessionId);
    await mkdir(dir, { recursive: true });
    await writeFile(
      path.join(dir, "meta.json"),
      JSON.stringify({ schemaVersion: 1, cwd, title: "Disposable" }),
    );
    await writeFile(path.join(dir, "store.db"), Buffer.from("SQLite format 3\0"));
    return dir;
  };
  const dir = await session(id);
  return { home, cwd, root, dir, session };
}

test.skipIf(!process.getuid)(
  "removes exactly the checked native history, including SQLite sidecars, and preserves a sibling",
  async () => {
    const { home, cwd, dir, root, session } = await fixture();
    const other = await session(otherId);
    await writeFile(path.join(dir, "store.db-wal"), "test");
    await writeFile(path.join(dir, "store.db-shm"), "test");
    const scope = vi.fn(async () => {});
    const idle = vi.fn(async () => {});
    expect(await inspectCursorNativeTaskDeletion(handle, home, cwd)).toEqual([]);
    await deleteCursorNativeSession(handle, home, cwd, scope, idle);
    expect(scope).toHaveBeenCalledExactlyOnceWith([]);
    expect(idle).toHaveBeenCalledTimes(2);
    await expect(access(dir)).rejects.toMatchObject({ code: "ENOENT" });
    await expect(access(path.join(other, "store.db"))).resolves.toBeUndefined();
    expect(await readdir(root)).toEqual([otherId]);
    expect(await readdir(path.dirname(root))).toEqual(["acp-sessions"]);
  },
);

test.skipIf(!process.getuid)(
  "does not touch wrong workspace, handle, or linked files",
  async () => {
    const { home, cwd, dir, session } = await fixture();
    const other = await session(otherId);
    await expect(inspectCursorNativeTaskDeletion(handle, home, "/different")).rejects.toThrow(
      "workspace does not match",
    );
    await expect(
      inspectCursorNativeTaskDeletion({ ...handle, nativeHandle: otherId }, home, cwd),
    ).rejects.toThrow("identity is invalid");
    await expect(
      inspectCursorNativeTaskDeletion(
        { ...handle, sessionId: "../outside", nativeHandle: undefined },
        home,
        cwd,
      ),
    ).rejects.toThrow("identity is invalid");
    const linkPath = path.join(dir, "store.db-wal");
    await symlink(path.join(other, "store.db"), linkPath);
    await expect(inspectCursorNativeTaskDeletion(handle, home, cwd)).rejects.toThrow("linked");
    await rm(linkPath);
    await link(path.join(other, "store.db"), linkPath);
    await expect(inspectCursorNativeTaskDeletion(handle, home, cwd)).rejects.toThrow("linked");
    await access(path.join(other, "store.db"));
  },
);

test.skipIf(!process.getuid)(
  "preserves the exact original if a late native opener is observed",
  async () => {
    const { home, cwd, dir, root } = await fixture();
    const idle = vi.fn(async () => {}).mockRejectedValueOnce(null);
    await expect(deleteCursorNativeSession(handle, home, cwd, undefined, idle)).rejects.toBeNull();
    await access(path.join(dir, "store.db"));
    idle
      .mockReset()
      .mockResolvedValueOnce()
      .mockRejectedValueOnce(new Error("open during staging"));
    await expect(deleteCursorNativeSession(handle, home, cwd, undefined, idle)).rejects.toThrow(
      "open during staging",
    );
    await access(path.join(dir, "store.db"));
    expect(await readdir(path.dirname(root))).toEqual(["acp-sessions"]);
  },
);

test.skipIf(process.platform !== "darwin")(
  "the native open-file check distinguishes idle and open local storage",
  async () => {
    const { dir } = await fixture();
    await expect(assertCursorStorageIdle(dir)).resolves.toBeUndefined();
    const child = spawn(
      process.execPath,
      [
        "-e",
        "require('fs').openSync(process.argv[1], 'r'); process.stdout.write('open'); setInterval(() => {}, 1000)",
        path.join(dir, "store.db"),
      ],
      { stdio: ["ignore", "pipe", "ignore"] },
    );
    try {
      expect((await once(child.stdout, "data"))[0].toString()).toBe("open");
      await expect(assertCursorStorageIdle(dir)).rejects.toThrow("still open");
    } finally {
      const closed = once(child, "close");
      child.kill();
      await closed;
    }
  },
);

test.skipIf(process.platform !== "darwin")(
  "the registered Cursor adapter performs native deletion through the normal provider wrapper",
  async () => {
    const { home, cwd, dir, session } = await fixture();
    const other = await session(otherId);
    const logger = createTestLogger();
    const cursor = buildProviderRegistry(logger, {
      providerOverrides: { cursor: { extends: "acp", label: "Cursor", command: ["cursor-agent", "acp"] } },
    }).cursor!.createClient(logger);
    vi.stubEnv("HOME", home);
    try {
      const bound = { ...handle, provider: "cursor" };
      expect(await cursor.inspectNativeTaskDeletion?.(bound, { cwd })).toEqual([]);
      await cursor.deleteNativeSession!(bound, { cwd });
      await expect(access(dir)).rejects.toMatchObject({ code: "ENOENT" });
      await expect(access(other)).resolves.toBeUndefined();
    } finally {
      vi.unstubAllEnvs();
    }
  },
);
