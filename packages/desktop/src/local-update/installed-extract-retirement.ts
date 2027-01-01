import { execFile } from "node:child_process";
import { createHash } from "node:crypto";
import { constants } from "node:fs";
import * as nodeFs from "node:fs/promises";
import { createRequire } from "node:module";
import type { BigIntStats } from "node:fs";
import path from "node:path";
import { promisify } from "node:util";
import { z } from "zod";

// The ownership record uses physical inode/stat metadata of a signed bundle.
// Electron's default fs virtualizes .asar entries (even bigint lstat on the
// archive itself) and caches an archive FD. Never use it for this physical tree.
const physicalFs = process.versions.electron
  ? (createRequire(__filename)("original-fs") as typeof import("node:fs")).promises
  : nodeFs;
const { lstat, open, readdir, readlink, realpath, rename, rm, unlink } = physicalFs;

const sha = z.string().regex(/^[a-f0-9]{64}$/);
const revision = z.string().regex(/^[a-f0-9]{40}$/);
const artifact = z
  .object({
    token: z.string().regex(/^[a-f0-9]{32}$/),
    candidateDigest: sha,
    nextRevision: revision,
    nextVersion: z.string().regex(/^\d+\.\d+\.\d+(?:-[a-zA-Z0-9.-]+)?$/),
  })
  .strict();
const identity = z
  .object({ dev: z.string().regex(/^\d+$/), ino: z.string().regex(/^\d+$/) })
  .strict();
const ownedExtract = artifact
  .extend({
    schemaVersion: z.literal(1),
    kind: z.literal("verification-extract"),
    archiveParityVerified: z.literal(true),
    entryIdentity: identity,
    extractedIdentity: identity,
    bundleIdentity: identity,
    treeDigest: sha,
  })
  .strict();
const proof = z
  .object({ schemaVersion: z.literal(1), current: artifact, retired: artifact })
  .strict();
const exec = promisify(execFile);
const noEntry = (error: unknown) => (error as NodeJS.ErrnoException).code === "ENOENT";
const stat = (file: string) =>
  lstat(file, { bigint: true }).catch((error: unknown) => {
    if (noEntry(error)) return null;
    throw error;
  });
function ownIdentity(value: BigIntStats) {
  return { dev: String(value.dev), ino: String(value.ino) };
}
function sameIdentity(value: BigIntStats | null, expected: z.infer<typeof identity>) {
  return Boolean(value && String(value.dev) === expected.dev && String(value.ino) === expected.ino);
}
function exactArtifact(left: z.infer<typeof artifact>, right: z.infer<typeof artifact>) {
  return (
    left.token === right.token &&
    left.candidateDigest === right.candidateDigest &&
    left.nextRevision === right.nextRevision &&
    left.nextVersion === right.nextVersion
  );
}
async function privateDirectory(directory: string, device?: bigint) {
  const info = await stat(directory);
  if (!info) return null;
  if (
    !info.isDirectory() ||
    info.uid !== BigInt(process.getuid!()) ||
    (info.mode & 0o777n) !== 0o700n ||
    (device !== undefined && device !== info.dev) ||
    (await realpath(directory)) !== directory
  )
    throw Error("Unsafe verification extraction directory");
  return info;
}
async function privateProof(file: string) {
  const handle = await open(
    file,
    constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK,
  ).catch((error: unknown) => {
    if (noEntry(error)) return null;
    throw error;
  });
  if (!handle) return null;
  try {
    const info = await handle.stat({ bigint: true });
    if (
      !info.isFile() ||
      info.uid !== BigInt(process.getuid!()) ||
      (info.mode & 0o777n) !== 0o600n ||
      info.nlink !== 1n ||
      info.size > 4096n
    )
      throw Error("Unsafe verification ownership record");
    const buffer = Buffer.alloc(Number(info.size) + 1);
    const { bytesRead } = await handle.read(buffer, 0, buffer.length, 0);
    const after = await handle.stat({ bigint: true });
    if (
      bytesRead !== Number(info.size) ||
      after.ctimeNs !== info.ctimeNs ||
      after.mtimeNs !== info.mtimeNs ||
      !sameIdentity(await stat(file), ownIdentity(info))
    )
      throw Error("Verification ownership record changed");
    return buffer.subarray(0, bytesRead).toString("utf8");
  } finally {
    await handle.close();
  }
}

// Stable contract with scripts/owned-verification-extract.mjs. Contains no
// restoration/publishing actions and never traverses links to other filesystems.
async function treeFingerprint(bundle: string, root: BigIntStats) {
  const tree = createHash("sha256");
  async function walk(file: string, relative: string) {
    const info = await lstat(file, { bigint: true });
    if (
      info.dev !== root.dev ||
      info.uid !== root.uid ||
      (!info.isDirectory() && !info.isSymbolicLink() && (!info.isFile() || info.nlink !== 1n))
    )
      throw Error("Unsafe verification extraction entry");
    const link = info.isSymbolicLink() ? await readlink(file) : null;
    if (link !== null) {
      const target = path.relative(bundle, await realpath(file));
      if (!target || target === ".." || target.startsWith(`..${path.sep}`) || path.isAbsolute(link))
        throw Error("Unsafe verification extraction symlink");
    }
    tree.update(
      JSON.stringify([
        relative,
        link,
        String(info.dev),
        String(info.ino),
        String(info.mode),
        String(info.nlink),
        String(info.size),
        relative === "." ? "" : String(info.ctimeNs),
        String(info.mtimeNs),
      ]),
    );
    if (!info.isDirectory()) return;
    for (const name of (await readdir(file)).sort())
      await walk(path.join(file, name), path.join(relative, name));
  }
  await walk(bundle, ".");
  return tree.digest("hex");
}

async function matchingProcess(bundle: string) {
  const options = { timeout: 10000, maxBuffer: 4 * 1024 * 1024 };
  const running = await exec("/bin/ps", ["-axo", "pid=,command="], options);
  if (running.stderr) throw Error("Could not establish active extraction processes");
  if (
    running.stdout
      .split("\n")
      .some(
        (line) => Number(line.trim().split(/\s+/, 1)[0]) !== process.pid && line.includes(bundle),
      )
  )
    return true;
  try {
    // Check open descriptors or mapped binaries even if argv has no exact path.
    const files = await exec(
      "/usr/sbin/lsof",
      ["-a", "-u", String(process.getuid!()), "-t", "+D", bundle],
      options,
    );
    if (files.stderr) throw Error("Could not establish open verification files");
    return files.stdout.split(/\s+/).some((pid) => pid && Number(pid) !== process.pid);
  } catch (error) {
    const result = error as { code?: number; stdout?: string; stderr?: string };
    if (result.code === 1 && !result.stdout && !result.stderr) return false;
    throw error;
  }
}

interface RetirementInput {
  updaterRoot: string;
  eligibility: unknown;
  revalidate(): Promise<unknown>;
  active?(bundle: string): Promise<boolean>;
  reclaim?(quarantined: string): Promise<void>;
}

type Eligibility = z.infer<typeof proof>;

function sameEligibility(value: unknown, expected: Eligibility) {
  const parsed = proof.safeParse(value);
  return (
    parsed.success &&
    exactArtifact(parsed.data.current, expected.current) &&
    exactArtifact(parsed.data.retired, expected.retired)
  );
}

const retiredExtractName = "retired-extract-v1.json";
const completionRecord = (retired: z.infer<typeof artifact>, ownerBytes: string) =>
  JSON.stringify({
    schemaVersion: 1,
    kind: "retired-verification-extract",
    artifact: retired,
    ownerDigest: createHash("sha256").update(ownerBytes).digest("hex"),
  });

/** A mere absent/empty directory is not proof an extract finished or was safely
 * retired. Require a compact witness written by our verified cleanup itself. */
export async function verifyOwnedExtractionRetired(updaterRoot: string, eligibility: unknown) {
  const expected = proof.parse(eligibility);
  assertRetirementScope(updaterRoot, expected);
  const root = await privateDirectory(updaterRoot);
  if (!root) return false;
  const spool = path.join(updaterRoot, "retention-scratch-v1");
  const entry = path.join(spool, expected.retired.token);
  const extracted = path.join(entry, "extracted");
  const owner = path.join(entry, "owned-extract.json");
  const record = path.join(entry, retiredExtractName);
  const lock = path.join(entry, "retire.lock");
  if (!(await privateDirectory(spool, root.dev))) return false;
  const entryIdentity = await privateDirectory(entry, root.dev);
  if (!entryIdentity) return false;
  const bytes = await privateProof(owner);
  if (!bytes) return false;
  const declared = ownedExtract.parse(JSON.parse(bytes));
  if (
    !exactArtifact(declared, expected.retired) ||
    !sameIdentity(entryIdentity, declared.entryIdentity) ||
    !sameIdentity(await privateDirectory(extracted, root.dev), declared.extractedIdentity)
  )
    return false;
  return (
    !(await stat(lock)) &&
    (await readdir(extracted)).length === 0 &&
    (await privateProof(record)) === completionRecord(expected.retired, bytes) &&
    (await privateProof(owner)) === bytes &&
    sameIdentity(await privateDirectory(entry, root.dev), declared.entryIdentity) &&
    sameIdentity(await privateDirectory(extracted, root.dev), declared.extractedIdentity) &&
    !(await stat(lock))
  );
}

async function claimOwnedExtract(updaterRoot: string, retired: Eligibility["retired"]) {
  const root = await privateDirectory(updaterRoot);
  if (!root) return null;
  const device = root.dev;
  const requiredRoot = ownIdentity(root);
  const spool = path.join(updaterRoot, "retention-scratch-v1");
  const entry = path.join(spool, retired.token);
  const extracted = path.join(entry, "extracted");
  const bundle = path.join(extracted, "Neko Agent.app");
  const recordPath = path.join(entry, "owned-extract.json");
  const spoolStat = await privateDirectory(spool, root.dev);
  if (!spoolStat) return null;
  const requiredSpool = ownIdentity(spoolStat);
  const entryStat = await privateDirectory(entry, root.dev);
  if (!entryStat) return null;
  const bytes = await privateProof(recordPath);
  if (!bytes) return null;
  const record = ownedExtract.parse(JSON.parse(bytes));
  if (!exactArtifact(record, retired) || !sameIdentity(entryStat, record.entryIdentity))
    throw Error("Extract owner is not the exact finished retirement");
  const quarantine = path.join(extracted, ".retired-verification.pending");
  if (await stat(quarantine)) return null; // interrupted/uncertain outcome: retain
  if (!(await stat(bundle))) return null; // already reclaimed or never completed

  async function checkAncestors() {
    if (
      !sameIdentity(await privateDirectory(updaterRoot), requiredRoot) ||
      !sameIdentity(await privateDirectory(spool, device), requiredSpool) ||
      !sameIdentity(await privateDirectory(entry, device), record.entryIdentity) ||
      !sameIdentity(await privateDirectory(extracted, device), record.extractedIdentity) ||
      (await privateProof(recordPath)) !== bytes
    )
      throw Error("Verification extraction parent changed");
  }
  async function verifyBundle() {
    await checkAncestors();
    const info = await stat(bundle);
    if (
      !info?.isDirectory() ||
      info.dev !== device ||
      (await realpath(bundle)) !== bundle ||
      !sameIdentity(info, record.bundleIdentity) ||
      (await treeFingerprint(bundle, info)) !== record.treeDigest
    )
      throw Error("Verification extraction changed");
  }
  async function verifyQuarantine() {
    await checkAncestors();
    const info = await stat(quarantine);
    if (
      !info?.isDirectory() ||
      info.dev !== device ||
      (await realpath(quarantine)) !== quarantine ||
      !sameIdentity(info, record.bundleIdentity) ||
      (await treeFingerprint(quarantine, info)) !== record.treeDigest
    )
      throw Error("Quarantined extraction ownership changed");
  }
  return {
    bundle,
    quarantine,
    verifyBundle,
    verifyQuarantine,
    lockPath: path.join(entry, "retire.lock"),
    async recordComplete() {
      await checkAncestors();
      if ((await readdir(extracted)).length)
        throw Error("Verification extraction still contains pending data");
      const extractedDirectory = await open(
        extracted,
        constants.O_RDONLY | constants.O_DIRECTORY | constants.O_NOFOLLOW,
      );
      try {
        await extractedDirectory.sync();
      } finally {
        await extractedDirectory.close();
      }
      const marker = await open(path.join(entry, retiredExtractName), "wx", 0o600);
      try {
        await marker.writeFile(completionRecord(retired, bytes!));
        await marker.sync();
      } finally {
        await marker.close();
      }
      const parent = await open(
        entry,
        constants.O_RDONLY | constants.O_DIRECTORY | constants.O_NOFOLLOW,
      );
      try {
        await parent.sync();
      } finally {
        await parent.close();
      }
    },
  };
}

function assertRetirementScope(updaterRoot: string, { current, retired }: Eligibility) {
  if (
    path.basename(updaterRoot) !== ".paseo-installed" ||
    current.token === retired.token ||
    current.nextRevision === retired.nextRevision ||
    current.candidateDigest === retired.candidateDigest
  )
    throw Error("Invalid retirement identity");
}

/** After successful owner-initiated Apply only. Removes one reproducible owned
 * verification duplicate backed by the retained approved signed ZIP; never an
 * archive, installed app, arbitrary workspace, or historical unowned copy. */
export async function retireOwnedVerificationExtract({
  updaterRoot,
  eligibility,
  revalidate,
  active = matchingProcess,
  reclaim = (quarantined) => rm(quarantined, { recursive: true }),
}: RetirementInput): Promise<boolean> {
  const expected = proof.parse(eligibility);
  assertRetirementScope(updaterRoot, expected);
  const owned = await claimOwnedExtract(updaterRoot, expected.retired);
  if (!owned) return false;
  const { bundle, quarantine, lockPath } = owned;
  const lock = await open(lockPath, "wx", 0o600).catch((error: unknown) => {
    if ((error as NodeJS.ErrnoException).code === "EEXIST") return null;
    throw error;
  });
  if (!lock) return false; // Running or interrupted; never steal it.
  const lockIdentity = ownIdentity(await lock.stat({ bigint: true }));
  let mayRelease = true;
  try {
    await lock.writeFile(JSON.stringify(expected));
    await lock.sync();
    if (!sameEligibility(await revalidate(), expected) || (await active(bundle))) return false;
    await owned.verifyBundle();
    if ((await active(bundle)) || (await stat(quarantine))) return false;
    // Claim the same inode at a fixed, private destination. Any uncertain
    // interruption retains it and the lock rather than guessing at recovery.
    mayRelease = false;
    await rename(bundle, quarantine);
    if (!sameEligibility(await revalidate(), expected) || (await active(quarantine))) return false;
    await owned.verifyQuarantine();
    if (!sameEligibility(await revalidate(), expected) || (await active(quarantine))) return false;
    // Standard fs.rm unlinks links rather than following them. The inspected
    // tree has no external links, hardlinks, special files, or foreign devices.
    await reclaim(quarantine);
    if (await stat(quarantine)) throw Error("Verification extraction cleanup outcome uncertain");
    await owned.recordComplete();
    mayRelease = true;
    return true;
  } finally {
    await lock.close();
    if (mayRelease && sameIdentity(await stat(lockPath), lockIdentity)) await unlink(lockPath);
  }
}
