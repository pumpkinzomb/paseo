import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import * as fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import {
  enrollLegacyDirectPredecessor,
  retireLegacyDirectPredecessor,
} from "../packages/server/src/server/installed-legacy-predecessor.ts";

const hash = (bytes, algo = "sha256") => createHash(algo).update(bytes).digest("hex");
const quiet = async () => false;
const verified = async () => {};

async function fixture(t) {
  const root = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), "legacy-predecessor-")));
  t.after(() => fs.rm(root, { recursive: true, force: true }));
  const { dev, ino } = await fs.lstat(root, { bigint: true });
  const bytes = "disposable signed-archive fixture";
  const predecessor = {
    token: "a".repeat(32),
    nextVersion: "0.16.18",
    nextRevision: "a".repeat(40),
    candidateDigest: hash(bytes),
  };
  const options = {
    root,
    deploymentIdentity: { dev: String(dev), ino: String(ino) },
    successorToken: "b".repeat(32),
    predecessor,
  };
  const slot = path.join(root, "candidates", predecessor.token);
  const archive = path.join(root, "completed-daemon-updates-v1", predecessor.token);
  for (const dir of [slot, archive]) await fs.mkdir(dir, { recursive: true, mode: 0o700 });
  const zip = path.join(slot, "candidate.zip");
  const diagnostic = path.join(slot, "preserve");
  const approval = path.join(root, "approved-update.json");
  const receipt = JSON.stringify({
    token: predecessor.token,
    revision: predecessor.nextRevision,
    instance: { version: predecessor.nextVersion },
  });
  const approvalBytes = JSON.stringify({
    schemaVersion: 1,
    approved: true,
    capability: predecessor,
    candidateDigest: predecessor.candidateDigest,
    zipSha512: hash(bytes, "sha512"),
  });
  for (const [name, data] of [
    [zip, bytes],
    [diagnostic, "other legacy file"],
    [approval, approvalBytes],
    [path.join(archive, "receipt.json"), receipt],
    [path.join(root, "applied-handoff-v1.json"), receipt],
  ])
    await fs.writeFile(name, data, { mode: 0o600 });
  const successor = JSON.stringify({
    approved: true,
    capability: {
      token: options.successorToken,
      oldRevision: predecessor.nextRevision,
      nextRevision: "b".repeat(40),
      nextVersion: "0.16.19",
    },
  });
  const advance = async () => {
    await fs.writeFile(approval, successor);
    await fs.writeFile(
      path.join(root, "applied-handoff-v1.json"),
      JSON.stringify({
        token: options.successorToken,
        revision: "b".repeat(40),
        instance: { version: "0.16.19" },
      }),
    );
  };
  return {
    options,
    bytes,
    zip,
    diagnostic,
    approval,
    approvalDigest: hash(approvalBytes),
    advance,
    successor,
  };
}

test("exact .18 enrollment only records proof and leaves original until verified successor", async (t) => {
  const f = await fixture(t);
  assert.equal(await retireLegacyDirectPredecessor(f.options, verified, quiet), false);
  await assert.rejects(
    enrollLegacyDirectPredecessor(f.options, "0".repeat(64), verified),
    /exact current/,
  );
  const sealed = await enrollLegacyDirectPredecessor(f.options, f.approvalDigest, verified);
  assert.deepEqual(
    await enrollLegacyDirectPredecessor(f.options, f.approvalDigest, verified),
    sealed,
  );
  assert.equal(await fs.readFile(f.zip, "utf8"), f.bytes);
  const blocked = async () => {
    throw Error("successor not finalized or extraction still owned");
  };
  await assert.rejects(
    retireLegacyDirectPredecessor(f.options, blocked, quiet),
    /successor not finalized/,
  );
  await assert.rejects(retireLegacyDirectPredecessor(f.options, verified, quiet), /not applied/);
  await f.advance();
  assert.equal(await retireLegacyDirectPredecessor(f.options, verified, async () => true), false);
  assert.equal(await fs.readFile(f.zip, "utf8"), f.bytes);
  assert.equal(await retireLegacyDirectPredecessor(f.options, verified, quiet), true);
  await assert.rejects(fs.lstat(f.zip), { code: "ENOENT" });
  assert.equal(await fs.readFile(f.diagnostic, "utf8"), "other legacy file");
  assert.equal(await fs.readFile(f.approval, "utf8"), f.successor);
  assert.equal(await retireLegacyDirectPredecessor(f.options, verified, quiet), false);
});

test("identical old bytes at a replaced inode and wrong direct predecessor both stay untouched", async (t) => {
  const f = await fixture(t);
  await enrollLegacyDirectPredecessor(f.options, f.approvalDigest, verified);
  const other = {
    ...f.options,
    predecessor: { ...f.options.predecessor, nextRevision: "f".repeat(40) },
  };
  await assert.rejects(retireLegacyDirectPredecessor(other, verified, quiet), /exact transition/);
  await f.advance();
  await fs.rename(f.zip, f.zip + ".foreign");
  await fs.writeFile(f.zip, f.bytes, { mode: 0o600 });
  await assert.rejects(
    retireLegacyDirectPredecessor(f.options, verified, quiet),
    /identity changed/,
  );
  assert.equal(await fs.readFile(f.zip, "utf8"), f.bytes);
});

test("uncertainty after quarantine preserves exact payload and does not replay", async (t) => {
  const f = await fixture(t);
  await enrollLegacyDirectPredecessor(f.options, f.approvalDigest, verified);
  await f.advance();
  let scans = 0;
  assert.equal(
    await retireLegacyDirectPredecessor(f.options, verified, async () => ++scans === 3),
    false,
  );
  const quarantine = path.join(
    path.dirname(f.zip),
    ".legacy-retirement-" + f.options.successorToken,
    "candidate.zip",
  );
  assert.equal(await fs.readFile(quarantine, "utf8"), f.bytes);
  await assert.rejects(retireLegacyDirectPredecessor(f.options, verified, quiet), {
    code: "ENOENT",
  });
  assert.equal(await fs.readFile(quarantine, "utf8"), f.bytes);
});
