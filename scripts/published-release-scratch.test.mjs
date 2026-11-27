import assert from "node:assert/strict";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { createHash } from "node:crypto";
import {
  retirePublishedReleaseScratch,
  sealPublishedReleaseScratchRetirement,
} from "./published-release-scratch.mjs";
import { snapshotOwnedVerificationBundle } from "./owned-verification-extract.mjs";
import { readHistoricalCanonicalCustody } from "./native-direct-maintenance-custody.mjs";
import { adoptFinalizedDirectMaintenanceArchive } from "./direct-maintenance-archive-custody.mjs";
import {
  resolveInstalledVersionArchive,
  verifyVersionArchivePayload,
} from "../packages/server/src/server/installed-version-archive-reader.ts";
import {
  assertInstalledVersionArchiveLease,
  withInstalledVersionArchiveLease,
} from "../packages/server/src/server/installed-version-archive-lease.ts";

const sha = (text) => createHash("sha256").update(text).digest("hex");
const id = async (file) => {
  const s = await fs.lstat(file, { bigint: true });
  return { dev: String(s.dev), ino: String(s.ino) };
};
const put = (file, data) => fs.writeFile(file, JSON.stringify(data), { mode: 0o600 });
const exists = (file) =>
  fs.lstat(file).then(
    () => true,
    (e) => {
      if (e.code === "ENOENT") return false;
      throw e;
    },
  );

async function fixture(t, { unified = false, adopted = false } = {}) {
  const root = await fs.realpath(
    await fs.mkdtemp(path.join(os.tmpdir(), "paseo-published-scratch-fixture-")),
  );
  t.after(() => fs.rm(root, { recursive: true, force: true }));
  const artifact = {
    token: "a".repeat(32),
    version: "0.16.42",
    build: "20261124.10.0",
    revision: "f".repeat(40),
    sha256: sha("signed zip"),
    sha512: createHash("sha512").update("signed zip").digest("hex"),
    bytes: 10,
  };
  const producerRoot = path.join(root, "producer");
  const deploymentRoot = path.join(root, "internal", ".paseo-installed");
  const attemptId = "attempt-123ABC";
  const attempt = path.join(producerRoot, ".lab", "developer-id-attempts", attemptId);
  const verificationRoot = path.join(
    unified ? attempt : path.join(root, "external"),
    ".paseo-installed",
  );
  const enrolled = path.join(verificationRoot, "retention-scratch-v1", artifact.token);
  const extracted = path.join(enrolled, "extracted");
  const app = path.join(extracted, "Paseo.app");
  const original = path.join(attempt, "output", "mac-arm64", "Paseo.app");
  const zip = path.join(attempt, "candidate.zip");
  const canonical = path.join(
    deploymentRoot,
    "versions",
    artifact.version,
    artifact.build + "--" + artifact.token,
    "candidate.zip",
  );
  const retained = [app, original, zip];
  for (const location of [app, original, adopted ? deploymentRoot : path.dirname(canonical)])
    await fs.mkdir(location, { recursive: true, mode: 0o700 });
  for (const file of [
    ...(adopted ? [] : [canonical]),
    zip,
    path.join(app, "signed-payload"),
    path.join(original, "signed-payload"),
  ])
    await fs.writeFile(file, "signed zip", { mode: 0o600 });
  const expected = {
    token: artifact.token,
    candidateDigest: artifact.sha256,
    nextRevision: artifact.revision,
    nextVersion: artifact.version,
  };
  const snapshot = await snapshotOwnedVerificationBundle(app);
  await put(path.join(attempt, "managed-release-proof.json"), {
    id: attemptId,
    artifact: expected,
    signed: true,
    windowlessOriginal: true,
    windowlessExtracted: true,
    identicalPhysicalRecords: 3,
    archive: {
      sha256: artifact.sha256,
      sha512: artifact.sha512,
      bytes: artifact.bytes,
    },
    archiveIdentity: await id(zip),
    verifiedScratch: snapshot,
  });
  await put(path.join(enrolled, "owned-extract.json"), {
    kind: "verification-extract",
    archiveParityVerified: true,
    ...expected,
    entryIdentity: await id(enrolled),
    extractedIdentity: await id(extracted),
    ...snapshot,
  });
  if (unified) {
    await put(path.join(attempt, "producer-ownership.json"), {
      schema: 1,
      id: attemptId,
      root: producerRoot,
      attempt,
      storeIdentity: await id(path.dirname(attempt)),
      attemptIdentity: await id(attempt),
      binding: { approvalToken: artifact.token },
    });
    await fs.mkdir(path.join(attempt, "production"), { mode: 0o700 });
    await fs.writeFile(path.join(attempt, "production", "fixture.log"), "disposable");
    await fs.mkdir(path.join(producerRoot, "node_modules"), { mode: 0o700 });
    await fs.writeFile(path.join(producerRoot, "node_modules", "fixture"), "keep cached deps");
  }
  const deploymentIdentity = await id(deploymentRoot);
  const resolve = () =>
    resolveInstalledVersionArchive({
      updaterRoot: deploymentRoot,
      deploymentIdentity,
      expected: artifact,
    });
  const review = "c".repeat(64);
  let published;
  if (adopted) {
    const operation = { kind: "publish", token: artifact.token };
    published = await adoptFinalizedDirectMaintenanceArchive(
      {
        deploymentRoot,
        deploymentIdentity,
        artifact,
        sourceFile: zip,
        sourceIdentity: await id(zip),
        maintenanceDigest: review,
      },
      {
        assertFinalized: async () => true,
        withAdoptionFence: (_token, assertCurrent, run) =>
          withInstalledVersionArchiveLease(
            { deploymentRoot, deploymentIdentity, operation, assertCurrent },
            (lease) =>
              run(() =>
                assertInstalledVersionArchiveLease(lease, {
                  deploymentRoot,
                  operation,
                }),
              ),
          ),
        verifyVersionArchivePayload,
        resolveInstalledVersionArchive,
      },
    );
  } else {
    const referenceRoot = path.join(deploymentRoot, "version-references-v1");
    await fs.mkdir(referenceRoot, { mode: 0o700 });
    const referenceFile = path.join(referenceRoot, artifact.token + ".json");
    await put(referenceFile, {
      schemaVersion: 1,
      kind: "installed-version-reference",
      artifact,
    });
    const reference = {
      ...(await id(referenceFile)),
      sha256: sha(await fs.readFile(referenceFile)),
    };
    const archiveIdentity = await id(canonical);
    await put(path.join(path.dirname(canonical), "owner-v1.json"), {
      schemaVersion: 1,
      kind: "installed-version-archive",
      artifact,
      deploymentIdentity,
      archiveIdentity,
      slotIdentity: await id(path.dirname(canonical)),
      archiveRelativePath: path.relative(deploymentRoot, canonical),
    });
    published = {
      artifact,
      canonicalPath: canonical,
      archiveIdentity,
      deploymentIdentity,
      reference,
      review,
    };
  }
  const { archiveIdentity } = published;
  let leased = false,
    manifestChecks = 0,
    publishedChecks = 0;
  const ports = {
    withLease: async (run) => {
      assert.equal(leased, false);
      leased = true;
      try {
        return await withInstalledVersionArchiveLease(
          {
            deploymentRoot,
            deploymentIdentity,
            operation: { kind: "read", token: artifact.token },
            assertCurrent: async () => true,
          },
          run,
        );
      } finally {
        leased = false;
      }
    },
    assertPublished: async () => {
      assert.equal(leased, true);
      assert.deepEqual(await id(canonical), archiveIdentity);
      assert.equal(await fs.readFile(canonical, "utf8"), "signed zip");
      publishedChecks++;
      return published;
    },
    verifyProducer: async () => {
      manifestChecks++;
      for (const file of retained) assert.ok(await exists(file));
      return retained;
    },
    inUse: async () => false,
    sealRetirement: async (witness) => {
      await ports.assertPublished();
      return sealPublishedReleaseScratchRetirement(deploymentRoot, witness);
    },
  };
  const spec = {
    producerRoot,
    verificationRoot,
    deploymentRoot,
    attemptId,
    artifact,
  };
  const run = () => retirePublishedReleaseScratch(spec, ports);
  const witness = path.join(
    deploymentRoot,
    "published-scratch-retirements-v1",
    artifact.token + ".json",
  );
  return {
    run,
    spec,
    published,
    retained,
    ports,
    attempt,
    producerRoot,
    canonical,
    witness,
    resolve,
    manifestChecks: () => manifestChecks,
    publishedChecks: () => publishedChecks,
  };
}

test("after exact publication one ZIP remains canonical and readable; all three scratch copies retire exactly once", async (t) => {
  const f = await fixture(t);
  assert.equal((await f.run()).state, "published-scratch-retired");
  for (const file of f.retained) assert.equal(await exists(file), false);
  assert.equal(await fs.readFile(f.canonical, "utf8"), "signed zip");
  const official = await f.resolve();
  assert.equal(official.storage, "versioned");
  assert.equal(official.directory, path.dirname(f.canonical));
  await official.assertReferenceUnchanged();
  assert.equal((await f.run()).state, "published-scratch-retired");
  assert.equal(f.manifestChecks(), 1);
  assert.ok(f.publishedChecks() > 5);
  assert.ok(await exists(f.witness));
});

test("interrupted removal resumes only the exact original subset; late users and reappearing names are protected", async (t) => {
  const f = await fixture(t);
  let first = true;
  f.ports.remove = async (file, isDirectory) => {
    if (first) {
      first = false;
      await fs.unlink(path.join(file, "signed-payload"));
      throw Error("interrupted");
    }
    if (isDirectory) await fs.rm(file, { recursive: true });
    else await fs.unlink(file);
  };
  await assert.rejects(f.run(), /interrupted/);
  assert.equal(await exists(f.witness), false);
  const quarantined = path.join(path.dirname(f.retained[0]), ".published-retire-verification-app");
  f.ports.inUse = async (file) => file === quarantined;
  assert.equal((await f.run()).state, "retained-in-use");
  f.ports.inUse = async () => false;
  await fs.writeFile(path.join(quarantined, "foreign"), "foreign");
  await assert.rejects(f.run(), /changed or unowned entry/);
  await fs.unlink(path.join(quarantined, "foreign"));
  assert.equal((await f.run()).state, "published-scratch-retired");
  await fs.writeFile(f.retained[2], "foreign producer file");
  await assert.rejects(f.run(), /changed before quarantine/);
  assert.equal(await fs.readFile(f.retained[2], "utf8"), "foreign producer file");
});

test("no publishing evidence or changed canonical signed ZIP grants no scratch mutation", async (t) => {
  const f = await fixture(t);
  const published = f.ports.assertPublished;
  f.ports.assertPublished = async () => {
    throw Error("not-published");
  };
  await assert.rejects(f.run(), /not-published/);
  f.ports.assertPublished = published;
  await fs.writeFile(f.canonical, "tampered ZIP");
  await assert.rejects(f.run());
  for (const file of f.retained) assert.ok(await exists(file));
  assert.equal(await exists(f.witness), false);
});

test("managed nested spool retires the entire single attempt; canonical reader does not depend on external producer", async (t) => {
  const f = await fixture(t, { unified: true });
  assert.equal((await f.run()).state, "published-scratch-retired");
  assert.equal(await exists(f.attempt), false);
  assert.equal(
    await exists(path.join(path.dirname(f.attempt), ".retiring-" + path.basename(f.attempt))),
    false,
  );
  assert.equal(
    await fs.readFile(path.join(f.producerRoot, "node_modules", "fixture"), "utf8"),
    "keep cached deps",
  );
  assert.equal((await f.run()).state, "published-scratch-retired");
  assert.equal(f.manifestChecks(), 1);
  await fs.rename(f.producerRoot, f.producerRoot + "-disconnected");
  const official = await f.resolve();
  assert.equal(official.storage, "versioned");
  assert.equal(
    await fs.readFile(path.join(official.directory, "candidate.zip"), "utf8"),
    "signed zip",
  );
  const witness = JSON.parse(await fs.readFile(f.witness, "utf8"));
  assert.equal(witness.kind, "published-scratch-retirement");
  assert.equal(witness.archiveIdentity.ino, (await id(f.canonical)).ino);
});

test("finalized direct adoption uses the official archive reader after removing its whole exact attempt", async (t) => {
  const f = await fixture(t, { unified: true, adopted: true });
  assert.equal((await f.run()).state, "published-scratch-retired");
  assert.equal(await exists(f.attempt), false);
  assert.equal((await f.run()).state, "published-scratch-retired");
  await fs.rename(f.producerRoot, f.producerRoot + "-disconnected");
  const retained = await f.resolve();
  assert.equal(retained.storage, "versioned");
  assert.equal(
    await fs.readFile(path.join(retained.directory, "candidate.zip"), "utf8"),
    "signed zip",
  );
  assert.equal((await id(f.canonical)).ino, retained.archiveIdentity.ino);
});

test("unified exact retirement resumes after interruption during removal without a second producer", async (t) => {
  const f = await fixture(t, { unified: true });
  f.ports.remove = async (detached) => {
    await fs.unlink(path.join(detached, "producer-ownership.json"));
    throw Error("interrupted fixture remove");
  };
  await assert.rejects(f.run(), /interrupted fixture remove/);
  assert.equal(await exists(f.attempt), false);
  assert.equal(await exists(f.witness), false);
  delete f.ports.remove;
  assert.equal((await f.run()).state, "published-scratch-retired");
  assert.equal(f.manifestChecks(), 1);
  assert.equal(await exists(f.witness), true);
});

test("whole-attempt retire refuses an alien sibling and refuses currently used attempt", async (t) => {
  const f = await fixture(t, { unified: true });
  const unrelated = path.join(f.attempt, "retained-work");
  await fs.writeFile(unrelated, "unrelated");
  await assert.rejects(f.run(), /Unexpected top-level entry/);
  assert.equal(await fs.readFile(unrelated, "utf8"), "unrelated");
  await fs.unlink(unrelated);
  f.ports.inUse = async () => true;
  assert.equal((await f.run()).state, "retained-in-use");
  assert.equal(await exists(f.attempt), true);
  assert.equal(await exists(f.witness), false);
  f.ports.inUse = async () => false;
  assert.equal((await f.run()).state, "published-scratch-retired");
});

test("new files discovered during the last whole-attempt use check are preserved", async (t) => {
  const f = await fixture(t, { unified: true });
  const intruder = path.join(f.attempt, "production", "foreign-late.txt");
  f.ports.inUse = async () => {
    await fs.writeFile(intruder, "keep");
    return false;
  };
  await assert.rejects(f.run(), /quarantine preimage changed/);
  assert.equal(await fs.readFile(intruder, "utf8"), "keep");
  assert.equal(await exists(f.witness), false);
  assert.equal(await exists(f.canonical), true);
});

test("a missing attempt after planning does not imply an observed quarantine", async (t) => {
  const f = await fixture(t, { unified: true });
  f.ports.inUse = async () => true;
  assert.equal((await f.run()).state, "retained-in-use");
  await fs.rename(f.attempt, f.attempt + "-unexpected");
  await assert.rejects(f.run(), /Missing exact durable quarantine proof/);
  assert.equal(await exists(f.witness), false);
  assert.equal(await exists(f.canonical), true);
});

test("historical direct custody needs both official ZIPs before it can bind or retire", async (t) => {
  const f = await fixture(t, { unified: true, adopted: true });
  const { deploymentRoot, artifact } = f.spec;
  const binding = {
    deploymentRoot,
    deploymentIdentity: await id(deploymentRoot),
    artifact,
    maintenanceDigest: f.published.review,
  };
  const input = path.join(f.producerRoot, "new-source.zip");
  const bytes = "verified successor fixture";
  await fs.writeFile(input, bytes, { mode: 0o600 });
  const successor = {
    token: "9".repeat(32),
    revision: "d".repeat(40),
    version: "0.16.45",
    build: "20261125.3.0",
    sha256: sha(bytes),
    sha512: createHash("sha512").update(bytes).digest("hex"),
    bytes: Buffer.byteLength(bytes),
  };
  const read = () =>
    readHistoricalCanonicalCustody({
      proof: binding,
      successor: { ...successor, predecessorRevision: artifact.revision },
      assertHeld: async () => {},
    });
  await assert.rejects(read());
  assert.equal(await exists(f.attempt), true);
  const staged = await adoptFinalizedDirectMaintenanceArchive(
    {
      ...binding,
      artifact: successor,
      sourceFile: input,
      sourceIdentity: await id(input),
    },
    {
      assertFinalized: async () => true,
      withAdoptionFence: (_token, _assert, run) => run(async () => {}),
      verifyVersionArchivePayload,
      resolveInstalledVersionArchive,
    },
  );
  const proof = await read();
  await proof.assertSuccessorArchive();
  assert.deepEqual(proof.published, f.published);
  await fs.rename(staged.canonicalPath, staged.canonicalPath + ".displaced");
  await assert.rejects(proof.assertSuccessorArchive());
  assert.equal(await exists(f.attempt), true);
  assert.equal(await fs.readFile(f.canonical, "utf8"), "signed zip");
});
