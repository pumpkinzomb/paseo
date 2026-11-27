import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import path from "node:path";
import { test } from "node:test";
import { runInNewContext } from "node:vm";
import { readLocalUpdatePredecessor } from "../packages/desktop/src/local-update/local-update-preparation.ts";

const source = "a".repeat(40);
const prior = "b".repeat(40);
const builderSource = readFileSync(
  new URL("../packages/desktop/electron-builder.local.cjs", import.meta.url),
  "utf8",
);

function metadata(predecessorRevision) {
  const require = (name) => {
    if (name === "node:path") return path;
    if (name === "node:child_process") return { execFileSync: () => `${source}\n` };
    throw new Error(`Unrecognized test import: ${name}`);
  };
  require.resolve = (name) => {
    assert.equal(name, "electron/package.json");
    return "/fixture/electron/package.json";
  };
  const module = { exports: {} };
  runInNewContext(builderSource, {
    require,
    module,
    __dirname: "/fixture/paseo/packages/desktop",
    process: {
      env: { PASEO_LOCAL_UPDATE_PREDECESSOR_REVISION: predecessorRevision },
      arch: "arm64",
    },
  });
  assert.equal(module.exports.publish, null);
  return JSON.parse(JSON.stringify(module.exports.extraMetadata.paseoDistribution));
}

test("local package preparation provenance survives signed metadata serialization", () => {
  const distribution = metadata(prior);
  assert.equal(distribution.sourceRevision, source);
  assert.equal(distribution.updatePolicy, "local-only");
  assert.deepEqual(
    readLocalUpdatePredecessor(distribution.preparation, distribution.sourceRevision),
    {
      schemaVersion: 1,
      predecessorRevision: prior,
    },
  );
});

test("old packages without a declaration remain ordinary local packages", () => {
  const distribution = metadata(undefined);
  assert.equal(Object.hasOwn(distribution, "preparation"), false);
  assert.equal(readLocalUpdatePredecessor(distribution.preparation, source), null);
});

test("packaging rejects noncanonical and self predecessor revisions", () => {
  for (const bad of ["", "abc", prior.toUpperCase(), `${prior}\n`, source]) {
    assert.throws(() => metadata(bad), /Invalid local update predecessor revision/);
  }
});

test("readback rejects unknown versions, unexpected authority, and malformed claims", () => {
  for (const bad of [
    { schemaVersion: 2, predecessorRevision: prior },
    { schemaVersion: 1, predecessorRevision: prior, approved: true },
    { schemaVersion: 1, predecessorRevision: source },
    { schemaVersion: 1, predecessorRevision: `${prior}\n` },
    { schemaVersion: 1, predecessorRevision: 1 },
    [prior],
  ]) {
    assert.equal(readLocalUpdatePredecessor(bad, source), null);
  }
  assert.equal(
    readLocalUpdatePredecessor({ schemaVersion: 1, predecessorRevision: prior }, ""),
    null,
  );
});
