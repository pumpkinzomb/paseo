// Publication of archive storage only. No offer, install, retirement, or live pointer.
import { constants } from "node:fs";
import { createHash, randomUUID } from "node:crypto";
import * as fs from "node:fs/promises";
import path from "node:path";
import { installedVersionArchivePath, installedVersionEntry } from "./installed-version-catalog.mjs";

const directoryFlags = constants.O_RDONLY | constants.O_DIRECTORY | constants.O_NOFOLLOW;
const fileFlags = constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK;
export const versionPromotionIdentity = (stat) => ({ dev: String(stat.dev), ino: String(stat.ino) });

function exact(stat, expected) {
  return expected && String(stat.dev) === expected.dev && String(stat.ino) === expected.ino;
}

async function openDirectory(name, wanted, dev) {
  const fd = await fs.open(name, directoryFlags);
  try {
    const info = await fd.stat({ bigint: true });
    if (
      !info.isDirectory() ||
      info.uid !== BigInt(process.getuid()) ||
      (info.mode & 0o777n) !== 0o700n ||
      (dev !== undefined && info.dev !== dev) ||
      (wanted && !exact(info, wanted)) ||
      !(await isNamed(name, info))
    ) throw Error("Unsafe or replaced version deployment directory");
    return { name, fd, info };
  } catch (error) {
    await fd.close();
    throw error;
  }
}

async function isNamed(name, info) {
  return (await fs.realpath(name)) === name &&
    exact(await fs.lstat(name, { bigint: true }), versionPromotionIdentity(info));
}

async function checkDirectories(dirs) {
  for (const { name, info } of dirs) {
    const after = await fs.lstat(name, { bigint: true });
    if (
      !after.isDirectory() ||
      after.uid !== info.uid ||
      (after.mode & 0o777n) !== 0o700n ||
      !(await isNamed(name, info))
    ) throw Error("Version deployment changed during promotion");
  }
}

async function makeDirectory(name, exclusive) {
  try {
    await fs.mkdir(name, { mode: 0o700 });
  } catch (error) {
    if (exclusive || error.code !== "EEXIST") throw error;
  }
}

function sameFile(start, end) {
  return exact(end, versionPromotionIdentity(start)) &&
    start.size === end.size && start.mtimeNs === end.mtimeNs &&
    start.ctimeNs === end.ctimeNs && start.mode === end.mode &&
    start.nlink === end.nlink && start.uid === end.uid;
}

async function digest(fd, expected, writeTo) {
  const hash256 = createHash("sha256"), hash512 = createHash("sha512");
  const bytes = Buffer.alloc(1024 * 1024);
  let count = 0;
  for (;;) {
    const { bytesRead } = await fd.read(bytes, 0, bytes.length, count);
    if (!bytesRead) break;
    if (count + bytesRead > expected.bytes) throw Error("Unexpected version archive length");
    const chunk = bytes.subarray(0, bytesRead);
    hash256.update(chunk);
    hash512.update(chunk);
    if (writeTo) {
      for (let sent = 0; sent < bytesRead; ) {
        const { bytesWritten } = await writeTo.write(chunk, sent, bytesRead - sent, count + sent);
        if (!bytesWritten) throw Error("Could not write complete version archive");
        sent += bytesWritten;
      }
    }
    count += bytesRead;
  }
  if (count !== expected.bytes || hash256.digest("hex") !== expected.sha256 ||
      hash512.digest("hex") !== expected.sha512)
    throw Error("Version archive byte count or digest mismatch");
}

async function publishExclusive(staged, target) {
  await fs.link(staged, target);
  await fs.unlink(staged);
}

/**
 * Directory entry creation is a non-replaceable reservation. Interrupted entries
 * lack a complete owner receipt and are never consumable. An exclusive external
 * maintenance lock is still required around control-plane offer pointer commit.
 */
export async function promoteInstalledVersionArchive({
  deploymentRoot,
  deploymentIdentity,
  sourceFile,
  sourceIdentity,
  artifact,
}) {
  const entry = installedVersionEntry(artifact);
  const archiveRelativePath = installedVersionArchivePath(entry);
  if (!path.isAbsolute(deploymentRoot) || !path.isAbsolute(sourceFile) ||
      !deploymentIdentity || !sourceIdentity)
    throw Error("Exact physical source and deployment identities required");
  const dirs = [];
  const track = async (...params) => {
    const dir = await openDirectory(...params);
    dirs.push(dir);
    return dir;
  };
  try {
    const root = await track(deploymentRoot, deploymentIdentity);
    const device = root.info.dev;
    const source = await fs.open(sourceFile, fileFlags);
    try {
      const initial = await source.stat({ bigint: true });
      if (!initial.isFile() || initial.uid !== BigInt(process.getuid()) || initial.nlink !== 1n ||
          initial.mode & 0o022n || initial.size !== BigInt(entry.bytes) ||
          !exact(initial, sourceIdentity) || !(await isNamed(sourceFile, initial)))
        throw Error("Unsafe or replaced version archive source");

      const segments = archiveRelativePath.split("/").slice(0, -1);
      let parent = root;
      for (const [i, part] of segments.entries()) {
        await checkDirectories(dirs);
        const next = path.join(parent.name, part);
        await makeDirectory(next, i === segments.length - 1);
        await parent.fd.sync();
        parent = await track(next, undefined, device);
      }
      const stagedArchive = path.join(parent.name, `.copy-${randomUUID()}`);
      const stagedOwner = path.join(parent.name, `.owner-${randomUUID()}`);
      const target = path.join(parent.name, "candidate.zip");
      const ownerFile = path.join(parent.name, "owner-v1.json");
      const staged = await fs.open(stagedArchive, "wx+", 0o600);
      try {
        await digest(source, entry, staged);
        await staged.sync();
        await digest(staged, entry);
        const stagedInfo = await staged.stat({ bigint: true });
        await checkDirectories(dirs);
        if (!sameFile(initial, await source.stat({ bigint: true })) ||
            !(await isNamed(sourceFile, initial)) || !(await isNamed(stagedArchive, stagedInfo)))
          throw Error("Version archive changed during promotion");
        await publishExclusive(stagedArchive, target);
        await parent.fd.sync();
        const installed = await staged.stat({ bigint: true });
        if (!(await isNamed(target, installed)) || installed.nlink !== 1n)
          throw Error("Version archive publication identity changed");
        const receipt = {
          schemaVersion: 1,
          kind: "installed-version-archive",
          artifact: entry,
          archiveRelativePath,
          deploymentIdentity: versionPromotionIdentity(root.info),
          slotIdentity: versionPromotionIdentity(parent.info),
          archiveIdentity: versionPromotionIdentity(installed),
        };
        const marker = await fs.open(stagedOwner, "wx+", 0o600);
        try {
          await marker.writeFile(JSON.stringify(receipt) + "\n");
          await marker.sync();
          const markerInfo = await marker.stat({ bigint: true });
          await checkDirectories(dirs);
          if (!(await isNamed(stagedOwner, markerInfo)) ||
              !(await isNamed(target, installed)) ||
              !sameFile(installed, await staged.stat({ bigint: true })))
            throw Error("Version receipt cannot bind changing archive storage");
          await publishExclusive(stagedOwner, ownerFile);
          await parent.fd.sync();
          return receipt;
        } finally {
          await marker.close();
        }
      } finally {
        await staged.close();
      }
    } finally {
      await source.close();
    }
  } finally {
    for (const directory of dirs.reverse()) await directory.fd.close();
  }
}
