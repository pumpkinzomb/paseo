import test from "node:test";
import assert from "node:assert/strict";
import { obsolete } from "./retire-incompatible-renderers.mjs";
const id = "a".repeat(64),
  runtime = "b".repeat(64),
  baseRuntime = "c".repeat(64),
  bundle = "d".repeat(64);
const info = {
  current: "20261221.10.0",
  version: "20261221.9.0",
  runtime,
  approval: { schemaVersion: 1, renderer: id, baseRuntime, bundleDigest: bundle },
  id,
  bundle,
  state: { schemaVersion: 1, active: { renderer: id, baseRuntime }, trial: null },
};
test("a full app update retires an obsolete renderer even with a stale pointer", () => {
  assert.equal(obsolete(info), true);
});
for (const [label, change] of Object.entries({
  compatible: { runtime: baseRuntime },
  pending: { state: { ...info.state, trial: {} } },
  unknown: { state: null },
  mismatch: { bundle: "other" },
  same: { version: info.current },
  future: { version: "20261222.1.0" },
  unapproved: { approval: null },
  swapped: { id: "f".repeat(64) },
  live: { state: { ...info.state, active: { renderer: id, baseRuntime: runtime } } },
})) {
  test("retain " + label, () => assert.equal(obsolete({ ...info, ...change }), false));
}
import fs from "node:fs/promises";
import path from "node:path";
import os from "node:os";
import { hasEnrollment } from "./finalize-managed-local-apply.mjs";
import { verificationSpool } from "./owned-verification-extract.mjs";
test("an empty notarization directory does not count as enrollment", async (t) => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), "neko-enrollment-"));
  t.after(() => fs.rm(dir, { recursive: true, force: true }));
  const token = "a".repeat(32);
  assert.equal(await hasEnrollment(dir, token), false);
  const dest = path.join(dir, verificationSpool, token);
  await fs.mkdir(dest, { recursive: true });
  assert.equal(await hasEnrollment(dir, token), false);
  await fs.writeFile(path.join(dest, "owned-extract.json"), "{}");
  assert.equal(await hasEnrollment(dir, token), true);
});
