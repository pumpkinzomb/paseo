// Only fixed artifact paths inside the private installed updater. Install
// history is not an inventory: failed and superseded builds were never in it.
import { execFile } from "node:child_process";
import { constants, type BigIntStats } from "node:fs";
import * as nodeFs from "node:fs/promises";
import { createRequire } from "node:module";
import path from "node:path";
import { promisify } from "node:util";

import { physicalAsarMetadataBytes } from "./physical-asar-metadata.js";

const exec = promisify(execFile);
// Deletion must see archives as ordinary files, not virtual Electron directories.
const { lstat, open, readFile, readdir, realpath, rm } = process.versions.electron
  ? (createRequire(__filename)("original-fs") as typeof import("node:fs")).promises
  : nodeFs;
const tokenPattern = /^[a-f0-9]{32}$/;
const slotPattern = /^(\d+\.\d+\.\d+)--([a-f0-9]{32})$/;
const releasePattern = /^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)$/;

function strictlyOlder(version: string, installed: string) {
  const a = releasePattern.exec(version);
  const b = releasePattern.exec(installed);
  if (!a || !b) return false;
  for (let i = 1; i <= 3; i++) {
    const x = BigInt(a[i]!);
    const y = BigInt(b[i]!);
    if (x !== y) return x < y;
  }
  return false;
}

async function stat(target: string) {
  try {
    return await lstat(target, { bigint: true });
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return null;
    throw error;
  }
}

async function readPlistVersion(bytes: Buffer) {
  return new Promise<string | null>((resolve, reject) => {
    const child = execFile(
      "/usr/bin/plutil",
      ["-convert", "json", "-o", "-", "-"],
      { timeout: 5000, maxBuffer: 128 * 1024 },
      (error, stdout) => {
        if (error) return reject(error);
        try {
          const plist = JSON.parse(stdout);
          resolve(
            plist.CFBundleIdentifier === "sh.paseo.local" &&
              typeof plist.CFBundleShortVersionString === "string"
              ? plist.CFBundleShortVersionString
              : null,
          );
        } catch (error) {
          reject(error);
        }
      },
    );
    child.stdin?.on("error", reject);
    child.stdin?.end(bytes);
  });
}

export async function readInstalledArtifactVersion(target: string) {
  if (target.endsWith(".zip")) {
    const { stdout } = await exec(
      "/usr/bin/unzip",
      ["-p", target, "Paseo.app/Contents/Info.plist"],
      { encoding: "buffer", timeout: 5000, maxBuffer: 128 * 1024 },
    );
    return readPlistVersion(stdout);
  }
  const plist = path.join(target, "Contents", "Info.plist");
  const info = await stat(plist);
  if (!info?.isFile() || info.size > 128n * 1024n || (await realpath(plist)) !== plist) return null;
  return readPlistVersion(await readFile(plist));
}

function same(a: BigIntStats, b: BigIntStats | null) {
  return b !== null && a.ino === b.ino && a.dev === b.dev && a.ctimeNs === b.ctimeNs;
}

// Recover only the exact shape left by the previous Electron rm: no executable,
// metadata, user data, or arbitrary siblings. The embedded package proves which
// generation this private updater payload was, even after Info.plist was removed.
async function readAsarOnlyRemnant(target: string, directory: (path: string) => Promise<BigIntStats | null>) {
  if ((await readdir(target)).join() !== "Contents") return null;
  const contents = path.join(target, "Contents");
  const contentsInfo = await directory(contents);
  if (!contentsInfo || (await readdir(contents)).join() !== "Resources") return null;
  const resources = path.join(contents, "Resources");
  const owner = await directory(resources);
  if (!owner) return null;
  const names = (await readdir(resources)).sort();
  if (names.join() !== "app.asar,default_app.asar" && names.join() !== "app.asar") return null;
  const archive = path.join(resources, "app.asar");
  const snapshots = await Promise.all(names.map(async (name) => {
    const file = path.join(resources, name);
    const info = await stat(file);
    return info?.isFile() && info.nlink === 1n && info.uid === owner.uid &&
      info.dev === owner.dev && (info.mode & 0o022n) === 0n
      ? { file, info }
      : null;
  }));
  if (snapshots.some((snapshot) => snapshot === null)) return null;
  const handle = await open(archive, constants.O_RDONLY | constants.O_NOFOLLOW);
  try {
    const info = await handle.stat({ bigint: true });
    if (!same(snapshots[0]!.info, info) || info.size > BigInt(Number.MAX_SAFE_INTEGER)) return null;
    const value = JSON.parse((await physicalAsarMetadataBytes(handle, Number(info.size))).toString("utf8"));
    if (value?.name !== "@getpaseo/desktop" || typeof value.version !== "string") return null;
    return {
      version: value.version as string,
      async unchanged() {
        if (!same(contentsInfo, await directory(contents)) || !same(owner, await directory(resources))) return false;
        return (await Promise.all(snapshots.map(async (snapshot) =>
          same(snapshot!.info, await stat(snapshot!.file)),
        ))).every(Boolean);
      },
    };
  } finally {
    await handle.close();
  }
}

type SweepInput = {
  root: string;
  installedVersion: string;
  currentToken: string;
  assertIdle(): Promise<void>;
  inUse(target: string): Promise<boolean>;
  readVersion?: typeof readInstalledArtifactVersion;
  onRetained?(kind: string, error: unknown): void;
  page?: { after: string | null; limit: number };
};

/** Call only while the provision/handoff fence and archive reader lease are held. */
export async function sweepOlderInstalledBuilds({
  root,
  installedVersion,
  currentToken,
  assertIdle,
  inUse,
  readVersion = readInstalledArtifactVersion,
  onRetained,
  page,
}: SweepInput) {
  const result = {
    archives: 0,
    candidates: 0,
    extracts: 0,
    failed: 0,
    next: null as string | null,
  };
  let visited = 0;
  let last: string | null = null;
  if (!releasePattern.test(installedVersion)) return result;
  const rootStat = await stat(root);
  if (!rootStat?.isDirectory() || (await realpath(root)) !== root) return result;

  async function directory(target: string) {
    const info = await stat(target);
    return info?.isDirectory() &&
      info.uid === rootStat!.uid &&
      info.dev === rootStat!.dev &&
      (info.mode & 0o022n) === 0n &&
      (await realpath(target)) === target
      ? info
      : null;
  }
  async function list(target: string) {
    return (await directory(target)) ? (await readdir(target)).sort() : [];
  }

  async function visit(
    kind: "archives" | "candidates" | "extracts",
    parent: string,
    file: string,
    expectedVersion?: string,
  ) {
    try {
      const before = await directory(parent);
      if (!before) return;
      const target = path.join(parent, file);
      const payload = await stat(target);
      const zip = file.endsWith(".zip");
      if (
        !payload ||
        (zip ? !payload.isFile() : !(await directory(target))) ||
        payload.uid !== rootStat!.uid ||
        payload.dev !== rootStat!.dev ||
        (payload.mode & 0o022n) !== 0n ||
        (zip && payload.nlink !== 1n)
      )
        return;
      const normalVersion = await readVersion(target);
      const remnant = !normalVersion && !zip ? await readAsarOnlyRemnant(target, directory) : null;
      const version = normalVersion ?? remnant?.version;
      if (
        !version ||
        !strictlyOlder(version, installedVersion) ||
        (expectedVersion !== undefined && version !== expectedVersion)
      )
        return;
      if (await inUse(target)) return;
      await assertIdle();
      if (
        !same(before, await directory(parent)) ||
        !same(payload, await stat(target)) ||
        (remnant && !(await remnant.unchanged()))
      ) return;
      // Remove only the payload, never approvals, receipts, or arbitrary slot contents.
      await rm(target, { recursive: !zip });
      result[kind]++;
    } catch (error) {
      result.failed++;
      onRetained?.(kind, error);
    }
  }

  async function visitInPage(
    kind: "archives" | "candidates" | "extracts",
    parent: string,
    file: string,
    expectedVersion?: string,
  ) {
    const key = `${kind}/${path.relative(root, parent)}/${file}`;
    if (page?.after && key <= page.after) return true;
    if (page && visited >= page.limit) {
      result.next = last;
      return false;
    }
    visited++;
    last = key;
    await visit(kind, parent, file, expectedVersion);
    return true;
  }

  const versions = path.join(root, "versions");
  for (const version of await list(versions)) {
    if (!strictlyOlder(version, installedVersion)) continue;
    const versionRoot = path.join(versions, version);
    for (const slot of await list(versionRoot)) {
      const parsed = slotPattern.exec(slot);
      if (!parsed || parsed[2] === currentToken) continue;
      if (!(await visitInPage("archives", path.join(versionRoot, slot), "candidate.zip", version)))
        return result;
    }
  }

  const candidates = path.join(root, "candidates");
  for (const token of await list(candidates)) {
    if (!tokenPattern.test(token) || token === currentToken) continue;
    const slot = path.join(candidates, token);
    if (!(await visitInPage("candidates", slot, "candidate.app"))) return result;
    if (!(await visitInPage("candidates", slot, "candidate.zip"))) return result;
  }

  const scratch = path.join(root, "retention-scratch-v1");
  for (const token of await list(scratch)) {
    if (!tokenPattern.test(token) || token === currentToken) continue;
    const slot = path.join(scratch, token);
    if (!(await directory(slot)) || (await stat(path.join(slot, "retire.lock")))) continue;
    if (!(await visitInPage("extracts", path.join(slot, "extracted"), "Paseo.app"))) return result;
  }

  return result;
}
