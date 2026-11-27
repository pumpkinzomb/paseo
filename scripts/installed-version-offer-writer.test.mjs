import { withInstalledVersionArchiveLease } from "./installed-version-archive-lease.mjs";

import assert from "node:assert/strict";
import test from "node:test";
import path from "node:path";
import os from "node:os";
import { createHash } from "node:crypto";
import * as fs from "node:fs/promises";
import { promoteInstalledVersionArchive } from "./installed-version-promotion.mjs";
import {
  inspectVersionedOfferPublication,
  publishReviewedVersionedOffer,
} from "./installed-version-offer-writer.mjs";

const dig = (alg, bytes) => createHash(alg).update(bytes).digest("hex");
const oid = async (p) => {
  const s = await fs.lstat(p, { bigint: true });
  return { dev: String(s.dev), ino: String(s.ino) };
};
async function setup(t, enrollLegacy = false) {
  const scratch = await fs.mkdtemp(
    path.join(await fs.realpath(os.tmpdir()), "paseo-versioned-offer-"),
  );
  t.after(() => fs.rm(scratch, { recursive: true, force: true }));
  const updaterRoot = path.join(scratch, "updater");
  const producerRoot = path.join(scratch, "producer");
  await fs.mkdir(updaterRoot, { mode: 0o700 });
  await fs.mkdir(producerRoot, { mode: 0o700 });
  const updaterIdentity = await oid(updaterRoot);
  const payload = Buffer.from("strict ZIP stand-in");
  const zip = path.join(producerRoot, "candidate.zip");
  await fs.writeFile(zip, payload, { mode: 0o600 });
  const zipIdentity = await oid(zip);
  const artifact = {
    token: "1".repeat(32),
    version: "0.16.18",
    build: "20261121.2.0",
    revision: "a".repeat(40),
    sha256: dig("sha256", payload),
    sha512: dig("sha512", payload),
    bytes: payload.length,
  };
  const staged = await promoteInstalledVersionArchive({
    deploymentRoot: updaterRoot,
    deploymentIdentity: updaterIdentity,
    sourceFile: zip,
    sourceIdentity: zipIdentity,
    artifact,
  });
  const candidate = path.join(updaterRoot, staged.archiveRelativePath);
  const owner = path.join(path.dirname(candidate), "owner-v1.json");
  const reference = path.join(updaterRoot, "version-references-v1", artifact.token + ".json");
  const approved = path.join(updaterRoot, "approved-update.json");
  const predecessor = {
    token: "2".repeat(32),
    nextVersion: "0.16.17",
    nextRevision: "b".repeat(40),
    candidateDigest: dig("sha256", "legacy stays"),
  };
  const legacy = path.join(
    updaterRoot,
    "candidates",
    enrollLegacy ? predecessor.token : "previous",
    "candidate.zip",
  );
  await fs.mkdir(path.dirname(legacy), { recursive: true, mode: 0o700 });
  await fs.writeFile(legacy, "legacy stays", { mode: 0o600 });
  const prior = JSON.stringify(
    enrollLegacy
      ? {
          schemaVersion: 1,
          approved: true,
          capability: predecessor,
          candidateDigest: predecessor.candidateDigest,
          zipSha512: dig("sha512", "legacy stays"),
        }
      : { last: "already applied" },
  );
  if (enrollLegacy) {
    const receipt = JSON.stringify({
      token: predecessor.token,
      revision: predecessor.nextRevision,
      instance: { version: predecessor.nextVersion },
    });
    const history = path.join(updaterRoot, "completed-daemon-updates-v1", predecessor.token);
    await fs.mkdir(history, { recursive: true, mode: 0o700 });
    await fs.writeFile(path.join(history, "receipt.json"), receipt, { mode: 0o600 });
    await fs.writeFile(path.join(updaterRoot, "applied-handoff-v1.json"), receipt, { mode: 0o600 });
  }
  await fs.writeFile(approved, prior, { mode: 0o600 });
  const priorApproval = { ...(await oid(approved)), sha256: dig("sha256", prior) };
  const offer = {
    schemaVersion: 1,
    approved: true,
    teamId: "A1B2C3D4E5",
    bundleId: "sh.paseo.local",
    candidateDigest: artifact.sha256,
    zipSha512: artifact.sha512,
    capability: {
      schemaVersion: 1,
      token: artifact.token,
      oldRevision: "b".repeat(40),
      nextRevision: artifact.revision,
      nextVersion: artifact.version,
      original: { version: "0.16.17" },
    },
  };
  const request = {
    updaterRoot,
    updaterIdentity,
    producerRoot,
    volumeIdentity: "fixture-volume",
    offer,
    attemptId: "attempt-AbCd12",
    priorApproval,
    ...(enrollLegacy ? { legacyPredecessor: predecessor } : {}),
  };
  const asarSha256 = "7".repeat(64);
  const requestInputs = {
    zipIdentity,
    signedApp: "original",
    extractedApp: "extract",
    sourceRevision: artifact.revision,
    nextRevision: artifact.revision,
    sourceTree: "c".repeat(40),
    asarSha256,
    predecessorRevision: offer.capability.oldRevision,
    nextVersion: artifact.version,
    buildVersion: artifact.build,
    approvalToken: artifact.token,
    zipSha256: artifact.sha256,
    zipSha512: artifact.sha512,
    bytes: artifact.bytes,
  };
  const evidence = {
    async verifyUpdaterRoot(root) {
      assert.equal(root, updaterRoot);
    },
    async readManagedInputs() {
      return requestInputs;
    },
    async verifyTeam(team) {
      assert.equal(team, offer.teamId);
    },
    async verifyBundle() {
      return {
        asarSha256,
        packagedVersion: { version: artifact.version, buildVersion: artifact.build },
      };
    },
    async verifyParity() {
      return 898;
    },
  };
  const events = [];
  const hooks = {
    afterIntent: async () => {},
    onFence: async () => {},
    authorize: true,
    ready: true,
  };
  let fence = false;
  const publisher = {
    async assertMountedRoot(root, id, vol) {
      assert.equal(root, updaterRoot);
      assert.deepEqual(id, updaterIdentity);
      assert.equal(vol, "fixture-volume");
    },
    async assertLiveAuthority(o) {
      assert.deepEqual(o, offer);
    },
    async assertDirectLegacyPredecessor(observed) {
      assert.ok(enrollLegacy);
      assert.deepEqual(observed, predecessor);
    },
    async assertVersionReaderReady(revision) {
      assert.equal(revision, offer.capability.oldRevision);
      if (!hooks.ready) throw Error("Installed executable does not support version references");
    },
    async authorizeExactOffer(p) {
      events.push("authorization");
      return hooks.authorize ? p.digest : "denied";
    },
    async withPublicationFence(_, inner) {
      assert.equal(fence, false);
      fence = true;
      const lock = path.join(updaterRoot, "provision.lock");
      await fs.writeFile(lock, '{"owner":"fixture"}', { mode: 0o600, flag: "wx" });
      try {
        await hooks.onFence();
        return await inner({
          async assertHeld() {
            assert.ok(fence);
          },
          async recordCommitIntent(info) {
            events.push("intent");
            assert.ok(info.reference && info.replacement);
            assert.equal(await fs.readFile(approved, "utf8"), prior);
            assert.equal(
              JSON.parse(await fs.readFile(reference, "utf8")).artifact.token,
              artifact.token,
            );
            await hooks.afterIntent();
          },
          async recordCommitted() {
            events.push("committed");
          },
        });
      } finally {
        await fs.unlink(lock).catch(() => {});
        fence = false;
      }
    },
  };
  const publish = async () => {
    const checked = await inspectVersionedOfferPublication(request, publisher, evidence);
    return publishReviewedVersionedOffer(
      { ...request, reviewedDigest: checked.digest },
      publisher,
      evidence,
    );
  };
  return {
    request,
    artifact,
    owner,
    candidate,
    approved,
    reference,
    prior,
    legacy,
    publisher,
    evidence,
    events,
    hooks,
    publish,
  };
}

test("ordinary pending replacement never inherits or recreates a predecessor ZIP", async (t) => {
  const f = await setup(t);
  const root = f.request.updaterRoot;
  const priorBase = JSON.parse(await fs.readFile(f.approved, "utf8"));
  f.request.supersedesPending = { installedApprovalSha256: f.request.priorApproval.sha256 };
  let exactChecks = 0;
  f.publisher.assertPendingSupersession = async (artifact) => {
    assert.deepEqual(artifact, f.artifact);
    const current = JSON.parse(await fs.readFile(f.approved, "utf8"));
    assert.deepEqual(current, priorBase);
    exactChecks++;
  };
  f.publisher.enrollInheritedLegacyPredecessor = async () => {
    assert.fail("Ordinary supersession must not create a legacy predecessor copy");
  };
  assert.equal((await f.publish()).state, "published-versioned-offer");
  assert.ok(exactChecks > 2, "the pending preimage was checked under the publication fence");
  assert.deepEqual(await fs.readdir(path.join(root, "candidates")), ["previous"]);
  assert.equal(await fs.readFile(f.legacy, "utf8"), "legacy stays");
});

test("canonical pinned reference precedes atomic approved pointer, retaining legacy", async (t) => {
  const f = await setup(t);
  assert.deepEqual(await f.publish(), {
    state: "published-versioned-offer",
    token: f.artifact.token,
    applyRequested: false,
  });
  assert.deepEqual(f.events, ["authorization", "intent", "committed"]);
  assert.deepEqual(JSON.parse(await fs.readFile(f.reference, "utf8")), {
    schemaVersion: 1,
    kind: "installed-version-reference",
    artifact: f.artifact,
  });
  assert.deepEqual(JSON.parse(await fs.readFile(f.approved, "utf8")), f.request.offer);
  assert.equal(await fs.readFile(f.legacy, "utf8"), "legacy stays");
});

test("existing reference is not adopted/overwritten even with a valid archive and review", async (t) => {
  const f = await setup(t);
  await fs.mkdir(path.dirname(f.reference), { mode: 0o700 });
  await fs.writeFile(f.reference, "existing", { mode: 0o600 });
  await assert.rejects(f.publish, /already claims this token/);
  assert.equal(await fs.readFile(f.reference, "utf8"), "existing");
  assert.equal(await fs.readFile(f.approved, "utf8"), f.prior);
  assert.deepEqual(f.events, ["authorization"]);
});

test("missing approval or incompatible installed reader never exposes a reference", async (t) => {
  const f = await setup(t);
  f.hooks.authorize = false;
  await assert.rejects(f.publish, /Independent exact/);
  await assert.rejects(fs.lstat(f.reference), { code: "ENOENT" });
  f.hooks.authorize = true;
  f.hooks.ready = false;
  await assert.rejects(f.publish, /does not support/);
  await assert.rejects(fs.lstat(f.reference), { code: "ENOENT" });
  assert.equal(await fs.readFile(f.approved, "utf8"), f.prior);
});

test("tampered vault bytes or forged storage-owner identity fail closed", async (t) => {
  const f = await setup(t);
  const old = await fs.readFile(f.candidate);
  await fs.writeFile(f.candidate, Buffer.alloc(old.length));
  await assert.rejects(f.publish, /archive\/owner/);
  await fs.writeFile(f.candidate, old);
  const owner = JSON.parse(await fs.readFile(f.owner, "utf8"));
  owner.archiveIdentity.ino = "0";
  await fs.writeFile(f.owner, JSON.stringify(owner));
  await assert.rejects(f.publish, /archive\/owner/);
  await assert.rejects(fs.lstat(f.reference), { code: "ENOENT" });
});

test("post-intent prior pointer race leaves old/foreign authority, never replaces it", async (t) => {
  const f = await setup(t);
  f.hooks.afterIntent = () => fs.writeFile(f.approved, '{"new":"foreign"}');
  await assert.rejects(f.publish, /preimage/);
  assert.equal(await fs.readFile(f.approved, "utf8"), '{"new":"foreign"}');
  assert.ok(await fs.stat(f.reference));
  assert.deepEqual(f.events, ["authorization", "intent"]);
});

test("near-commit reference substitution never changes approval", async (t) => {
  const f = await setup(t);
  f.hooks.afterIntent = () => fs.writeFile(f.reference, '{"foreign":true}');
  await assert.rejects(f.publish, /reference changed/);
  assert.equal(await fs.readFile(f.approved, "utf8"), f.prior);
  assert.deepEqual(f.events, ["authorization", "intent"]);
});

test("existing legacy token stays intact and blocks ambiguous version publication", async (t) => {
  const f = await setup(t);
  const legacyCollision = path.join(f.request.updaterRoot, "candidates", f.artifact.token);
  await fs.mkdir(legacyCollision, { mode: 0o700 });
  await fs.writeFile(path.join(legacyCollision, "candidate.zip"), "keep this too", { mode: 0o600 });
  await assert.rejects(f.publish, /already claims this token/);
  await assert.rejects(fs.lstat(f.reference), { code: "ENOENT" });
  assert.equal(await fs.readFile(f.approved, "utf8"), f.prior);
  assert.equal(
    await fs.readFile(path.join(legacyCollision, "candidate.zip"), "utf8"),
    "keep this too",
  );
});

test("post-intent archive loss never changes approval", async (t) => {
  const f = await setup(t);
  f.hooks.afterIntent = () => fs.unlink(f.candidate);
  await assert.rejects(f.publish, /Partial or foreign/);
  assert.equal(await fs.readFile(f.approved, "utf8"), f.prior);
  assert.deepEqual(f.events, ["authorization", "intent"]);
});

test("substituted physical provision fence cannot commit despite a nominal lease", async (t) => {
  const f = await setup(t);
  f.hooks.afterIntent = () =>
    fs.writeFile(path.join(f.request.updaterRoot, "provision.lock"), '{"owner":"other"}');
  await assert.rejects(f.publish, /native provision fence changed/);
  assert.equal(await fs.readFile(f.approved, "utf8"), f.prior);
  assert.deepEqual(f.events, ["authorization", "intent"]);
});

test("an exact native archive reader excludes the actual offer writer", async (t) => {
  const f = await setup(t);
  await withInstalledVersionArchiveLease(
    {
      deploymentRoot: f.request.updaterRoot,
      deploymentIdentity: f.request.updaterIdentity,
      operation: { kind: "read", token: f.artifact.token },
      assertCurrent: () => true,
    },
    async () => {
      await assert.rejects(f.publish(), /lease is busy/);
      await assert.rejects(fs.lstat(f.reference), { code: "ENOENT" });
      assert.equal(await fs.readFile(f.approved, "utf8"), f.prior);
    },
  );
  assert.equal((await f.publish()).state, "published-versioned-offer");
});

test("exact opt-in seals current legacy ownership under publisher fence, not a legacy reference", async (t) => {
  const f = await setup(t, true);
  const dir = path.join(f.request.updaterRoot, "legacy-retirement-v1");
  const oldRef = path.join(path.dirname(f.reference), f.request.legacyPredecessor.token + ".json");
  const witness = path.join(dir, f.artifact.token + ".json");
  f.hooks.afterIntent = async () => {
    const owner = JSON.parse(await fs.readFile(witness, "utf8"));
    assert.equal(owner.successorToken, f.artifact.token);
    assert.deepEqual(owner.predecessor, f.request.legacyPredecessor);
    assert.deepEqual(owner.zipIdentity, await oid(f.legacy));
    assert.equal(owner.approvalSha256, f.request.priorApproval.sha256);
  };
  f.hooks.authorize = false;
  await assert.rejects(f.publish(), /review is required/);
  await assert.rejects(fs.lstat(witness), { code: "ENOENT" });
  f.hooks.authorize = true;
  await f.publish();
  await assert.rejects(fs.lstat(oldRef), { code: "ENOENT" });
  assert.equal(await fs.readFile(f.legacy, "utf8"), "legacy stays");
});

test("reviewed pending supersession uses one CAS, keeps old history and refuses a stale recheck", async (t) => {
  const f = await setup(t, true);
  const pins = { proposalSha256: "a".repeat(64) };
  f.request.supersedesPending = pins;
  const oldReference = path.join(path.dirname(f.reference), "8".repeat(32) + ".json");
  await fs.mkdir(path.dirname(oldReference), { mode: 0o700 });
  await fs.writeFile(oldReference, "old-reference-history", { mode: 0o600 });
  let mayPublish = true;
  f.publisher.assertPendingSupersession = async (artifact) => {
    if (!mayPublish) throw Error("pending offer authority changed");
    assert.deepEqual(artifact, f.artifact);
    assert.equal(await fs.readFile(f.approved, "utf8"), f.prior);
  };
  let enrollmentAttempts = 0;
  f.publisher.enrollInheritedLegacyPredecessor = async (revalidate) => {
    await fs.access(path.join(f.request.updaterRoot, "provision.lock"));
    await fs.access(path.join(f.request.updaterRoot, ".version-archive-exclusive-v1.lock"));
    await revalidate();
    enrollmentAttempts++;
  };
  const approved = await inspectVersionedOfferPublication(f.request, f.publisher, f.evidence);
  assert.deepEqual(approved.context.supersedesPending, pins);
  const dto = { ...f.request, reviewedDigest: approved.digest };
  f.hooks.afterIntent = async () => {
    mayPublish = false;
  };
  await assert.rejects(
    publishReviewedVersionedOffer(dto, f.publisher, f.evidence),
    /pending offer authority changed/,
  );
  assert.equal(enrollmentAttempts, 1);
  assert.equal(await fs.readFile(f.approved, "utf8"), f.prior);
  assert.equal(await fs.readFile(oldReference, "utf8"), "old-reference-history");
  assert.equal(await fs.readFile(f.legacy, "utf8"), "legacy stays");

  // A fresh transaction gets a fresh artifact and reference; never replay the
  // previous fixture after commit intent, just as native packets are one use.
  const g = await setup(t, true);
  g.request.supersedesPending = pins;
  g.publisher.assertPendingSupersession = async () => {
    assert.equal(await fs.readFile(g.approved, "utf8"), g.prior);
  };
  g.publisher.enrollInheritedLegacyPredecessor = (revalidate) => revalidate();
  assert.deepEqual(await g.publish(), {
    state: "published-versioned-offer",
    token: g.artifact.token,
    applyRequested: false,
  });
  assert.deepEqual(g.events, ["authorization", "intent", "committed"]);
  assert.deepEqual(JSON.parse(await fs.readFile(g.approved, "utf8")), g.request.offer);
});

test("signed producer bundle checks finish sequentially before parity and publication", async (t) => {
  const f = await setup(t);
  const verify = f.evidence.verifyBundle;
  let running = false;
  let count = 0;
  f.evidence.verifyBundle = async (...args) => {
    assert.equal(
      running,
      false,
      "Do not block an outstanding plist read with another synchronous codesign",
    );
    running = true;
    ++count;
    await new Promise((resolve) => setImmediate(resolve));
    const result = await verify(...args);
    running = false;
    return result;
  };
  await inspectVersionedOfferPublication(f.request, f.publisher, f.evidence);
  assert.equal(count, 2);
  assert.equal(running, false);
  assert.equal(await fs.readFile(f.approved, "utf8"), f.prior);
});

async function splitFixture(t) {
  const f = await setup(t);
  const base = path.dirname(f.request.producerRoot);
  const root = path.join(base, "verification-spool");
  await fs.mkdir(root, { mode: 0o700 });
  const identity = await oid(root);
  f.request.verificationSpool = {
    root,
    identity,
    mount: "/Volumes/Fixture",
    volumeUuid: "fixture",
  };
  const input = f.evidence.readManagedInputs;
  f.evidence.readManagedInputs = async (query) => {
    assert.equal(query.updaterRoot, root);
    return input(query);
  };
  f.publisher.assertVerificationSpoolReady = async (spec) => {
    assert.deepEqual(spec, f.request.verificationSpool);
    return { spool: await oid(root), owner: "enrolled evidence anchor" };
  };
  const replace = async () => {
    await fs.rename(root, root + "-original");
    await fs.mkdir(root, { mode: 0o700 });
  };
  return { f, root, identity, replace };
}

test("separate exact verification spool never becomes the deployment root", async (t) => {
  const { f, identity } = await splitFixture(t);
  const review = await inspectVersionedOfferPublication(f.request, f.publisher, f.evidence);
  assert.equal(review.context.updaterRoot, f.request.updaterRoot);
  assert.deepEqual(review.context.verificationSpool, f.request.verificationSpool);
  assert.deepEqual(review.context.spoolAnchor.spool, identity);
  assert.equal((await f.publish()).state, "published-versioned-offer");
});

test("spool replacement at fence leaves no reference or approval change", async (t) => {
  const { f, replace } = await splitFixture(t);
  f.hooks.onFence = replace;
  await assert.rejects(f.publish(), /spool changed before publication/);
  await assert.rejects(fs.lstat(f.reference), { code: "ENOENT" });
  assert.equal(await fs.readFile(f.approved, "utf8"), f.prior);
  assert.deepEqual(f.events, ["authorization"]);
});

test("spool replacement after intent never commits the new approved pointer", async (t) => {
  const { f, replace } = await splitFixture(t);
  f.hooks.afterIntent = replace;
  await assert.rejects(f.publish(), /spool changed before publication/);
  assert.equal(await fs.readFile(f.approved, "utf8"), f.prior);
  assert.deepEqual(f.events, ["authorization", "intent"]);
});

test("legacy review context has no new fields, split requires the trusted port", async (t) => {
  const f = await setup(t);
  const before = await inspectVersionedOfferPublication(f.request, f.publisher, f.evidence);
  assert.equal(Object.hasOwn(before.context, "verificationSpool"), false);
  assert.equal(Object.hasOwn(before.context, "spoolAnchor"), false);
  f.request.verificationSpool = { root: f.request.updaterRoot };
  await assert.rejects(f.publish(), /Missing trusted version publisher port/);
});
