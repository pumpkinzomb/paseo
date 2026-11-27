// Read-only inventory. A result is not permission to remove payloads.
import { createHash } from "node:crypto";
import { constants } from "node:fs";
import { lstat, mkdir, open, readdir, realpath, rename, rmdir, unlink } from "node:fs/promises";
import path from "node:path";
import { isDeepStrictEqual as equal } from "node:util";
import { resolveInstalledVersionArchive } from "./installed-version-archive-reader.js";

type ArchiveExpected = Parameters<typeof resolveInstalledVersionArchive>[0]["expected"];
export type HistoricalLegacyUse = (directory: string) => Promise<"idle" | "active" | "unknown">;

interface PhysicalIdentity {
  dev: string;
  ino: string;
}
export interface HistoricalLegacyInspection {
  artifact: ArchiveExpected;
  bytes: number;
  observedRoot: PhysicalIdentity;
  observedParent: PhysicalIdentity;
  observedSlot: PhysicalIdentity;
  observedZip: PhysicalIdentity;
  relativePath: string;
}

const id = ({ dev, ino }: { dev: bigint; ino: bigint }) => ({ dev: String(dev), ino: String(ino) });

async function privateDirectory(name: string, device?: string) {
  const s = await lstat(name, { bigint: true });
  if (
    !s.isDirectory() ||
    s.uid !== BigInt(process.getuid!()) ||
    (s.mode & 0o777n) !== 0o700n ||
    (device !== undefined && String(s.dev) !== device) ||
    (await realpath(name)) !== name
  )
    throw Error("Untrusted historical legacy directory");
  return id(s);
}

async function missing(name: string) {
  try {
    await lstat(name);
    return false;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return true;
    throw error;
  }
}

export async function inspectHistoricalLegacyZipOnly(
  root: string,
  expected: ArchiveExpected,
  observeUse: HistoricalLegacyUse,
): Promise<HistoricalLegacyInspection | null> {
  if (!/^[a-f0-9]{32}$/.test(expected.token)) throw Error("Exact historical legacy token required");
  const rootIdentity = await privateDirectory(root);
  const parent = path.join(root, "candidates");
  const slot = path.join(parent, expected.token);
  const spool = path.join(root, "retention-scratch-v1");
  const enrollment = path.join(spool, expected.token);

  async function simpleSlot() {
    if (!(await missing(spool))) await privateDirectory(spool, rootIdentity.dev);
    // No historical-witness reconstruction or adoption; even an empty owner
    // directory is out of scope. The independent extract cleanup owns it.
    if (!(await missing(enrollment))) return null;
    const parentIdentity = await privateDirectory(parent, rootIdentity.dev);
    if (await missing(slot)) return null;
    const slotIdentity = await privateDirectory(slot, rootIdentity.dev);
    if (!equal(await readdir(slot), ["candidate.zip"])) return null;
    return { parentIdentity, slotIdentity };
  }
  const before = await simpleSlot();
  if (!before) return null;
  const zip = path.join(slot, "candidate.zip");
  const beforeZip = await lstat(zip, { bigint: true });
  const archive = await resolveInstalledVersionArchive({
    updaterRoot: root,
    deploymentIdentity: rootIdentity,
    expected,
  });
  if (archive.storage !== "legacy" || archive.directory !== slot) return null;
  if ((await observeUse(slot)) !== "idle") return null;
  const after = await lstat(zip, { bigint: true });
  if (
    !equal(await simpleSlot(), before) ||
    !equal(await privateDirectory(root, rootIdentity.dev), rootIdentity) ||
    !equal(id(beforeZip), archive.archiveIdentity) ||
    !equal(id(after), archive.archiveIdentity) ||
    after.size !== beforeZip.size ||
    after.mtimeNs !== beforeZip.mtimeNs ||
    after.ctimeNs !== beforeZip.ctimeNs ||
    after.uid !== beforeZip.uid ||
    !(await missing(path.join(root, "version-references-v1", expected.token + ".json"))) ||
    !after.isFile() ||
    after.nlink !== 1n ||
    (after.mode & 0o022n) !== 0n
  )
    throw Error("Historical legacy ZIP changed during read-only inventory");
  return {
    artifact: expected,
    bytes: Number(after.size),
    observedRoot: rootIdentity,
    observedParent: before.parentIdentity,
    observedSlot: before.slotIdentity,
    observedZip: archive.archiveIdentity,
    relativePath: path.join("candidates", expected.token, "candidate.zip"),
  };
}

type HistoricalPlan = NonNullable<Awaited<ReturnType<typeof inspectHistoricalLegacyZipOnly>>>;
type Gate = () => Promise<void>;

async function syncPrivate(name: string, expected: { dev: string; ino: string }) {
  const fd = await open(name, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_DIRECTORY);
  try {
    if (!equal(id(await fd.stat({ bigint: true })), expected))
      throw Error("Historical retirement directory changed while syncing");
    await fd.sync();
  } finally {
    await fd.close();
  }
}

async function record(name: string, value: unknown) {
  const fd = await open(name, "wx", 0o600);
  try {
    await fd.writeFile(JSON.stringify(value));
    await fd.sync();
  } finally {
    await fd.close();
  }
}

async function quarantineZip(folder: string, plan: HistoricalPlan) {
  const zip = path.join(folder, "candidate.zip");
  const fd = await open(zip, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try {
    const start = await fd.stat({ bigint: true });
    if (
      !start.isFile() ||
      !equal(id(start), plan.observedZip) ||
      start.uid !== BigInt(process.getuid!()) ||
      start.nlink !== 1n ||
      start.mode & 0o022n ||
      start.size !== BigInt(plan.bytes)
    )
      throw Error("Quarantined legacy ZIP no longer belongs to planned storage");
    const hash = createHash("sha256");
    for await (const data of fd.createReadStream({ autoClose: false })) hash.update(data);
    const after = await lstat(zip, { bigint: true });
    if (
      !equal(id(after), plan.observedZip) ||
      start.mtimeNs !== after.mtimeNs ||
      start.ctimeNs !== after.ctimeNs ||
      start.size !== after.size ||
      hash.digest("hex") !== plan.artifact.sha256
    )
      throw Error("Quarantined legacy ZIP changed while verifying");
    return { zip, stamp: after };
  } finally {
    await fd.close();
  }
}

/** No caller-supplied filesystem destination. Requires existing official native
 * and archive leases for both permit refreshes; any ambiguity retains quarantine. */
export async function retireHistoricalLegacyZipOnly(
  root: string,
  expected: ArchiveExpected,
  permit: Gate,
  observeUse: HistoricalLegacyUse,
): Promise<boolean> {
  await permit();
  const plan = await inspectHistoricalLegacyZipOnly(root, expected, observeUse);
  if (!plan) return false;
  const catalog = path.join(root, "historical-legacy-retirement-v1");
  try {
    await mkdir(catalog, { mode: 0o700 });
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
  }
  const device = plan.observedRoot.dev;
  const catalogIdentity = await privateDirectory(catalog, device);
  const txn = path.join(catalog, expected.token);
  await mkdir(txn, { mode: 0o700 }); // no adoption or overwrite after interruption
  const transaction = await privateDirectory(txn, device);
  const intentFile = path.join(txn, "intent.json");
  const quarantine = path.join(txn, "held");
  const source = path.dirname(path.join(root, plan.relativePath));
  const parent = path.dirname(source);
  await record(intentFile, { schemaVersion: 1, kind: "historical-legacy-zip", plan });
  await syncPrivate(txn, transaction);
  await syncPrivate(catalog, catalogIdentity);
  await syncPrivate(root, plan.observedRoot);
  // Recompute the full approved SHA256 and process observation before claiming.
  await permit();
  const confirmed = await inspectHistoricalLegacyZipOnly(root, expected, observeUse);
  if (!equal(confirmed, plan)) return false;
  if (!equal(await privateDirectory(txn, device), transaction) || !(await missing(quarantine)))
    throw Error("Historical retirement claim was replaced");
  await rename(source, quarantine);
  await syncPrivate(parent, plan.observedParent);
  await syncPrivate(txn, transaction);
  const beforeUnlink = await verifiedQuarantine(plan);
  if (!beforeUnlink) return false;
  const after = await lstat(beforeUnlink.zip, { bigint: true });
  if (
    !equal(id(after), plan.observedZip) ||
    !after.isFile() ||
    after.nlink !== 1n ||
    after.size !== beforeUnlink.stamp.size ||
    after.mtimeNs !== beforeUnlink.stamp.mtimeNs ||
    after.ctimeNs !== beforeUnlink.stamp.ctimeNs ||
    after.mode !== beforeUnlink.stamp.mode ||
    after.uid !== beforeUnlink.stamp.uid ||
    (await realpath(beforeUnlink.zip)) !== beforeUnlink.zip
  )
    throw Error("Historical retirement exact ZIP changed at removal");
  await unlink(beforeUnlink.zip);
  await syncPrivate(quarantine, plan.observedSlot);
  await rmdir(quarantine); // no recursive deletion
  await record(path.join(txn, "retired.json"), {
    schemaVersion: 1,
    kind: "retired-historical-legacy-zip",
    token: expected.token,
    sha256: expected.sha256,
    bytes: plan.bytes,
  });
  await syncPrivate(txn, transaction);
  return true;

  async function verifiedQuarantine(confirmedPlan: HistoricalPlan) {
    await permit();
    const spool = path.join(root, "retention-scratch-v1", expected.token);
    const ref = path.join(root, "version-references-v1", expected.token + ".json");
    if (
      !equal(await privateDirectory(root, device), confirmedPlan.observedRoot) ||
      !equal(await privateDirectory(parent, device), confirmedPlan.observedParent) ||
      !equal(await privateDirectory(catalog, device), catalogIdentity) ||
      !equal(await privateDirectory(txn, device), transaction) ||
      !equal(await privateDirectory(quarantine, device), confirmedPlan.observedSlot) ||
      !equal(await readdir(quarantine), ["candidate.zip"]) ||
      !(await missing(source)) ||
      !(await missing(spool)) ||
      !(await missing(ref))
    )
      throw Error("Quarantined legacy ZIP scope changed");
    const zip = await quarantineZip(quarantine, confirmedPlan);
    if ((await observeUse(quarantine)) !== "idle") return null;
    await permit();
    if (
      !equal(await privateDirectory(quarantine, device), confirmedPlan.observedSlot) ||
      !equal(await readdir(quarantine), ["candidate.zip"])
    )
      throw Error("Quarantined legacy ZIP scope changed after process observation");
    return zip;
  }
}
