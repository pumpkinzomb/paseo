import { enrollLegacyDirectPredecessor } from "../packages/server/src/server/installed-legacy-predecessor.ts";
// Host-only bridge for the independently reviewed private publisher. There is
// deliberately no CLI, renderer entry point, destructive recovery, or install.
import {
  assertInstalledVersionArchiveLease,
  withInstalledVersionArchiveLease,
} from "./installed-version-archive-lease.mjs";
import { constants } from "node:fs";
import fs from "node:fs/promises";
import os from "node:os";
import { createHash, randomUUID } from "node:crypto";
import path from "node:path";
import { isDeepStrictEqual as equal } from "node:util";
import {
  installedVersionArchivePath,
  installedVersionEntry,
} from "./installed-version-catalog.mjs";
import {
  readReleaseArchiveProof,
  verifyLocalBundle,
  verifyPhysicalBundleParity,
} from "./local-release-verification.mjs";
import {
  assertOfferUsesManagedInputs,
  managedReviewInputs,
} from "./prepare-managed-local-release.mjs";

const oid = (s) => ({ dev: String(s.dev), ino: String(s.ino) });
const fingerprint = (s) => ({
  ...oid(s),
  size: String(s.size),
  mtime: String(s.mtimeNs),
  ctime: String(s.ctimeNs),
  mode: s.mode,
  uid: s.uid,
  nlink: s.nlink,
});
const readFlags = constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK;
const maxControlBytes = 16 * 1024;
const hash = (value) => createHash("sha256").update(value).digest("hex");

async function directory(name, wanted, dev) {
  const s = await fs.lstat(name, { bigint: true });
  if (
    !s.isDirectory() ||
    s.uid !== BigInt(process.getuid()) ||
    (s.mode & 0o777n) !== 0o700n ||
    (dev !== undefined && oid(s).dev !== dev) ||
    (wanted && !equal(oid(s), wanted)) ||
    (await fs.realpath(name)) !== name
  )
    throw Error("Untrusted private version directory");
  return oid(s);
}

async function control(file, allowAbsent = false, allowedLinks = [1n]) {
  let fd;
  try {
    fd = await fs.open(file, readFlags);
  } catch (e) {
    if (allowAbsent && e.code === "ENOENT") return null;
    throw e;
  }
  try {
    const s = await fd.stat({ bigint: true });
    if (
      !s.isFile() ||
      s.uid !== BigInt(process.getuid()) ||
      (s.mode & 0o777n) !== 0o600n ||
      !allowedLinks.includes(s.nlink) ||
      s.size < 1n ||
      s.size > BigInt(maxControlBytes) ||
      (await fs.realpath(file)) !== file
    )
      throw Error("Untrusted private version control file");
    const raw = Buffer.alloc(Number(s.size) + 1);
    const { bytesRead } = await fd.read(raw, 0, raw.length, 0);
    if (
      bytesRead !== Number(s.size) ||
      !equal(fingerprint(s), fingerprint(await fs.lstat(file, { bigint: true }))) ||
      !equal(fingerprint(s), fingerprint(await fd.stat({ bigint: true })))
    )
      throw Error("Version control file changed on disk");
    const bytes = raw.subarray(0, bytesRead);
    return {
      value: JSON.parse(bytes.toString("utf8")),
      snapshot: { ...oid(s), sha256: hash(bytes) },
    };
  } finally {
    await fd.close();
  }
}

async function mustBeAbsent(name) {
  try {
    await fs.lstat(name);
  } catch (error) {
    if (error.code === "ENOENT") return;
    throw error;
  }
  throw Error("A legacy or versioned archive already claims this token");
}

async function syncDirectory(name, wanted) {
  const h = await fs.open(name, constants.O_RDONLY | constants.O_DIRECTORY | constants.O_NOFOLLOW);
  try {
    if (!equal(oid(await h.stat({ bigint: true })), await directory(name, wanted)))
      throw Error("Version control directory changed during sync");
    await h.sync();
  } finally {
    await h.close();
  }
}

async function writeFresh(file, value) {
  const h = await fs.open(file, "wx", 0o600);
  try {
    const bytes = JSON.stringify(value);
    if (Buffer.byteLength(bytes) > maxControlBytes) throw Error("Version control record too large");
    await h.writeFile(bytes);
    await h.sync();
  } finally {
    await h.close();
  }
}

function verifyOfferShape(offer) {
  const capability = offer?.capability;
  if (
    !offer ||
    !equal(Object.keys(offer).sort(), [
      "approved",
      "bundleId",
      "candidateDigest",
      "capability",
      "schemaVersion",
      "teamId",
      "zipSha512",
    ]) ||
    offer.schemaVersion !== 1 ||
    offer.approved !== true ||
    offer.bundleId !== "sh.paseo.local" ||
    !/^[A-Z0-9]{10}$/.test(offer.teamId) ||
    capability?.schemaVersion !== 1 ||
    !/^[0-9a-f]{40}$/.test(capability.oldRevision) ||
    capability.oldRevision === capability.nextRevision ||
    !capability.original
  )
    throw Error("Malformed reviewed installed approval");
  // The required host authority port additionally runs the real capability
  // validator and checks exact signed predecessor, daemon and admission.
}

async function readStagedVersion(updaterRoot, updaterIdentity, artifact) {
  await directory(updaterRoot, updaterIdentity);
  const relative = installedVersionArchivePath(artifact),
    pieces = relative.split("/");
  const parts = [];
  let parent = updaterRoot;
  for (const piece of pieces.slice(0, -1)) {
    parent = path.join(parent, piece);
    parts.push([parent, await directory(parent, undefined, updaterIdentity.dev)]);
  }
  const slotIdentity = parts.at(-1)[1];
  if (!equal((await fs.readdir(parent)).sort(), ["candidate.zip", "owner-v1.json"]))
    throw Error("Partial or foreign version storage slot");
  const archive = path.join(updaterRoot, relative),
    owner = path.join(parent, "owner-v1.json");
  const owned = await control(owner);
  if (!owned) throw Error("Version owner witness missing");
  const s = await fs.lstat(archive, { bigint: true });
  if (
    !s.isFile() ||
    s.uid !== BigInt(process.getuid()) ||
    (s.mode & 0o777n) !== 0o600n ||
    s.nlink !== 1n
  )
    throw Error("Untrusted version archive");
  const observed = await readReleaseArchiveProof(archive);
  if (
    !equal(observed.archive, {
      sha256: artifact.sha256,
      sha512: artifact.sha512,
      bytes: artifact.bytes,
    }) ||
    !equal(observed.identity, oid(s)) ||
    !equal(owned.value, {
      schemaVersion: 1,
      kind: "installed-version-archive",
      artifact,
      archiveRelativePath: relative,
      deploymentIdentity: updaterIdentity,
      slotIdentity,
      archiveIdentity: observed.identity,
    }) ||
    !equal(fingerprint(s), fingerprint(await fs.lstat(archive, { bigint: true }))) ||
    !equal((await control(owner)).snapshot, owned.snapshot)
  )
    throw Error("Version archive/owner bytes or identities differ from staged proof");
  for (const [name, identity] of parts) await directory(name, identity, updaterIdentity.dev);
  await directory(updaterRoot, updaterIdentity);
  return { owner: owned.snapshot, slot: slotIdentity, archive: observed.identity };
}

async function verifySignedProducer(inputs, ports) {
  // Bundle verification mixes synchronous codesign with asynchronous plist reads.
  // Overlap blocks pipe delivery long enough to time out a healthy first read.
  const original = await ports.verifyBundle(inputs.signedApp, inputs);
  const extracted = await ports.verifyBundle(inputs.extractedApp, inputs);
  if (
    !equal(original, extracted) ||
    original.asarSha256 !== inputs.asarSha256 ||
    original.packagedVersion?.version !== inputs.nextVersion ||
    original.packagedVersion.buildVersion !== inputs.buildVersion ||
    (await ports.verifyParity(inputs.signedApp, inputs.extractedApp)) < 2
  )
    throw Error("Signed producer and extracted archive verification differ");
}

const defaultEvidence = {
  verifyUpdaterRoot: async (root) => {
    if (root !== path.join(await fs.realpath(os.homedir()), ".paseo-installed"))
      throw Error("Version writer accepts only the fixed private updater root");
  },
  readManagedInputs: managedReviewInputs,
  verifyBundle: verifyLocalBundle,
  verifyParity: verifyPhysicalBundleParity,
  verifyTeam: (teamId) => {
    if (teamId !== process.env.PASEO_SIGNING_TEAM_ID)
      throw Error("Reviewed offer signer differs from pinned Developer ID team");
  },
};

// These are internal trusted dependencies, never options accepted from a
// renderer or a command. A future operator must supply its existing genuine
// review/admission/fence protocols. No successful stage creates authority.
function requirePort(ports, methods) {
  for (const method of methods)
    if (typeof ports?.[method] !== "function")
      throw Error("Missing trusted version publisher port: " + method);
}

async function assertOptionalLegacyPredecessor(c, publisher, prior) {
  if (c.legacyPredecessor) {
    requirePort(publisher, ["assertDirectLegacyPredecessor"]);
    if (
      !prior ||
      c.legacyPredecessor.nextRevision !== c.offer.capability.oldRevision ||
      c.legacyPredecessor.nextVersion !== c.offer.capability.original.version
    )
      throw Error("Reviewed legacy predecessor does not match the installed base");
    await publisher.assertDirectLegacyPredecessor(c.legacyPredecessor);
  }
}
/** Read-only exact proposal. Includes the private prior pointer, staged inode,
 * original signed metadata, and full approved successor capability in its digest. */
export async function inspectVersionedOfferPublication(c, publisher, evidence = defaultEvidence) {
  requirePort(publisher, ["assertMountedRoot", "assertLiveAuthority", "assertVersionReaderReady"]);
  if (
    !c.updaterIdentity ||
    !/^\d+$/.test(c.updaterIdentity.dev) ||
    !/^\d+$/.test(c.updaterIdentity.ino)
  )
    throw Error("Exact private updater root identity required");
  await directory(c.updaterRoot, c.updaterIdentity);
  const relative = path.relative(c.updaterRoot, c.producerRoot);
  const reverse = path.relative(c.producerRoot, c.updaterRoot);
  if (
    (await fs.realpath(c.producerRoot)) !== c.producerRoot ||
    relative === "" ||
    !relative.startsWith(".." + path.sep) ||
    !reverse.startsWith(".." + path.sep) ||
    typeof c.volumeIdentity !== "string" ||
    !c.volumeIdentity ||
    c.volumeIdentity.length > 256
  )
    throw Error("Exact separate producer and fixed updater volume required");
  await evidence.verifyUpdaterRoot(c.updaterRoot);
  verifyOfferShape(c.offer);
  await evidence.verifyTeam(c.offer.teamId);
  await publisher.assertVersionReaderReady(c.offer.capability.oldRevision);
  await publisher.assertMountedRoot(c.updaterRoot, c.updaterIdentity, c.volumeIdentity);
  const verification = c.verificationSpool;
  const checkSpool = async () => {
    requirePort(publisher, ["assertVerificationSpoolReady"]);
    return publisher.assertVerificationSpoolReady(verification);
  };
  const spoolAnchor = verification ? await checkSpool() : null;
  if (verification && !spoolAnchor) throw Error("Missing exact split verification spool proof");
  const inputs = await evidence.readManagedInputs({
    root: c.producerRoot,
    updaterRoot: verification?.root ?? c.updaterRoot,
    attemptId: c.attemptId,
    expectedToken: c.offer.capability.token,
  });
  if (!inputs.zipIdentity)
    throw Error("Versioned publication requires a fresh exact producer receipt");
  assertOfferUsesManagedInputs(c.offer, inputs);
  await verifySignedProducer(inputs, evidence);
  if (verification && !equal(await checkSpool(), spoolAnchor))
    throw Error("Exact split verification spool changed during review");
  const artifact = installedVersionEntry({
    token: inputs.approvalToken,
    version: inputs.nextVersion,
    revision: inputs.sourceRevision,
    sha256: inputs.zipSha256,
    sha512: inputs.zipSha512,
    bytes: inputs.bytes,
    build: inputs.buildVersion,
  });
  const staged = await readStagedVersion(c.updaterRoot, c.updaterIdentity, artifact);
  const prior =
    (await control(path.join(c.updaterRoot, "approved-update.json"), true))?.snapshot ?? null;
  if (!equal(prior, c.priorApproval))
    throw Error("Prior approval no longer matches the reviewed bytes");
  await publisher.assertLiveAuthority(c.offer);
  await publisher.assertMountedRoot(c.updaterRoot, c.updaterIdentity, c.volumeIdentity);
  await assertOptionalLegacyPredecessor(c, publisher, prior);
  if (c.supersedesPending) {
    requirePort(publisher, ["assertPendingSupersession"]);
    if (c.legacyPredecessor) requirePort(publisher, ["enrollInheritedLegacyPredecessor"]);
    await publisher.assertPendingSupersession(artifact);
  }
  const context = {
    schemaVersion: 1,
    kind: "installed-versioned-offer-publication",
    updaterRoot: c.updaterRoot,
    updaterIdentity: c.updaterIdentity,
    volumeIdentity: c.volumeIdentity,
    producerRoot: c.producerRoot,
    producerArchive: inputs.zipIdentity,
    ...(verification ? { verificationSpool: verification, spoolAnchor } : {}),
    attempt: c.attemptId,
    sourceTree: inputs.sourceTree,
    asarSha256: inputs.asarSha256,
    staged,
    prior,
    ...(c.legacyPredecessor ? { legacyPredecessor: c.legacyPredecessor } : {}),
    ...(c.supersedesPending ? { supersedesPending: c.supersedesPending } : {}),
    offer: c.offer,
    artifact,
  };
  return { digest: hash(JSON.stringify(context)), context };
}

/**
 * Under the *existing* provision fence, record the native reviewed CAS intent
 * before consuming an exact private approval preimage. The fence owner must
 * retain unknown writes after a recorded intent, as in the existing operator.
 */
export async function publishReviewedVersionedOffer(c, publisher, evidence = defaultEvidence) {
  requirePort(publisher, ["authorizeExactOffer", "withPublicationFence"]);
  c = structuredClone(c);
  const prepared = await inspectVersionedOfferPublication(c, publisher, evidence);
  if (prepared.digest !== c.reviewedDigest) throw Error("Versioned offer review digest changed");
  if ((await publisher.authorizeExactOffer(prepared)) !== prepared.digest)
    throw Error("Independent exact versioned offer review is required");
  return publisher.withPublicationFence(prepared, async (lease) => {
    requirePort(lease, ["assertHeld", "recordCommitIntent", "recordCommitted"]);
    const root = c.updaterRoot,
      approved = path.join(root, "approved-update.json");
    const refs = path.join(root, "version-references-v1");
    const a = prepared.context.artifact,
      reference = path.join(refs, a.token + ".json");
    const legacy = path.join(root, "candidates", a.token);
    const provision = path.join(root, "provision.lock");
    await lease.assertHeld();
    const hostFence = (await control(provision, false, [1n, 2n])).snapshot;
    const assertOfficialHeld = async () => {
      await lease.assertHeld();
      if (!equal((await control(provision, false, [1n, 2n])).snapshot, hostFence))
        throw Error("Exact native provision fence changed");
    };
    const operation = { kind: "publish", token: a.token };
    return withInstalledVersionArchiveLease(
      {
        deploymentRoot: root,
        deploymentIdentity: c.updaterIdentity,
        operation,
        assertCurrent: async () => {
          await assertOfficialHeld();
          await publisher.assertMountedRoot(root, c.updaterIdentity, c.volumeIdentity);
          return true;
        },
      },
      async (archiveLease) => {
        const assertHeld = () =>
          assertInstalledVersionArchiveLease(archiveLease, {
            deploymentRoot: root,
            operation,
          });
        const referenceData = {
          schemaVersion: 1,
          kind: "installed-version-reference",
          artifact: a,
        };
        const revalidate = async (refSnapshot) => {
          await assertHeld();
          await mustBeAbsent(legacy);
          await publisher.assertLiveAuthority(c.offer);
          if (c.supersedesPending) await publisher.assertPendingSupersession(a);
          await publisher.assertVersionReaderReady(c.offer.capability.oldRevision);
          await publisher.assertMountedRoot(root, c.updaterIdentity, c.volumeIdentity);
          if (
            c.verificationSpool &&
            !equal(
              await publisher.assertVerificationSpoolReady(c.verificationSpool),
              prepared.context.spoolAnchor,
            )
          )
            throw Error("Exact split verification spool changed before publication");
          if (
            !equal((await control(approved, true))?.snapshot ?? null, prepared.context.prior) ||
            !equal(await readStagedVersion(root, c.updaterIdentity, a), prepared.context.staged) ||
            (refSnapshot && !equal((await control(reference))?.snapshot, refSnapshot))
          )
            throw Error("Approved preimage, staged archive or version reference changed");
          await assertHeld();
        };
        await revalidate();
        if (prepared.context.supersedesPending && prepared.context.legacyPredecessor) {
          await publisher.enrollInheritedLegacyPredecessor(async () => revalidate());
        } else if (prepared.context.legacyPredecessor) {
          await enrollLegacyDirectPredecessor(
            {
              root,
              deploymentIdentity: c.updaterIdentity,
              successorToken: a.token,
              predecessor: prepared.context.legacyPredecessor,
            },
            prepared.context.prior.sha256,
            async () => {
              await assertHeld();
              await assertOfficialHeld();
              await publisher.assertLiveAuthority(c.offer);
              await publisher.assertDirectLegacyPredecessor(prepared.context.legacyPredecessor);
              if (!equal((await control(approved)).snapshot, prepared.context.prior))
                throw Error("Legacy predecessor approval changed during capture");
            },
          );
        }
        try {
          await fs.mkdir(refs, { mode: 0o700 });
        } catch (e) {
          if (e.code !== "EEXIST") throw e;
        }
        const refDir = await directory(refs, undefined, c.updaterIdentity.dev);
        await syncDirectory(root, c.updaterIdentity);
        await mustBeAbsent(reference);
        const stagedReference = path.join(refs, ".reference-" + randomUUID());
        const stagedApproval = path.join(root, ".version-approval-" + randomUUID());
        await writeFresh(stagedReference, referenceData);
        // link is no-overwrite. A prior or racing reference is never adopted.
        await directory(refs, refDir, c.updaterIdentity.dev);
        await fs.link(stagedReference, reference);
        await fs.unlink(stagedReference);
        await syncDirectory(refs, refDir);
        const sealed = await control(reference);
        if (!equal(sealed.value, referenceData)) throw Error("Version reference changed");
        await writeFresh(stagedApproval, c.offer);
        const replacement = await control(stagedApproval);
        if (!equal(replacement.value, c.offer)) throw Error("Staged version approval changed");
        await lease.recordCommitIntent({
          review: prepared.digest,
          reference: sealed.snapshot,
          prior: prepared.context.prior,
          replacement: replacement.snapshot,
        });
        await revalidate(sealed.snapshot);
        await directory(refs, refDir, c.updaterIdentity.dev);
        if (!equal((await control(stagedApproval)).snapshot, replacement.snapshot))
          throw Error("Staged approval changed before atomic commit");
        if (!equal((await control(approved, true))?.snapshot ?? null, prepared.context.prior))
          throw Error("Approved preimage changed immediately before commit");
        await assertHeld();
        await fs.rename(stagedApproval, approved);
        await syncDirectory(root, c.updaterIdentity);
        if (!equal((await control(approved)).snapshot, replacement.snapshot))
          throw Error("Versioned approval commit uncertain");
        await lease.recordCommitted({
          review: prepared.digest,
          reference: sealed.snapshot,
          replacement: replacement.snapshot,
        });
        return { state: "published-versioned-offer", token: a.token, applyRequested: false };
      },
    );
  });
}
