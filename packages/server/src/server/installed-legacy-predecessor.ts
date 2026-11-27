// One deliberately enrolled direct predecessor; never adopt historical paths by discovery.
import { createHash } from "node:crypto";
import { constants, type BigIntStats } from "node:fs";
import * as fs from "node:fs/promises";
import path from "node:path";
import { isDeepStrictEqual as equal } from "node:util";

interface Id {
  dev: string;
  ino: string;
}
interface Artifact {
  token: string;
  nextVersion: string;
  nextRevision: string;
  candidateDigest: string;
}
interface Options {
  root: string;
  deploymentIdentity: Id;
  successorToken: string;
  predecessor: Artifact;
}
interface Witness {
  schemaVersion: 1;
  kind: "installed-legacy-direct-predecessor";
  predecessor: Artifact;
  successorToken: string;
  deploymentIdentity: Id;
  slotIdentity: Id;
  zipIdentity: Id;
  receiptSha256: string;
  approvalSha256: string;
  sha512: string;
  bytes: number;
}
const ident = (stamp: BigIntStats): Id => ({ dev: String(stamp.dev), ino: String(stamp.ino) });
const token = /^[a-f0-9]{32}$/;
const sha256 = /^[a-f0-9]{64}$/;
const sha512 = /^[a-f0-9]{128}$/;
const revision = /^[a-f0-9]{40}$/;
const noFollow = constants.O_NOFOLLOW | constants.O_RDONLY | constants.O_NONBLOCK;
const digestOf = (value: Buffer) => createHash("sha256").update(value).digest("hex");
const absent = async (file: string) => {
  try {
    await fs.lstat(file);
    return false;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return true;
    throw error;
  }
};
const matches = (re: RegExp, value: unknown): value is string =>
  typeof value === "string" && value.trim() === value && re.test(value);
async function dir(name: string, dev: string, expected?: Id) {
  const s = await fs.lstat(name, { bigint: true });
  if (
    !s.isDirectory() ||
    s.uid !== BigInt(process.getuid!()) ||
    (s.mode & 0o777n) !== 0o700n ||
    ident(s).dev !== dev ||
    (expected && !equal(ident(s), expected)) ||
    (await fs.realpath(name)) !== name
  )
    throw Error("Legacy transition directory changed");
  return ident(s);
}
async function syncDir(name: string, expected: Id) {
  const file = await fs.open(name, noFollow | constants.O_DIRECTORY);
  try {
    if (!equal(ident(await file.stat({ bigint: true })), expected))
      throw Error("Legacy transition directory sync identity changed");
    await file.sync();
  } finally {
    await file.close();
  }
}
function same(a: BigIntStats, b: BigIntStats) {
  return (
    equal(ident(a), ident(b)) &&
    a.ctimeNs === b.ctimeNs &&
    a.mtimeNs === b.mtimeNs &&
    a.size === b.size &&
    a.mode === b.mode &&
    a.uid === b.uid &&
    a.nlink === b.nlink
  );
}
async function read<T>(
  file: string,
  dev: string,
  strict: boolean,
  limit: bigint,
  readBytes: (fd: fs.FileHandle, s: BigIntStats) => Promise<T>,
) {
  const fd = await fs.open(file, noFollow);
  try {
    const s = await fd.stat({ bigint: true });
    if (
      !s.isFile() ||
      s.uid !== BigInt(process.getuid!()) ||
      s.nlink !== 1n ||
      (strict ? (s.mode & 0o777n) !== 0o600n : !!(s.mode & 0o022n)) ||
      s.size <= 0 ||
      s.size > limit ||
      ident(s).dev !== dev ||
      (await fs.realpath(file)) !== file
    )
      throw Error("Legacy transition file is unsafe");
    const value = await readBytes(fd, s);
    if (
      !same(s, await fd.stat({ bigint: true })) ||
      !same(s, await fs.lstat(file, { bigint: true }))
    )
      throw Error("Legacy transition file changed");
    return { value, identity: ident(s), stamp: s };
  } finally {
    await fd.close();
  }
}
const record = (name: string, dev: string) =>
  read(name, dev, true, 16384n, async (fd, s) => {
    const buffer = Buffer.alloc(Number(s.size) + 1);
    const { bytesRead } = await fd.read(buffer, 0, buffer.length, 0);
    if (bytesRead !== Number(s.size)) throw Error("Legacy transition control length changed");
    const bytes = buffer.subarray(0, bytesRead);
    return { data: JSON.parse(bytes.toString("utf8")), sha: digestOf(bytes) };
  });
async function proveZip(file: string, dev: string, first: string, second: string) {
  if (!matches(sha256, first) || !matches(sha512, second)) throw Error("Invalid legacy ZIP digest");
  return read(file, dev, false, 512n * 1024n * 1024n, async (fd, s) => {
    const a = createHash("sha256"),
      b = createHash("sha512");
    const data = Buffer.alloc(1024 * 1024);
    let count = 0;
    while (count <= Number(s.size)) {
      const next = await fd.read(data, 0, data.length, count);
      if (!next.bytesRead) break;
      count += next.bytesRead;
      const bytes = data.subarray(0, next.bytesRead);
      a.update(bytes);
      b.update(bytes);
    }
    if (count !== Number(s.size) || a.digest("hex") !== first || b.digest("hex") !== second)
      throw Error("Legacy predecessor ZIP changed");
    return count;
  });
}
function locations(o: Options) {
  const { root, successorToken, predecessor: old } = o;
  if (
    !path.isAbsolute(root) ||
    !equal(Object.keys(old).sort(), ["candidateDigest", "nextRevision", "nextVersion", "token"]) ||
    typeof old.nextVersion !== "string" ||
    old.nextVersion.length > 80 ||
    !matches(token, successorToken) ||
    !matches(token, old.token) ||
    old.token === successorToken ||
    !matches(revision, old.nextRevision) ||
    !matches(sha256, old.candidateDigest)
  )
    throw Error("Invalid exact legacy predecessor scope");
  const parent = path.join(root, "candidates"),
    slot = path.join(parent, old.token);
  const catalog = path.join(root, "legacy-retirement-v1");
  const archive = path.join(root, "completed-daemon-updates-v1");
  return {
    parent,
    slot,
    catalog,
    archive,
    historical: path.join(archive, old.token),
    metadata: path.join(catalog, successorToken + ".json"),
    zip: path.join(slot, "candidate.zip"),
    refs: path.join(root, "version-references-v1"),
  };
}
async function proveScope(o: Options, loc: ReturnType<typeof locations>, slotIdentity?: Id) {
  const { root, deploymentIdentity: scope, predecessor } = o;
  await dir(root, scope.dev, scope);
  await dir(loc.parent, scope.dev);
  await dir(loc.archive, scope.dev);
  await dir(loc.historical, scope.dev);
  if (!(await absent(loc.refs))) {
    await dir(loc.refs, scope.dev);
    if (!(await absent(path.join(loc.refs, predecessor.token + ".json"))))
      throw Error("Legacy predecessor already has a version reference");
  }
  return dir(loc.slot, scope.dev, slotIdentity);
}
async function historicalReceipt(o: Options, loc: ReturnType<typeof locations>) {
  const { data, sha } = (
    await record(path.join(loc.historical, "receipt.json"), o.deploymentIdentity.dev)
  ).value;
  const old = o.predecessor;
  if (
    data?.token !== old.token ||
    data.revision !== old.nextRevision ||
    data.instance?.version !== old.nextVersion
  )
    throw Error("Legacy predecessor is not the exact finalized receipt");
  return { data, sha };
}
function sameWitness(got: unknown, wanted: Witness) {
  if (!equal(got, wanted)) throw Error("Legacy predecessor witness changed");
}

/** Read-only, exact current-legacy witness. It never creates a slot or conveys authority. */
export async function inspectLegacyDirectPredecessor(
  o: Options,
  expectedApprovalSha: string,
  assertCurrent: () => Promise<void>,
) {
  const loc = locations(o),
    dev = o.deploymentIdentity.dev;
  const slotIdentity = await proveScope(o, loc);
  await assertCurrent();
  const receipt = await historicalReceipt(o, loc);
  const applied = (await record(path.join(o.root, "applied-handoff-v1.json"), dev)).value;
  const approval = (await record(path.join(o.root, "approved-update.json"), dev)).value;
  const a = approval.data,
    old = o.predecessor;
  if (
    approval.sha !== expectedApprovalSha ||
    !equal(receipt.data, applied.data) ||
    a?.schemaVersion !== 1 ||
    a.approved !== true ||
    a.capability?.token !== old.token ||
    a.capability.nextRevision !== old.nextRevision ||
    a.capability.nextVersion !== old.nextVersion ||
    a.candidateDigest !== old.candidateDigest ||
    !matches(sha512, a.zipSha512)
  )
    throw Error("Legacy predecessor is not the exact current installed approval");
  const zip = await proveZip(loc.zip, dev, old.candidateDigest, a.zipSha512);
  const proof: Witness = {
    schemaVersion: 1,
    kind: "installed-legacy-direct-predecessor",
    predecessor: old,
    successorToken: o.successorToken,
    deploymentIdentity: o.deploymentIdentity,
    slotIdentity,
    zipIdentity: zip.identity,
    receiptSha256: receipt.sha,
    approvalSha256: approval.sha,
    sha512: a.zipSha512,
    bytes: zip.value,
  };
  await assertCurrent();
  await proveScope(o, loc, slotIdentity);
  return proof;
}

/** Call only under the official provision and archive publish leases, while old
 * signed installed authority is still current. This never changes the old ZIP. */
export async function enrollLegacyDirectPredecessor(
  o: Options,
  expectedApprovalSha: string,
  assertCurrent: () => Promise<void>,
) {
  const proof = await inspectLegacyDirectPredecessor(o, expectedApprovalSha, assertCurrent);
  return persistLegacyWitness(o, proof, assertCurrent);
}

/** The fixed host separately proves the published offer and journal while the
 * shared leases are held. Carry only its already enrolled legacy witness. */
export async function inspectInheritedLegacyPredecessor(
  o: Options,
  prior: Witness,
  assertPending: () => Promise<void>,
) {
  const loc = locations(o),
    dev = o.deploymentIdentity.dev;
  if (
    prior.schemaVersion !== 1 ||
    prior.kind !== "installed-legacy-direct-predecessor" ||
    !equal(prior.predecessor, o.predecessor) ||
    !equal(prior.deploymentIdentity, o.deploymentIdentity) ||
    !matches(token, prior.successorToken) ||
    prior.successorToken === o.successorToken ||
    !matches(sha256, prior.approvalSha256)
  )
    throw Error("Invalid previously enrolled legacy witness");
  await assertPending();
  const catalog = await dir(loc.catalog, dev);
  const priorFile = path.join(loc.catalog, prior.successorToken + ".json");
  sameWitness((await record(priorFile, dev)).value.data, prior);
  await proveScope(o, loc, prior.slotIdentity);
  const receipt = await historicalReceipt(o, loc);
  const applied = (await record(path.join(o.root, "applied-handoff-v1.json"), dev)).value;
  if (receipt.sha !== prior.receiptSha256 || !equal(receipt.data, applied.data))
    throw Error("Previously witnessed legacy predecessor is no longer finalized");
  const zip = await proveZip(loc.zip, dev, o.predecessor.candidateDigest, prior.sha512);
  if (!equal(zip.identity, prior.zipIdentity) || zip.value !== prior.bytes)
    throw Error("Previously witnessed legacy ZIP identity changed");
  await assertPending();
  await dir(loc.catalog, dev, catalog);
  sameWitness((await record(priorFile, dev)).value.data, prior);
  await proveScope(o, loc, prior.slotIdentity);
  return { ...prior, successorToken: o.successorToken };
}

export async function enrollInheritedLegacyPredecessor(
  o: Options,
  prior: Witness,
  assertPending: () => Promise<void>,
) {
  const proof = await inspectInheritedLegacyPredecessor(o, prior, assertPending);
  return persistLegacyWitness(o, proof, assertPending);
}

async function persistLegacyWitness(
  o: Options,
  proof: Witness,
  assertCurrent: () => Promise<void>,
) {
  const loc = locations(o),
    dev = o.deploymentIdentity.dev;
  try {
    await fs.mkdir(loc.catalog, { mode: 0o700 });
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code !== "EEXIST") throw err;
  }
  const catalog = await dir(loc.catalog, dev);
  if (!(await absent(loc.metadata))) {
    sameWitness((await record(loc.metadata, dev)).value.data, proof);
    return proof;
  }
  const pending = loc.metadata + ".pending";
  const file = await fs.open(pending, "wx", 0o600);
  try {
    await file.writeFile(JSON.stringify(proof));
    await file.sync();
  } finally {
    await file.close();
  }
  await assertCurrent();
  await dir(loc.catalog, dev, catalog);
  await fs.link(pending, loc.metadata);
  await fs.unlink(pending);
  await syncDir(loc.catalog, catalog);
  await syncDir(o.root, o.deploymentIdentity);
  return proof;
}

async function assertSuccessorControls(o: Options) {
  const dev = o.deploymentIdentity.dev;
  const applied = (await record(path.join(o.root, "applied-handoff-v1.json"), dev)).value.data;
  const approved = (await record(path.join(o.root, "approved-update.json"), dev)).value.data;
  if (
    applied?.token !== o.successorToken ||
    approved?.approved !== true ||
    approved.capability?.token !== o.successorToken ||
    approved.capability.nextRevision !== applied.revision ||
    approved.capability.nextVersion !== applied.instance?.version ||
    approved.capability.oldRevision !== o.predecessor.nextRevision
  )
    throw Error("Exact legacy successor is not applied");
}

/** A present (even invalid) enrollment must not fall through to bare legacy cleanup. */
export async function hasEnrolledLegacyPredecessor(o: Options) {
  const loc = locations(o);
  if (await absent(loc.catalog)) return false;
  await dir(loc.catalog, o.deploymentIdentity.dev);
  return !(await absent(loc.metadata));
}

async function assertArchivedSuccessorControls(o: Options) {
  const loc = locations(o);
  const dev = o.deploymentIdentity.dev;
  const successor = path.join(loc.archive, o.successorToken);
  await dir(successor, dev);
  const old = await historicalReceipt(o, loc);
  const readControl = async (name: string) =>
    (await record(path.join(successor, name), dev)).value.data;
  const [applied, hold, completion] = await Promise.all([
    readControl("receipt.json"),
    readControl("hold.json"),
    readControl("finalization-v1.json"),
  ]);
  const pointer = completion?.priorPointer?.bytes;
  if (
    applied?.token !== o.successorToken ||
    hold?.token !== o.successorToken ||
    hold.nextRevision !== applied.revision ||
    hold.nextVersion !== applied.instance?.version ||
    hold.oldRevision !== o.predecessor.nextRevision ||
    !equal(completion?.receipt, applied) ||
    typeof pointer !== "string" ||
    digestOf(Buffer.from(pointer)) !== old.sha
  )
    throw Error("Archived successor is not the direct finalized legacy edge");
}

export function retireLegacyDirectPredecessor(
  o: Options,
  permit: () => Promise<void>,
  active: (slot: string) => Promise<boolean>,
) {
  return retireEnrolledLegacyPredecessor(o, permit, active, assertSuccessorControls);
}

/** Caller must refresh the current signed authority, exact archived edge,
 * completed owned extraction, and native and archive leases at every permit. */
export function retireArchivedLegacyPredecessor(
  o: Options,
  permit: () => Promise<void>,
  active: (slot: string) => Promise<boolean>,
) {
  return retireEnrolledLegacyPredecessor(o, permit, active, assertArchivedSuccessorControls);
}

async function assertWitnessScope(
  o: Options,
  loc: ReturnType<typeof locations>,
  w: Witness,
  observedSlot: Id,
) {
  if (
    w?.schemaVersion !== 1 ||
    w.kind !== "installed-legacy-direct-predecessor" ||
    !equal(w.predecessor, o.predecessor) ||
    !equal(w.deploymentIdentity, o.deploymentIdentity) ||
    !equal(w.slotIdentity, observedSlot) ||
    w.successorToken !== o.successorToken ||
    !matches(sha256, w.approvalSha256) ||
    (await historicalReceipt(o, loc)).sha !== w.receiptSha256
  )
    throw Error("Legacy predecessor witness does not bind this exact transition");
}

async function retireEnrolledLegacyPredecessor(
  o: Options,
  permit: () => Promise<void>,
  active: (slot: string) => Promise<boolean>,
  assertSuccessor: (options: Options) => Promise<void>,
) {
  const loc = locations(o),
    dev = o.deploymentIdentity.dev;
  if (await absent(loc.catalog)) return false;
  const cat = await dir(loc.catalog, dev);
  if (await absent(loc.metadata)) return false;
  const sealed = (await record(loc.metadata, dev)).value;
  const w = sealed.data as Witness;
  const s = await proveScope(o, loc, w?.slotIdentity);
  await assertWitnessScope(o, loc, w, s);
  const done = loc.metadata + ".retired";
  const completed = { schemaVersion: 1, witnessSha256: sealed.sha };
  if (!(await absent(done))) {
    if (!equal((await record(done, dev)).value.data, completed))
      throw Error("Legacy retirement completion witness changed");
    return false;
  }
  async function assertWitnessUnchanged() {
    if ((await record(loc.metadata, dev)).value.sha !== sealed.sha)
      throw Error("Legacy predecessor witness changed");
  }
  const refreshPermit = async () => {
    await permit();
    await assertSuccessor(o);
  };
  const check = async (file: string) => {
    await refreshPermit();
    await proveScope(o, loc, s);
    await dir(loc.catalog, dev, cat);
    await assertWitnessUnchanged();
    const zip = await proveZip(file, dev, o.predecessor.candidateDigest, w.sha512);
    if (!equal(zip.identity, w.zipIdentity) || zip.value !== w.bytes)
      throw Error("Legacy predecessor ZIP identity changed");
    return zip.stamp;
  };
  await check(loc.zip);
  if (await active(loc.slot)) return false;
  const quarantine = path.join(loc.slot, ".legacy-retirement-" + o.successorToken);
  await fs.mkdir(quarantine, { mode: 0o700 });
  const q = await dir(quarantine, dev);
  await syncDir(loc.slot, s);
  const target = path.join(quarantine, "candidate.zip");
  const sourceStamp = await check(loc.zip);
  if (await active(loc.slot)) return false;
  await refreshPermit();
  await assertWitnessUnchanged();
  if (!(await absent(target))) throw Error("Legacy retirement quarantine is not empty");
  if (!same(sourceStamp, await fs.lstat(loc.zip, { bigint: true })))
    throw Error("Legacy ZIP changed before quarantine");
  await fs.rename(loc.zip, target);
  await syncDir(quarantine, q);
  await syncDir(loc.slot, s);
  const quarantineStamp = await check(target);
  if (await active(loc.slot)) return false;
  await refreshPermit();
  await dir(quarantine, dev, q);
  await assertWitnessUnchanged();
  if (!same(quarantineStamp, await fs.lstat(target, { bigint: true })))
    throw Error("Quarantined legacy ZIP changed");
  await fs.unlink(target);
  await syncDir(quarantine, q);
  const recordHandle = await fs.open(done, "wx", 0o600);
  try {
    await recordHandle.writeFile(JSON.stringify(completed));
    await recordHandle.sync();
  } finally {
    await recordHandle.close();
  }
  await syncDir(loc.catalog, cat);
  return true;
}
