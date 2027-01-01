import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import {
  assertOfferUsesManagedInputs,
  enrollManagedVerificationExtract,
  isOlderManagedProducerJob,
  managedReviewInputs,
  prepareManagedLocalRelease,
  prepareManagedProjectRelease,
  missingElectronHelperFailure,
  staleBundleNameHarness,
  retainInterruptedSigningAttempt,
  stageManagedReleaseArchive,
} from "./prepare-managed-local-release.mjs";
import { verifyPhysicalBundleParity } from "./local-release-verification.mjs";
import { verifyLocalElectronDist } from "./managed-local-release-source.mjs";

const approvalToken = "7".repeat(32);
const attemptId = "attempt-Test01";
const request = {
  nextRevision: "b".repeat(40),
  sourceTree: "d".repeat(40),
  predecessorRevision: "a".repeat(40),
  nextVersion: "0.16.11",
  buildVersion: "20261120.7.0",
};
const builderProof = {
  asarSha256: "c".repeat(64),
  nestedMachOCount: 2,
  mainTimestamp: "Timestamp=fixture",
  packagedVersion: { version: request.nextVersion, buildVersion: request.buildVersion },
};
import { exactProducerJob, withProducerScope } from "./local-release-producer-guard.mjs";

const onMac = process.platform === "darwin";
async function fixture(t) {
  const temporary = await fs.mkdtemp(
    path.join(await fs.realpath(os.tmpdir()), "managed-local-release-"),
  );
  t.after(() => fs.rm(temporary, { recursive: true, force: true }));
  const root = path.join(temporary, "producer");
  await fs.mkdir(root, { mode: 0o700 });
  const updaterRoot = path.join(temporary, ".paseo-installed");
  await fs.mkdir(updaterRoot, { mode: 0o700 });
  const live = path.join(updaterRoot, "approved-update.json");
  await fs.writeFile(live, "not ours to update");
  const attempt = path.join(root, ".lab", "developer-id-attempts", attemptId);
  const output = path.join(attempt, "output");
  const original = path.join(output, "mac-arm64/Neko Agent.app");
  const calls = [];
  const ports = {
    producerGuard: async (run) => run(null), // Unit build ports do not use the real home lock.
    source: () => request,
    checkpoint: async ({ releaseVersion, root: actualRoot }) => {
      assert.equal(releaseVersion, request.nextVersion);
      assert.equal(actualRoot, root);
      calls.push("version-checkpoint");
      return { plan: { root }, revision: request.nextRevision, synced: ["package.json"] };
    },
    createAttempt: async (rootIn, binding) => {
      assert.equal(rootIn, root);
      assert.deepEqual(binding, { approvalToken, request });
      await fs.mkdir(attempt, { recursive: true, mode: 0o700 });
      calls.push("attempt-owned");
      return { root, id: attemptId, attempt, binding };
    },
    verifyAttempt: async (rootIn, owned) => {
      assert.equal(rootIn, root);
      assert.equal(owned.attempt, attempt);
    },
    buildProduction: async ({ plan, ownedAttempt }) => {
      assert.equal(plan.root, root);
      assert.equal(ownedAttempt.attempt, attempt);
      assert.equal(ownedAttempt.binding.approvalToken, approvalToken);
      calls.push("production-dist");
      return { logDir: path.join(ownedAttempt.attempt, "production") };
    },
    checkVersions: async () => ({ version: request.nextVersion }),
    checkSpace: async () => {},
    allocateToken: () => approvalToken,
    signing: async (_root, _version, params) => {
      assert.deepEqual(params, {
        predecessorRevision: request.predecessorRevision,
        ownedAttempt: { root, id: attemptId, attempt, binding: { approvalToken, request } },
      });
      calls.push("signed");
      await fs.mkdir(original, { recursive: true, mode: 0o755 });
      await fs.writeFile(path.join(original, "sample"), "ordinary synthetic bundle contents");
      await fs.symlink("sample", path.join(original, "internal-link"));
      return { id: attemptId, state: "build-complete", status: 0, output };
    },
    verifyBundle: async (app, expected) => {
      assert.deepEqual(expected, request);
      assert.equal(
        await fs.readFile(path.join(app, "sample"), "utf8"),
        "ordinary synthetic bundle contents",
      );
      calls.push("verified");
      return builderProof;
    },
    smoke: async () => {
      calls.push("windowless");
    },
  };
  return {
    root,
    updaterRoot,
    live,
    original,
    calls,
    ports,
    args: {
      root,
      updaterRoot,
      releaseVersion: request.nextVersion,
      buildVersion: request.buildVersion,
      predecessorRevision: request.predecessorRevision,
    },
  };
}

test(
  "managed sign hands exact ZIP bytes and same token from physically checked owned extract to independent review",
  { skip: !onMac },
  async (t) => {
    const f = await fixture(t);
    const done = await prepareManagedLocalRelease(f.args, f.ports);
    assert.equal(done.state, "verified-in-isolated-scratch");
    assert.equal(done.approvalToken, approvalToken);
    assert.deepEqual(f.calls, [
      "version-checkpoint",
      "attempt-owned",
      "production-dist",
      "signed",
      "verified",
      "windowless",
      "verified",
      "windowless",
    ]);
    const receipt = JSON.parse(await fs.readFile(done.receipt, "utf8"));
    assert.equal(receipt.applied, false);
    assert.equal(receipt.registered, false);
    assert.equal(receipt.signed, true);
    assert.match(receipt.verifiedScratch.treeDigest, /^[a-f0-9]{64}$/);
    assert.deepEqual(await fs.readdir(f.updaterRoot), ["approved-update.json"]);
    const input = {
      root: f.root,
      updaterRoot: f.updaterRoot,
      attemptId,
      expectedToken: approvalToken,
    };
    await assert.rejects(managedReviewInputs(input), { code: "ENOENT" });
    await assert.rejects(
      enrollManagedVerificationExtract({ ...input, expectedToken: "8".repeat(32) }),
      /exact unregistered offer/,
    );
    const originalIdentity = await fs.stat(done.scratchApp);
    const enrollment = await enrollManagedVerificationExtract(input);
    assert.equal(enrollment.state, "enrolled-not-registered");
    const proposal = await managedReviewInputs(input);
    assert.equal((await fs.stat(proposal.extractedApp)).ino, originalIdentity.ino);
    await assert.rejects(fs.access(done.scratchApp), { code: "ENOENT" });
    assert.equal(proposal.approvalToken, approvalToken);
    assert.equal(proposal.zipSha256, receipt.artifact.candidateDigest);
    assert.deepEqual(proposal.zipIdentity, receipt.archiveIdentity);
    assert.equal(proposal.producerProofPath, done.receipt);
    assert.equal(
      proposal.extractedApp,
      path.join(f.updaterRoot, "retention-scratch-v1", approvalToken, "extracted/Neko Agent.app"),
    );
    assert.equal(proposal.sourceRevision, request.nextRevision);
    const offer = {
      capability: {
        token: approvalToken,
        nextRevision: request.nextRevision,
        oldRevision: request.predecessorRevision,
        nextVersion: request.nextVersion,
      },
      candidateDigest: proposal.zipSha256,
      zipSha512: proposal.zipSha512,
    };
    assert.doesNotThrow(() => assertOfferUsesManagedInputs(offer, proposal));
    assert.throws(
      () =>
        assertOfferUsesManagedInputs(
          {
            ...offer,
            capability: { ...offer.capability, token: "8".repeat(32) },
          },
          proposal,
        ),
      /exact managed producer/,
    );
    assert.equal(await fs.readFile(f.live, "utf8"), "not ours to update");
    assert.deepEqual((await fs.readdir(f.updaterRoot)).sort(), [
      "approved-update.json",
      "retention-scratch-v1",
    ]);
    await assert.rejects(
      managedReviewInputs({ ...input, expectedToken: "8".repeat(32) }),
      /exact unregistered offer/,
    );
    await fs.writeFile(path.join(proposal.extractedApp, "sample"), "edited");
    await assert.rejects(managedReviewInputs(input), /extraction changed before review/);
  },
);

test("managed failed signing never reaches archive or spool and propagates the original exit", async (t) => {
  const f = await fixture(t);
  f.ports.signing = async () => ({
    id: attemptId,
    state: "unsigned-failure-reclaimed",
    status: 27,
  });
  const done = await prepareManagedLocalRelease(f.args, f.ports);
  assert.deepEqual(done, { id: attemptId, state: "unsigned-failure-reclaimed", status: 27 });
  assert.deepEqual(await fs.readdir(f.updaterRoot), ["approved-update.json"]);
  assert.deepEqual(f.calls, ["version-checkpoint", "attempt-owned", "production-dist"]);
});

test(
  "failed physical parity cannot produce ownership or release receipts",
  { skip: !onMac },
  async (t) => {
    const f = await fixture(t);
    f.ports.parity = async (original, extracted) => {
      await fs.writeFile(path.join(extracted, "added"), "unexpected extra");
      return verifyPhysicalBundleParity(original, extracted);
    };
    await assert.rejects(
      prepareManagedLocalRelease(f.args, f.ports),
      /complete physical signed bundle/,
    );
    assert.deepEqual(await fs.readdir(f.updaterRoot), ["approved-update.json"]);
    const prepReceipt = path.join(
      f.root,
      ".lab",
      "developer-id-attempts",
      attemptId,
      "managed-release-proof.json",
    );
    await assert.rejects(fs.access(prepReceipt), { code: "ENOENT" });
  },
);

test("source version drift is caught before signing", async (t) => {
  const f = await fixture(t);
  f.ports.checkVersions = async () => {
    throw Error("metadata mismatch fixture");
  };
  await assert.rejects(prepareManagedLocalRelease(f.args, f.ports), /metadata mismatch fixture/);
  assert.deepEqual(f.calls, ["version-checkpoint"]);
  assert.deepEqual(await fs.readdir(f.updaterRoot), ["approved-update.json"]);
});

test("altered scratch is rejected before any spool write", { skip: !onMac }, async (t) => {
  const f = await fixture(t);
  const done = await prepareManagedLocalRelease(f.args, f.ports);
  await fs.writeFile(path.join(done.scratchApp, "sample"), "changed");
  await assert.rejects(
    enrollManagedVerificationExtract({
      root: f.root,
      updaterRoot: f.updaterRoot,
      attemptId,
      expectedToken: approvalToken,
    }),
    /scratch extraction changed/,
  );
  assert.deepEqual(await fs.readdir(f.updaterRoot), ["approved-update.json"]);
});

test("disk reserve failure stops before a signing attempt", async (t) => {
  const f = await fixture(t);
  f.ports.checkSpace = async () => {
    throw Error("disk reserve fixture");
  };
  await assert.rejects(prepareManagedLocalRelease(f.args, f.ports), /disk reserve fixture/);
  assert.deepEqual(f.calls, []);
});

test(
  "identical archive bytes substituted at a new inode do not grant current producer publication",
  { skip: !onMac },
  async (t) => {
    const f = await fixture(t);
    const done = await prepareManagedLocalRelease(f.args, f.ports);
    const input = {
      root: f.root,
      updaterRoot: f.updaterRoot,
      attemptId,
      expectedToken: approvalToken,
    };
    await enrollManagedVerificationExtract(input);
    await fs.rename(done.zipPath, done.zipPath + ".old");
    await fs.copyFile(done.zipPath + ".old", done.zipPath);
    await assert.rejects(managedReviewInputs(input), /archive inode changed/);
    assert.equal(await fs.readFile(f.live, "utf8"), "not ours to update");
    // Prior-format forensic reviews remain readable but cannot supply a promoted-owner proof.
    const receipt = JSON.parse(await fs.readFile(done.receipt, "utf8"));
    delete receipt.archiveIdentity;
    await fs.writeFile(done.receipt, JSON.stringify(receipt));
    const historical = await managedReviewInputs(input);
    assert.equal(historical.zipIdentity, undefined);
    assert.equal(historical.zipSha256, receipt.archive.sha256);
  },
);

async function stagingFixture(t, { nested = false } = {}) {
  const f = await fixture(t);
  const done = await prepareManagedLocalRelease(f.args, f.ports);
  const updaterRoot = nested
    ? path.join(path.dirname(done.receipt), ".paseo-installed")
    : f.updaterRoot;
  if (nested) await fs.mkdir(updaterRoot, { mode: 0o700 });
  const args = {
    root: f.root,
    updaterRoot,
    attemptId,
    expectedToken: approvalToken,
  };
  await enrollManagedVerificationExtract(args);
  const deployment = await fs.mkdtemp(
    path.join(await fs.realpath(os.tmpdir()), "managed-release-version-slot-"),
  );
  t.after(() => fs.rm(deployment, { recursive: true, force: true }));
  const info = await fs.stat(deployment, { bigint: true });
  const deploymentIdentity = { dev: String(info.dev), ino: String(info.ino) };
  const volumeIdentity = "exact fixture volume";
  const deploymentTarget = { root: deployment, identity: deploymentIdentity, volumeIdentity };
  const observed = { deploymentRoot: deployment, volumeIdentity, deploymentIdentity };
  return { ...f, done, deployment, args: { ...args, deploymentTarget }, observed };
}

test(
  "stages only the exact producer ZIP into a pinned version slot without offering or purging",
  { skip: !onMac },
  async (t) => {
    const f = await stagingFixture(t);
    let reads = 0;
    const result = await stageManagedReleaseArchive(f.args, {
      verifyMountedVolume: async (dest) => {
        reads++;
        assert.equal(dest.deploymentRoot, f.deployment);
        return f.observed;
      },
    });
    assert.equal(reads, 3);
    assert.equal(result.state, "archive-staged-not-offered");
    const relative = `versions/${request.nextVersion}/${request.buildVersion}--${approvalToken}/candidate.zip`;
    assert.equal(result.receipt.archiveRelativePath, relative);
    assert.deepEqual(
      await fs.readFile(path.join(f.deployment, relative)),
      await fs.readFile(f.done.zipPath),
    );
    assert.deepEqual(await fs.readdir(path.dirname(path.join(f.deployment, relative))), [
      "candidate.zip",
      "owner-v1.json",
    ]);
    assert.equal(await fs.readFile(f.live, "utf8"), "not ours to update");
    assert.equal((await fs.stat(f.done.signedApp)).isDirectory(), true);
  },
);

test(
  "rejects stale source between review and transfer and refuses the wrong mounted volume",
  { skip: !onMac },
  async (t) => {
    const f = await stagingFixture(t);
    await assert.rejects(
      stageManagedReleaseArchive(f.args, {
        verifyMountedVolume: async () => ({
          ...f.observed,
          volumeIdentity: "wrong volume",
        }),
      }),
      /volume or directory identity changed/,
    );
    assert.deepEqual(await fs.readdir(f.deployment), []);
    let reads = 0;
    await assert.rejects(
      stageManagedReleaseArchive(f.args, {
        verifyMountedVolume: async () => {
          reads++;
          if (reads === 2) {
            await fs.rename(f.done.zipPath, f.done.zipPath + ".old");
            await fs.copyFile(f.done.zipPath + ".old", f.done.zipPath);
          }
          return f.observed;
        },
      }),
      /Unsafe or replaced version archive source/,
    );
    assert.deepEqual(await fs.readdir(f.deployment), []);
    assert.equal(await fs.readFile(f.live, "utf8"), "not ours to update");
  },
);

test(
  "stages under versions on the same pinned updater root, but rejects partial overlap or stale identity",
  { skip: !onMac },
  async (t) => {
    const f = await stagingFixture(t);
    const info = await fs.lstat(f.updaterRoot, { bigint: true });
    const identity = { dev: String(info.dev), ino: String(info.ino) };
    const volumeIdentity = f.observed.volumeIdentity;
    const deploymentTarget = { root: f.updaterRoot, identity, volumeIdentity };
    const candidate = { ...f.args, deploymentTarget };
    const verifyMountedVolume = async () => ({
      deploymentRoot: f.updaterRoot,
      deploymentIdentity: identity,
      volumeIdentity,
    });
    await assert.rejects(
      stageManagedReleaseArchive(
        {
          ...candidate,
          deploymentTarget: { ...deploymentTarget, root: path.join(f.updaterRoot, "versions") },
        },
        { verifyMountedVolume },
      ),
      /partially overlap/,
    );
    await assert.rejects(
      stageManagedReleaseArchive(
        {
          ...candidate,
          deploymentTarget: { ...deploymentTarget, identity: { ...identity, ino: "0" } },
        },
        { verifyMountedVolume },
      ),
      /identity changed/,
    );
    const staged = await stageManagedReleaseArchive(candidate, { verifyMountedVolume });
    const relative = `versions/${request.nextVersion}/${request.buildVersion}--${approvalToken}/candidate.zip`;
    assert.equal(staged.receipt.archiveRelativePath, relative);
    assert.deepEqual(
      await fs.readFile(path.join(f.updaterRoot, relative)),
      await fs.readFile(f.done.zipPath),
    );
    await assert.rejects(fs.lstat(path.join(f.updaterRoot, "version-references-v1")), {
      code: "ENOENT",
    });
    assert.equal(await fs.readFile(f.live, "utf8"), "not ours to update");
  },
);

test(
  "explicit ephemeral extraction retires only after durable proof and keeps the exact producer ZIP",
  { skip: !onMac },
  async (t) => {
    const f = await fixture(t);
    const activity = [];
    const done = await prepareManagedLocalRelease(
      { ...f.args, ephemeralExtract: true },
      {
        ...f.ports,
        extractionActive: async (bundle) => {
          const attempt = path.dirname(path.dirname(path.dirname(f.original)));
          const receipt = JSON.parse(
            await fs.readFile(path.join(attempt, "managed-release-proof.json"), "utf8"),
          );
          assert.equal(receipt.signed, true);
          assert.equal(receipt.verificationExtractPolicy, "ephemeral");
          activity.push(path.dirname(bundle));
          return activity.length === 1;
        },
        extractionRetryWait: async () => {},
      },
    );
    assert.equal(done.scratchApp, null);
    assert.equal(done.verificationExtract, "reclaimed");
    assert.equal(activity.length, 4);
    const attempt = path.dirname(done.receipt);
    assert.deepEqual(await fs.readdir(path.join(attempt, "verified-extract")), []);
    const result = JSON.parse(
      await fs.readFile(path.join(attempt, "verification-extract-cleanup-result.json"), "utf8"),
    );
    assert.equal(result.state, "reclaimed");
    assert.equal(result.outcome, "verified-no-downstream-consumer");
    assert.equal((await fs.stat(done.zipPath)).isFile(), true);
    assert.equal((await fs.stat(done.signedApp)).isDirectory(), true);
    assert.deepEqual(await fs.readdir(f.updaterRoot), ["approved-update.json"]);
    await assert.rejects(
      enrollManagedVerificationExtract({
        root: f.root,
        updaterRoot: f.updaterRoot,
        attemptId,
        expectedToken: approvalToken,
      }),
      /did not retain a downstream verification extract/,
    );
  },
);

test(
  "an active opted-in extraction stays in place after three bounded probes",
  { skip: !onMac },
  async (t) => {
    const f = await fixture(t);
    let probes = 0,
      waits = 0;
    const done = await prepareManagedLocalRelease(
      { ...f.args, ephemeralExtract: true },
      {
        ...f.ports,
        extractionActive: async () => {
          probes++;
          return true;
        },
        extractionRetryWait: async () => {
          waits++;
        },
      },
    );
    assert.equal(done.verificationExtract, "retained-active");
    assert.equal(done.scratchApp, null);
    assert.equal(probes, 3);
    assert.equal(waits, 2);
    const attempt = path.dirname(done.receipt);
    assert.deepEqual(await fs.readdir(path.join(attempt, "verified-extract")), ["Neko Agent.app"]);
    await assert.rejects(
      fs.access(path.join(attempt, "verification-extract-cleanup-intent.json")),
      { code: "ENOENT" },
    );
  },
);

test(
  "a clean failed smoke reclaims only the completed owned extraction and preserves the failure",
  { skip: !onMac },
  async (t) => {
    const f = await fixture(t);
    const expected = Error("synthetic verified copy smoke failure");
    const attempt = path.dirname(path.dirname(path.dirname(f.original)));
    await assert.rejects(
      prepareManagedLocalRelease(f.args, {
        ...f.ports,
        smoke: async (app) => {
          if (app.includes("/verified-extract/")) throw expected;
        },
        extractionActive: async () => false,
      }),
      (actual) => actual === expected,
    );
    assert.deepEqual(await fs.readdir(path.join(attempt, "verified-extract")), []);
    const outcome = JSON.parse(
      await fs.readFile(path.join(attempt, "verification-extract-cleanup-result.json"), "utf8"),
    );
    assert.equal(outcome.outcome, "verification-failed");
    assert.equal((await fs.stat(path.join(attempt, "candidate.zip"))).isFile(), true);
    assert.equal((await fs.stat(f.original)).isDirectory(), true);
    await assert.rejects(fs.access(path.join(attempt, "managed-release-proof.json")), {
      code: "ENOENT",
    });
  },
);

for (const retry of [false, true]) {
  test(`managed producer retires only a proven failed verification (${retry ? "next build" : "same run"})`,
    { skip: !onMac }, async (t) => {
      const f = await fixture(t);
      const home = path.dirname(f.root);
      const attempt = path.dirname(path.dirname(path.dirname(f.original)));
      const producerGuard = (run) => withProducerScope(home, run);
      const expected = Error("synthetic verified copy failure");
      let calls = 0;
      const ports = {
        ...f.ports,
        producerGuard,
        smoke: async (app) => { if (app.includes("/verified-extract/")) throw expected; },
        extractionActive: async () => false,
        retireTerminalAttempt: async (root, owned, reason, assertHeld) => {
          await assertHeld();
          assert.equal(root, f.root);
          assert.equal(owned.attempt, attempt);
          assert.equal(reason, "discarded-verification-failed");
          const result = JSON.parse(await fs.readFile(
            path.join(attempt, "verification-extract-cleanup-result.json"), "utf8"));
          assert.equal(result.state, "reclaimed");
          assert.equal(result.outcome, "verification-failed");
          assert.deepEqual(await fs.readdir(path.join(attempt, "verified-extract")), []);
          await assert.rejects(fs.access(path.join(attempt, "managed-release-proof.json")),
            { code: "ENOENT" });
          if (++calls === 1 && retry) throw Error("simulated interruption before retirement");
          // The real reclaimer's filesystem, process, and reference checks
          // are covered by local-signing-attempts.test.mjs.
          await fs.rm(attempt, { recursive: true });
        },
      };
      await assert.rejects(prepareManagedLocalRelease(f.args, ports), (e) => e === expected);
      if (retry) assert.equal(expected.cleanupError, "simulated interruption before retirement");
      else await assert.rejects(fs.access(attempt), { code: "ENOENT" });
      await assert.rejects(prepareManagedLocalRelease(f.args, ports), /choose a different build/);
      assert.equal(calls, retry ? 2 : 1);
      assert.equal(f.calls.filter((x) => x === "signed").length, 1);
      await assert.rejects(fs.access(attempt), { code: "ENOENT" });
      assert.equal(await fs.readFile(path.join(f.updaterRoot, "approved-update.json"), "utf8"),
        "not ours to update");
    });
}

test(
  "changed extraction or unavailable process inventory never authorizes deletion",
  { skip: !onMac },
  async (t) => {
    for (const changed of [true, false]) {
      const f = await fixture(t);
      const expected = Error("synthetic failed smoke");
      const attempt = path.dirname(path.dirname(path.dirname(f.original)));
      await assert.rejects(
        prepareManagedLocalRelease(f.args, {
          ...f.ports,
          smoke: async (app) => {
            if (!app.includes("/verified-extract/")) return;
            if (changed) await fs.writeFile(path.join(app, "new-file"), "foreign bytes");
            throw expected;
          },
          extractionActive: async () => {
            throw Error("no process proof");
          },
        }),
        (actual) => actual === expected,
      );
      assert.deepEqual(await fs.readdir(path.join(attempt, "verified-extract")), ["Neko Agent.app"]);
      await assert.rejects(
        fs.access(path.join(attempt, "verification-extract-cleanup-result.json")),
        { code: "ENOENT" },
      );
    }
  },
);

test(
  "a new consumer after the exclusive quarantine keeps exact bytes and an unresolved intent",
  { skip: !onMac },
  async (t) => {
    const f = await fixture(t);
    const done = await prepareManagedLocalRelease(
      { ...f.args, ephemeralExtract: true },
      {
        ...f.ports,
        extractionActive: async (file) => file.includes("/.retired-verification.pending/"),
      },
    );
    assert.equal(done.verificationExtract, "retained-uncertain");
    const attempt = path.dirname(done.receipt);
    const isolated = path.join(
      attempt,
      "verified-extract",
      ".retired-verification.pending",
      "Neko Agent.app",
    );
    assert.equal(
      await fs.readFile(path.join(isolated, "sample"), "utf8"),
      "ordinary synthetic bundle contents",
    );
    assert.equal(
      (await fs.stat(path.join(attempt, "verification-extract-cleanup-intent.json"))).isFile(),
      true,
    );
    await assert.rejects(
      fs.access(path.join(attempt, "verification-extract-cleanup-result.json")),
      { code: "ENOENT" },
    );
    assert.equal((await fs.stat(done.zipPath)).isFile(), true);
    await assert.rejects(
      managedReviewInputs({
        root: f.root,
        updaterRoot: f.updaterRoot,
        attemptId,
        expectedToken: approvalToken,
      }),
      /did not retain a downstream verification extract/,
    );
  },
);

test(
  "replay through the managed entry revalidates signed bytes and never allocates or signs again",
  { skip: !onMac },
  async (t) => {
    const f = await fixture(t),
      home = path.dirname(f.root);
    const ports = {
      ...f.ports,
      producerGuard: (run) => withProducerScope(home, run),
      readCanonicalReplay: async () => false,
    };
    const first = await prepareManagedLocalRelease(f.args, ports);
    assert.equal(first.state, "verified-in-isolated-scratch");
    const replay = await prepareManagedLocalRelease(f.args, {
      ...ports,
      checkSpace: async () => {
        throw Error("must not reserve fresh space for a replay");
      },
    });
    assert.equal(replay.state, "reused-verified-receipt");
    assert.equal(replay.receipt, first.receipt);
    assert.equal(replay.approvalToken, first.approvalToken);
    assert.equal(f.calls.filter((x) => x === "signed").length, 1);
    assert.equal(f.calls.filter((x) => x === "attempt-owned").length, 1);
    await fs.writeFile(first.zipPath, "ambiguous bytes");
    await assert.rejects(prepareManagedLocalRelease(f.args, ports), /archive changed/);
    assert.equal(f.calls.filter((x) => x === "signed").length, 1);
  },
);

test("an interrupted signing phase without sealed proof cannot silently launch another signer", async (t) => {
  const f = await fixture(t),
    home = path.dirname(f.root);
  const job = exactProducerJob(request);
  const ownedAttempt = await f.ports.createAttempt(f.root, { request, approvalToken });
  await withProducerScope(home, (lease) =>
    lease.setActive({ schema: 1, job, ownedAttempt, phase: "signing", ephemeralExtract: false }),
  );
  await fs.mkdir(path.join(ownedAttempt.attempt, "output"));
  await assert.rejects(
    prepareManagedLocalRelease(f.args, {
      ...f.ports,
      producerGuard: (run) => withProducerScope(home, run),
    }),
    /outcome is unconfirmed/,
  );
  assert.equal(f.calls.filter((x) => x === "signed").length, 0);
});

test("next prepare recovers an exact nonzero builder exit recorded before retirement", async (t) => {
  const f = await fixture(t);
  const producerGuard = (run) => withProducerScope(path.dirname(f.root), run);
  const ownedAttempt = await f.ports.createAttempt(f.root, { request, approvalToken });
  await producerGuard((control) => control.setActive({
    schema: 1, job: exactProducerJob(request), ownedAttempt, phase: "signing", ephemeralExtract: false,
  }));
  const marker = path.join(ownedAttempt.attempt, "terminal-builder-exit.json");
  await fs.writeFile(marker, JSON.stringify({ id: ownedAttempt.id, status: 7 }), { mode: 0o600 });
  let called = 0;
  await assert.rejects(prepareManagedLocalRelease(f.args, {
    ...f.ports, producerGuard,
    retireTerminalAttempt: async (root, owned, reason, assertHeld) => {
      await assertHeld();
      assert.equal(root, f.root);
      assert.deepEqual(owned, ownedAttempt);
      assert.equal(reason, "failed-signing");
      called++;
      await fs.rm(owned.attempt, { recursive: true });
    },
    checkSpace: async () => { throw Error("reached new preparation"); },
  }), /reached new preparation/);
  assert.equal(called, 1);
  assert.equal(await producerGuard((control) => control.readActive()), null);
  assert.ok(!f.calls.includes("signed"));
});

test("explicit interruption retention preserves evidence and admits only a new build", async (t) => {
  const f = await fixture(t);
  const home = path.dirname(f.root);
  await fs.unlink(f.live);
  const producerGuard = (run) => withProducerScope(home, run);
  const job = exactProducerJob(request);
  const ownedAttempt = await f.ports.createAttempt(f.root, { request, approvalToken });
  const active = { schema: 1, job, ownedAttempt, phase: "signing", ephemeralExtract: false };
  await producerGuard((control) => control.setActive(active));
  const partial = path.join(ownedAttempt.attempt, "partial.app");
  await fs.writeFile(partial, "interrupted output");
  const args = { root: f.root, attemptId, buildVersion: request.buildVersion };
  const config = { producerGuard, verifyAttempt: f.ports.verifyAttempt, updaterRoot: f.updaterRoot };
  await assert.rejects(
    retainInterruptedSigningAttempt(args, { ...config, activeInUse: async () => true }),
    /still in use/,
  );
  await assert.rejects(
    retainInterruptedSigningAttempt(args, {
      ...config,
      activeInUse: async () => { throw Error("process inventory unavailable"); },
    }),
    /inventory unavailable/,
  );
  const ref = path.join(ownedAttempt.attempt, "managed-release-proof.json");
  await fs.writeFile(ref, "do not discard even unverified evidence");
  await assert.rejects(
    retainInterruptedSigningAttempt(args, { ...config, activeInUse: async () => false }),
    /release evidence/,
  );
  await fs.unlink(ref);
  await fs.writeFile(f.live, JSON.stringify({ capability: { token: approvalToken } }), {
    mode: 0o600,
  });
  await assert.rejects(
    retainInterruptedSigningAttempt(args, { ...config, activeInUse: async () => false }),
    /referenced by the updater/,
  );
  await fs.unlink(f.live);
  assert.deepEqual(await producerGuard((control) => control.readActive()), active);
  await assert.rejects(
    retainInterruptedSigningAttempt({ ...args, attemptId: "attempt-Other1" }, config),
    /No matching/,
  );
  let checks = 0;
  assert.equal((await retainInterruptedSigningAttempt(args, {
    ...config, activeInUse: async () => { checks++; return false; },
  })).state, "interrupted-signing-retained");
  assert.equal(checks, 2);
  assert.equal(await fs.readFile(partial, "utf8"), "interrupted output");
  const dir = path.join(home, ".paseo-local-release-producer-v1");
  const journal = (await fs.readdir(dir)).find((x) => x.startsWith("interrupted-"));
  assert.ok(journal);
  assert.deepEqual(JSON.parse(await fs.readFile(path.join(dir, journal), "utf8")).active, active);
  const guarded = { ...f.ports, producerGuard };
  await assert.rejects(prepareManagedLocalRelease(f.args, guarded), /choose a different build/);
  const next = { ...request, buildVersion: "20261120.8.0" };
  await assert.rejects(prepareManagedLocalRelease(
    { ...f.args, buildVersion: next.buildVersion },
    { ...guarded, source: () => next, checkSpace: async () => { throw Error("reached next build"); } },
  ), /reached next build/);
  assert.equal(f.calls.includes("signed"), false);
});

test(
  "durable cancelled pre-sign scratch is recovered before starting work for an exact retry",
  { skip: !onMac },
  async (t) => {
    const f = await fixture(t),
      home = path.dirname(f.root);
    const old = await f.ports.createAttempt(f.root, { request, approvalToken });
    await withProducerScope(home, (lease) =>
      lease.setActive({
        schema: 1,
        job: exactProducerJob(request),
        ownedAttempt: old,
        phase: "pre-sign",
        ephemeralExtract: false,
      }),
    );
    const result = await prepareManagedLocalRelease(f.args, {
      ...f.ports,
      producerGuard: (run) => withProducerScope(home, run),
      reclaimPreSign: async (root, owned, assertHeld) => {
        await assertHeld();
        assert.equal(root, f.root);
        assert.deepEqual(owned, old);
        assert.ok(!f.calls.includes("version-checkpoint"));
        f.calls.push("reclaimed-cancelled");
        await fs.rm(old.attempt, { recursive: true });
      },
    });
    assert.equal(result.state, "verified-in-isolated-scratch");
    assert.equal(f.calls.filter((x) => x === "reclaimed-cancelled").length, 1);
    assert.equal(f.calls.filter((x) => x === "signed").length, 1);
  },
);

test("official mode rejects non-enrollable ephemeral extraction before starting signing", async (t) => {
  const f = await fixture(t);
  await assert.rejects(
    prepareManagedLocalRelease(
      { ...f.args, ephemeralExtract: true },
      {
        ...f.ports,
        producerGuard: (run) => withProducerScope(path.dirname(f.root), run),
      },
    ),
    /requires an enrolled verification extract/,
  );
  assert.deepEqual(f.calls, []);
});

test(
  "stage accepts only the exact attempt-owned nested verification root",
  { skip: !onMac },
  async (t) => {
    const f = await stagingFixture(t, { nested: true });
    const verifyMountedVolume = async () => f.observed;
    const proof = JSON.parse(await fs.readFile(f.done.receipt, "utf8"));
    await fs.writeFile(
      f.done.receipt,
      JSON.stringify({ ...proof, scratchLayout: "owned-attempt-v1" }),
    );
    await assert.rejects(
      managedReviewInputs({ ...f.args, updaterRoot: f.updaterRoot }),
      /requires verification inside the exact owned attempt/,
    );
    const output = await stageManagedReleaseArchive(f.args, { verifyMountedVolume });
    assert.equal(output.state, "archive-staged-not-offered");
    assert.equal(await fs.readFile(f.live, "utf8"), "not ours to update");
    await assert.rejects(
      stageManagedReleaseArchive(
        {
          ...f.args,
          updaterRoot: path.join(f.args.root, ".unrelated", ".paseo-installed"),
        },
        { verifyMountedVolume },
      ),
      /producer-disjoint/,
    );
  },
);

test(
  "project placement holds the producer lease through exact isolated preparation",
  { skip: !onMac },
  async (t) => {
    const f = await fixture(t);
    const scratchParent = path.dirname(f.root);
    const original = await fs.mkdtemp(
      path.join(await fs.realpath(os.tmpdir()), "original-release-source-"),
    );
    t.after(() => fs.rm(original, { recursive: true, force: true }));
    const source = {
      projectId: "prj_native",
      repository: original,
      repositoryIdentity: "exact-native-repo",
    };
    const marker = path.join(original, "retained-source");
    await fs.writeFile(marker, "unchanged");
    let held = false;
    const placementPorts = {
      authorized: () => true,
      repositoryIdentity: async () => source.repositoryIdentity,
      project: async () => ({ projectId: source.projectId, kind: "git", rootPath: original }),
    };
    const done = await prepareManagedProjectRelease(
      {
        ...f.args,
        placementInput: { source, internalRoot: scratchParent },
        async provisionIsolatedProducer({
          scratchParent: selectedParent,
          source: selectedSource,
          assertCurrent,
        }) {
          assert.equal(selectedParent, scratchParent);
          assert.deepEqual(selectedSource, source);
          assert.equal(held, true);
          await assertCurrent();
          return f.root;
        },
      },
      placementPorts,
      {
        ...f.ports,
        async producerGuard(run) {
          held = true;
          try {
            return await run(null);
          } finally {
            held = false;
          }
        },
      },
    );
    assert.equal(done.state, "verified-in-isolated-scratch");
    assert.equal(await fs.readFile(marker, "utf8"), "unchanged");
    assert.equal(await fs.readFile(f.live, "utf8"), "not ours to update");
  },
);

test("project placement rejects a replacement clone after compile and before sign", async (t) => {
  const f = await fixture(t);
  const scratchParent = path.dirname(f.root);
  const original = await fs.mkdtemp(
    path.join(await fs.realpath(os.tmpdir()), "original-release-source-"),
  );
  t.after(() => fs.rm(original, { recursive: true, force: true }));
  const source = {
    projectId: "prj_native",
    repository: original,
    repositoryIdentity: "exact-native-repo",
  };
  await assert.rejects(
    prepareManagedProjectRelease(
      {
        ...f.args,
        placementInput: { source, internalRoot: scratchParent },
        provisionIsolatedProducer: async () => f.root,
      },
      {
        authorized: () => true,
        repositoryIdentity: async () => source.repositoryIdentity,
        project: async () => ({ projectId: source.projectId, kind: "git", rootPath: original }),
      },
      {
        ...f.ports,
        async buildProduction() {
          await fs.rename(f.root, path.join(scratchParent, "displaced-producer"));
          await fs.mkdir(f.root, { mode: 0o700 });
          return { logDir: "not used" };
        },
      },
    ),
    /exact isolated release producer changed/,
  );
  assert.ok(!f.calls.includes("signed"));
});


test("only older registered local releases or builds can enter terminal cleanup", () => {
  const current = { namespace: "personal", version: "0.16.67", build: "20261129.6.0" };
  const older = (override) => isOlderManagedProducerJob({ ...current, ...override }, current);
  assert.equal(older({ version: "0.16.9", build: "20261130.2.0" }), true);
  assert.equal(older({ version: "0.16.66" }), true);
  assert.equal(older({ build: "20261129.5.0" }), true);
  assert.equal(older({}), false);
  assert.equal(older({ build: "20261129.10.0" }), false);
  assert.equal(older({ version: "0.16.68" }), false);
  assert.equal(older({ version: "0.16.67-beta.1" }), false);
  assert.equal(older({ namespace: "other", version: "0.16.66" }), false);
});

test("managed release requires a pinned, executable Electron distribution inside the lab", async (t) => {
  const root = await fs.mkdtemp(path.join(await fs.realpath(os.tmpdir()), "paseo-electron-preflight-"));
  t.after(() => fs.rm(root, { recursive: true, force: true }));
  const desktop = path.join(root, "packages/desktop");
  const electron = path.join(root, "node_modules/electron");
  const dist = path.join(electron, "dist");
  const executable = path.join(dist, "Electron.app/Contents/MacOS/Electron");
  await fs.mkdir(desktop, { recursive: true });
  await fs.mkdir(electron, { recursive: true });
  await fs.writeFile(path.join(desktop, "package.json"), JSON.stringify({ devDependencies: { electron: "44.12.2" } }));
  await fs.writeFile(path.join(electron, "package.json"), JSON.stringify({ name: "electron", version: "44.12.2" }));
  await assert.rejects(verifyLocalElectronDist(root), /Pinned macOS Electron executable is missing or invalid/);
  await fs.mkdir(path.dirname(executable), { recursive: true });
  await fs.writeFile(executable, "#!/bin/sh\n", { mode: 0o700 });
  await fs.writeFile(path.join(dist, "version"), "44.12.1\n");
  await assert.rejects(verifyLocalElectronDist(root), /Pinned macOS Electron executable is missing or invalid/);
  await fs.writeFile(path.join(dist, "version"), "44.12.2\n");
  assert.deepEqual(await verifyLocalElectronDist(root), { version: "44.12.2", binary: executable });
});

test("recognizes only the terminal Electron helper lookup failure in the original smoke log", () => {
  const fatal = "[0101/191227.140190:FATAL:electron/shell/app/electron_main_delegate_mac.mm:66] Unable to find helper app";
  assert.ok(missingElectronHelperFailure(fatal + "\n"));
  assert.ok(!missingElectronHelperFailure("Unable to find helper app"));
  assert.ok(!missingElectronHelperFailure(fatal + "\nother output"));
  assert.ok(!missingElectronHelperFailure(fatal.replace("FATAL", "INFO")));
});

test("a stale bundle-name assertion can only retire the failed attempt", () => {
  const log = [2,3,4].map(n => [
    "not ok " + n + " - worker",
    "expected: 'Paseo.app'",
    "actual: 'Neko Agent.app'",
    "code: 'ERR_ASSERTION'",
    "signedAppPaths (test)",
  ].join("\n")).join("\n") + "\n# tests 4\n# fail 3\n# skipped 0";
  assert.ok(staleBundleNameHarness(log));
  assert.ok(!staleBundleNameHarness(log.replace("Paseo.app","other.app")));
  assert.ok(!staleBundleNameHarness(log.replace("ERR_ASSERTION","ENOENT")));
  assert.ok(!staleBundleNameHarness(log+"\nnot ok 5 - other failure"));
});
