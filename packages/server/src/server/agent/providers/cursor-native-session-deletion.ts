import { execFile } from "node:child_process";
import { constants } from "node:fs";
import { lstat, mkdtemp, open, readdir, realpath, rename, rm, rmdir } from "node:fs/promises";
import path from "node:path";
import { promisify } from "node:util";
import type { AgentPersistenceHandle } from "../agent-sdk-types.js";

const execFileAsync = promisify(execFile);
const nativeId = /^[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}$/;
const files = new Set(["meta.json", "store.db", "store.db-wal", "store.db-shm"]);

interface Entry {
  dev: number;
  ino: number;
  size: number;
  mtimeMs: number;
}
interface Snapshot {
  directory: Entry;
  files: Record<string, Entry>;
}

function stamp({ dev, ino, size, mtimeMs }: Entry): Entry {
  return { dev, ino, size, mtimeMs };
}

function exactId(handle: AgentPersistenceHandle): string {
  if (
    !nativeId.test(handle.sessionId) ||
    (handle.nativeHandle && handle.nativeHandle !== handle.sessionId)
  )
    throw Error("Cursor native session identity is invalid.");
  return handle.sessionId;
}

async function inspectDirectory(dir: string, uid: number) {
  const info = await lstat(dir);
  if (!info.isDirectory() || info.uid !== uid || (await realpath(dir)) !== dir)
    throw Error("Cursor native storage is not an owned physical directory.");
  return info;
}

async function readVerified(file: string, entry: Entry, limit: number) {
  const fd = await open(file, constants.O_RDONLY | constants.O_NOFOLLOW);
  try {
    if (JSON.stringify(stamp(await fd.stat())) !== JSON.stringify(entry))
      throw Error("Cursor native session file changed during inspection.");
    const bytes = Buffer.alloc(limit);
    const { bytesRead } = await fd.read(bytes, 0, limit, 0);
    return bytes.subarray(0, bytesRead);
  } finally {
    await fd.close();
  }
}

async function snapshot(dir: string, cwd: string, uid: number): Promise<Snapshot> {
  const info = await inspectDirectory(dir, uid);
  const names = (await readdir(dir)).sort();
  if (
    !names.includes("meta.json") ||
    !names.includes("store.db") ||
    names.some((name) => !files.has(name))
  )
    throw Error("Cursor native session uses an unrecognized storage layout.");
  const entries: Record<string, Entry> = {};
  for (const name of names) {
    const entry = await lstat(path.join(dir, name));
    if (!entry.isFile() || entry.uid !== uid || entry.nlink !== 1 || entry.dev !== info.dev)
      throw Error("Cursor native session contains a linked or unowned file.");
    entries[name] = stamp(entry);
  }
  const meta = entries["meta.json"]!;
  if (meta.size > 16_384) throw Error("Cursor native session metadata is too large.");
  const metadata = JSON.parse(
    (await readVerified(path.join(dir, "meta.json"), meta, meta.size)).toString(),
  );
  if (
    metadata?.schemaVersion !== 1 ||
    typeof metadata.cwd !== "string" ||
    !path.isAbsolute(metadata.cwd) ||
    path.normalize(metadata.cwd) !== path.normalize(cwd)
  )
    throw Error("Cursor native session workspace does not match the Paseo record.");
  const header = await readVerified(path.join(dir, "store.db"), entries["store.db"]!, 16);
  if (!header.equals(Buffer.from("SQLite format 3\0")))
    throw Error("Cursor native session database has an unrecognized format.");
  return { directory: stamp(info), files: entries };
}

export async function assertCursorStorageIdle(directory: string): Promise<void> {
  try {
    await execFileAsync("/usr/sbin/lsof", ["-t", "+d", directory], {
      timeout: 5_000,
      maxBuffer: 65_536,
    });
  } catch (error) {
    // Some macOS builds emit matching PIDs with exit 1 if another +d entry did not match.
    if (
      typeof error === "object" &&
      error !== null &&
      "stdout" in error &&
      typeof error.stdout === "string" &&
      /^\d+(?:\n\d+)*$/.test(error.stdout.trim())
    )
      throw Error("Cursor native session is still open.", { cause: error });
    // lsof exits 1 with no output when the path has no open descriptors.
    if (
      typeof error === "object" &&
      error !== null &&
      "code" in error &&
      error.code === 1 &&
      "stdout" in error &&
      !error.stdout &&
      "stderr" in error &&
      !error.stderr
    )
      return;
    throw Error("Could not verify that the Cursor native session is closed.", { cause: error });
  }
  throw Error("Cursor native session is still open.");
}

async function location(handle: AgentPersistenceHandle, home: string, cwd: string) {
  if (!path.isAbsolute(home) || !path.isAbsolute(cwd) || process.getuid === undefined)
    throw Error("Cursor deletion requires an exact local home and workspace.");
  const uid = process.getuid();
  const physicalHome = await realpath(home);
  const cursor = path.join(physicalHome, ".cursor");
  const root = path.join(cursor, "acp-sessions");
  await inspectDirectory(cursor, uid);
  await inspectDirectory(root, uid);
  return { uid, cursor, dir: path.join(root, exactId(handle)) };
}

/** Cursor ACP's local v1 store; verifies just this session, never cascades. */
export async function inspectCursorNativeTaskDeletion(
  handle: AgentPersistenceHandle,
  home: string,
  cwd: string,
  assertIdle?: (directory: string) => Promise<void>,
): Promise<string[]> {
  const { dir, uid } = await location(handle, home, cwd);
  await snapshot(dir, cwd, uid);
  await assertIdle?.(dir);
  return [];
}

/** Stage on the same volume before removing known regular files. */
export async function deleteCursorNativeSession(
  handle: AgentPersistenceHandle,
  home: string,
  cwd: string,
  validateDescendants?: (ids: string[]) => Promise<void>,
  assertIdle = assertCursorStorageIdle,
): Promise<void> {
  const { dir, uid, cursor } = await location(handle, home, cwd);
  const original = await snapshot(dir, cwd, uid);
  await validateDescendants?.([]);
  await assertIdle(dir);
  if (JSON.stringify(await snapshot(dir, cwd, uid)) !== JSON.stringify(original))
    throw Error("Cursor native session changed before deletion.");

  const scratch = await mkdtemp(path.join(cursor, ".paseo-delete-"));
  const staged = path.join(scratch, "session");
  try {
    await rename(dir, staged);
    try {
      const moved = await snapshot(staged, cwd, uid);
      if (JSON.stringify(moved) !== JSON.stringify(original))
        throw Error("Cursor native session changed while being staged.");
      await assertIdle(staged);
      if (JSON.stringify(await snapshot(staged, cwd, uid)) !== JSON.stringify(moved))
        throw Error("Cursor native session changed during the open-file check.");
    } catch (error) {
      try {
        await lstat(dir);
      } catch (missing) {
        if ((missing as NodeJS.ErrnoException).code === "ENOENT") {
          await rename(staged, dir);
          throw error;
        }
      }
      throw Error("Cursor native session changed and the staged copy was retained.", {
        cause: error,
      });
    }

    // Do not recursively sweep an unexpected replacement or unrelated files.
    for (const name of Object.keys(original.files)) await rm(path.join(staged, name));
    await rmdir(staged);
    try {
      await lstat(dir);
    } catch (missing) {
      if ((missing as NodeJS.ErrnoException).code === "ENOENT") return;
      throw missing;
    }
    throw Error("Cursor recreated the native session during deletion.");
  } finally {
    await rmdir(scratch).catch(() => undefined);
  }
}
