import assert from "node:assert/strict";
import test from "node:test";
import fs from "node:fs/promises";
import { createHash } from "node:crypto";
import path from "node:path";
import os from "node:os";
import { retireExpiredLocalBuilds } from "./retire-expired-local-builds.mjs";
import { installedVersionArchivePath } from "./installed-version-catalog.mjs";

const hash = (data) => createHash("sha256").update(data).digest("hex");
async function fixture(t) {
  const root = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), "neko-retire-")));
  t.after(() => fs.rm(root, { recursive: true, force: true }));
  const entries = Array.from({ length: 7 }, (_, i) => ({
    token: String(i).padStart(32, "0"),
    revision: String(i).padStart(40, "a"),
    version: "0.22.0",
    build: "20261219." + (12 - i) + ".0",
    sha256: hash("zip" + i),
    sha512: "f".repeat(128),
    bytes: 4,
  }));
  const records = new Map(),
    apps = [],
    zips = [],
    paths = [];
  for (const [i, e] of entries.entries()) {
    const tx = path.join(root, "maintenance-transactions-v1", e.token);
    const plan = {
      candidate: { revision: e.revision, version: e.version, asarSha256: hash("app" + i) },
      approval: {
        capability: {
          token: e.token,
          nextRevision: e.revision,
          oldRevision: entries[i + 1]?.revision,
        },
        candidateDigest: e.sha256,
        zipSha512: e.sha512,
      },
      previous: { token: entries[i + 1]?.token },
    };
    records.set(path.join(tx, "approved-plan.json"), plan);
    records.set(path.join(tx, "journal/11-released.json"), {
      phase: "released",
      digest: hash(JSON.stringify(plan)),
    });
    records.set(path.join(root, "version-references-v1", e.token + ".json"), { artifact: e });
    const app = path.join(root, "candidates", e.token, i % 2 ? "candidate.app" : "Neko Agent.app");
    apps.push(app);
    await fs.mkdir(path.join(app, "Contents/Resources"), { recursive: true });
    await fs.writeFile(path.join(app, "Contents/Resources/app.asar"), "app" + i);
    const zip = path.join(root, installedVersionArchivePath(e));
    zips.push(zip);
    await fs.mkdir(path.dirname(zip), { recursive: true });
    await fs.writeFile(zip, "zip" + i);
  }
  const record = (file) => {
    const value = records.get(file);
    paths.push(file);
    return { value, id: { sha256: hash(JSON.stringify(value)) } };
  };
  const input = {
    root,
    current: entries[0],
    digest: hash(JSON.stringify(records.values().next().value)),
    record,
    async resolveArchive(entry) {
      const zip = path.join(root, installedVersionArchivePath(entry));
      const st = await fs.lstat(zip, { bigint: true });
      if (hash(await fs.readFile(zip)) !== entry.sha256) throw Error("bad zip");
      return {
        storage: "versioned",
        artifact: entry,
        directory: path.dirname(zip),
        archiveIdentity: { dev: String(st.dev), ino: String(st.ino) },
        assertReferenceUnchanged: async () => {},
      };
    },
    verifyApp: async () => {},
    authorize: async () => {},
    inUse: async () => false,
    measure: async () => 4,
  };
  return { input, entries, apps, zips, paths };
}
test("retires both staged names beyond four releases and protects current", async (t) => {
  const { input, apps, zips, paths, entries } = await fixture(t);
  assert.deepEqual(await retireExpiredLocalBuilds(input), { removed: 12, bytes: 48, retained: [] });
  for (const i of [0]) {
    await fs.access(apps[i]);
    await fs.access(zips[i]);
  }
  for (const i of [1, 2, 3, 4, 5, 6]) {
    await assert.rejects(fs.access(apps[i]));
    await assert.rejects(fs.access(zips[i]));
  }
  assert.ok(paths.some((p) => p.includes(entries[5].token)));
  assert.equal((await retireExpiredLocalBuilds(input)).removed, 0);
});
test("busy pairs retry after release and offline recovery stays pinned", async (t) => {
  const { input, apps, zips, entries } = await fixture(t);
  await fs.mkdir(path.join(input.root, "offline-rollbacks-v1", entries[3].token), {
    recursive: true,
  });
  const r = await retireExpiredLocalBuilds({ ...input, inUse: async (p) => p === apps[2] });
  assert.equal(r.removed, 8);
  await fs.access(zips[2]);
  assert.equal((await retireExpiredLocalBuilds(input)).removed, 2);
  await fs.access(apps[3]);
  await fs.access(zips[3]);
});
for (const fault of ["current", "asar", "lease", "receipt", "symlink", "zip"]) {
  test("keeps files on failed " + fault + " validation", async (t) => {
    const { input, apps, zips } = await fixture(t);
    if (fault === "current") await fs.unlink(zips[0]);
    if (fault === "asar")
      await fs.writeFile(path.join(apps[1], "Contents/Resources/app.asar"), "changed");
    if (fault === "zip") await fs.writeFile(zips[1], "changed");
    if (fault === "lease")
      input.authorize = async () => {
        throw Error("changed");
      };
    if (fault === "receipt") input.digest = "invalid";
    if (fault === "symlink") {
      await fs.rename(apps[1], apps[1] + ".original");
      await fs.symlink(apps[0], apps[1]);
    }
    const r = await retireExpiredLocalBuilds(input);
    assert.equal(r.removed, 0);
    assert.equal(r.retained.length, 1);
    await fs.access(apps[1]);
    await fs.access(zips[1]);
  });
}

test("retires the exact notarized transport copy after use, even on retry", async (t) => {
  const { input, apps } = await fixture(t);
  input.producer = { source: path.join(input.root, "source"), attemptId: "attempt-abcdef" };
  const state = path.join(input.root, "build-" + input.current.build + "-abcdef");
  const copy = path.join(state, "stapled", "Neko Agent.app");
  await fs.cp(apps[0], copy, { recursive: true });
  await fs.writeFile(path.join(state, "notary-and-staple.ok"), input.current.build);
  const first = await retireExpiredLocalBuilds({ ...input, inUse: async (p) => p === copy });
  assert.deepEqual(first.retained, [{ stage: "stapled", reason: "in use" }]);
  await fs.access(copy);
  assert.equal((await retireExpiredLocalBuilds(input)).removed, 1);
  await assert.rejects(fs.access(copy));
  await fs.access(apps[0]);
});

test("retries an old busy archive even when all intervening app bundles are gone", async (t) => {
  const { input, apps, zips } = await fixture(t);
  const busy = await retireExpiredLocalBuilds({
    ...input,
    inUse: async (file) => file === zips[6],
  });
  assert.equal(busy.removed, 10);
  await fs.rm(apps[6], { recursive: true });
  assert.equal((await retireExpiredLocalBuilds(input)).removed, 1);
  await assert.rejects(fs.access(zips[6]));
  await fs.access(zips[0]);
});

for (const name of ["candidate.app", "Neko Agent.app"]) {
  test(
    "retires only the completed installer " + name + " and keeps the next update possible",
    async (t) => {
      const { input, apps, zips } = await fixture(t);
      const target = path.join(path.dirname(apps[0]), name);
      if (target !== apps[0]) await fs.rename(apps[0], target);
      const calls = [];
      const options = {
        ...input,
        currentOnly: true,
        beforeStageRemoval: async (file) => {
          await fs.access(file);
          calls.push(file);
        },
      };
      assert.deepEqual(await retireExpiredLocalBuilds(options), {
        removed: 1,
        bytes: 4,
        retained: [],
      });
      assert.deepEqual(calls, [target]);
      await assert.rejects(fs.access(target));
      await fs.access(zips[0]);
      await fs.access(apps[1]);
      assert.equal((await retireExpiredLocalBuilds(options)).removed, 0);
      assert.equal((await retireExpiredLocalBuilds(input)).removed, 12);
      await fs.access(zips[0]);
    },
  );
}
for (const fault of [
  "busy",
  "reopened",
  "recovery",
  "missing archive",
  "changed installer",
  "stale registration",
  "lease lost",
  "unreleased",
]) {
  test("preserves the current installer for " + fault, async (t) => {
    const { input, apps, zips, entries } = await fixture(t);
    let refreshed = false;
    input.currentOnly = true;
    input.beforeStageRemoval = async () => {
      refreshed = true;
      if (fault === "stale registration") throw Error("stale");
    };
    input.inUse = async () => fault === "busy" || (fault === "reopened" && refreshed);
    if (fault === "lease lost")
      input.authorize = async () => {
        throw Error("lost");
      };
    if (fault === "recovery")
      await fs.mkdir(path.join(input.root, "offline-rollbacks-v1", entries[0].token), {
        recursive: true,
      });
    if (fault === "missing archive") await fs.unlink(zips[0]);
    if (fault === "changed installer")
      await fs.writeFile(path.join(apps[0], "Contents/Resources/app.asar"), "changed");
    if (fault === "unreleased") input.digest = "wrong";
    const result = await retireExpiredLocalBuilds(input);
    assert.equal(result.removed, 0);
    assert.equal(result.retained.length, 1);
    await fs.access(apps[0]);
  });
}
test("next publication retires a predecessor ZIP whose installer was already removed", async (t) => {
  const { input, apps, zips, entries } = await fixture(t);
  const current = entries[1];
  const digest = input.record(
    path.join(input.root, "maintenance-transactions-v1", current.token, "approved-plan.json"),
  ).id.sha256;
  const beforeStageRemoval = async () => {};
  const first = await retireExpiredLocalBuilds({
    ...input,
    current,
    digest,
    beforeStageRemoval,
    currentOnly: true,
  });
  assert.equal(first.removed, 1);
  await assert.rejects(fs.access(apps[1]));
  await fs.access(zips[1]);
  const next = await retireExpiredLocalBuilds({ ...input, beforeStageRemoval });
  assert.deepEqual(next.retained, []);
  await assert.rejects(fs.access(apps[0]));
  await assert.rejects(fs.access(zips[1]));
  await fs.access(zips[0]);
});
