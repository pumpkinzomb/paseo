import { assertRegisteredReleaseSpool, readInstalledProjectViaPinnedCli } from "./registered-release-spool.mjs";
// Fixed host operator adapter. No CLI, arm writer, bootstrap bypass, or Apply.
import { constants } from "node:fs";
import fs from "node:fs/promises";
import { createHash, randomUUID } from "node:crypto";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { isDeepStrictEqual as equal } from "node:util";
import { createRequire } from "node:module";
import { fileURLToPath, pathToFileURL } from "node:url";
import os from "node:os";
import path from "node:path";
import {
  inspectVersionedOfferPublication,
  publishReviewedVersionedOffer,
} from "./installed-version-offer-writer.mjs";
import { verifyLocalBundle, verifyPhysicalBundleParity } from "./local-release-verification.mjs";
import { managedReviewInputs } from "./prepare-managed-local-release.mjs";
import { attemptInUse } from "./local-signing-attempts.mjs";
import {
  retirePublishedReleaseScratch,
  sealPublishedReleaseScratchRetirement,
} from "./published-release-scratch.mjs";
import {
  assertInstalledVersionArchiveLease,
  withInstalledVersionArchiveLease,
} from "../packages/server/src/server/installed-version-archive-lease.ts";
import {
  verificationSpool,
  snapshotOwnedVerificationBundle,
} from "./owned-verification-extract.mjs";
import {
  enrollInheritedLegacyPredecessor,
  inspectInheritedLegacyPredecessor,
  inspectLegacyDirectPredecessor,
} from "../packages/server/src/server/installed-legacy-predecessor.ts";
import { resolveInstalledVersionArchive } from "../packages/server/src/server/installed-version-archive-reader.ts";

const execute = promisify(execFile);
const require = createRequire(import.meta.url);
const readFlags = constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK;
const sha = (bytes) => createHash("sha256").update(bytes).digest("hex");
const hex256 = /^[a-f0-9]{64}$/;
const rev = /^[a-f0-9]{40}$/;
const tokenId = /^[a-f0-9]{32}$/;
const hex512 = /^[a-f0-9]{128}$/;
const nodeId = ({ dev, ino }) => ({ dev: String(dev), ino: String(ino) });
const stable = (s) => [s.dev, s.ino, s.size, s.mode, s.uid, s.nlink, s.mtimeNs, s.ctimeNs];
const instanceFields = ["uid", "home", "pid", "startedAt", "serverId", "listen", "version"];
const sameInstance = (a, b) => !!a && !!b && instanceFields.every((k) => a[k] === b[k]);
const sameProcess = (a, b) => !!a && !!b && ["uid", "pid", "startedAt"].every((k) => a[k] === b[k]);

async function directory(p, wanted) {
  const s = await fs.lstat(p, { bigint: true });
  if (
    !s.isDirectory() ||
    s.uid !== BigInt(process.getuid()) ||
    (s.mode & 0o777n) !== 0o700n ||
    (await fs.realpath(p)) !== p ||
    (wanted && !equal(nodeId(s), wanted))
  )
    throw Error("Untrusted fixed publication directory");
  return nodeId(s);
}
async function sync(p, wanted) {
  const h = await fs.open(p, constants.O_RDONLY | constants.O_DIRECTORY | constants.O_NOFOLLOW);
  try {
    if (!equal(nodeId(await h.stat({ bigint: true })), await directory(p, wanted)))
      throw Error("Fixed publication directory was replaced");
    await h.sync();
  } finally {
    await h.close();
  }
}
async function json(p, links = 1n) {
  const fd = await fs.open(p, readFlags);
  try {
    const s = await fd.stat({ bigint: true });
    if (
      !s.isFile() ||
      s.uid !== BigInt(process.getuid()) ||
      (s.mode & 0o777n) !== 0o600n ||
      s.nlink !== links ||
      s.size < 1n ||
      s.size > 64n * 1024n ||
      (await fs.realpath(p)) !== p
    )
      throw Error("Untrusted fixed publication record");
    const bytes = Buffer.alloc(Number(s.size) + 1);
    const { bytesRead } = await fd.read(bytes, 0, bytes.length, 0);
    if (
      bytesRead !== Number(s.size) ||
      !equal(stable(s), stable(await fd.stat({ bigint: true }))) ||
      !equal(stable(s), stable(await fs.lstat(p, { bigint: true })))
    )
      throw Error("Fixed publication record changed");
    const exact = bytes.subarray(0, bytesRead);
    return { ...nodeId(s), sha256: sha(exact), value: JSON.parse(exact.toString("utf8")) };
  } finally {
    await fd.close();
  }
}
async function absence(p) {
  try {
    await fs.lstat(p);
  } catch (e) {
    if (e.code === "ENOENT") return;
    throw e;
  }
  throw Error("Another publication or installed transition already exists");
}
async function put(dir, name, value) {
  const h = await fs.open(path.join(dir, name), "wx", 0o600);
  try {
    await h.writeFile(JSON.stringify(value));
    await h.sync();
  } finally {
    await h.close();
  }
  await sync(dir);
}

export const versionReaderMarker = Object.freeze({
  schemaVersion: 1,
  protocol: "installed-version-reference-v1",
});
export const readerFiles = Object.freeze([
  "dist/local-update/installed-handoff-split.js",
  "dist/local-update/installed-update-coordinator.js",
  "dist/local-update/squirrel-apply.js",
  "dist/local-update/squirrel-feed.js",
  "node_modules/@getpaseo/server/dist/server/server/installed-version-archive-reader.js",
  "node_modules/@getpaseo/server/dist/server/server/installed-version-archive-lease.js",
]);

// Decision helper is not a signature verifier. Native callers must first
// verify strict Apple Developer ID and exact reviewed ASAR bytes.
export function assertVersionReaderManifest(packageJson, expected, packagedDigests) {
  const d = packageJson?.paseoDistribution;
  if (
    packageJson?.version !== expected.version ||
    d?.sourceRevision !== expected.revision ||
    d.schemaVersion !== 1 ||
    d.channel !== "local" ||
    d.updatePolicy !== "local-only" ||
    !equal(d.versionArchiveReader, versionReaderMarker)
  )
    throw Error(
      "Installed signed app is not the reviewed version-reference reader; use the legacy bootstrap offer",
    );
  if (
    !equal(Object.keys(expected.readerDigests ?? {}).sort(), [...readerFiles].sort()) ||
    !readerFiles.every(
      (k) =>
        hex256.test(expected.readerDigests[k]) && packagedDigests[k] === expected.readerDigests[k],
    )
  )
    throw Error(
      "Installed signed reader, native lease, or Squirrel bytes differ from independent review",
    );
}

/** Verify bytes in the actual installed signed file, never source claims. The
 * exact revision/ASAR and per-module digests must have been independently
 * captured from the reviewed *installed* supported release. */
async function installedReader(home, expected) {
  if (
    !rev.test(expected?.revision) ||
    !hex256.test(expected.asarSha256) ||
    expected.teamId !== process.env.PASEO_SIGNING_TEAM_ID
  )
    throw Error("Missing exact pinned installed reader evidence");
  const app = path.join(home, "Documents", "Paseo", "Paseo.app");
  const archive = path.join(app, "Contents", "Resources", "app.asar");
  if ((await fs.realpath(app)) !== app || (await fs.realpath(archive)) !== archive)
    throw Error("Installed reader aliases another path");
  const asar = require("@electron/asar");
  const packageJson = JSON.parse(asar.extractFile(archive, "package.json"));
  if (!equal(packageJson.paseoDistribution?.versionArchiveReader, versionReaderMarker))
    throw Error(
      "Installed signed app has no version-reference reader; use the legacy bootstrap offer",
    );
  const observed = await verifyLocalBundle(app, {
    nextRevision: expected.revision,
    nextVersion: expected.version,
    buildVersion: expected.build,
    predecessorRevision: expected.predecessorRevision,
  });
  if (observed.asarSha256 !== expected.asarSha256)
    throw Error("Installed signed ASAR differs from independently reviewed reader");
  const observedModules = Object.fromEntries(
    readerFiles.map((f) => [f, sha(asar.extractFile(archive, f))]),
  );
  assertVersionReaderManifest(packageJson, expected, observedModules);
  const after = await verifyLocalBundle(app, {
    nextRevision: expected.revision,
    nextVersion: expected.version,
    buildVersion: expected.build,
    predecessorRevision: expected.predecessorRevision,
  });
  if (after.asarSha256 !== observed.asarSha256) throw Error("Signed installed reader changed");
}

function noUnexpectedKeys(object, keys) {
  return equal(Object.keys(object ?? {}).sort(), [...keys].sort());
}

function validPredecessor(proposal, predecessor) {
  const retained = proposal.retainedReceipt,
    reader = proposal.reader;
  return (
    noUnexpectedKeys(predecessor, ["token", "nextRevision", "nextVersion", "candidateDigest"]) &&
    typeof predecessor?.token === "string" &&
    tokenId.test(predecessor.token) &&
    predecessor.token !== proposal.offer?.capability?.token &&
    predecessor.token === retained?.token &&
    predecessor.nextRevision === reader?.revision &&
    predecessor.nextRevision === retained?.revision &&
    predecessor.nextVersion === reader?.version &&
    predecessor.nextVersion === retained?.instance?.version &&
    typeof predecessor.candidateDigest === "string" &&
    hex256.test(predecessor.candidateDigest)
  );
}

function validLegacyPacket(proposal) {
  const { legacyPredecessor: predecessor, legacyPredecessorWitness: witness } = proposal;
  if (predecessor === undefined && witness === undefined) return true;
  return (
    validPredecessor(proposal, predecessor) &&
    noUnexpectedKeys(witness, [
      "schemaVersion",
      "kind",
      "predecessor",
      "successorToken",
      "deploymentIdentity",
      "slotIdentity",
      "zipIdentity",
      "receiptSha256",
      "approvalSha256",
      "sha512",
      "bytes",
    ]) &&
    witness?.schemaVersion === 1 &&
    witness.kind === "installed-legacy-direct-predecessor" &&
    equal(witness.predecessor, predecessor) &&
    witness.successorToken === proposal.offer.capability.token &&
    equal(witness.deploymentIdentity, proposal.updaterIdentity) &&
    witness.approvalSha256 ===
      (proposal.supersedesPending?.installedApprovalSha256 ?? proposal.priorApproval?.sha256)
  );
}

const pendingPinKeys = [
  "proposalSha256",
  "intentSha256",
  "commitSha256",
  "releaseSha256",
  "installedApprovalSha256",
];
const snapshot = ({ dev, ino, sha256 }) => ({ dev, ino, sha256 });

function validPendingPins(pins) {
  const versioned = Object.hasOwn(pins ?? {}, "versionedBase");
  const identity = (value, keys) =>
    noUnexpectedKeys(value, keys) &&
    [value.dev, value.ino].every((n) => typeof n === "string" && /^\d+$/.test(n));
  const base = pins?.versionedBase;
  return (
    noUnexpectedKeys(pins, [...pendingPinKeys, ...(versioned ? ["versionedBase"] : [])]) &&
    pendingPinKeys.every((key) => typeof pins[key] === "string" && hex256.test(pins[key])) &&
    (!versioned ||
      (noUnexpectedKeys(base, ["reference", "archiveIdentity"]) &&
        identity(base.reference, ["dev", "ino", "sha256"]) &&
        hex256.test(base.reference.sha256) &&
        identity(base.archiveIdentity, ["dev", "ino"])))
  );
}

function higherAppleBuild(next, prior) {
  const valid = /^[0-9]{1,12}(?:\.[0-9]{1,12}){2}$/;
  if (
    typeof next !== "string" ||
    typeof prior !== "string" ||
    !valid.test(next) ||
    !valid.test(prior)
  )
    return false;
  const a = next.split(".").map(BigInt),
    b = prior.split(".").map(BigInt);
  const first = a.findIndex((part, i) => part !== b[i]);
  return first >= 0 && a[first] > b[first];
}

function assertPendingJournal({ previous, intent, commit, release }, proposal) {
  const pins = proposal.supersedesPending,
    old = previous.value,
    review = old.publicationDigest;
  if (
    previous.sha256 !== pins.proposalSha256 ||
    intent.sha256 !== pins.intentSha256 ||
    commit.sha256 !== pins.commitSha256 ||
    release.sha256 !== pins.releaseSha256 ||
    old.schemaVersion !== 1 ||
    old.kind !== "private-versioned-offer-proposal" ||
    old.supersedesPending ||
    !validLegacyPacket(old) ||
    Boolean(old.legacyPredecessor) !== Boolean(proposal.legacyPredecessor) ||
    Boolean(old.legacyPredecessor) === Boolean(pins.versionedBase) ||
    old.priorApproval?.sha256 !== pins.installedApprovalSha256 ||
    !equal(intent.value.prior, old.priorApproval) ||
    intent.value.review !== review ||
    !equal(release.value, { schemaVersion: 1, review, committed: true }) ||
    !equal(commit.value, {
      review,
      reference: intent.value.reference,
      replacement: intent.value.replacement,
    }) ||
    !equal(commit.value.replacement, proposal.priorApproval)
  )
    throw Error("Prior pending publication journal or exact installed base does not match");
}

function assertPendingLineage(old, proposal) {
  const c = old.offer?.capability,
    next = proposal.offer?.capability;
  if (
    !equal(old.updaterIdentity, proposal.updaterIdentity) ||
    !equal(old.reader, proposal.reader) ||
    !equal(old.retainedReceipt, proposal.retainedReceipt) ||
    old.descriptorSha256 !== proposal.descriptorSha256 ||
    !equal(old.legacyPredecessor, proposal.legacyPredecessor) ||
    !c ||
    !next ||
    !tokenId.test(c.token) ||
    c.token === next.token ||
    c.oldRevision !== proposal.reader.revision ||
    c.oldRevision !== next.oldRevision ||
    c.nextVersion !== next.nextVersion ||
    c.nextRevision === next.nextRevision ||
    old.offer.candidateDigest === proposal.offer.candidateDigest ||
    !equal(c.original, next.original)
  )
    throw Error("Prior pending publication does not bind the same finalized installed base");
}

function assertHigherPendingBuild(successor, previous, next) {
  if (
    successor.token !== next.token ||
    successor.version !== previous.version ||
    successor.revision !== next.nextRevision ||
    !higherAppleBuild(successor.build, previous.build)
  )
    throw Error("Pending offer replacement requires the same version and a higher Apple build");
}

/** Fixed prior packet path comes from the reviewed operator binding, never the
 * proposal. Its completed journal binds the still-pending pointer and reference. */
export async function inspectPendingVersionedSupersession(root, proposal, priorPacket, successor) {
  const pins = proposal.supersedesPending;
  const scope = proposal.updaterIdentity;
  if (!validPendingPins(pins) || !path.isAbsolute(priorPacket ?? ""))
    throw Error("Exact prior pending publication packet is required");
  const packetId = await directory(priorPacket);
  const state = path.join(priorPacket, "publisher-state");
  const stateId = await directory(state);
  const previous = await json(path.join(priorPacket, "canonical-versioned-offer-proposal.json"));
  const intent = await json(path.join(state, "approval-publish-intent.json"));
  const commit = await json(path.join(state, "committed.json"));
  const release = await json(path.join(state, "released.json"));
  assertPendingJournal({ previous, intent, commit, release }, proposal);
  const old = previous.value,
    oldOffer = old.offer,
    c = oldOffer?.capability;
  assertPendingLineage(old, proposal);
  if (!equal(await checkedPrior(root, proposal), oldOffer))
    throw Error("Superseded approval is no longer the exact pending offer");

  const active = path.join(root, "daemon-update-v1");
  await directory(active);
  if ((await fs.readdir(active)).length)
    throw Error("Active installed handoff, pending offer cannot be superseded");
  await absence(path.join(root, "completed-daemon-updates-v1", c.token));
  const applied = await json(path.join(root, "applied-handoff-v1.json"));
  if (
    !equal(applied.value, proposal.retainedReceipt) ||
    applied.value.token === c.token ||
    applied.value.revision === c.nextRevision
  )
    throw Error("Prior offer is not pending behind the same finalized application");

  const refs = path.join(root, "version-references-v1");
  const refsId = await directory(refs);
  const ref = await json(path.join(refs, c.token + ".json"));
  if (!equal(snapshot(ref), commit.value.reference))
    throw Error("Pending offer versioned reference changed after publication");
  const previousArtifact = ref.value.artifact;
  const archive = await resolveInstalledVersionArchive({
    updaterRoot: root,
    deploymentIdentity: scope,
    expected: {
      token: c.token,
      version: c.nextVersion,
      revision: c.nextRevision,
      sha256: oldOffer.candidateDigest,
      sha512: oldOffer.zipSha512,
    },
  });
  if (archive.storage !== "versioned" || !previousArtifact)
    throw Error("The superseded offer has no exact versioned archive");
  if (successor) assertHigherPendingBuild(successor, previousArtifact, proposal.offer.capability);
  await directory(state, stateId);
  await directory(priorPacket, packetId);
  await directory(refs, refsId);
  return (
    old.legacyPredecessorWitness ?? {
      kind: "pending-versioned-base-proof",
      installedApprovalSha256: pins.installedApprovalSha256,
    }
  );
}

export async function capturePendingLegacyPredecessor(root, proposal, priorPacket) {
  const previous = await inspectPendingVersionedSupersession(root, proposal, priorPacket);
  const assertPending = async () => {
    const current = await inspectPendingVersionedSupersession(root, proposal, priorPacket);
    if (!equal(previous, current)) throw Error("Pending legacy witness changed");
  };
  const proof = await inspectInheritedLegacyPredecessor(
    {
      root,
      deploymentIdentity: proposal.updaterIdentity,
      successorToken: proposal.offer.capability.token,
      predecessor: proposal.legacyPredecessor,
    },
    previous,
    assertPending,
  );
  return { legacyPredecessor: proposal.legacyPredecessor, legacyPredecessorWitness: proof };
}

async function checkedPrior(root, proposal) {
  const approved = await json(path.join(root, "approved-update.json"));
  if (
    !equal(
      { dev: approved.dev, ino: approved.ino, sha256: approved.sha256 },
      proposal.priorApproval,
    )
  )
    throw Error("Prior approval bytes or inode changed");
  return approved.value;
}

async function boundCurrentArchive(root, proposal, retainedApproval) {
  const approval = retainedApproval ?? (await checkedPrior(root, proposal));
  const c = approval.capability;
  const previous = proposal.retainedReceipt;
  const expected = {
    token: c?.token,
    nextRevision: c?.nextRevision,
    nextVersion: c?.nextVersion,
    candidateDigest: approval.candidateDigest,
  };
  if (
    approval.schemaVersion !== 1 ||
    approval.approved !== true ||
    approval.bundleId !== "sh.paseo.local" ||
    approval.teamId !== proposal.reader.teamId ||
    !tokenId.test(expected.token) ||
    expected.token !== previous.token ||
    expected.nextRevision !== previous.revision ||
    expected.nextRevision !== proposal.reader.revision ||
    expected.nextVersion !== previous.instance.version ||
    expected.nextVersion !== proposal.reader.version ||
    !hex256.test(expected.candidateDigest) ||
    !hex512.test(approval.zipSha512)
  )
    throw Error(
      "Current official approval does not bind the signed finalized installed predecessor",
    );
  return { expected, sha512: approval.zipSha512 };
}

/** Emits no authorization: the independent reviewer still binds these exact
 * bytes into its fixed packet. The input only contains signed/current proof
 * coordinates; both the archive and its predecessor tuple are derived. */
export async function captureFixedDirectLegacyPredecessor(root, proposal) {
  const { expected, sha512 } = await boundCurrentArchive(root, proposal);
  const assertCurrent = async () => {
    const current = await boundCurrentArchive(root, proposal);
    const applied = await json(path.join(root, "applied-handoff-v1.json"));
    if (
      !equal(current.expected, expected) ||
      current.sha512 !== sha512 ||
      !equal(applied.value, proposal.retainedReceipt)
    )
      throw Error("Fixed legacy installed authority changed");
  };
  const proof = await inspectLegacyDirectPredecessor(
    {
      root,
      deploymentIdentity: proposal.updaterIdentity,
      successorToken: proposal.offer.capability.token,
      predecessor: expected,
    },
    proposal.priorApproval.sha256,
    assertCurrent,
  );
  return { legacyPredecessor: expected, legacyPredecessorWitness: proof };
}

/** Read-only fixed-path verifier, used inside the native writer's existing
 * authority, provision lock and archive lease gates, never a fallback. */
export async function assertFixedDirectLegacyPredecessor(root, proposal, requested) {
  if (!requested || !validLegacyPacket(proposal) || !equal(requested, proposal.legacyPredecessor))
    throw Error("Exact fixed legacy transition proposal differs");
  const observed = await captureFixedDirectLegacyPredecessor(root, proposal);
  if (!equal(observed.legacyPredecessorWitness, proposal.legacyPredecessorWitness))
    throw Error("Exact legacy ZIP or finalized witness no longer matches independent review");
}

async function assertCurrentVersionedArchive(root, proposal, retainedApproval) {
  const { expected: old, sha512 } = await boundCurrentArchive(root, proposal, retainedApproval);
  const observed = await resolveInstalledVersionArchive({
    updaterRoot: root,
    deploymentIdentity: proposal.updaterIdentity,
    expected: {
      token: old.token,
      revision: old.nextRevision,
      version: old.nextVersion,
      sha256: old.candidateDigest,
      sha512,
    },
  });
  if (observed.storage !== "versioned")
    throw Error("First versioned offer must bind the exact direct legacy predecessor witness");
  await observed.assertReferenceUnchanged();
  if (retainedApproval) {
    const reference = await json(path.join(root, "version-references-v1", old.token + ".json"));
    if (
      !equal(snapshot(reference), proposal.supersedesPending?.versionedBase.reference) ||
      !equal(observed.archiveIdentity, proposal.supersedesPending?.versionedBase.archiveIdentity)
    )
      throw Error("Exact finalized canonical base ZIP or reference changed");
    await observed.assertReferenceUnchanged();
  }
}

const volumeUuid = /^[0-9A-F]{8}(?:-[0-9A-F]{4}){3}-[0-9A-F]{12}$/;

export function assertSplitVerificationSpoolScope(binding, proposal) {
  const spec = proposal.verificationSpool;
  if (!Object.hasOwn(proposal, "verificationSpool") && !Object.hasOwn(binding, "verificationSpool"))
    return;
  const mount = spec?.mount;
  const registered = spec?.registration;
  const mountBase = typeof mount === "string" && path.dirname(mount) === "/Volumes";
  const parent = path.dirname(binding.producerRoot);
  const attemptSpool = /^attempt-[a-zA-Z0-9]{6}$/.test(proposal.attemptId ?? "")
    ? path.join(
        binding.producerRoot,
        ".lab",
        "developer-id-attempts",
        proposal.attemptId,
        ".paseo-installed",
      )
    : null;
  if (
    !spec ||
    !noUnexpectedKeys(spec, [
      "root", "identity", "mount", "volumeUuid", "operator",
      ...(registered ? ["registration"] : []),
    ]) ||
    !noUnexpectedKeys(spec.operator, ["root", "revision", "tree"]) ||
    !path.isAbsolute(spec.operator?.root ?? "") ||
    !rev.test(spec.operator?.revision) ||
    !rev.test(spec.operator?.tree) ||
    spec.operator.root === binding.producerRoot ||
    !equal(spec, binding.verificationSpool) ||
    !noUnexpectedKeys(spec.identity, ["dev", "ino"]) ||
    !/^\d+$/.test(spec.identity?.dev) ||
    !/^\d+$/.test(spec.identity?.ino) ||
    spec.identity.dev === proposal.updaterIdentity?.dev ||
    !mountBase ||
    !volumeUuid.test(spec.volumeUuid) ||
    (spec.root !== attemptSpool && spec.root !== path.join(parent, ".paseo-installed")) ||
    path.basename(binding.producerRoot) !== "source" ||
    (registered
      ? registered.schemaVersion !== 2 ||
        spec.root !== attemptSpool ||
        path.dirname(parent) !== registered.storage?.releases ||
        registered.storage?.mount !== mount ||
        String(registered.storage?.volumeUuid).toLowerCase() !== spec.volumeUuid.toLowerCase() ||
        registered.releasesIdentity?.dev !== spec.identity.dev
      : path.dirname(parent) !== path.join(mount, "Paseo", "dependency-releases"))
  )
    throw Error("Split verification spool differs from the independently pinned external producer");
}

async function readSplitVerificationSpool(binding, fixed, requested) {
  const { proposal } = fixed;
  assertSplitVerificationSpoolScope(binding, proposal);
  if (!requested || !equal(requested, proposal.verificationSpool))
    throw Error("Unexpected verification spool request");
  const { root, identity, mount, operator } = requested;
  if (requested.registration) {
    const input = await verifyCurrentControls(fixed.root, proposal, proposal.offer);
    await verifyRegisteredSpool(binding, fixed.home, requested, input);
    await verifyCurrentControls(fixed.root, proposal, proposal.offer);
  }
  if (
    fileURLToPath(import.meta.url) !==
      path.join(operator.root, "scripts", "native-versioned-offer-publisher.mjs") ||
    (await fs.realpath(operator.root)) !== operator.root
  )
    throw Error("Split verification requires the separately reviewed publisher executable");
  const git = async (...args) =>
    (
      await execute("/usr/bin/git", ["-C", operator.root, ...args], {
        timeout: 5000,
        maxBuffer: 64 * 1024,
        env: { ...process.env, GIT_OPTIONAL_LOCKS: "0" },
      })
    ).stdout.trim();
  if (
    (await git("rev-parse", "HEAD")) !== operator.revision ||
    (await git("rev-parse", "HEAD^{tree}")) !== operator.tree ||
    (await git("status", "--porcelain"))
  )
    throw Error("Reviewed split publisher source changed");
  const { stdout } = await execute("/usr/sbin/diskutil", ["info", "-plist", mount], {
    timeout: 5000,
    maxBuffer: 64 * 1024,
  });
  const observed = stdout.match(/<key>VolumeUUID<\/key>\s*<string>([0-9A-F-]+)<\/string>/)?.[1];
  if (
    observed !== requested.volumeUuid ||
    (await fs.realpath(mount)) !== mount ||
    String((await fs.lstat(mount, { bigint: true })).dev) !== identity.dev ||
    (await fs.realpath(binding.producerRoot)) !== binding.producerRoot ||
    String((await fs.lstat(binding.producerRoot, { bigint: true })).dev) !== identity.dev
  )
    throw Error("Pinned external verification spool volume changed");
  await directory(root, identity);
  const base = path.join(root, verificationSpool);
  const token = path.join(base, proposal.offer.capability.token);
  const extract = path.join(token, "extracted");
  const ancestors = [];
  for (const location of [base, token, extract]) {
    const id = await directory(location);
    if (id.dev !== identity.dev) throw Error("Verification ancestor crossed a volume");
    ancestors.push(id);
  }
  const file = path.join(token, "owned-extract.json");
  const { value, ...owner } = await json(file);
  const bundle = await snapshotOwnedVerificationBundle(path.join(extract, "Paseo.app"));
  if (
    owner.dev !== identity.dev ||
    bundle.bundleIdentity.dev !== identity.dev ||
    value.schemaVersion !== 1 ||
    value.kind !== "verification-extract" ||
    value.archiveParityVerified !== true ||
    value.token !== proposal.offer.capability.token ||
    value.candidateDigest !== proposal.offer.candidateDigest ||
    value.nextRevision !== proposal.offer.capability.nextRevision ||
    value.nextVersion !== proposal.offer.capability.nextVersion ||
    !equal(value.entryIdentity, ancestors[1]) ||
    !equal(value.extractedIdentity, ancestors[2]) ||
    !equal(value.bundleIdentity, bundle.bundleIdentity) ||
    value.treeDigest !== bundle.treeDigest
  )
    throw Error("Exact verification ownership does not bind the pinned spool payload");
  for (const [i, location] of [base, token, extract].entries())
    await directory(location, ancestors[i]);
  await directory(root, identity);
  return { ancestors, owner, bundle };
}

function assertFixedPacketProposal(payload, binding) {
  const proposal = payload.value;
  if (
    payload.sha256 !== binding.proposalSha256 ||
    !noUnexpectedKeys(proposal, [
      "schemaVersion",
      "kind",
      "attemptId",
      "offer",
      "priorApproval",
      "updaterIdentity",
      "reader",
      "retainedReceipt",
      "descriptorSha256",
      "publicationDigest",
      ...(Object.hasOwn(proposal, "verificationSpool") ? ["verificationSpool"] : []),
      ...(Object.hasOwn(proposal, "supersedesPending") ? ["supersedesPending"] : []),
      ...(Object.hasOwn(proposal, "legacyPredecessor") ||
      Object.hasOwn(proposal, "legacyPredecessorWitness")
        ? ["legacyPredecessor", "legacyPredecessorWitness"]
        : []),
    ]) ||
    proposal.schemaVersion !== 1 ||
    proposal.kind !== "private-versioned-offer-proposal" ||
    proposal.offer?.capability?.nextRevision !== binding.producerRevision ||
    proposal.offer.capability.oldRevision !== proposal.reader?.revision ||
    proposal.offer.teamId !== proposal.reader.teamId ||
    !hex256.test(proposal.publicationDigest) ||
    !hex256.test(proposal.descriptorSha256) ||
    (Object.hasOwn(proposal, "supersedesPending") &&
      !validPendingPins(proposal.supersedesPending)) ||
    !validLegacyPacket(proposal)
  )
    throw Error("Fixed reviewed publication proposal differs");
}

async function readFixedPacket(binding) {
  if (
    !binding ||
    !path.isAbsolute(binding.packet) ||
    !path.isAbsolute(binding.producerRoot) ||
    !hex256.test(binding.proposalSha256) ||
    !rev.test(binding.producerRevision) ||
    (await fs.realpath(binding.producerRoot)) !== binding.producerRoot
  )
    throw Error("Exact reviewed publisher binding required");
  const home = await fs.realpath(os.userInfo().homedir);
  const root = path.join(home, ".paseo-installed");
  const packetIdentity = await directory(binding.packet);
  const payload = await json(path.join(binding.packet, "canonical-versioned-offer-proposal.json"));
  const proposal = payload.value;
  assertFixedPacketProposal(payload, binding);
  assertSplitVerificationSpoolScope(binding, proposal);
  await directory(root, proposal.updaterIdentity);
  return { home, root, packetIdentity, proposal };
}

async function verifyCurrentControls(root, proposal, offer) {
  const published = await checkedPrior(root, proposal);
  const current = await json(path.join(root, "daemon.json"));
  const applied = await json(path.join(root, "applied-handoff-v1.json"));
  const descriptor = await json(path.join(root, "update-control", "descriptor.json"));
  const input = offer.capability.original;
  if (
    JSON.stringify(offer) !== JSON.stringify(proposal.offer) ||
    applied.value.revision !== proposal.reader.revision ||
    (!proposal.supersedesPending &&
      (applied.value.token !== published.capability?.token ||
        published.capability.nextRevision !== applied.value.revision)) ||
    descriptor.sha256 !== proposal.descriptorSha256 ||
    !current.value.approved ||
    input.uid !== process.getuid() ||
    !sameInstance({ ...current.value, uid: process.getuid() }, input) ||
    descriptor.value.serverId !== input.serverId ||
    descriptor.value.capabilities?.daemonCommit !== true ||
    !sameProcess(descriptor.value.instance, input)
  )
    throw Error("Official current/apply/daemon authority changed");
  await directory(path.join(root, "daemon-update-v1"));
  if ((await fs.readdir(path.join(root, "daemon-update-v1"))).length)
    throw Error("Active installed handoff, publication unavailable");
  if (!path.isAbsolute(input.home) || (await fs.realpath(input.home)) !== input.home)
    throw Error("Official daemon home is not a fixed physical directory");
  await absence(path.join(input.home, ".home-activation-lease-v1"));
  await absence(path.join(input.home, ".home-migration-pending"));
  return input;
}

async function authorityEntrypoints(binding) {
  // Load the reviewed producer's first-party native validators only, never a
  // command or filesystem path selected by contents of the packet.
  const producerEntry = path.join(
    binding.producerRoot,
    "packages/server/dist/server/server/daemon-instance.js",
  );
  const cliEntry = path.join(binding.producerRoot, "packages/cli/dist/index.js");
  // These exact entry points are independently pinned by the fixed launcher.
  // An arbitrary path or a mutable trust claim embedded in the proposal is insufficient.
  for (const [file, key] of [
    [producerEntry, "daemonAuthority"],
    [cliEntry, "cliAuthority"],
  ]) {
    if (
      !hex256.test(binding.authorityEntrypoints?.[key]) ||
      (await fs.realpath(file)) !== file ||
      sha(await fs.readFile(file)) !== binding.authorityEntrypoints[key]
    )
      throw Error("Reviewed native authority entry point changed");
  }
  return { producerEntry, cliEntry };
}

async function verifyRegisteredSpool(binding, home, spec, input) {
  const { cliEntry } = await authorityEntrypoints(binding);
  await assertRegisteredReleaseSpool(spec, input, {
    read: (projectId) =>
      readInstalledProjectViaPinnedCli(
        {
          cli: cliEntry,
          cliSha256: binding.authorityEntrypoints.cliAuthority,
          home,
          daemonHome: input.home,
        },
        projectId
      ),
  });
}

async function readLiveAuthority(fixed, binding, offer, preflight) {
  const { home, root, proposal } = fixed;
  const input = await verifyCurrentControls(root, proposal, offer);
  const { producerEntry, cliEntry } = await authorityEntrypoints(binding);
  const daemon = await import(pathToFileURL(producerEntry));
  const retained = await daemon.readFinalizedInstalledHandoff(home);
  if (
    !equal(retained.receipt, proposal.retainedReceipt) ||
    !sameInstance(retained.receipt.instance, input)
  )
    throw Error("Retained finalized authority changed");
  if (preflight)
    await daemon.assertInstalledMaintenanceDestination(
      home,
      offer.capability.token,
      retained.receipt,
    );
  const actual = await daemon.readDaemonInstance(input.home);
  if (!sameProcess(actual, input)) throw Error("Exact live daemon changed");
  const reply = JSON.parse(
    (
      await execute(
        process.execPath,
        [cliEntry, "daemon", "status", "--home", input.home, "--json"],
        {
          timeout: 15000,
          maxBuffer: 1024 * 1024,
          env: { HOME: home, PATH: "/usr/bin:/bin:/usr/sbin:/sbin", LANG: "en_US.UTF-8" },
        },
      )
    ).stdout,
  );
  if (
    reply.localDaemon !== "running" ||
    reply.daemonVersion !== input.version ||
    !["pid", "startedAt", "serverId", "listen"].every((k) => reply[k] === input[k])
  )
    throw Error("Exact official daemon health proof changed");
  await directory(root, proposal.updaterIdentity);
}

/** Existing shared provision.lock, immutable intent and action-time arm. This
 * transaction consumes the packet on first fenced attempt; uncertainty leaves
 * the exact fence for separate review, not auto-replay. */
export async function withNativeVersionPublicationFence(scope, operation) {
  const { root, rootIdentity, state, packetIdentity, packet, reviewedDigest, arm } = scope;
  if (
    state !== path.join(packet, "publisher-state") ||
    !hex256.test(reviewedDigest) ||
    !hex256.test(arm)
  )
    throw Error("Version publication fence does not match the fixed packet");
  await directory(packet, packetIdentity);
  await directory(root, rootIdentity);
  await absence(path.join(root, "provision.lock"));
  await fs.mkdir(state, { mode: 0o700 });
  await sync(packet, packetIdentity);
  const shared = path.join(root, "provision.lock");
  const privateLock = path.join(state, "provision.fence");
  await put(state, "provision.fence", {
    schemaVersion: 1,
    review: reviewedDigest,
    nonce: randomUUID(),
  });
  const before = await json(privateLock);
  await put(state, "intent.json", { schemaVersion: 1, review: reviewedDigest, arm, fence: before });
  await fs.link(privateLock, shared);
  await sync(root, rootIdentity);
  const assertHeld = async () => {
    await directory(root, rootIdentity);
    await directory(packet, packetIdentity);
    const a = await json(privateLock, 2n),
      b = await json(shared, 2n);
    if (!equal(a, b) || !equal(a, before))
      throw Error("Exact native provision fence ownership changed");
  };
  let commitAttempted = false,
    committed = false;
  try {
    await assertHeld();
    return await operation({
      assertHeld,
      async recordCommitIntent(value) {
        await assertHeld();
        if (value.review !== reviewedDigest)
          throw Error("Foreign version publication commit intent");
        // Retain the fence even if fsync fails and leaves an uncertain intent.
        commitAttempted = true;
        await put(state, "approval-publish-intent.json", value);
      },
      async recordCommitted(value) {
        await assertHeld();
        if (!commitAttempted || value.review !== reviewedDigest)
          throw Error("Foreign version publication completion");
        await put(state, "committed.json", value);
        committed = true;
      },
    });
  } finally {
    if (committed || !commitAttempted) {
      await assertHeld();
      await put(state, "release-intent.json", { schemaVersion: 1, review: reviewedDigest });
      await fs.unlink(shared);
      await sync(root, rootIdentity);
      await put(state, "released.json", { schemaVersion: 1, review: reviewedDigest, committed });
    }
  }
}

function ports(binding, fixed) {
  const { home, root, proposal, packetIdentity } = fixed;
  if (
    proposal.supersedesPending &&
    (!binding.priorPendingPacket || binding.priorPendingPacket === binding.packet)
  )
    throw Error("A separate previously reviewed publisher packet is required");
  const request = {
    producerRoot: binding.producerRoot,
    updaterRoot: root,
    updaterIdentity: proposal.updaterIdentity,
    volumeIdentity: "macos-fs-device:" + proposal.updaterIdentity.dev,
    attemptId: proposal.attemptId,
    offer: proposal.offer,
    priorApproval: proposal.priorApproval,
    reviewedDigest: proposal.publicationDigest,
    ...(proposal.verificationSpool ? { verificationSpool: proposal.verificationSpool } : {}),
    ...(proposal.legacyPredecessor ? { legacyPredecessor: proposal.legacyPredecessor } : {}),
    ...(proposal.supersedesPending ? { supersedesPending: proposal.supersedesPending } : {}),
  };
  const state = path.join(binding.packet, "publisher-state");
  let fenced = false,
    heldPublication,
    attested;
  return {
    request,
    host: {
      async assertMountedRoot(name, id, volume) {
        if (
          name !== root ||
          !equal(id, proposal.updaterIdentity) ||
          volume !== request.volumeIdentity
        )
          throw Error("Version storage is not in the fixed private updater root");
        await directory(root, id);
      },
      async assertVerificationSpoolReady(requested) {
        return readSplitVerificationSpool(binding, fixed, requested);
      },
      async assertVersionReaderReady(revision) {
        if (revision !== proposal.reader.revision) throw Error("Reader revision differs");
        await installedReader(home, proposal.reader);
      },
      async assertLiveAuthority(offer) {
        await readLiveAuthority(fixed, binding, offer, !fenced);
        if (!proposal.legacyPredecessor && !proposal.supersedesPending)
          await assertCurrentVersionedArchive(root, proposal);
        else if (fenced && !proposal.supersedesPending)
          await assertFixedDirectLegacyPredecessor(root, proposal, proposal.legacyPredecessor);
      },
      async assertDirectLegacyPredecessor(artifact) {
        if (!proposal.supersedesPending) {
          await assertFixedDirectLegacyPredecessor(root, proposal, artifact);
          return;
        }
        const captured = await capturePendingLegacyPredecessor(
          root,
          proposal,
          binding.priorPendingPacket,
        );
        if (
          !equal(artifact, captured.legacyPredecessor) ||
          !equal(proposal.legacyPredecessorWitness, captured.legacyPredecessorWitness)
        )
          throw Error("Exact inherited predecessor witness changed");
      },
      async assertPendingSupersession(artifact) {
        const previous = await inspectPendingVersionedSupersession(
          root,
          proposal,
          binding.priorPendingPacket,
          artifact,
        );
        if (!proposal.legacyPredecessor) {
          const { producerEntry } = await authorityEntrypoints(binding);
          const daemon = await import(pathToFileURL(producerEntry));
          const retainedApproval = await daemon.readClosedDirectApprovalForSupersession(
            home,
            proposal.retainedReceipt,
            previous.installedApprovalSha256,
            async () => {
              if (fenced) {
                if (!heldPublication) throw Error("Exact publication fence missing");
                await heldPublication();
              } else {
                await absence(path.join(root, "provision.lock"));
              }
              await checkedPrior(root, proposal);
            },
          );
          await assertCurrentVersionedArchive(root, proposal, retainedApproval);
          return;
        }
        const witness = await inspectInheritedLegacyPredecessor(
          {
            root,
            deploymentIdentity: proposal.updaterIdentity,
            successorToken: proposal.offer.capability.token,
            predecessor: proposal.legacyPredecessor,
          },
          previous,
          async () => {
            await checkedPrior(root, proposal);
            const applied = await json(path.join(root, "applied-handoff-v1.json"));
            if (!equal(applied.value, proposal.retainedReceipt))
              throw Error("Finalized authority changed during inheritance");
          },
        );
        if (!equal(witness, proposal.legacyPredecessorWitness))
          throw Error("Exact inherited predecessor witness changed");
      },
      async enrollInheritedLegacyPredecessor(assertHeldAndCurrent) {
        if (!fenced) throw Error("Supersession requires the official publication fence");
        const previous = await inspectPendingVersionedSupersession(
          root,
          proposal,
          binding.priorPendingPacket,
        );
        const actual = await enrollInheritedLegacyPredecessor(
          {
            root,
            deploymentIdentity: proposal.updaterIdentity,
            successorToken: proposal.offer.capability.token,
            predecessor: proposal.legacyPredecessor,
          },
          previous,
          assertHeldAndCurrent,
        );
        if (!equal(actual, proposal.legacyPredecessorWitness))
          throw Error("Inherited predecessor enrollment changed");
      },
      async authorizeExactOffer(reviewed) {
        if (!hex256.test(binding.armSha256))
          throw Error("No independently issued versioned publisher arm");
        const arm = await json(path.join(binding.packet, "publisher-arm.json"));
        if (
          arm.sha256 !== binding.armSha256 ||
          !noUnexpectedKeys(arm.value, [
            "schemaVersion",
            "decision",
            "proposalDigest",
            "publicationDigest",
            "nonce",
          ]) ||
          arm.value.schemaVersion !== 1 ||
          arm.value.decision !== "approved-private-versioned-offer-only" ||
          arm.value.proposalDigest !== binding.proposalSha256 ||
          arm.value.publicationDigest !== reviewed.digest ||
          !hex256.test(arm.value.nonce)
        )
          throw Error("Independently issued exact versioned offer arm differs");
        attested = arm;
        return reviewed.digest;
      },
      async withPublicationFence(reviewed, transaction) {
        await directory(binding.packet, packetIdentity);
        if (
          !attested ||
          !equal(await json(path.join(binding.packet, "publisher-arm.json")), attested)
        )
          throw Error("Publisher arm changed before ownership claim");
        if (
          !equal(
            await json(path.join(binding.packet, "canonical-versioned-offer-proposal.json")).then(
              (p) => p.sha256,
            ),
            binding.proposalSha256,
          )
        )
          throw Error("Publisher proposal changed before ownership claim");
        await absence(state);
        return withNativeVersionPublicationFence(
          {
            root,
            rootIdentity: proposal.updaterIdentity,
            state,
            packetIdentity,
            packet: binding.packet,
            reviewedDigest: reviewed.digest,
            arm: attested.sha256,
          },
          async (lease) => {
            fenced = true;
            heldPublication = lease.assertHeld;
            try {
              return await transaction(lease);
            } finally {
              heldPublication = undefined;
              fenced = false;
            }
          },
        );
      },
    },
  };
}

// The existing fixed release operator (not a CLI accepting arbitrary roots)
// imports this from its independently pinned packet. It supplies exact binding
// hashes from the review, never a mutable proposal-selected path or self-arm.
export async function inspectFixedNativeVersionedOffer(binding) {
  const fixed = await readFixedPacket(binding);
  const { request, host } = ports(binding, fixed);
  return inspectVersionedOfferPublication(request, host);
}
export async function publishFixedNativeVersionedOffer(binding) {
  if (process.platform !== "darwin") throw Error("Native versioned publication requires macOS");
  const fixed = await readFixedPacket(binding);
  const { request, host } = ports(binding, fixed);
  return publishReviewedVersionedOffer(request, host);
}

/** Explicit continuation of the same exact reviewed offer, not another publish
 * or Apply. Existing packets/publish behavior are unchanged unless the trusted
 * runner supplies its new product-wide producer guard and calls this export. */
export async function retireFixedNativeVersionedOfferScratch(binding, withProducerLease) {
  if (process.platform !== "darwin" || typeof withProducerLease !== "function")
    throw Error("Native cleanup requires the official producer writer");
  const { home, root, proposal, packetIdentity } = await readFixedPacket(binding);
  // Legacy/direct predecessor and historical supersession protocols retain
  // their own evidence until an explicit compatibility migration exists.
  if (proposal.legacyPredecessor) return { state: "retained-legacy-publication" };
  const token = proposal.offer.capability.token;
  const state = path.join(binding.packet, "publisher-state");
  const refName = path.join(root, "version-references-v1", token + ".json");
  const { producerEntry } = await authorityEntrypoints(binding);
  const daemon = await import(pathToFileURL(producerEntry));
  const committed = await json(path.join(state, "committed.json"));
  const reference = await json(refName);
  const artifact = reference.value.artifact;
  const verificationRoot = proposal.verificationSpool?.root ?? root;
  const unified =
    verificationRoot ===
    path.join(
      binding.producerRoot,
      ".lab",
      "developer-id-attempts",
      proposal.attemptId,
      ".paseo-installed",
    );
  const installedPath = path.join(home, "Documents", "Paseo", "Paseo.app");
  const installedAsar = path.join(installedPath, "Contents", "Resources", "app.asar");
  let installedPin;
  const stamp = async (file) => stable(await fs.lstat(file, { bigint: true }));
  const phase = async () => {
    await directory(binding.packet, packetIdentity);
    await directory(root, proposal.updaterIdentity);
    await directory(state);
    const arm = await json(path.join(binding.packet, "publisher-arm.json"));
    const approved = await json(path.join(root, "approved-update.json"));
    const { value: offer } = approved;
    const release = await json(path.join(state, "released.json"));
    const intent = await json(path.join(state, "approval-publish-intent.json"));
    const open = await json(path.join(state, "intent.json"));
    const before = await json(path.join(binding.packet, "canonical-versioned-offer-proposal.json"));
    if (
      before.sha256 !== binding.proposalSha256 ||
      arm.sha256 !== binding.armSha256 ||
      arm.value.decision !== "approved-private-versioned-offer-only" ||
      arm.value.proposalDigest !== before.sha256 ||
      arm.value.publicationDigest !== proposal.publicationDigest ||
      open.value.review !== proposal.publicationDigest ||
      open.value.arm !== arm.sha256 ||
      !equal(await json(path.join(state, "committed.json")), committed) ||
      !equal(committed.value, {
        review: proposal.publicationDigest,
        reference: {
          dev: reference.dev,
          ino: reference.ino,
          sha256: reference.sha256,
        },
        replacement: {
          dev: approved.dev,
          ino: approved.ino,
          sha256: approved.sha256,
        },
      }) ||
      intent.value.review !== proposal.publicationDigest ||
      !equal(intent.value.prior, proposal.priorApproval) ||
      !equal(intent.value.reference, committed.value.reference) ||
      !equal(intent.value.replacement, committed.value.replacement) ||
      !equal(release.value, {
        schemaVersion: 1,
        review: proposal.publicationDigest,
        committed: true,
      }) ||
      !equal(await json(refName), reference) ||
      !equal(offer, proposal.offer) ||
      reference.value.kind !== "installed-version-reference" ||
      artifact?.token !== token ||
      artifact.revision !== proposal.offer.capability.nextRevision ||
      artifact.version !== proposal.offer.capability.nextVersion ||
      artifact.sha256 !== offer.candidateDigest ||
      artifact.sha512 !== offer.zipSha512
    )
      throw Error("Exact canonical publication did not close");
    await absence(path.join(root, "provision.lock"));
    if ((await fs.readdir(path.join(root, "daemon-update-v1"))).length)
      throw Error("Native Apply or recovery still owns this release");
    const saved = await daemon.readFinalizedInstalledHandoff(home);
    if (
      !equal(saved.receipt, proposal.retainedReceipt) &&
      (saved.receipt.token !== token ||
        saved.receipt.revision !== artifact.revision ||
        saved.receipt.instance.version !== artifact.version)
    )
      throw Error("Published release is outside the live installed lineage");
    const live = await daemon.readDaemonInstance(saved.receipt.instance.home);
    if (
      !sameProcess(live, saved.receipt.instance) ||
      live.listen !== saved.receipt.instance.listen ||
      live.serverId !== saved.receipt.instance.serverId
    )
      throw Error("Published installed daemon authority changed");
    if (proposal.verificationSpool?.registration)
      await verifyRegisteredSpool(binding, home, proposal.verificationSpool, saved.receipt.instance);
    if (!installedPin) {
      const before = [await stamp(installedPath), await stamp(installedAsar)];
      let fallback;
      if (equal(saved.receipt, proposal.retainedReceipt)) {
        // Exact signed fallback remains installed and archived until owner Apply.
        await installedReader(home, proposal.reader);
        const formerRef = await json(
          path.join(root, "version-references-v1", saved.receipt.token + ".json"),
        );
        const former = formerRef.value.artifact;
        if (
          formerRef.value.kind !== "installed-version-reference" ||
          former.token !== saved.receipt.token ||
          former.revision !== saved.receipt.revision ||
          former.version !== saved.receipt.instance.version
        )
          throw Error("Exact signed published predecessor is not retained");
        const retained = await resolveInstalledVersionArchive({
          updaterRoot: root,
          expected: former,
        });
        if (retained.storage !== "versioned")
          throw Error("Exact signed published predecessor is not retained");
        const name = path.join(retained.directory, "candidate.zip");
        fallback = { retained, name, physical: await stamp(name) };
      } else {
        await verifyLocalBundle(installedPath, {
          nextRevision: artifact.revision,
          nextVersion: artifact.version,
          buildVersion: artifact.build,
          predecessorRevision: proposal.offer.capability.oldRevision,
        });
      }
      if (!equal(before, [await stamp(installedPath), await stamp(installedAsar)]))
        throw Error("Signed installed app changed while validating");
      installedPin = { receipt: saved.receipt, before, fallback };
    }
    if (
      !equal(saved.receipt, installedPin.receipt) ||
      !equal(installedPin.before, [await stamp(installedPath), await stamp(installedAsar)])
    )
      throw Error("Signed installed app changed during scratch retirement");
    if (installedPin.fallback) {
      const { retained, name, physical } = installedPin.fallback;
      await retained.assertReferenceUnchanged();
      if (!equal(await stamp(name), physical)) throw Error("Signed predecessor storage changed");
    }
  };
  const operation = { kind: "read", token };
  let assertHeld, archive, archiveStamp, mountedVolume;
  const assertPublished = async () => {
    await assertHeld();
    await archive.assertReferenceUnchanged();
    const canonicalPath = path.join(archive.directory, "candidate.zip");
    const physical = await fs.lstat(canonicalPath, { bigint: true });
    if (!equal(stable(physical), archiveStamp)) throw Error("Canonical published ZIP changed");
    if (proposal.verificationSpool) {
      // This only validates physical custody; unlike publication's preflight it
      // never requires the now-reclaimed extracted bundle to still exist.
      const { root: spool, identity, mount, volumeUuid: pinnedUuid } = proposal.verificationSpool;
      const observedMount = await fs.lstat(mount, { bigint: true });
      if (!mountedVolume) {
        const { stdout } = await execute("/usr/sbin/diskutil", ["info", "-plist", mount], {
          timeout: 5000,
          maxBuffer: 64 * 1024,
        });
        if (
          stdout.match(/<key>VolumeUUID<\/key>\s*<string>([0-9A-F-]+)<\/string>/)?.[1] !==
          pinnedUuid
        )
          throw Error("Published verification volume changed");
        mountedVolume = nodeId(observedMount);
      }
      if (
        !equal(nodeId(observedMount), mountedVolume) ||
        String(observedMount.dev) !== identity.dev
      )
        throw Error("Published verification mount changed");
      if (!unified) await directory(spool, identity);
    }
    return {
      artifact,
      canonicalPath,
      archiveIdentity: archive.archiveIdentity,
      deploymentIdentity: proposal.updaterIdentity,
      reference: committed.value.reference,
      review: proposal.publicationDigest,
    };
  };
  return retirePublishedReleaseScratch(
    {
      producerRoot: binding.producerRoot,
      verificationRoot,
      deploymentRoot: root,
      attemptId: proposal.attemptId,
      artifact,
    },
    {
      withLease: (run) =>
        withProducerLease(async (producer) =>
          withInstalledVersionArchiveLease(
            {
              deploymentRoot: root,
              deploymentIdentity: proposal.updaterIdentity,
              operation,
              assertCurrent: async () => {
                await producer.assertHeld();
                await phase();
                return true;
              },
            },
            async (lease) => {
              archive = await resolveInstalledVersionArchive({
                updaterRoot: root,
                deploymentIdentity: proposal.updaterIdentity,
                expected: artifact,
              });
              if (archive.storage !== "versioned" || !equal(archive.artifact, artifact))
                throw Error("Expected the exact signed versioned ZIP");
              archiveStamp = stable(
                await fs.lstat(path.join(archive.directory, "candidate.zip"), {
                  bigint: true,
                }),
              );
              assertHeld = async () => {
                await assertInstalledVersionArchiveLease(lease, {
                  deploymentRoot: root,
                  operation,
                });
              };
              return run();
            },
          ),
        ),
      assertPublished,
      assertVerificationRoot: () =>
        directory(verificationRoot, proposal.verificationSpool.identity),
      verifyProducer: async () => {
        const inputs = await managedReviewInputs({
          root: binding.producerRoot,
          updaterRoot: verificationRoot,
          attemptId: proposal.attemptId,
          expectedToken: token,
        });
        const original = await verifyLocalBundle(inputs.signedApp, inputs);
        const extracted = await verifyLocalBundle(inputs.extractedApp, inputs);
        if (
          !equal(original, extracted) ||
          original.asarSha256 !== inputs.asarSha256 ||
          (await verifyPhysicalBundleParity(inputs.signedApp, inputs.extractedApp)) < 2
        )
          throw Error("Exact published scratch producer parity changed");
        return [inputs.extractedApp, inputs.signedApp, inputs.zipPath];
      },
      inUse: attemptInUse,
      sealRetirement: async (witness) => {
        await assertPublished();
        return sealPublishedReleaseScratchRetirement(root, witness);
      },
    },
  );
}

/** New exact operator entry point. Successful registration and scratch
 * cleanup have separate outcomes; a blocked reap is never reported as an
 * offer failure, and retries invoke only retireFixedNativeVersionedOfferScratch.
 */
export async function publishFixedManagedLocalOffer(binding, withProducerLease) {
  if (typeof withProducerLease !== "function") throw Error("Missing producer writer");
  const publication = await publishFixedNativeVersionedOffer(binding);
  try {
    return {
      publication,
      scratch: await retireFixedNativeVersionedOfferScratch(binding, withProducerLease),
    };
  } catch (error) {
    return {
      publication,
      scratch: {
        state: "retained-for-exact-retry",
        reason: error instanceof Error ? error.message : "Scratch cleanup not confirmed",
      },
    };
  }
}
