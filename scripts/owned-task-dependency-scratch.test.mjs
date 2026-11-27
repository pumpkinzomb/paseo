import { createHash } from "node:crypto";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import assert from "node:assert/strict";
import test from "node:test";
import {
  createOwnedTaskDependencyScratch,
  reclaimOwnedTaskDependencyScratch,
  verifyOwnedTaskDependencyScratch,
} from "./owned-task-dependency-scratch.mjs";

async function fixture(t) {
  const base = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), "paseo-task-scratch-")));
  t.after(() => fs.rm(base, { recursive: true, force: true }));
  const taskRoot = path.join(base, "task");
  const registry = path.join(base, "registry");
  const donorRoot = path.join(base, "donor");
  for (const dir of [taskRoot, registry, donorRoot]) await fs.mkdir(dir, { mode: 0o700 });
  const binding = {
    id: "exact-preparation",
    generation: 1,
    contextDigest: "a".repeat(64),
    donorDigest: "b".repeat(64),
  };
  const bytes = "fixture dependency";
  const entry = "node_modules/library/payload";
  const entries = {
    [entry]: { sha256: createHash("sha256").update(bytes).digest("hex"), executable: false },
    "node_modules/.bin/library": { link: "../library/payload" },
  };
  await fs.mkdir(path.join(donorRoot, "node_modules/library"), { recursive: true });
  await fs.writeFile(path.join(donorRoot, entry), bytes);
  const owner = await createOwnedTaskDependencyScratch({ taskRoot, registry, binding });
  await fs.mkdir(path.join(owner.scratch, "node_modules/library"), { recursive: true });
  await fs.writeFile(path.join(owner.scratch, entry), bytes);
  return {
    base,
    taskRoot,
    registry,
    donorRoot,
    entries,
    bytes,
    entry,
    ...owner,
    request: {
      taskRoot,
      registry,
      token: owner.token,
      binding,
      verifyDonor: async () => ({ digest: binding.donorDigest, root: donorRoot, entries }),
      assertWriterClosed: async () => true,
      active: async () => false,
    },
  };
}

test("owns a same-volume private scratch before clone, removes only the exact verified subset", async (t) => {
  const f = await fixture(t);
  const record = JSON.parse(await fs.readFile(path.join(f.registry, f.token + ".json"), "utf8"));
  assert.equal(record.binding.generation, 1);
  assert.equal(record.entry.ino, (await fs.stat(f.scratch)).ino);
  await fs.writeFile(path.join(f.taskRoot, "source.txt"), "unfinished source");
  assert.equal(await reclaimOwnedTaskDependencyScratch(f.request), true);
  assert.equal(await fs.readFile(path.join(f.taskRoot, "source.txt"), "utf8"), "unfinished source");
  assert.equal(await fs.readFile(path.join(f.donorRoot, f.entry), "utf8"), f.bytes);
  await assert.rejects(fs.stat(f.scratch), { code: "ENOENT" });
  assert.deepEqual(await fs.readdir(f.registry), [f.token + ".json"]);
});

test("writer state, worktree usage and exact generation must all be positively known", async (t) => {
  const f = await fixture(t);
  await assert.rejects(
    reclaimOwnedTaskDependencyScratch({ ...f.request, assertWriterClosed: async () => false }),
    /closure/,
  );
  await assert.rejects(
    reclaimOwnedTaskDependencyScratch({ ...f.request, active: async () => null }),
    /may be in use/,
  );
  await assert.rejects(
    reclaimOwnedTaskDependencyScratch({
      ...f.request,
      binding: { ...f.request.binding, generation: 2 },
    }),
    /another attempt/,
  );
  await assert.rejects(reclaimOwnedTaskDependencyScratch({ ...f.request, token: "1".repeat(36) }), {
    code: "ENOENT",
  });
  assert.equal(await fs.readFile(path.join(f.scratch, f.entry), "utf8"), f.bytes);
});

test("unknown or changed data, hardlinks, and escaping symlinks are never retired", async (t) => {
  const f = await fixture(t);
  const unknown = path.join(f.scratch, "node_modules/library/user-note");
  await fs.writeFile(unknown, "not producer data");
  await assert.rejects(reclaimOwnedTaskDependencyScratch(f.request), /Unknown data/);
  await fs.unlink(unknown);
  const payload = path.join(f.scratch, f.entry);
  await fs.writeFile(payload, "changed");
  await assert.rejects(reclaimOwnedTaskDependencyScratch(f.request), /payload changed/);
  await fs.unlink(payload);
  await fs.link(path.join(f.donorRoot, f.entry), payload);
  await assert.rejects(reclaimOwnedTaskDependencyScratch(f.request), /payload changed/);
  await fs.unlink(payload);
  await fs.writeFile(payload, f.bytes);
  const bin = path.join(f.scratch, "node_modules/.bin");
  await fs.mkdir(bin);
  await fs.symlink(path.join(f.donorRoot, f.entry), path.join(bin, "library"));
  await assert.rejects(
    reclaimOwnedTaskDependencyScratch(f.request),
    /Unsafe dependency scratch link|Dependency link changed/,
  );
  assert.equal(await fs.readFile(path.join(f.donorRoot, f.entry), "utf8"), f.bytes);
});

test("an uncertain consumer after quarantine retains the exact tree and the claim", async (t) => {
  const f = await fixture(t);
  const request = {
    ...f.request,
    active: async (entry) => entry !== f.scratch,
    reclaim: async () => assert.fail("must not reclaim"),
  };
  await assert.rejects(reclaimOwnedTaskDependencyScratch(request), /in use/);
  const claim = JSON.parse(
    await fs.readFile(path.join(f.registry, f.token + ".reclaim.lock"), "utf8"),
  );
  assert.equal(await fs.readFile(path.join(claim.quarantine, "owned", f.entry), "utf8"), f.bytes);
  await assert.rejects(reclaimOwnedTaskDependencyScratch(request), { code: "EEXIST" });
});

test("the exact exclusive preparation can resume a retained quarantine after its consumer closes", async (t) => {
  const f = await fixture(t);
  await assert.rejects(
    reclaimOwnedTaskDependencyScratch({
      ...f.request,
      active: async (entry) => entry !== f.scratch,
    }),
    /in use/,
  );
  await assert.rejects(
    reclaimOwnedTaskDependencyScratch({
      ...f.request,
      assertReclaimExclusive: async () => false,
    }),
    /exclusive/,
  );
  assert.equal(
    await reclaimOwnedTaskDependencyScratch({
      ...f.request,
      assertReclaimExclusive: async () => true,
    }),
    true,
  );
  await assert.rejects(fs.lstat(f.scratch), { code: "ENOENT" });
  await assert.rejects(fs.lstat(path.join(f.registry, f.token + ".reclaim.lock")), {
    code: "ENOENT",
  });
});

for (const damage of [
  "binding",
  "owner",
  "quarantine inode",
  "staged inode",
  "symlink",
  "lock symlink",
  "malformed claim",
  "active consumer",
  "writer",
  "unknown data",
]) {
  test(`retained quarantine preserves data when ${damage} proof fails`, async (t) => {
    const f = await fixture(t);
    await assert.rejects(
      reclaimOwnedTaskDependencyScratch({
        ...f.request,
        active: async (entry) => entry !== f.scratch,
      }),
      /in use/,
    );
    const lock = path.join(f.registry, f.token + ".reclaim.lock");
    const saved = JSON.parse(await fs.readFile(lock, "utf8"));
    const staged = path.join(saved.quarantine, "owned");
    const request = { ...f.request, assertReclaimExclusive: async () => true };
    let payload = path.join(staged, f.entry);
    if (damage === "binding") request.binding = { ...request.binding, generation: 2 };
    if (damage === "owner") {
      saved.owner.ino++;
      await fs.writeFile(lock, JSON.stringify(saved));
    }
    if (damage === "quarantine inode" || damage === "symlink") {
      const retained = saved.quarantine + "-retained";
      await fs.rename(saved.quarantine, retained);
      payload = path.join(retained, "owned", f.entry);
      if (damage === "symlink") await fs.symlink(retained, saved.quarantine);
      else await fs.mkdir(saved.quarantine, { mode: 0o700 });
    }
    if (damage === "staged inode") {
      const retained = saved.quarantine + "-retained-owned";
      await fs.rename(staged, retained);
      payload = path.join(retained, f.entry);
      await fs.mkdir(staged, { mode: 0o700 });
    }
    if (damage === "lock symlink") {
      await fs.rename(lock, lock + "-retained");
      await fs.symlink(lock + "-retained", lock);
    }
    if (damage === "malformed claim") await fs.writeFile(lock, "{");
    if (damage === "active consumer") request.active = async () => true;
    if (damage === "writer") request.assertWriterClosed = async () => false;
    if (damage === "unknown data") await fs.writeFile(path.join(staged, "user-note"), "preserve");
    let reclaimed = false;
    request.reclaim = async () => {
      reclaimed = true;
    };
    await assert.rejects(reclaimOwnedTaskDependencyScratch(request));
    assert.equal(reclaimed, false);
    assert.equal(await fs.readFile(payload, "utf8"), f.bytes);
    assert.equal((await fs.lstat(lock)).isFile() || (await fs.lstat(lock)).isSymbolicLink(), true);
  });
}

test("an identical-looking replacement directory does not inherit the old attempt", async (t) => {
  const f = await fixture(t);
  await fs.rename(f.scratch, f.scratch + "-retained");
  await fs.mkdir(path.join(f.scratch, "node_modules/library"), { recursive: true, mode: 0o700 });
  await fs.writeFile(path.join(f.scratch, f.entry), f.bytes);
  await assert.rejects(reclaimOwnedTaskDependencyScratch(f.request), /inode changed/);
  assert.equal(await fs.readFile(path.join(f.scratch, f.entry), "utf8"), f.bytes);
  assert.equal(await fs.readFile(path.join(f.scratch + "-retained", f.entry), "utf8"), f.bytes);
});

test("read-only retirement inventory verifies the original owner and subset without removing bytes", async (t) => {
  const f = await fixture(t);
  const before = await fs.readFile(path.join(f.registry, f.token + ".json"));
  await verifyOwnedTaskDependencyScratch({
    ...f.request,
    assertReclaimExclusive: async () => true,
  });
  assert.deepEqual(await fs.readFile(path.join(f.registry, f.token + ".json")), before);
  assert.equal(await fs.readFile(path.join(f.scratch, f.entry), "utf8"), f.bytes);
  assert.deepEqual(await fs.readdir(f.registry), [f.token + ".json"]);
});
for (const change of [
  "writer",
  "exclusive",
  "consumer",
  "donor",
  "owner",
  "payload",
  "unknown",
  "quarantine",
]) {
  test(`read-only retirement inventory preserves rejected ${change} scratch`, async (t) => {
    const f = await fixture(t);
    const request = { ...f.request, assertReclaimExclusive: async () => true };
    if (change === "writer") request.assertWriterClosed = async () => false;
    if (change === "exclusive") request.assertReclaimExclusive = async () => false;
    if (change === "consumer") request.active = async () => null;
    if (change === "donor")
      request.verifyDonor = async () => ({
        digest: "c".repeat(64),
        root: f.donorRoot,
        entries: f.entries,
      });
    if (change === "owner") request.binding = { ...request.binding, generation: 2 };
    if (change === "payload") await fs.writeFile(path.join(f.scratch, f.entry), "changed");
    if (change === "unknown") await fs.writeFile(path.join(f.scratch, "user-note.txt"), "keep");
    if (change === "quarantine")
      await fs.writeFile(path.join(f.registry, f.token + ".reclaim.lock"), "pending");
    await assert.rejects(verifyOwnedTaskDependencyScratch(request));
    assert.ok(await fs.stat(f.scratch));
  });
}
