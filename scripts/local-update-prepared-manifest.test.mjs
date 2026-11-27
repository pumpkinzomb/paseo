import assert from "node:assert/strict";
import { generateKeyPairSync, sign } from "node:crypto";
import { test } from "node:test";
import {
  createPreparedCandidateManifest,
  verifyPreparedCandidateManifest,
} from "../packages/desktop/src/local-update/prepared-candidate-manifest.ts";

const { publicKey, privateKey } = generateKeyPairSync("ed25519");
const evidence = Object.freeze({
  predecessorRevision: "a".repeat(40),
  candidateRevision: "b".repeat(40),
  bundleSha256: "c".repeat(64),
  zipSha256: "d".repeat(64),
});

const observed = Object.freeze({
  ...evidence,
  signedPreparation: { schemaVersion: 1, predecessorRevision: evidence.predecessorRevision },
});

test("verified prepared metadata is an advisory result with no Apply capability", () => {
  const bytes = createPreparedCandidateManifest(evidence, privateKey);
  assert.deepEqual(verifyPreparedCandidateManifest(bytes, observed, publicKey), {
    status: "prepared",
    candidateRevision: evidence.candidateRevision,
  });
});

test("wrong key and edited signed bytes never produce prepared status", () => {
  const unrelated = generateKeyPairSync("ed25519").publicKey;
  const bytes = createPreparedCandidateManifest(evidence, privateKey);
  assert.equal(verifyPreparedCandidateManifest(bytes, observed, unrelated), null);
  const forgery = Buffer.from(bytes.toString().replace(evidence.zipSha256, "e".repeat(64)));
  assert.equal(
    verifyPreparedCandidateManifest(forgery, { ...observed, zipSha256: "e".repeat(64) }, publicKey),
    null,
  );
});

test("installed predecessor and all verified candidate bytes must match", () => {
  const bytes = createPreparedCandidateManifest(evidence, privateKey);
  for (const [key, value] of Object.entries({
    predecessorRevision: "e".repeat(40),
    candidateRevision: "e".repeat(40),
    bundleSha256: "e".repeat(64),
    zipSha256: "e".repeat(64),
  })) {
    assert.equal(
      verifyPreparedCandidateManifest(bytes, { ...observed, [key]: value }, publicKey),
      null,
    );
  }
});

test("missing, excessive, noncanonical, and out-of-scope manifests fail closed", () => {
  const bytes = createPreparedCandidateManifest(evidence, privateKey);
  const original = bytes.toString();
  for (const value of [
    null,
    Buffer.alloc(0),
    Buffer.alloc(2049),
    Buffer.from(original.replace("local-prepared-display", "local-prepared-apply")),
    Buffer.from(original.replace('{"schemaVersion":1', '{"schemaVersion":1,"schemaVersion":1')),
    Buffer.from(original + "\n"),
  ]) {
    assert.equal(verifyPreparedCandidateManifest(value, observed, publicKey), null);
  }
});

test("an older candidate without signed preparation, or a different declared predecessor, is not ready", () => {
  const bytes = createPreparedCandidateManifest(evidence, privateKey);
  for (const signedPreparation of [
    null,
    { schemaVersion: 1, predecessorRevision: "f".repeat(40) },
  ]) {
    assert.equal(
      verifyPreparedCandidateManifest(bytes, { ...observed, signedPreparation }, publicKey),
      null,
    );
  }
});

test("signature from another domain is not accepted with the expected public key", () => {
  const parsed = JSON.parse(createPreparedCandidateManifest(evidence, privateKey));
  const { signature: _signature, ...payload } = parsed;
  parsed.signature = sign(null, Buffer.from(JSON.stringify(payload)), privateKey).toString("hex");
  assert.equal(
    verifyPreparedCandidateManifest(Buffer.from(JSON.stringify(parsed)), observed, publicKey),
    null,
  );
});

test("producer rejects self predecessor, malformed hashes, and incorrect key type", () => {
  assert.throws(
    () =>
      createPreparedCandidateManifest(
        { ...evidence, predecessorRevision: evidence.candidateRevision },
        privateKey,
      ),
    /Invalid prepared candidate signing input/,
  );
  assert.throws(() => createPreparedCandidateManifest(evidence, publicKey));
  assert.throws(() => createPreparedCandidateManifest({ ...evidence, zipSha256: "0" }, privateKey));
});
