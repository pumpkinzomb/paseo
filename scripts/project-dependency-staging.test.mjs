import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { createHash, randomUUID } from "node:crypto";
import {
  openProjectDependencyStage,
  isProjectDependencyStageInUse,
} from "./project-dependency-staging.mjs";
import {
  projectDependencyFailureCode,
  projectDependencyFailureProbe,
} from "./project-dependency-preparation.mjs";

const hash = (value) => createHash("sha256").update(value).digest("hex");

async function fixture(t) {
  const temp = await fs.mkdtemp(path.join(await fs.realpath(os.tmpdir()), "paseo-owned-stage-"));
  t.after(() => fs.rm(temp, { recursive: true, force: true }));
  const root = path.join(temp, "task");
  const registry = path.join(temp, "registry");
  const donorRoot = path.join(temp, "donor");
  const entries = {
    "node_modules/pkg/package.json": { sha256: hash("sealed package"), executable: false },
    "packages/app/node_modules/tool/index.js": { sha256: hash("sealed tool"), executable: false },
  };
  await fs.mkdir(path.join(root, "packages/app"), { recursive: true, mode: 0o700 });
  async function populate(dir, selection = Object.keys(entries)) {
    for (const [name, bytes] of Object.entries({
      "node_modules/pkg/package.json": "sealed package",
      "packages/app/node_modules/tool/index.js": "sealed tool",
    })) {
      if (!selection.includes(name)) continue;
      const file = path.join(dir, name);
      await fs.mkdir(path.dirname(file), { recursive: true, mode: 0o700 });
      await fs.writeFile(file, bytes);
    }
  }
  await populate(donorRoot);
  const binding = {
    id: randomUUID(),
    generation: 1,
    contextDigest: hash("context"),
    donorDigest: hash("donor"),
  };
  const open = (changes) =>
    openProjectDependencyStage({
      root,
      registry,
      binding,
      donor: { root: donorRoot, digest: binding.donorDigest },
      entries,
      previousWriterClosed: false,
      active: async () => false,
      ...changes,
    });
  return { root, registry, binding, open, populate };
}

test("exact closed partial clone is reclaimed, a fresh attempt becomes independently owned", async (t) => {
  const f = await fixture(t);
  const previous = await f.open();
  const owner = path.join(f.registry, f.binding.id + ".json");
  const authority = JSON.parse(await fs.readFile(owner, "utf8"));
  assert.deepEqual(authority.binding, f.binding);
  assert.equal(authority.scratch, previous.scratch);
  await f.populate(previous.scratch, ["node_modules/pkg/package.json"]);
  await assert.rejects(f.open(), /writer closure/);
  await assert.rejects(f.open({ previousWriterClosed: true, active: async () => true }), /in use/);
  await assert.rejects(
    f.open({ previousWriterClosed: true, binding: { ...f.binding, generation: 2 } }),
    /another attempt/,
  );
  assert.equal(
    await fs.readFile(path.join(previous.scratch, "node_modules/pkg/package.json"), "utf8"),
    "sealed package",
  );
  const reopened = await f.open({ previousWriterClosed: true });
  assert.deepEqual(await fs.readdir(reopened.scratch), []);
  assert.ok(
    (await fs.readdir(f.registry)).some((name) => name.startsWith(f.binding.id + ".reclaimed-")),
  );
  await assert.rejects(fs.lstat(path.join(f.root, "node_modules")), { code: "ENOENT" });
});

test(
  "closed scratch recovery checks real consumers before and after quarantine",
  { skip: process.platform !== "darwin" },
  async (t) => {
    const f = await fixture(t);
    const previous = await f.open();
    await f.populate(previous.scratch);
    const reopened = await f.open({ previousWriterClosed: true, active: undefined });
    assert.deepEqual(await fs.readdir(reopened.scratch), []);
  },
);

test(
  "closed directory-only clone reclaims a wide donor topology",
  { skip: process.platform !== "darwin" },
  async (t) => {
    const f = await fixture(t);
    const entries = Object.fromEntries(
      Array.from({ length: 1200 }, (_, i) => [
        `node_modules/pkg${i}/nested/empty.js`,
        { sha256: hash(""), executable: false },
      ]),
    );
    const previous = await f.open({ entries });
    for (const name of Object.keys(entries))
      await fs.mkdir(path.dirname(path.join(previous.scratch, name)), { recursive: true });
    const reopened = await f.open({ entries, previousWriterClosed: true });
    assert.deepEqual(await fs.readdir(reopened.scratch), []);
  },
);

test("a changed or foreign subtree is preserved, never interpreted as a writable scratch", async (t) => {
  const f = await fixture(t);
  const stage = await f.open();
  await f.populate(stage.scratch);
  const foreign = path.join(stage.scratch, "node_modules/pkg/new-user-data");
  await fs.writeFile(foreign, "preserve it");
  await assert.rejects(f.open({ previousWriterClosed: true }), /Unknown data/);
  assert.equal(await fs.readFile(foreign, "utf8"), "preserve it");
});

test(
  "native exclusive publication moves only exact roots and leaves a durable intent",
  { skip: process.platform !== "darwin" },
  async (t) => {
    const f = await fixture(t);
    const stage = await f.open();
    await f.populate(stage.scratch);
    const occupied = path.join(f.root, "node_modules");
    await fs.mkdir(occupied);
    await fs.writeFile(path.join(occupied, "foreign"), "keep");
    await assert.rejects(stage.publish({ revalidate: async () => {} }), /cannot overwrite/);
    assert.equal(await fs.readFile(path.join(occupied, "foreign"), "utf8"), "keep");
    await fs.unlink(path.join(occupied, "foreign"));
    await fs.rmdir(occupied);
    const notified = [];
    await stage.publish({
      revalidate: async () => {},
      onWriter: async (state) => notified.push(state),
    });
    assert.deepEqual(notified, ["starting", "closed", "starting", "closed"]);
    assert.equal(
      await fs.readFile(path.join(f.root, "node_modules/pkg/package.json"), "utf8"),
      "sealed package",
    );
    assert.equal(
      await fs.readFile(path.join(f.root, "packages/app/node_modules/tool/index.js"), "utf8"),
      "sealed tool",
    );
    await assert.rejects(f.open({ previousWriterClosed: true }), /exact recovery transaction/);
  },
);

test("permission error and unproven ownership are distinct typed diagnostics", () => {
  assert.equal(projectDependencyFailureCode({ code: "EACCES" }, "clone"), "filesystem_permission");
  assert.equal(projectDependencyFailureCode({ code: "EPERM" }, "publish"), "filesystem_permission");
  assert.equal(
    projectDependencyFailureCode({ code: "OWNED_SCRATCH_BLOCKED" }, "clone"),
    "scratch_unconfirmed",
  );
  assert.equal(
    projectDependencyFailureCode({ code: "DEPENDENCY_SCRATCH_ACTIVE" }, "scratch"),
    "scratch_active",
  );
  assert.equal(projectDependencyFailureCode({}, "prior-tree"), "prior_tree");
});

test("consumer probe failures preserve their safe command and timeout reason", async () => {
  const timeout = Object.assign(new Error("private path must not escape"), {
    killed: true,
    signal: "SIGTERM",
  });
  await assert.rejects(
    isProjectDependencyStageInUse("/fixture", {
      platform: "darwin",
      execCommand: async () => {
        throw timeout;
      },
    }),
    (error) =>
      error.code === "DEPENDENCY_SCRATCH_PROBE_FAILED" &&
      error.probe === "ps" &&
      error.probeFailure === "timeout" &&
      error.message === "Dependency scratch consumer check failed",
  );
});

test("worker probe diagnostics are allowlisted and never expose command output", () => {
  const error = {
    code: "DEPENDENCY_SCRATCH_PROBE_FAILED",
    probe: "lsof",
    probeFailure: "timeout",
    stderr: "/private/secret",
  };
  assert.equal(projectDependencyFailureCode(error, "scratch"), "scratch_probe_failed");
  assert.deepEqual(projectDependencyFailureProbe(error), { command: "lsof", reason: "timeout" });
  assert.equal(projectDependencyFailureProbe({ ...error, probe: "/private/secret" }), undefined);
});

for (const [file, active] of [
  ["/fixture/owned", true],
  ["/fixture/owned/node_modules/pkg", true],
  ["/fixture/owned-other/pkg", false],
  ["/other/pkg", false],
  ["/fixture/owned\nname", false],
]) {
  test(`bounded scratch consumer inventory classifies exact file ${JSON.stringify(file)}`, async () => {
    const calls = [];
    const result = await isProjectDependencyStageInUse("/fixture/owned", {
      platform: "darwin",
      execCommand: async (command, args) => {
        calls.push([command, args]);
        return {
          stdout: command === "/bin/ps" ? "node worker" : "p123\0\nn" + file + "\0\n",
          stderr: "",
        };
      },
    });
    assert.equal(result, active);
    assert.ok(calls[1][1].includes("-F0pn"));
    assert.ok(!calls[1][1].includes("+D"));
  });
}
