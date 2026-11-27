import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import * as fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { resolveInstalledVersionArchive } from "../packages/server/src/server/installed-version-archive-reader.ts";
import {
  promoteInstalledVersionArchive,
  versionPromotionIdentity,
} from "./installed-version-promotion.mjs";

const stat = (name) => fs.lstat(name, { bigint: true });
async function fixture(t) {
  const temp = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), "archive-reader-")));
  t.after(() => fs.rm(temp, { recursive: true, force: true }));
  const updaterRoot = path.join(temp, "updater");
  const sourceFile = path.join(temp, "producer.zip");
  const contents = Buffer.from("fake fixture archive");
  const token = "a".repeat(32);
  const expected = {
    token,
    version: "0.16.18",
    revision: "b".repeat(40),
    sha256: createHash("sha256").update(contents).digest("hex"),
    sha512: createHash("sha512").update(contents).digest("hex"),
  };
  const artifact = { ...expected, build: "20261121.2.0", bytes: contents.length };
  await fs.mkdir(updaterRoot, { mode: 0o700 });
  await fs.writeFile(sourceFile, contents, { mode: 0o600 });
  const deploymentIdentity = versionPromotionIdentity(await stat(updaterRoot));
  const legacy = path.join(updaterRoot, "candidates", token);
  await fs.mkdir(legacy, { recursive: true, mode: 0o700 });
  await fs.writeFile(path.join(legacy, "candidate.zip"), contents, { mode: 0o600 });
  const refs = path.join(updaterRoot, "version-references-v1");
  const ref = path.join(refs, `${token}.json`);
  const pointer = { schemaVersion: 1, kind: "installed-version-reference", artifact };
  async function promote() {
    const owner = await promoteInstalledVersionArchive({
      artifact,
      deploymentRoot: updaterRoot,
      deploymentIdentity,
      sourceFile,
      sourceIdentity: versionPromotionIdentity(await stat(sourceFile)),
    });
    return path.join(updaterRoot, owner.archiveRelativePath);
  }
  async function writeReference(value = pointer) {
    await fs.mkdir(refs, { recursive: true, mode: 0o700 });
    await fs.writeFile(ref, JSON.stringify(value), { mode: 0o600 });
  }
  return {
    input: { updaterRoot, deploymentIdentity, expected },
    contents,
    legacy,
    refs,
    ref,
    pointer,
    writeReference,
    promote,
  };
}

test("only absent reference selects verified legacy; never guesses an unreferenced slot", async (t) => {
  const f = await fixture(t);
  await f.promote();
  assert.equal((await resolveInstalledVersionArchive(f.input)).directory, f.legacy);
  await fs.mkdir(f.refs, { mode: 0o700 });
  assert.equal((await resolveInstalledVersionArchive(f.input)).storage, "legacy");
  await fs.writeFile(path.join(f.legacy, "candidate.zip"), "corruption");
  await assert.rejects(resolveInstalledVersionArchive(f.input), /archive changed/i);
});

test("verified versioned slot binds exact promotion owner and both archive digests", async (t) => {
  const f = await fixture(t);
  const zip = await f.promote();
  await f.writeReference();
  const result = await resolveInstalledVersionArchive(f.input);
  assert.equal(result.storage, "versioned");
  assert.equal(result.directory, path.dirname(zip));
  assert.deepEqual(result.archiveIdentity, versionPromotionIdentity(await stat(zip)));
  const { sha512, ...expected } = f.input.expected;
  assert.equal(
    (await resolveInstalledVersionArchive({ ...f.input, expected })).storage,
    "versioned",
  );
  await assert.rejects(
    resolveInstalledVersionArchive({
      ...f.input,
      expected: { ...expected, sha512: "0".repeat(128) },
    }),
    /exact approved artifact/,
  );
  await fs.unlink(zip);
  await fs.writeFile(zip, f.contents, { mode: 0o600 });
  await assert.rejects(resolveInstalledVersionArchive(f.input), /ZIP inode/);
});

test("present bad pointer, ownership or physical alias blocks despite healthy legacy", async (t) => {
  const f = await fixture(t);
  await f.writeReference({ ...f.pointer, path: f.legacy });
  await assert.rejects(resolveInstalledVersionArchive(f.input), /explicit installed archive/);
  await f.writeReference();
  await assert.rejects(resolveInstalledVersionArchive(f.input), { code: "ENOENT" });
  const zip = await f.promote();
  await fs.chmod(path.join(path.dirname(zip), "owner-v1.json"), 0o644);
  await assert.rejects(resolveInstalledVersionArchive(f.input), /unsafe/i);
  await fs.unlink(f.ref);
  await fs.symlink("does-not-exist", f.ref);
  await assert.rejects(resolveInstalledVersionArchive(f.input), { code: "ELOOP" });
});
