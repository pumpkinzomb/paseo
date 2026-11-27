import assert from "node:assert/strict";
import test from "node:test";
import os from "node:os";
import path from "node:path";
import fs from "node:fs/promises";
import { createHash } from "node:crypto";
import { resolveInstalledVersionArchive } from "../packages/server/src/server/installed-version-archive-reader.ts";
import { enrollLegacyDirectPredecessor } from "../packages/server/src/server/installed-legacy-predecessor.ts";
import { promoteInstalledVersionArchive } from "./installed-version-promotion.mjs";
import {
  assertVersionReaderManifest,
  assertSplitVerificationSpoolScope,
  assertFixedDirectLegacyPredecessor,
  captureFixedDirectLegacyPredecessor,
  capturePendingLegacyPredecessor,
  inspectPendingVersionedSupersession,
  readerFiles,
  versionReaderMarker,
  withNativeVersionPublicationFence,
} from "./native-versioned-offer-publisher.mjs";

test("old signed distribution needs legacy transition; exact installed reader can use the new offer", () => {
  const expected = {
    revision: "a".repeat(40),
    version: "0.16.18",
    readerDigests: Object.fromEntries(readerFiles.map((f) => [f, "b".repeat(64)])),
  };
  const app = {
    version: expected.version,
    paseoDistribution: {
      schemaVersion: 1,
      channel: "local",
      updatePolicy: "local-only",
      sourceRevision: expected.revision,
    },
  };
  assert.throws(
    () => assertVersionReaderManifest(app, expected, expected.readerDigests),
    /legacy bootstrap/,
  );
  // This simulates the manifest observed only *after* the ordinary legacy offer
  // has been applied and native signature/ASAR/live receipt were verified.
  app.paseoDistribution.versionArchiveReader = versionReaderMarker;
  assert.doesNotThrow(() => assertVersionReaderManifest(app, expected, expected.readerDigests));
  assert.throws(
    () =>
      assertVersionReaderManifest(
        app,
        { ...expected, revision: "d".repeat(40) },
        expected.readerDigests,
      ),
    /legacy bootstrap/,
  );
  assert.throws(
    () =>
      assertVersionReaderManifest(app, expected, {
        ...expected.readerDigests,
        [readerFiles[0]]: "6".repeat(64),
      }),
    /reader.*bytes/,
  );
});

async function fixture(t) {
  const parent = await fs.mkdtemp(
    path.join(await fs.realpath(os.tmpdir()), "version-publisher-native-"),
  );
  t.after(() => fs.rm(parent, { recursive: true, force: true }));
  const root = path.join(parent, "updater"),
    packet = path.join(parent, "packet");
  for (const p of [root, packet]) await fs.mkdir(p, { mode: 0o700 });
  const id = async (p) => {
    const s = await fs.lstat(p, { bigint: true });
    return { dev: String(s.dev), ino: String(s.ino) };
  };
  return {
    root,
    packet,
    rootIdentity: await id(root),
    packetIdentity: await id(packet),
    state: path.join(packet, "publisher-state"),
    reviewedDigest: "b".repeat(64),
    arm: "a".repeat(64),
  };
}

test("native provision inode gates durable publication and makes packet one-use", async (t) => {
  const s = await fixture(t),
    lock = path.join(s.root, "provision.lock");
  await withNativeVersionPublicationFence(s, async (lease) => {
    await lease.assertHeld();
    const linked = await fs.lstat(lock),
      privateCopy = await fs.lstat(path.join(s.state, "provision.fence"));
    assert.equal(linked.ino, privateCopy.ino);
    assert.equal(linked.nlink, 2);
    await lease.recordCommitIntent({ review: s.reviewedDigest });
    await lease.recordCommitted({ review: s.reviewedDigest });
  });
  await assert.rejects(fs.lstat(lock), { code: "ENOENT" });
  await assert.rejects(() => withNativeVersionPublicationFence(s, () => assert.fail("replayed")), {
    code: "EEXIST",
  });
  await fs.access(path.join(s.state, "committed.json"));
  await fs.access(path.join(s.state, "released.json"));
});

test("uncertain committed-intent failure retains exact fence and fails closed on retry", async (t) => {
  const s = await fixture(t),
    lock = path.join(s.root, "provision.lock");
  await assert.rejects(
    () =>
      withNativeVersionPublicationFence(s, async (lease) => {
        await lease.recordCommitIntent({ review: s.reviewedDigest });
        throw Error("synthetic crash after intent");
      }),
    /synthetic crash/,
  );
  await fs.access(lock);
  await fs.access(path.join(s.state, "approval-publish-intent.json"));
  await assert.rejects(fs.lstat(path.join(s.state, "released.json")), { code: "ENOENT" });
  await assert.rejects(
    () => withNativeVersionPublicationFence(s, () => assert.fail("replayed")),
    /transition already exists/,
  );
});

test("failed before intent releases only exact own fence, never a foreign fence", async (t) => {
  const s = await fixture(t),
    lock = path.join(s.root, "provision.lock");
  await fs.writeFile(lock, "foreign", { mode: 0o600 });
  await assert.rejects(
    () => withNativeVersionPublicationFence(s, () => assert.fail("borrowed")),
    /transition already exists/,
  );
  assert.equal(await fs.readFile(lock, "utf8"), "foreign");
  await fs.unlink(lock);
  await assert.rejects(
    () =>
      withNativeVersionPublicationFence(s, async () => {
        throw Error("synthetic early failure");
      }),
    /synthetic early failure/,
  );
  await assert.rejects(fs.lstat(lock), { code: "ENOENT" });
  await fs.access(path.join(s.state, "released.json"));
});

test("legacy transition uses only legacy slot, then exact different token can resolve versioned", async (t) => {
  const scope = await fixture(t);
  const { root: updaterRoot, rootIdentity: deploymentIdentity, packet } = scope;
  const digest = (algorithm, bytes) => createHash(algorithm).update(bytes).digest("hex");
  const packageJson = {
    version: "0.16.17",
    paseoDistribution: {
      schemaVersion: 1,
      channel: "local",
      updatePolicy: "local-only",
      sourceRevision: "c".repeat(40),
    },
  };
  const prior = { revision: "c".repeat(40), version: "0.16.17" };
  assert.throws(() => assertVersionReaderManifest(packageJson, prior, {}), /legacy bootstrap/);

  const bootstrap = Buffer.from("legacy reader-aware transition from .17 to .18");
  const legacy = {
    token: "1".repeat(32),
    revision: "d".repeat(40),
    version: "0.16.18",
    sha256: digest("sha256", bootstrap),
    sha512: digest("sha512", bootstrap),
  };
  const candidate = path.join(updaterRoot, "candidates", legacy.token);
  await fs.mkdir(candidate, { recursive: true, mode: 0o700 });
  await fs.writeFile(path.join(candidate, "candidate.zip"), bootstrap, { mode: 0o600 });
  assert.equal(
    (await resolveInstalledVersionArchive({ updaterRoot, expected: legacy })).storage,
    "legacy",
  );
  await assert.rejects(fs.lstat(path.join(updaterRoot, "version-references-v1")), {
    code: "ENOENT",
  });

  // Fixture substitutes observed post-Apply metadata only; native verification
  // is a required external prerequisite, not simulated as real signing.
  packageJson.version = legacy.version;
  packageJson.paseoDistribution.sourceRevision = legacy.revision;
  packageJson.paseoDistribution.versionArchiveReader = versionReaderMarker;
  const readerDigests = Object.fromEntries(readerFiles.map((f) => [f, digest("sha256", f)]));
  assertVersionReaderManifest(packageJson, { ...legacy, readerDigests }, readerDigests);

  const next = Buffer.from("separate successor");
  const artifact = {
    token: "2".repeat(32),
    revision: "e".repeat(40),
    version: "0.16.19",
    build: "20261121.3.0",
    sha256: digest("sha256", next),
    sha512: digest("sha512", next),
    bytes: next.length,
  };
  const sourceFile = path.join(packet, "producer.zip");
  await fs.writeFile(sourceFile, next, { mode: 0o600 });
  const source = await fs.lstat(sourceFile, { bigint: true });
  await promoteInstalledVersionArchive({
    deploymentRoot: updaterRoot,
    deploymentIdentity,
    artifact,
    sourceFile,
    sourceIdentity: { dev: String(source.dev), ino: String(source.ino) },
  });
  const refs = path.join(updaterRoot, "version-references-v1");
  await fs.mkdir(refs, { mode: 0o700 });
  await fs.writeFile(
    path.join(refs, artifact.token + ".json"),
    JSON.stringify({ schemaVersion: 1, kind: "installed-version-reference", artifact }),
    { mode: 0o600 },
  );
  assert.equal(
    (await resolveInstalledVersionArchive({ updaterRoot, expected: artifact })).storage,
    "versioned",
  );
  assert.equal(
    (await resolveInstalledVersionArchive({ updaterRoot, expected: legacy })).storage,
    "legacy",
  );
});

async function installedLegacy(t) {
  const scope = await fixture(t),
    { root } = scope;
  const hash = (bytes, algorithm = "sha256") => createHash(algorithm).update(bytes).digest("hex");
  const material = Buffer.from("fixture: finalized legacy .18 signed archive bytes");
  const token = "a".repeat(32),
    revision = "b".repeat(40);
  const reader = { version: "0.16.18", revision, teamId: "A1B2C3D4E5" };
  const retainedReceipt = {
    schemaVersion: 1,
    token,
    revision,
    instance: { version: reader.version },
  };
  const old = {
    schemaVersion: 1,
    approved: true,
    bundleId: "sh.paseo.local",
    teamId: reader.teamId,
    candidateDigest: hash(material),
    zipSha512: hash(material, "sha512"),
    capability: { schemaVersion: 1, token, nextRevision: revision, nextVersion: reader.version },
  };
  const historical = path.join(root, "completed-daemon-updates-v1", token);
  const legacy = path.join(root, "candidates", token);
  for (const dir of [historical, legacy]) await fs.mkdir(dir, { recursive: true, mode: 0o700 });
  const approval = path.join(root, "approved-update.json"),
    zip = path.join(legacy, "candidate.zip");
  for (const [p, bytes] of [
    [approval, JSON.stringify(old)],
    [zip, material],
    [path.join(root, "applied-handoff-v1.json"), JSON.stringify(retainedReceipt)],
    [path.join(historical, "receipt.json"), JSON.stringify(retainedReceipt)],
  ])
    await fs.writeFile(p, bytes, { mode: 0o600 });
  const s = await fs.lstat(approval, { bigint: true });
  const proposal = {
    updaterIdentity: scope.rootIdentity,
    retainedReceipt,
    reader,
    priorApproval: { dev: String(s.dev), ino: String(s.ino), sha256: hash(JSON.stringify(old)) },
    offer: { capability: { token: "c".repeat(32) } },
  };
  return { ...scope, proposal, approval, zip, material };
}

test("native packet captures read-only exact official legacy bytes and asserts the pinned witness", async (t) => {
  const f = await installedLegacy(t);
  const proof = await captureFixedDirectLegacyPredecessor(f.root, f.proposal);
  const packet = { ...f.proposal, ...proof };
  await assertFixedDirectLegacyPredecessor(f.root, packet, packet.legacyPredecessor);
  assert.deepEqual(await fs.readFile(f.zip), f.material);
  await assert.rejects(fs.lstat(path.join(f.root, "legacy-retirement-v1")), { code: "ENOENT" });
  await assert.rejects(
    assertFixedDirectLegacyPredecessor(
      f.root,
      {
        ...packet,
        legacyPredecessor: { ...packet.legacyPredecessor, path: f.zip },
      },
      packet.legacyPredecessor,
    ),
    /exact fixed legacy/i,
  );
  await assert.rejects(
    assertFixedDirectLegacyPredecessor(
      f.root,
      {
        ...packet,
        offer: { capability: { token: "f".repeat(32) } },
      },
      packet.legacyPredecessor,
    ),
    /exact fixed legacy/i,
  );
});

test("native predecessor port refuses official preimage or same-byte ZIP inode substitution", async (t) => {
  const f = await installedLegacy(t);
  const proof = await captureFixedDirectLegacyPredecessor(f.root, f.proposal);
  const packet = { ...f.proposal, ...proof };
  await fs.rename(f.zip, f.zip + ".previous");
  await fs.writeFile(f.zip, f.material, { mode: 0o600 });
  await assert.rejects(
    assertFixedDirectLegacyPredecessor(f.root, packet, packet.legacyPredecessor),
    /no longer matches/,
  );
  await fs.writeFile(f.approval, "{}", { mode: 0o600 });
  await assert.rejects(
    assertFixedDirectLegacyPredecessor(f.root, packet, packet.legacyPredecessor),
    /preimage|prior approval/i,
  );
  await assert.rejects(fs.lstat(path.join(f.root, "legacy-retirement-v1")), { code: "ENOENT" });
});

for (const base of ["sealed-legacy", "canonical-versioned"])
  test(
    "supersession proves exact " + base + " prior, same-version higher build, without writes",
    async (t) => {
      const f = await installedLegacy(t);
      const digest = (bytes, alg = "sha256") => createHash(alg).update(bytes).digest("hex");
      const write = (file, value) => fs.writeFile(file, JSON.stringify(value), { mode: 0o600 });
      const stat = async (file) => {
        const s = await fs.lstat(file, { bigint: true });
        return { dev: String(s.dev), ino: String(s.ino) };
      };
      const snapshot = async (file) => ({
        ...(await stat(file)),
        sha256: digest(await fs.readFile(file)),
      });
      const { root, packet, state, rootIdentity: deploymentIdentity } = f;
      const payload = Buffer.from("signed pending .19 fixture");
      const oldToken = f.proposal.offer.capability.token;
      const pending = {
        token: oldToken,
        revision: "d".repeat(40),
        version: "0.16.19",
        build: "20261121.3.0",
        sha256: digest(payload),
        sha512: digest(payload, "sha512"),
        bytes: payload.length,
      };
      const prior = {
        ...f.proposal,
        schemaVersion: 1,
        kind: "private-versioned-offer-proposal",
        descriptorSha256: "a".repeat(64),
        publicationDigest: "f".repeat(64),
        offer: {
          schemaVersion: 1,
          approved: true,
          candidateDigest: pending.sha256,
          zipSha512: pending.sha512,
          capability: {
            token: oldToken,
            oldRevision: f.proposal.reader.revision,
            nextVersion: pending.version,
            nextRevision: pending.revision,
            original: f.proposal.retainedReceipt.instance,
          },
        },
      };
      if (base === "sealed-legacy") {
        Object.assign(prior, await captureFixedDirectLegacyPredecessor(root, prior));
        await enrollLegacyDirectPredecessor(
          {
            root,
            deploymentIdentity,
            successorToken: oldToken,
            predecessor: prior.legacyPredecessor,
          },
          prior.priorApproval.sha256,
          async () => {},
        );
      }
      const sourceFile = path.join(packet, "signed-fixture.zip");
      await fs.writeFile(sourceFile, payload, { mode: 0o600 });
      await promoteInstalledVersionArchive({
        deploymentRoot: root,
        deploymentIdentity,
        sourceFile,
        sourceIdentity: await stat(sourceFile),
        artifact: pending,
      });
      const refs = path.join(root, "version-references-v1");
      const ref = path.join(refs, oldToken + ".json");
      for (const dir of [refs, state, path.join(root, "daemon-update-v1")])
        await fs.mkdir(dir, { mode: 0o700 });
      await write(ref, {
        schemaVersion: 1,
        kind: "installed-version-reference",
        artifact: pending,
      });
      // Model the original native CAS's new inode; only the independent receipt
      // remains the authoritative record of the still-running .18 version.
      const stagedApproval = path.join(root, "approval-test.json");
      await write(stagedApproval, prior.offer);
      await fs.rename(stagedApproval, f.approval);
      const replacement = await snapshot(f.approval);
      const committed = {
        review: prior.publicationDigest,
        reference: await snapshot(ref),
        replacement,
      };
      const priorPacket = path.join(packet, "canonical-versioned-offer-proposal.json");
      await write(priorPacket, prior);
      const intent = path.join(state, "approval-publish-intent.json");
      const commit = path.join(state, "committed.json");
      const released = path.join(state, "released.json");
      await write(intent, { ...committed, prior: prior.priorApproval });
      await write(commit, committed);
      await write(released, { review: prior.publicationDigest, schemaVersion: 1, committed: true });
      const successor = {
        ...pending,
        token: "e".repeat(32),
        revision: "f".repeat(40),
        build: "20261121.4.0",
      };
      const next = {
        ...prior,
        priorApproval: replacement,
        offer: {
          ...prior.offer,
          candidateDigest: "0".repeat(64),
          capability: {
            ...prior.offer.capability,
            token: successor.token,
            nextRevision: successor.revision,
          },
        },
        supersedesPending: {
          proposalSha256: (await snapshot(priorPacket)).sha256,
          intentSha256: (await snapshot(intent)).sha256,
          commitSha256: (await snapshot(commit)).sha256,
          releaseSha256: (await snapshot(released)).sha256,
          installedApprovalSha256: prior.priorApproval.sha256,
          ...(base === "canonical-versioned"
            ? {
                versionedBase: {
                  reference: { dev: "1", ino: "2", sha256: "a".repeat(64) },
                  archiveIdentity: { dev: "1", ino: "3" },
                },
              }
            : {}),
        },
      };
      const observed = await inspectPendingVersionedSupersession(root, next, packet, successor);
      if (base === "sealed-legacy") {
        assert.deepEqual(observed, prior.legacyPredecessorWitness);
        assert.deepEqual(
          (await capturePendingLegacyPredecessor(root, next, packet)).legacyPredecessorWitness,
          { ...prior.legacyPredecessorWitness, successorToken: successor.token },
        );
      } else {
        assert.deepEqual(observed, {
          kind: "pending-versioned-base-proof",
          installedApprovalSha256: prior.priorApproval.sha256,
        });
        await assert.rejects(
          inspectPendingVersionedSupersession(
            root,
            {
              ...next,
              legacyPredecessor: { nextVersion: "0.16.18" },
            },
            packet,
            successor,
          ),
          /journal/,
        );
      }
      assert.deepEqual(await snapshot(f.approval), replacement);
      assert.deepEqual(await fs.readFile(f.zip), f.material);
      await assert.rejects(
        fs.lstat(path.join(root, "legacy-retirement-v1", successor.token + ".json")),
        { code: "ENOENT" },
      );
      for (const build of ["20261121.3.0", "20261121.2.0", "bogus"]) {
        await assert.rejects(
          inspectPendingVersionedSupersession(root, next, packet, { ...successor, build }),
          /higher Apple build/,
        );
      }
      const active = path.join(root, "daemon-update-v1", "in-progress");
      await fs.mkdir(active);
      await assert.rejects(
        inspectPendingVersionedSupersession(root, next, packet, successor),
        /Active installed handoff/,
      );
      await fs.rmdir(active);
      await write(commit, { ...committed, review: "0".repeat(64) });
      await assert.rejects(
        inspectPendingVersionedSupersession(root, next, packet, successor),
        /journal/,
      );
    },
  );

test("external verification root is independently bound to the exact producer sibling", () => {
  const mount = "/Volumes/Fixture";
  const sourceParent = mount + "/Paseo/dependency-releases/trusted-1";
  const producerRoot = sourceParent + "/source";
  const spec = {
    mount,
    volumeUuid: "08315DA0-AC70-44F5-8304-EBE00E5A88EF",
    root: sourceParent + "/.paseo-installed",
    identity: { dev: "17", ino: "2" },
    operator: { root: "/tmp/operator", revision: "a".repeat(40), tree: "b".repeat(40) },
  };
  const updaterIdentity = { dev: "9", ino: "3" };
  assert.doesNotThrow(() =>
    assertSplitVerificationSpoolScope(
      { producerRoot, verificationSpool: spec },
      { updaterIdentity, verificationSpool: spec },
    ),
  );
  assert.doesNotThrow(() =>
    assertSplitVerificationSpoolScope({ producerRoot }, { updaterIdentity }),
  );
  const attemptId = "attempt-123ABC";
  const nested = {
    ...spec,
    root: path.join(producerRoot, ".lab", "developer-id-attempts", attemptId, ".paseo-installed"),
  };
  assert.doesNotThrow(() =>
    assertSplitVerificationSpoolScope(
      { producerRoot, verificationSpool: nested },
      { updaterIdentity, verificationSpool: nested, attemptId },
    ),
  );
  assert.throws(
    () =>
      assertSplitVerificationSpoolScope(
        { producerRoot, verificationSpool: nested },
        { updaterIdentity, verificationSpool: nested, attemptId: "attempt-456ABC" },
      ),
    /independently pinned external producer/,
  );
  for (const wrong of [
    { ...spec, root: mount + "/verification-spool" },
    { ...spec, mount: "/tmp/Fixture" },
    { ...spec, identity: { dev: updaterIdentity.dev, ino: "2" } },
    { ...spec, volumeUuid: "unverified-volume" },
  ]) {
    assert.throws(
      () =>
        assertSplitVerificationSpoolScope(
          { producerRoot, verificationSpool: wrong },
          { updaterIdentity, verificationSpool: wrong },
        ),
      /independently pinned external producer/,
    );
  }
  assert.throws(
    () =>
      assertSplitVerificationSpoolScope(
        { producerRoot },
        { updaterIdentity, verificationSpool: spec },
      ),
    /independently pinned external producer/,
  );
});

test("v2 exact registered external root can differ from historical layout without widening custody", () => {
  const mount = "/Volumes/Fixture";
  const releases = mount + "/Paseo/my-registered-releases";
  const producerRoot = releases + "/release-ABC/source";
  const volumeUuid = "08315DA0-AC70-44F5-8304-EBE00E5A88EF";
  const attemptId = "attempt-123ABC";
  const root = path.join(
    producerRoot,
    ".lab",
    "developer-id-attempts",
    attemptId,
    ".paseo-installed"
  );
  const spec = {
    mount,
    volumeUuid,
    root,
    identity: { dev: "17", ino: "2" },
    operator: {
      root: "/tmp/operator",
      revision: "a".repeat(40),
      tree: "b".repeat(40),
    },
    registration: {
      schemaVersion: 2,
      projectId: "prj_fixture",
      repository: "/fixture/canonical",
      git: { common: "/fixture/canonical/.git", dev: "9", ino: "4" },
      storageRevision: 1,
      locationId: "fixture",
      storage: {
        mount,
        volumeUuid,
        worktreesRoot: mount + "/Paseo/worktrees",
        releases,
      },
      releasesIdentity: { dev: "17", ino: "3" },
    },
  };
  const check = (s, independent = s) =>
    assertSplitVerificationSpoolScope(
      { producerRoot, verificationSpool: independent },
      {
        attemptId,
        updaterIdentity: { dev: "9", ino: "6" },
        verificationSpool: s,
      }
    );
  assert.doesNotThrow(() => check(spec));
  const mismatch = {
    ...spec,
    registration: { ...spec.registration, storageRevision: 2 },
  };
  assert.throws(
    () => check(mismatch, spec),
    /independently pinned external producer/
  );
  assert.throws(
    () =>
      check({
        ...spec,
        root: path.join(path.dirname(producerRoot), ".paseo-installed"),
      }),
    /independently pinned external producer/
  );
  assert.throws(
    () =>
      check({
        ...spec,
        registration: {
          ...spec.registration,
          releasesIdentity: { dev: "23", ino: "3" },
        },
      }),
    /independently pinned external producer/
  );
});
