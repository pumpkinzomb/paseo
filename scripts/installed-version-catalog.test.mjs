import assert from "node:assert/strict";
import test from "node:test";
import {
  installedVersionArchivePath,
  planInstalledProducerDuplicates,
  planForwardOnlyArchiveRetirement,
} from "./installed-version-catalog.mjs";

const artifact = (key) => ({
  version: "0.16.17",
  build: "20261121.1.0",
  token: key.repeat(32),
  revision: key.repeat(40),
  sha256: key.repeat(64),
  sha512: key.repeat(128),
  bytes: 224784625,
});

test("repeat semantic/build versions never overwrite each other", () => {
  assert.notEqual(installedVersionArchivePath(artifact("a")), installedVersionArchivePath(artifact("b")));
  assert.throws(() => installedVersionArchivePath({ ...artifact("a"), version: "../outside" }));
  assert.throws(() => installedVersionArchivePath({ ...artifact("a"), version: "0.16.17-pre-rc.01" }));
});

test("exact applied ancestry, archive and private producer all required; never current or pending", () => {
  const [current, pending, rollback, safe, neverApplied, noArchive, drift] = [..."abcdef0"].map(artifact);
  const candidates = [current, pending, rollback, safe, neverApplied, noArchive, drift];
  const common = {
    finalized: [current, pending, rollback, safe, noArchive, drift],
    ownedProducer: candidates,
    verifiedArchives: [current, pending, rollback, safe, neverApplied, { ...drift, bytes: 1 }],
    currentToken: current.token,
    pendingTokens: [pending.token],
    rollbackTokens: [rollback.token],
    idle: true,
  };
  assert.deepEqual(planInstalledProducerDuplicates(common), [{
    artifact: safe,
    archiveRelativePath: installedVersionArchivePath(safe),
    producerRelativeSlot: `producer-scratch-v1/${safe.token}`,
  }]);
  assert.deepEqual(planInstalledProducerDuplicates({ ...common, idle: false }), []);
  assert.deepEqual(planInstalledProducerDuplicates({ ...common, currentToken: undefined }), []);
  assert.throws(() => planInstalledProducerDuplicates({ ...common, finalized: [safe, safe] }));
});

test("forward-only releases historical payloads only, after retained scratch dependency ends", () => {
  const [current, old, notSwept, unpublished] = [..."abcd"].map(artifact);
  const newer = { ...artifact("e"), version: "0.16.18" };
  const base = {
    signedInstalled: current,
    finalizedLineage: [current, old, notSwept, newer],
    ownedArchives: [current, old, notSwept, unpublished, newer],
    completedScratchTokens: [current.token, old.token, unpublished.token, newer.token],
    controls: {
      idle: true, provisioning: false, finalizing: false, recovering: false,
      nativeUpdate: false, pendingTokens: [], rollbackTokens: [], offerToken: current.token,
    },
  };
  assert.deepEqual(planForwardOnlyArchiveRetirement(base), [{
    artifact: old,
    archiveRelativePath: installedVersionArchivePath(old),
  }]);
  assert.deepEqual(planForwardOnlyArchiveRetirement({ ...base, signedInstalled: unpublished }), []);
  assert.deepEqual(planForwardOnlyArchiveRetirement({
    ...base, finalizedLineage: [old, current],
  }), []);
  for (const gate of [
    { provisioning: true }, { finalizing: true }, { recovering: true }, { nativeUpdate: true },
    { pendingTokens: [unpublished.token] }, { rollbackTokens: [old.token] },
    { offerToken: unpublished.token }, { offerToken: undefined }, { idle: false },
  ]) assert.deepEqual(planForwardOnlyArchiveRetirement({
    ...base, controls: { ...base.controls, ...gate },
  }), []);
  assert.throws(() => planForwardOnlyArchiveRetirement({
    ...base, finalizedLineage: [current, old, old],
  }), /lineage/);
});
