import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import {
  verificationSpool,
  matchesRetiredVerificationExtract,
  snapshotOwnedVerificationBundle,
  withOwnedVerificationExtraction,
} from "./owned-verification-extract.mjs";

const maker = (character) => ({
  token: character.repeat(32),
  candidateDigest: character.repeat(32) + "0".repeat(32),
  nextRevision: character.repeat(40),
  nextVersion: `0.16.${character === "a" ? "10" : "11"}`,
});
const retired = maker("a");
const current = maker("b");

async function fixture(t) {
  const temp = await fs.mkdtemp(path.join(await fs.realpath(os.tmpdir()), "paseo-owned-extract-"));
  t.after(() => fs.rm(temp, { recursive: true, force: true }));
  const updaterRoot = path.join(temp, ".paseo-installed");
  await fs.mkdir(updaterRoot, { mode: 0o700 });
  const canonicalArchive = path.join(updaterRoot, "current.zip");
  await fs.writeFile(canonicalArchive, "protected archive");
  const entry = path.join(updaterRoot, verificationSpool, retired.token);
  return { updaterRoot, canonicalArchive, entry };
}

async function fakeSignedVerification({ extracted, expected }) {
  const app = path.join(extracted, "Paseo.app");
  await fs.mkdir(app);
  await fs.writeFile(path.join(app, "payload"), "synthetic verification only");
  await fs.symlink("payload", path.join(app, "relative-link"));
  return { ...expected, archiveParityVerified: true };
}

test("record describes only a newly allocated verified extraction; exact retired event matches", async (t) => {
  const { updaterRoot, canonicalArchive, entry } = await fixture(t);
  const proof = await withOwnedVerificationExtraction(
    { updaterRoot, artifact: retired },
    fakeSignedVerification,
  );
  assert.equal(proof.kind, "verification-extract");
  assert.equal(
    matchesRetiredVerificationExtract(proof, { schemaVersion: 1, current, retired }),
    true,
  );
  assert.equal(
    matchesRetiredVerificationExtract(proof, { schemaVersion: 1, current: retired, retired }),
    false,
  );
  assert.equal(
    matchesRetiredVerificationExtract(proof, {
      schemaVersion: 1,
      current,
      retired: { ...retired, candidateDigest: current.candidateDigest },
    }),
    false,
  );
  const proofFile = path.join(entry, "owned-extract.json");
  assert.equal((await fs.stat(proofFile)).mode & 0o777, 0o600);
  assert.deepEqual(JSON.parse(await fs.readFile(proofFile, "utf8")), proof);
  const bundle = path.join(entry, "extracted", "Paseo.app");
  assert.equal((await snapshotOwnedVerificationBundle(bundle)).treeDigest, proof.treeDigest);
  await fs.writeFile(path.join(bundle, "payload"), "tampered");
  assert.notEqual((await snapshotOwnedVerificationBundle(bundle)).treeDigest, proof.treeDigest);
  assert.equal(await fs.readFile(canonicalArchive, "utf8"), "protected archive");
});

test("unknown, already existing, failed or unrelated extraction never receives ownership proof", async (t) => {
  const { updaterRoot, entry } = await fixture(t);
  await assert.rejects(
    withOwnedVerificationExtraction({ updaterRoot, artifact: retired }, async () => current),
    /did not match/,
  );
  await assert.rejects(fs.access(path.join(entry, "owned-extract.json")), { code: "ENOENT" });
  await assert.rejects(
    withOwnedVerificationExtraction({ updaterRoot, artifact: retired }, fakeSignedVerification),
    { code: "EEXIST" },
  );
});
test("externally anchored symlink, hardlink and aliased spool fail closed", async (t) => {
  const { updaterRoot, canonicalArchive, entry } = await fixture(t);
  const linked = withOwnedVerificationExtraction(
    { updaterRoot, artifact: retired },
    async (ctx) => {
      const verified = await fakeSignedVerification(ctx);
      await fs.link(canonicalArchive, path.join(ctx.extracted, "Paseo.app", "shared"));
      return verified;
    },
  );
  await assert.rejects(linked, /shared/);
  await assert.rejects(fs.access(path.join(entry, "owned-extract.json")), { code: "ENOENT" });
  await assert.rejects(
    withOwnedVerificationExtraction({ updaterRoot, artifact: current }, async (ctx) => {
      const verified = await fakeSignedVerification(ctx);
      await fs.symlink(canonicalArchive, path.join(ctx.extracted, "Paseo.app", "outside"));
      return verified;
    }),
    /link escapes/,
  );
  assert.equal(await fs.readFile(canonicalArchive, "utf8"), "protected archive");

  const aliased = path.join(path.dirname(updaterRoot), "other", ".paseo-installed");
  await fs.mkdir(path.dirname(aliased));
  await fs.symlink(updaterRoot, aliased);
  await assert.rejects(
    withOwnedVerificationExtraction(
      { updaterRoot: aliased, artifact: maker("c") },
      fakeSignedVerification,
    ),
    /private verification spool directory/,
  );
});
