import assert from "node:assert/strict";
import test from "node:test";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { execFileSync } from "node:child_process";
import { dependencyInputs, isDependencyInput } from "./dev-update-dependencies.mjs";
import { releasePackageManager } from "./isolated-lab.mjs";

async function fixture(t, manager) {
  const root = await fs.mkdtemp(path.join(await fs.realpath(os.tmpdir()), "paseo-pnpm-proof-"));
  t.after(() => fs.rm(root, { recursive: true, force: true }));
  const git = (...args) => execFileSync("/usr/bin/git", ["-C", root, ...args], { stdio: "pipe" });
  git("init", "-q");
  const write = async (name, data) => {
    const file = path.join(root, name);
    await fs.mkdir(path.dirname(file), { recursive: true });
    await fs.writeFile(file, data);
    git("add", "--", name);
  };
  await write("package.json", JSON.stringify({ name: "fixture", packageManager: manager }));
  return { root, write };
}

test("pnpm dependency proof binds the lock, config and each patch", async (t) => {
  const { root, write } = await fixture(t, "pnpm@10.34.9");
  await write("pnpm-lock.yaml", "lockfileVersion: '9.0'\n");
  await assert.rejects(dependencyInputs(root), /tracked workspace and lock/);
  await write("pnpm-workspace.yaml", "packages: []\n");
  await write("patches-pnpm/example.patch", "exact patch content");
  const first = await dependencyInputs(root);
  assert.deepEqual(Object.keys(first), ["package.json", "patches-pnpm/example.patch", "pnpm-lock.yaml", "pnpm-workspace.yaml"]);
  await write("patches-pnpm/example.patch", "updated contents");
  assert.notEqual(first["patches-pnpm/example.patch"].sha256,
    (await dependencyInputs(root))["patches-pnpm/example.patch"].sha256);
  assert.equal(isDependencyInput("node_modules/pkg/patches-pnpm/example.patch"), false);
  await write("package-lock.json", "{}\n");
  await assert.rejects(dependencyInputs(root), /competing npm root lock/);
});

test("npm and pnpm routing permits only known fixed package-manager commands", async (t) => {
  const { root, write } = await fixture(t);
  await write("package-lock.json", "{}\n");
  assert.deepEqual(Object.keys(await dependencyInputs(root)), ["package-lock.json", "package.json"]);
  await write("pnpm-workspace.yaml", "packages: []\n");
  await assert.rejects(dependencyInputs(root), /competing pnpm graph/);
  assert.equal(releasePackageManager({}), "npm");
  assert.equal(releasePackageManager({ packageManager: "npm@11.21.0" }), "npm");
  assert.equal(releasePackageManager({ packageManager: "pnpm@10.34.9" }), "pnpm");
  for (const packageManager of ["pnpm@latest", "pnpm", "/tmp/custom", "yarn@1.0.0"])
    assert.throws(() => releasePackageManager({ packageManager }), /Unsupported or unpinned/);
});
