// Producer-side ownership, not updater authority. Never adopts an existing extraction.
import fs from "node:fs/promises";
import path from "node:path";
import { createHash } from "node:crypto";

export const verificationSpool = "retention-scratch-v1";
const tokenPattern = /^[a-f0-9]{32}$/;
const digestPattern = /^[a-f0-9]{64}$/;
const revisionPattern = /^[a-f0-9]{40}$/;
const versionPattern = /^\d+\.\d+\.\d+(?:-[a-zA-Z0-9.-]+)?$/;
const identity = (stat) => ({ dev: String(stat.dev), ino: String(stat.ino) });

function eligibleArtifact(value) {
  return Boolean(
    value &&
    tokenPattern.test(value.token) &&
    digestPattern.test(value.candidateDigest) &&
    revisionPattern.test(value.nextRevision) &&
    versionPattern.test(value.nextVersion),
  );
}

function sameArtifact(left, right) {
  return (
    eligibleArtifact(left) &&
    eligibleArtifact(right) &&
    ["token", "candidateDigest", "nextRevision", "nextVersion"].every(
      (key) => left[key] === right[key],
    )
  );
}

// Eligibility must first be read from the verified installed finalizer, not
// renderer/task data. This only matches an exact described retired extraction.
export function matchesRetiredVerificationExtract(proof, eligibility) {
  return Boolean(
    proof?.schemaVersion === 1 &&
    proof.kind === "verification-extract" &&
    proof.archiveParityVerified === true &&
    eligibility?.schemaVersion === 1 &&
    eligibleArtifact(eligibility.current) &&
    sameArtifact(proof, eligibility.retired) &&
    proof.token !== eligibility.current.token &&
    proof.candidateDigest !== eligibility.current.candidateDigest &&
    proof.nextRevision !== eligibility.current.nextRevision,
  );
}

async function privateDirectory(directory) {
  const stat = await fs.lstat(directory, { bigint: true });
  if (
    !stat.isDirectory() ||
    stat.uid !== BigInt(process.getuid()) ||
    (stat.mode & 0o777n) !== 0o700n ||
    (await fs.realpath(directory)) !== directory
  )
    throw Error("Invalid private verification spool directory");
  return stat;
}

const inside = (root, file) => {
  const relative = path.relative(root, file);
  return Boolean(
    relative &&
    relative !== ".." &&
    !relative.startsWith(`..${path.sep}`) &&
    !path.isAbsolute(relative),
  );
};

export async function snapshotOwnedVerificationBundle(bundle) {
  const root = await fs.lstat(bundle, { bigint: true });
  if (
    !root.isDirectory() ||
    root.uid !== BigInt(process.getuid()) ||
    (await fs.realpath(bundle)) !== bundle
  )
    throw Error("Invalid physical verification bundle");
  const tree = createHash("sha256");
  async function walk(file, relative) {
    const stat = await fs.lstat(file, { bigint: true });
    const link = stat.isSymbolicLink() ? await fs.readlink(file) : null;
    if (
      root.dev !== stat.dev ||
      stat.uid !== root.uid ||
      (!stat.isDirectory() && link === null && (!stat.isFile() || stat.nlink !== 1n))
    )
      throw Error("Linked, shared or unsupported verification payload");
    if (link !== null && (path.isAbsolute(link) || !inside(bundle, await fs.realpath(file))))
      throw Error("Verification bundle link escapes its own tree");
    tree.update(
      JSON.stringify([
        relative,
        link,
        String(stat.dev),
        String(stat.ino),
        String(stat.mode),
        String(stat.nlink),
        String(stat.size),
        relative === "." ? "" : String(stat.ctimeNs),
        String(stat.mtimeNs),
      ]),
    );
    if (!stat.isDirectory()) return;
    for (const name of (await fs.readdir(file)).sort())
      await walk(path.join(file, name), path.join(relative, name));
  }
  await walk(bundle, ".");
  return { bundleIdentity: identity(root), treeDigest: tree.digest("hex") };
}

// Only trusted producer code can call this around an existing full extraction
// verifier (signature, archive parity, receipt, and closed isolated smoke).
// Its callback must not publish, return borrowed scratch, or leave a process
// using this directory. This function never consumes finalizer receipts or prunes.
export async function withOwnedVerificationExtraction(
  { updaterRoot, artifact },
  materializeAndVerify,
) {
  if (!eligibleArtifact(artifact) || path.basename(updaterRoot) !== ".paseo-installed")
    throw Error("Invalid exact verification artifact or updater root");
  const { token, candidateDigest, nextRevision, nextVersion } = artifact;
  const expected = { token, candidateDigest, nextRevision, nextVersion };
  const parentStat = await privateDirectory(updaterRoot);
  const spool = path.join(updaterRoot, verificationSpool);
  await fs.mkdir(spool, { mode: 0o700 }).catch((error) => {
    if (error.code !== "EEXIST") throw error;
  });
  const spoolStat = await privateDirectory(spool);
  if (spoolStat.dev !== parentStat.dev)
    throw Error("Verification spool must stay on the updater filesystem");
  const entry = path.join(spool, token);
  // No maintenance-only adoption; if an attempt exists, leave it alone.
  await fs.mkdir(entry, { mode: 0o700 });
  const entryIdentity = identity(await privateDirectory(entry));
  const extracted = path.join(entry, "extracted");
  await fs.mkdir(extracted, { mode: 0o700 });
  const extractedIdentity = identity(await privateDirectory(extracted));
  const observed = await materializeAndVerify({ extracted, expected: Object.freeze(expected) });
  if (!sameArtifact(expected, observed) || observed.archiveParityVerified !== true)
    throw Error("Verification result did not match the owned artifact identity");
  const ownership = await snapshotOwnedVerificationBundle(path.join(extracted, "Neko Agent.app"));
  for (const [dir, pinned] of [
    [updaterRoot, identity(parentStat)],
    [spool, identity(spoolStat)],
    [entry, entryIdentity],
    [extracted, extractedIdentity],
  ]) {
    const actual = identity(await privateDirectory(dir));
    if (
      actual.dev !== String(parentStat.dev) ||
      actual.dev !== pinned.dev ||
      actual.ino !== pinned.ino
    )
      throw Error("Verification extraction directory changed");
  }
  const proof = {
    schemaVersion: 1,
    kind: "verification-extract",
    archiveParityVerified: true,
    ...expected,
    entryIdentity,
    extractedIdentity,
    ...ownership,
  };
  const record = await fs.open(path.join(entry, "owned-extract.json"), "wx", 0o600);
  try {
    await record.writeFile(JSON.stringify(proof));
    await record.sync();
  } finally {
    await record.close();
  }
  return proof;
}
