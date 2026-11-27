// Storage verification only. Callers still own signed app / installed-handoff authority.
import { createHash } from "node:crypto";
import { constants, type BigIntStats } from "node:fs";
import { lstat, open, realpath, type FileHandle } from "node:fs/promises";
import path from "node:path";
import { isDeepStrictEqual } from "node:util";

interface Identity {
  dev: string;
  ino: string;
}
interface Expected {
  token: string;
  version: string;
  revision: string;
  sha256: string;
  sha512?: string;
}
export type InstalledVersionArtifact = Expected & { build: string; sha512: string; bytes: number };
type Artifact = InstalledVersionArtifact;
interface Snapshot {
  name: string;
  stamp: BigIntStats;
}
interface Approval {
  updaterRoot: string;
  expected: Expected;
  deploymentIdentity?: Identity;
}
type Result = {
  directory: string;
  archiveIdentity: Identity;
} & (
  | { storage: "legacy" }
  | { storage: "versioned"; artifact: Artifact; assertReferenceUnchanged(): Promise<void> }
);
const SHA256 = /^[a-f0-9]{64}$/;
const SHA512 = /^[a-f0-9]{128}$/;
const TOKEN = /^[a-f0-9]{32}$/;
const REVISION = /^[a-f0-9]{40}$/;
const BUILD = /^\d{8}\.\d{1,5}\.\d{1,5}$/;
const VERSION = /^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)(?:-[0-9A-Za-z-]+(?:\.[0-9A-Za-z-]+)*)?$/;
const MAX_BYTES = 512n * 1024n * 1024n;
const fileFlags = constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK;
const identity = ({ dev, ino }: BigIntStats): Identity => ({ dev: String(dev), ino: String(ino) });

function hasShape(value: unknown, keys: string[]): value is Record<string, unknown> {
  return Boolean(
    value &&
    typeof value === "object" &&
    !Array.isArray(value) &&
    isDeepStrictEqual(Object.keys(value).sort(), [...keys].sort()),
  );
}

function matches(value: unknown, pattern: RegExp): value is string {
  return typeof value === "string" && value.trim() === value && pattern.test(value);
}

function validVersion(value: unknown): value is string {
  return (
    matches(value, VERSION) &&
    value.length <= 80 &&
    !value
      .slice(value.indexOf("-") + 1)
      .split(".")
      .some((part) => /^0\d+$/.test(part))
  );
}

function validExpected(value: Expected) {
  return (
    matches(value.token, TOKEN) &&
    typeof value.version === "string" &&
    value.version.length > 0 &&
    matches(value.revision, REVISION) &&
    matches(value.sha256, SHA256) &&
    (value.sha512 === undefined || matches(value.sha512, SHA512))
  );
}

function parseArtifact(value: unknown, expected: Expected): Artifact {
  if (
    !hasShape(value, ["token", "version", "revision", "sha256", "sha512", "build", "bytes"]) ||
    value.token !== expected.token ||
    value.version !== expected.version ||
    !validVersion(value.version) ||
    value.revision !== expected.revision ||
    value.sha256 !== expected.sha256 ||
    (expected.sha512 && value.sha512 !== expected.sha512) ||
    !matches(value.sha512, SHA512) ||
    !matches(value.build, BUILD) ||
    typeof value.bytes !== "number" ||
    !Number.isSafeInteger(value.bytes) ||
    value.bytes < 1 ||
    BigInt(value.bytes) > MAX_BYTES
  )
    throw Error("Version reference does not describe the exact approved artifact");
  return { ...expected, sha512: value.sha512, build: value.build, bytes: value.bytes };
}

function equalArtifact(actual: unknown, expected: Artifact) {
  return isDeepStrictEqual(parseArtifact(actual, expected), expected);
}

function missing(error: unknown) {
  return (error as NodeJS.ErrnoException).code === "ENOENT";
}

async function named(name: string) {
  const stamp = await lstat(name, { bigint: true });
  if ((await realpath(name)) !== name) throw Error("Installed archive storage is aliased");
  return stamp;
}

function stable(a: BigIntStats, b: BigIntStats, file: boolean) {
  return (
    a.dev === b.dev &&
    a.ino === b.ino &&
    a.uid === b.uid &&
    a.mode === b.mode &&
    (!file ||
      (a.mtimeNs === b.mtimeNs &&
        a.ctimeNs === b.ctimeNs &&
        a.nlink === b.nlink &&
        a.size === b.size))
  );
}

async function checkNamed({ name, stamp }: Snapshot, file = false) {
  if (!stable(stamp, await named(name), file)) throw Error("Installed archive storage changed");
}

async function directory(name: string, parent?: Snapshot) {
  const stamp = await named(name);
  if (
    !stamp.isDirectory() ||
    stamp.uid !== BigInt(process.getuid!()) ||
    (stamp.mode & 0o777n) !== 0o700n ||
    (parent && stamp.dev !== parent.stamp.dev)
  )
    throw Error("Unsafe installed archive directory");
  return { name, stamp };
}

function regular(stamp: BigIntStats, parent: Snapshot, max: bigint, strict: boolean) {
  if (
    !stamp.isFile() ||
    stamp.uid !== BigInt(process.getuid!()) ||
    stamp.dev !== parent.stamp.dev ||
    stamp.nlink !== 1n ||
    stamp.size < 1n ||
    stamp.size > max ||
    (strict ? (stamp.mode & 0o777n) !== 0o600n : !!(stamp.mode & 0o022n))
  )
    throw Error("Unsafe installed archive file");
}

async function openRegular(parent: Snapshot, basename: string, max: bigint, strict: boolean) {
  const name = path.join(parent.name, basename);
  const fd = await open(name, fileFlags);
  try {
    const stamp = await fd.stat({ bigint: true });
    regular(stamp, parent, max, strict);
    await checkNamed({ name, stamp }, true);
    return { name, stamp, fd };
  } catch (error) {
    await fd.close();
    throw error;
  }
}

async function privateJson(parent: Snapshot, basename: string) {
  const { name, stamp, fd } = await openRegular(parent, basename, 4096n, true);
  try {
    const bytes = Buffer.alloc(Number(stamp.size) + 1);
    const { bytesRead } = await fd.read(bytes, 0, bytes.length, 0);
    if (bytesRead !== Number(stamp.size) || !stable(stamp, await fd.stat({ bigint: true }), true))
      throw Error("Installed archive record changed");
    await checkNamed({ name, stamp }, true);
    return {
      value: JSON.parse(bytes.subarray(0, bytesRead).toString("utf8")) as unknown,
      snapshot: { name, stamp },
    };
  } finally {
    await fd.close();
  }
}

async function hash(fd: FileHandle, stamp: BigIntStats, expected: Expected) {
  const sha256 = createHash("sha256"),
    sha512 = createHash("sha512");
  const bytes = Buffer.alloc(1024 * 1024);
  let count = 0;
  for (;;) {
    const { bytesRead } = await fd.read(bytes, 0, bytes.length, count);
    if (bytesRead === 0) break;
    count += bytesRead;
    if (BigInt(count) > stamp.size) throw Error("Installed archive grew while reading");
    sha256.update(bytes.subarray(0, bytesRead));
    sha512.update(bytes.subarray(0, bytesRead));
  }
  if (
    BigInt(count) !== stamp.size ||
    sha256.digest("hex") !== expected.sha256 ||
    (expected.sha512 && sha512.digest("hex") !== expected.sha512)
  )
    throw Error("Approved archive changed");
}

async function verifiedZip(slot: Snapshot, expected: Expected, artifact?: Artifact) {
  const file = await openRegular(slot, "candidate.zip", MAX_BYTES, Boolean(artifact));
  try {
    if (artifact && BigInt(artifact.bytes) !== file.stamp.size)
      throw Error("Version archive length changed");
    await hash(file.fd, file.stamp, expected);
    if (!stable(file.stamp, await file.fd.stat({ bigint: true }), true))
      throw Error("Approved archive identity changed while hashing");
    await checkNamed(file, true);
    return file;
  } finally {
    await file.fd.close();
  }
}

/** Revalidate the exact ZIP inode after its owned slot enters quarantine. */
export async function verifyVersionArchivePayload(
  slotName: string,
  artifact: Artifact,
  archiveIdentity: Identity,
) {
  const slot = await directory(slotName);
  const archive = await verifiedZip(slot, artifact, artifact);
  if (!isDeepStrictEqual(identity(archive.stamp), archiveIdentity))
    throw Error("Version ZIP identity changed");
}

async function optionalReference(root: Snapshot, expected: Expected) {
  const name = path.join(root.name, "version-references-v1");
  const pointerName = path.join(name, `${expected.token}.json`);
  try {
    await lstat(name);
  } catch (error) {
    if (missing(error)) return null;
    throw error;
  }
  const parent = await directory(name, root);
  try {
    await lstat(pointerName);
  } catch (error) {
    if (missing(error)) return null;
    throw error;
  }
  return { parent, ...(await privateJson(parent, path.basename(pointerName))) };
}

async function readVersioned(
  root: Snapshot,
  reference: NonNullable<Awaited<ReturnType<typeof optionalReference>>>,
  expected: Expected,
): Promise<Result> {
  const { value } = reference;
  if (
    !hasShape(value, ["schemaVersion", "kind", "artifact"]) ||
    value.schemaVersion !== 1 ||
    value.kind !== "installed-version-reference"
  )
    throw Error("Invalid explicit installed archive reference");
  const artifact = parseArtifact(value.artifact, expected);
  const versions = await directory(path.join(root.name, "versions"), root);
  const release = await directory(path.join(versions.name, artifact.version), root);
  const slot = await directory(
    path.join(release.name, `${artifact.build}--${artifact.token}`),
    root,
  );
  const owner = await privateJson(slot, "owner-v1.json");
  const owned = owner.value;
  const archiveRelativePath = path.posix.join(
    "versions",
    artifact.version,
    `${artifact.build}--${artifact.token}`,
    "candidate.zip",
  );
  if (
    !hasShape(owned, [
      "schemaVersion",
      "kind",
      "artifact",
      "archiveRelativePath",
      "deploymentIdentity",
      "slotIdentity",
      "archiveIdentity",
    ]) ||
    owned.schemaVersion !== 1 ||
    owned.kind !== "installed-version-archive" ||
    !equalArtifact(owned.artifact, artifact) ||
    owned.archiveRelativePath !== archiveRelativePath ||
    !isDeepStrictEqual(owned.deploymentIdentity, identity(root.stamp)) ||
    !isDeepStrictEqual(owned.slotIdentity, identity(slot.stamp))
  )
    throw Error("Version archive owner is not bound to exact private slot");
  const zip = await verifiedZip(slot, artifact, artifact);
  if (!isDeepStrictEqual(owned.archiveIdentity, identity(zip.stamp)))
    throw Error("Version archive owner no longer binds the ZIP inode");
  for (const observed of [root, reference.parent, versions, release, slot])
    await checkNamed(observed);
  for (const observed of [reference.snapshot, owner.snapshot, zip])
    await checkNamed(observed, true);
  return {
    directory: slot.name,
    archiveIdentity: identity(zip.stamp),
    storage: "versioned",
    artifact,
    async assertReferenceUnchanged() {
      // The candidate slot may already be quarantined, so preserve the original
      // reference identity without demanding a ZIP at its old pathname.
      for (const observed of [root, reference.parent]) await checkNamed(observed);
      await checkNamed(reference.snapshot, true);
    },
  };
}

/**
 * With explicit opt-in only, fall back to verified legacy storage on reference
 * absence, never if a reference, alias, or malformed reference directory exists.
 * This authenticates local bytes against upstream authority; no install/offer writes.
 */
export async function resolveInstalledVersionArchive({
  updaterRoot,
  deploymentIdentity,
  expected,
}: Approval): Promise<Result> {
  if (!path.isAbsolute(updaterRoot) || !validExpected(expected))
    throw Error("Invalid installed archive authority");
  const root = await directory(updaterRoot);
  if (deploymentIdentity && !isDeepStrictEqual(deploymentIdentity, identity(root.stamp)))
    throw Error("Installed archive root identity changed");
  const reference = await optionalReference(root, expected);
  if (reference) return readVersioned(root, reference, expected);
  const parent = await directory(path.join(root.name, "candidates"), root);
  const slot = await directory(path.join(parent.name, expected.token), root);
  const zip = await verifiedZip(slot, expected);
  for (const observed of [root, parent, slot]) await checkNamed(observed);
  await checkNamed(zip, true);
  if (await optionalReference(root, expected))
    throw Error("Installed archive reference changed during legacy read");
  return { directory: slot.name, archiveIdentity: identity(zip.stamp), storage: "legacy" };
}
