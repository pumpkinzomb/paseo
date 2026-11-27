import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import * as fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { installedVersionArchivePath } from "./installed-version-catalog.mjs";
import { promoteInstalledVersionArchive, versionPromotionIdentity } from "./installed-version-promotion.mjs";

const stat = (file) => fs.lstat(file, { bigint: true });
const missing = async (file) => assert.rejects(fs.lstat(file), { code: "ENOENT" });
async function fixture(t) {
  const scratch = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), "version-promotion-")));
  t.after(() => fs.rm(scratch, { force: true, recursive: true }));
  const sourceFile = path.join(scratch, "source.zip");
  const deploymentRoot = path.join(scratch, "deployment");
  await fs.mkdir(deploymentRoot, { mode: 0o700 });
  const data = Buffer.from("disposable signed archive bytes, not signed app");
  await fs.writeFile(sourceFile, data, { mode: 0o600 });
  const artifact = {
    version: "0.16.17",
    build: "20261121.1.0",
    token: "a".repeat(32),
    revision: "3".repeat(40),
    bytes: data.length,
    sha256: createHash("sha256").update(data).digest("hex"),
    sha512: createHash("sha512").update(data).digest("hex"),
  };
  const input = {
    deploymentRoot,
    deploymentIdentity: versionPromotionIdentity(await stat(deploymentRoot)),
    sourceFile,
    sourceIdentity: versionPromotionIdentity(await stat(sourceFile)),
    artifact,
  };
  const target = (entry) => path.join(deploymentRoot, installedVersionArchivePath(entry));
  return { input, target, data };
}
const ownerFor = (target) => path.join(path.dirname(target), "owner-v1.json");

test("durably publishes both exact identities without overwrite; distinct builds remain separate", async (t) => {
  const { input, target, data } = await fixture(t);
  const [first, second] = await Promise.allSettled([
    promoteInstalledVersionArchive(input),
    promoteInstalledVersionArchive(input),
  ]);
  const results = [first, second];
  const success = results.find(({ status }) => status === "fulfilled");
  assert.equal(results.filter(({ status }) => status === "fulfilled").length, 1);
  assert.equal(results.find(({ status }) => status === "rejected").reason.code, "EEXIST");
  const zip = target(input.artifact);
  assert.deepEqual(await fs.readFile(zip), data);
  assert.deepEqual(JSON.parse(await fs.readFile(ownerFor(zip), "utf8")), success.value);
  assert.deepEqual(success.value.archiveIdentity, versionPromotionIdentity(await stat(zip)));
  const next = { ...input.artifact, build: "20261121.2.0", token: "2".repeat(32) };
  await promoteInstalledVersionArchive({ ...input, artifact: next });
  assert.notEqual(target(next), zip);
  assert.deepEqual(await fs.readFile(target(next)), data);
});

test("wrong SHA512 leaves reserved slot non-consumable with no archive or receipt", async (t) => {
  const { input, target } = await fixture(t);
  const artifact = { ...input.artifact, sha512: "0".repeat(128) };
  await assert.rejects(promoteInstalledVersionArchive({ ...input, artifact }), /digest mismatch/);
  await missing(target(artifact));
  await missing(ownerFor(target(artifact)));
  await assert.rejects(promoteInstalledVersionArchive(input), { code: "EEXIST" });
});

test("rejects aliases in the source or destination and mismatched root/source identities", async (t) => {
  const { input, target } = await fixture(t);
  const sourceAlias = input.sourceFile + "-alias";
  await fs.symlink(input.sourceFile, sourceAlias);
  await assert.rejects(promoteInstalledVersionArchive({ ...input, sourceFile: sourceAlias }));
  await assert.rejects(promoteInstalledVersionArchive({
    ...input, sourceIdentity: { ...input.sourceIdentity, ino: "0" },
  }), /unsafe or replaced/i);
  await assert.rejects(promoteInstalledVersionArchive({
    ...input, deploymentIdentity: { ...input.deploymentIdentity, ino: "0" },
  }), /unsafe or replaced/i);
  await fs.symlink(path.dirname(input.sourceFile), path.join(input.deploymentRoot, "versions"));
  await assert.rejects(promoteInstalledVersionArchive(input));
  await missing(target(input.artifact));
});
