import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs/promises";
import path from "node:path";
import os from "node:os";
import { execFileSync, spawnSync } from "node:child_process";
import { automaticProjectDependencyDonor } from "./automatic-project-dependency-donor.mjs";
import { prepareDependencies } from "./dev-update-dependencies.mjs";

async function fixture(t) {
  const root = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), "auto donor fixture ")));
  t.after(() => fs.rm(root, { recursive: true, force: true }));
  const source = path.join(root, "task with spaces");
  await fs.mkdir(source);
  const git = (...args) =>
    execFileSync("/usr/bin/git", ["-C", source, ...args], { stdio: "ignore" });
  git("init", "-b", "task");
  const commit = () => {
    git("add", "--all");
    git("-c", "user.name=Test", "-c", "user.email=test@example.test", "commit", "-m", "fixture");
  };
  await fs.writeFile(
    path.join(source, "package.json"),
    JSON.stringify({ name: "fixture", version: "1.0.0" }),
  );
  await fs.writeFile(
    path.join(source, "package-lock.json"),
    JSON.stringify({ lockfileVersion: 3, packages: { "": {} } }),
  );
  commit();
  const releases = path.join(root, "donors");
  return { source, releases, repository: "fixture", commit };
}

test("serializes same-input requests, clones the sealed donor and keeps older inputs selectable", async (t) => {
  const f = await fixture(t);
  let calls = 0;
  const install = async (stage) => {
    calls++;
    await fs.mkdir(path.join(stage, "node_modules"));
    await fs.writeFile(path.join(stage, "node_modules", "payload"), "sealed");
  };
  const build = () => automaticProjectDependencyDonor(f, { install });
  const [a, b] = await Promise.all([build(), build()]);
  assert.deepEqual(a, b);
  assert.equal(calls, 1);
  assert.equal((await prepareDependencies({ ...a, source: f.source })).mode, "reuse");
  await fs.rm(path.join(f.source, "node_modules"), { recursive: true });
  await fs.writeFile(
    path.join(f.source, "package-lock.json"),
    JSON.stringify({ lockfileVersion: 3, packages: { "": { name: "fixture" } } }),
  );
  f.commit();
  const next = await build();
  assert.notEqual(next.donor.id, a.donor.id);
  await fs.access(path.join(f.releases, a.donor.id, "release.json"));
  assert.equal(calls, 2);
});

test("rejects competing lockfiles and dirty npm inputs before any installer call", async (t) => {
  const f = await fixture(t);
  const install = () => assert.fail("unsupported input ran installer");
  await fs.writeFile(path.join(f.source, "package.json"), "{}");
  await assert.rejects(automaticProjectDependencyDonor(f, { install }), /committed revision/);
  await fs.writeFile(path.join(f.source, "pnpm-lock.yaml"), "lockfileVersion: '9.0'\n");
  f.commit();
  await assert.rejects(automaticProjectDependencyDonor(f, { install }), {
    code: "unsupported_dependency_manager",
  });
});

test("a failed install leaves no published donor or temporary tree", async (t) => {
  const f = await fixture(t);
  await assert.rejects(
    automaticProjectDependencyDonor(f, {
      async install(stage) {
        await fs.mkdir(path.join(stage, "node_modules"));
        throw Error("cache miss");
      },
    }),
    /cache miss/,
  );
  assert.deepEqual(await fs.readdir(f.releases), []);
});

test("seals tracked pnpm workspace inputs and reuses a frozen donor", async (t) => {
  const f = await fixture(t);
  await fs.rm(path.join(f.source, "package-lock.json"));
  await fs.writeFile(
    path.join(f.source, "package.json"),
    JSON.stringify({
      name: "fixture",
      version: "1.0.0",
      packageManager: "pnpm@10.34.9",
      private: true,
    }),
  );
  await fs.writeFile(path.join(f.source, "pnpm-lock.yaml"), "lockfileVersion: '9.0'\n");
  await fs.writeFile(
    path.join(f.source, "pnpm-workspace.yaml"),
    'packages: ["packages/*"]\nnodeLinker: "hoisted"\n',
  );
  await fs.mkdir(path.join(f.source, "packages", "a"), { recursive: true });
  await fs.writeFile(
    path.join(f.source, "packages", "a", "package.json"),
    '{"name":"a","version":"1.0.0"}',
  );
  f.commit();
  const recipe = await automaticProjectDependencyDonor(f, {
    install: async (stage) => {
      assert.match(
        await fs.readFile(path.join(stage, "packages", "a", "package.json"), "utf8"),
        /"name":"a"/,
      );
      await fs.mkdir(path.join(stage, "node_modules"));
      await fs.writeFile(path.join(stage, "node_modules", "payload"), "sealed");
      const bin = path.join(stage, "node_modules", "fixture", "node_modules", ".bin");
      await fs.mkdir(bin, { recursive: true });
      await fs.symlink("../not-installed/bin/alias", path.join(bin, "alias"));
    },
  });
  assert.match(recipe.donor.id, /^pnpm-/);
  assert.equal((await prepareDependencies({ ...recipe, source: f.source })).mode, "reuse");
  await fs.writeFile(
    path.join(f.source, "pnpm-workspace.yaml"),
    'packages: ["packages/*"]\nconfigDependencies: {"x":"1.0.0"}\n',
  );
  f.commit();
  await assert.rejects(
    automaticProjectDependencyDonor(f, {
      install: () => assert.fail("unknown configuration reached the installer"),
    }),
    { code: "unsupported_dependency_manager" },
  );
});

test("builds a real offline pnpm workspace donor with its linked workspace package", async (t) => {
  const probe = spawnSync("/opt/homebrew/bin/corepack", ["pnpm@10.34.9", "--version"], {
    env: { ...process.env, COREPACK_ENABLE_NETWORK: "0" },
    encoding: "utf8",
  });
  if (probe.status !== 0 || probe.stdout.trim() !== "10.34.9")
    return t.skip("exact pnpm Corepack runtime is unavailable");
  const f = await fixture(t);
  await fs.rm(path.join(f.source, "package-lock.json"));
  await fs.writeFile(
    path.join(f.source, "package.json"),
    JSON.stringify({
      name: "fixture",
      version: "1.0.0",
      packageManager: "pnpm@10.34.9",
      private: true,
      dependencies: { "@fixture/shared": "workspace:*" },
    }),
  );
  await fs.writeFile(
    path.join(f.source, "pnpm-workspace.yaml"),
    'packages: ["packages/*"]\nnodeLinker: "hoisted"\n',
  );
  await fs.mkdir(path.join(f.source, "packages", "shared"), { recursive: true });
  await fs.writeFile(
    path.join(f.source, "packages", "shared", "package.json"),
    '{"name":"@fixture/shared","version":"1.0.0"}',
  );
  await fs.writeFile(
    path.join(f.source, "pnpm-lock.yaml"),
    "lockfileVersion: '9.0'\n\nsettings:\n  autoInstallPeers: true\n  excludeLinksFromLockfile: false\n\nimporters:\n\n  .:\n    dependencies:\n      '@fixture/shared':\n        specifier: workspace:*\n        version: link:packages/shared\n\n  packages/shared: {}\n",
  );
  f.commit();
  const recipe = await automaticProjectDependencyDonor(f);
  assert.match(recipe.donor.id, /^pnpm-/);
  assert.equal((await prepareDependencies({ ...recipe, source: f.source })).mode, "reuse");
  const link = path.join(f.source, "node_modules", "@fixture", "shared");
  assert.equal(await fs.realpath(link), path.join(f.source, "packages", "shared"));
});

test("distinguishes independent nested pnpm projects from an unavailable worker scope", async (t) => {
  const f = await fixture(t);
  await fs.unlink(path.join(f.source, "package.json"));
  for (const name of ["app", "other"]) {
    const dir = path.join(f.source, "projects", name);
    await fs.mkdir(dir, { recursive: true });
    await fs.writeFile(path.join(dir, "pnpm-lock.yaml"), "lockfileVersion: '9.0'");
  }
  f.commit();
  await assert.rejects(automaticProjectDependencyDonor(f, { install: () => assert.fail() }), {
    code: "nested_project",
    message: /Nested pnpm projects detected.*verify existing local dependencies/,
  });
});
