import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import * as fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import {
  resolveInstalledVersionArchive,
  verifyVersionArchivePayload,
} from "../packages/server/src/server/installed-version-archive-reader.ts";
import { adoptFinalizedDirectMaintenanceArchive } from "./direct-maintenance-archive-custody.mjs";
import { versionPromotionIdentity } from "./installed-version-promotion.mjs";
const fingerprint = async (file) =>
  versionPromotionIdentity(await fs.lstat(file, { bigint: true }));
async function fixture(t) {
  const root = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), "direct-custody-")));
  t.after(() => fs.rm(root, { recursive: true, force: true }));
  const deploymentRoot = path.join(root, ".paseo-installed");
  await fs.mkdir(deploymentRoot, { mode: 0o700 });
  const sourceFile = path.join(root, "producer.zip");
  const contents = Buffer.from("exact signed archive fixture");
  await fs.writeFile(sourceFile, contents, { mode: 0o600 });
  const proof = {
    deploymentRoot,
    deploymentIdentity: await fingerprint(deploymentRoot),
    sourceFile,
    sourceIdentity: await fingerprint(sourceFile),
    maintenanceDigest: "1".repeat(64),
    artifact: {
      token: "2".repeat(32),
      revision: "3".repeat(40),
      version: "0.16.45",
      build: "20261125.4.0",
      bytes: contents.length,
      sha256: createHash("sha256").update(contents).digest("hex"),
      sha512: createHash("sha512").update(contents).digest("hex"),
    },
  };
  const p = {
    assertFinalized: async () => true,
    async withAdoptionFence(_token, _assertCurrent, operation) {
      return operation(async () => {});
    },
    verifyVersionArchivePayload,
    resolveInstalledVersionArchive,
  };
  return {
    proof,
    p,
    contents,
    deploy: () => adoptFinalizedDirectMaintenanceArchive(proof, p),
  };
}

test("no final receipt prevents even staging", async (t) => {
  const { proof, p, deploy } = await fixture(t);
  p.assertFinalized = async () => false;
  await assert.rejects(deploy(), /No exact finalized/);
  assert.deepEqual(await fs.readdir(proof.deploymentRoot), []);
});

test("replaced or tampered source is not published", async (t) => {
  const { proof, deploy } = await fixture(t);
  await fs.writeFile(proof.sourceFile, Buffer.from("wrong ".repeat(4)));
  await assert.rejects(deploy());
  await assert.rejects(fs.lstat(path.join(proof.deploymentRoot, "version-references-v1")), {
    code: "ENOENT",
  });
});

test("promoted exact owner retries without producer and ordinary reader resolves", async (t) => {
  const { proof, p, deploy, contents } = await fixture(t);
  const verify = p.verifyVersionArchivePayload;
  p.verifyVersionArchivePayload = async () => {
    throw Error("interrupted after immutable promotion");
  };
  await assert.rejects(deploy(), /interrupted after/);
  await fs.unlink(proof.sourceFile);
  p.verifyVersionArchivePayload = verify;
  const first = await deploy();
  assert.deepEqual(await fs.readFile(first.canonicalPath), contents);
  assert.deepEqual(await deploy(), first);
});

test("stale authority after promotion cannot acquire a canonical reference", async (t) => {
  const { proof, p, deploy } = await fixture(t);
  const verify = p.verifyVersionArchivePayload;
  let current = true;
  p.assertFinalized = async () => current;
  p.verifyVersionArchivePayload = async (...args) => {
    await verify(...args);
    current = false;
  };
  await assert.rejects(deploy(), /No exact finalized/);
  await assert.rejects(fs.lstat(path.join(proof.deploymentRoot, "version-references-v1")), {
    code: "ENOENT",
  });
});
