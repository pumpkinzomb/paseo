import assert from "node:assert/strict";
import test from "node:test";
import fs from "node:fs/promises";
import path from "node:path";
import os from "node:os";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { scanRelease, hash, manifestDigest } from "./dev-update-store.mjs";
import {
  prepareDependencies,
  cloneDependencyEntries,
  verifyDependencyEntries,
  isDependencyInput,
} from "./dev-update-dependencies.mjs";
const exec = promisify(execFile);
async function fixture(t) {
  const root = await fs.mkdtemp(path.join(await fs.realpath(os.tmpdir()), "dependency-reuse-"));
  t.after(() => fs.rm(root, { recursive: true, force: true }));
  const managedRoot = path.join(root, "scratch"),
    source = path.join(managedRoot, "source"),
    releases = path.join(root, "releases"),
    donorRoot = path.join(releases, "base");
  await fs.mkdir(source, { recursive: true, mode: 0o700 });
  await fs.mkdir(donorRoot, { recursive: true, mode: 0o700 });
  for (const [file, data] of Object.entries({
    "package.json": JSON.stringify({
      scripts: {
        postinstall: "node scripts/postinstall-patches.mjs",
        prepare: "lefthook install --force",
      },
    }),
    "package-lock.json": "{}",
    "scripts/postinstall-patches.mjs": "// reviewed patch hook\n",
    "packages/app/package.json": "{}",
    "packages/app/package-lock.json": "{}",
    "patches/example.patch": "patch\n",
    ".npmrc": "fund=false\n",
    "lefthook.yml": "pre-commit: {}\n",
  })) {
    for (const dir of [source, donorRoot]) {
      await fs.mkdir(path.dirname(path.join(dir, file)), { recursive: true });
      await fs.writeFile(path.join(dir, file), data);
    }
  }
  for (const args of [
    ["init"],
    ["config", "user.name", "Fixture"],
    ["config", "user.email", "fixture@example.invalid"],
    ["add", "."],
    ["commit", "-m", "base"],
  ])
    await exec("git", args, { cwd: source });
  const revision = (await exec("git", ["rev-parse", "HEAD"], { cwd: source })).stdout.trim();
  await fs.mkdir(path.join(donorRoot, "node_modules/electron/dist"), {
    recursive: true,
  });
  await fs.writeFile(
    path.join(donorRoot, "node_modules/electron/dist/electron"),
    "fixture executable",
    { mode: 0o755 },
  );
  await fs.mkdir(path.join(donorRoot, "packages/app/node_modules/pkg"), {
    recursive: true,
  });
  await fs.writeFile(
    path.join(donorRoot, "packages/app/node_modules/pkg/index.js"),
    "fixture nested",
  );
  await fs.mkdir(path.join(donorRoot, "node_modules/.vite"), {
    recursive: true,
  });
  await fs.writeFile(path.join(donorRoot, "node_modules/.vite/results.json"), "cache");
  await fs.mkdir(path.join(donorRoot, "packages/app/dist"));
  await fs.writeFile(path.join(donorRoot, "packages/app/dist/package.json"), "generated");
  await fs.symlink("../packages/app", path.join(donorRoot, "node_modules/app"));
  const manifest = {
    schemaVersion: 1,
    id: "base",
    stateCompatibility: "preserve",
    sourceRevision: revision,
    entries: await scanRelease(donorRoot),
  };
  const donor = { id: "base", digest: manifestDigest(manifest) };
  await fs.writeFile(path.join(donorRoot, "release.json"), JSON.stringify(manifest));
  return {
    root,
    managedRoot,
    releases,
    source,
    donorRoot,
    manifest,
    options: {
      source,
      releases,
      donor,
      minFreeBytes: 0,
      verify: async (releaseDirectory, id, digest) => {
        assert.equal(releaseDirectory, path.join(root, "releases"));
        assert.equal(id, donor.id);
        assert.equal(digest, donor.digest);
        return { root: donorRoot, manifest };
      },
    },
  };
}
test("exact install inputs reuse only dependency entries, including nested Electron payload", async (t) => {
  const f = await fixture(t);
  let plan;
  const result = await prepareDependencies({
    ...f.options,
    clone: async (p) => {
      plan = p;
    },
  });
  assert.equal(result.mode, "reuse");
  assert.ok(plan.entries["node_modules/electron/dist/electron"]);
  assert.ok(plan.entries["packages/app/node_modules/pkg/index.js"]);
  assert.ok(plan.entries["node_modules/app"]);
  assert.equal(plan.entries["node_modules/.vite/results.json"], undefined);
  assert.equal(plan.entries["packages/app/dist/package.json"], undefined);
});
test("changed patch/helper/config/nested lock requires explicit clean install", async (t) => {
  const f = await fixture(t);
  for (const name of [
    "scripts/postinstall-patches.mjs",
    "patches/example.patch",
    ".npmrc",
    "lefthook.yml",
    "packages/app/package-lock.json",
  ]) {
    const file = path.join(f.source, name),
      before = await fs.readFile(file);
    await fs.appendFile(file, "\nchanged\n");
    await assert.rejects(prepareDependencies(f.options), /inputs changed/);
    assert.equal((await prepareDependencies({ ...f.options, allowInstall: true })).mode, "install");
    await fs.writeFile(file, before);
  }
});
test("new package manifests and unknown lifecycle hooks cannot silently reuse", async (t) => {
  const f = await fixture(t);
  await fs.writeFile(
    path.join(f.source, "packages/app/package.json"),
    JSON.stringify({ scripts: { postinstall: "node custom.js" } }),
  );
  await assert.rejects(prepareDependencies(f.options), /Unreviewed/);
  assert.equal((await prepareDependencies({ ...f.options, allowInstall: true })).mode, "install");
});
test("missing donor needs explicit installation; clone failure never falls back", async (t) => {
  const f = await fixture(t);
  await assert.rejects(prepareDependencies({ ...f.options, donor: undefined }), /explicitly/);
  assert.equal(
    (
      await prepareDependencies({
        ...f.options,
        donor: undefined,
        allowInstall: true,
      })
    ).mode,
    "install",
  );
  await assert.rejects(
    prepareDependencies({
      ...f.options,
      allowInstall: true,
      clone: async () => {
        throw Error("clone unavailable");
      },
    }),
    /clone unavailable/,
  );
});
test("strict CoW clone is independent, preserves symlinks/mode and detects later corruption", async (t) => {
  const f = await fixture(t);
  const result = await prepareDependencies(f.options);
  assert.equal(result.mode, "reuse");
  await verifyDependencyEntries(f.source, result.entries, f.donorRoot);
  const target = path.join(f.source, "node_modules/electron/dist/electron");
  await fs.writeFile(target, "changed");
  assert.equal(
    await fs.readFile(path.join(f.donorRoot, "node_modules/electron/dist/electron"), "utf8"),
    "fixture executable",
  );
  await assert.rejects(verifyDependencyEntries(f.source, result.entries), /payload changed/);
});
test("clone refuses collisions, path traversal, aliases and insufficient reserve", async (t) => {
  const f = await fixture(t),
    entry = {
      "node_modules/electron/dist/electron":
        f.manifest.entries["node_modules/electron/dist/electron"],
    };
  await assert.rejects(
    cloneDependencyEntries({
      source: f.donorRoot,
      destination: f.source,
      entries: entry,
      minFreeBytes: Number.MAX_SAFE_INTEGER,
    }),
    /reserve/,
  );
  await fs.symlink(f.donorRoot, path.join(f.source, "node_modules"));
  await assert.rejects(
    cloneDependencyEntries({
      source: f.donorRoot,
      destination: f.source,
      entries: entry,
      minFreeBytes: 0,
    }),
    /alias/,
  );
  await assert.rejects(
    cloneDependencyEntries({
      source: f.source,
      destination: f.source,
      entries: entry,
      minFreeBytes: 0,
    }),
    /overlap/,
  );
  await assert.rejects(
    cloneDependencyEntries({
      source: f.donorRoot,
      destination: f.source,
      entries: {
        "node_modules/../../escape": { sha256: hash("x"), executable: false },
      },
      minFreeBytes: 0,
    }),
    /Unsafe/,
  );
});
test("input classification includes install configuration, excludes payload manifests", () => {
  for (const name of [
    "package.json",
    "packages/a/npm-shrinkwrap.json",
    ".yarnrc.yml",
    "patches/a.patch",
    "packages/a/patches/a.patch",
    "lefthook.yml",
    "scripts/postinstall-patches.mjs",
  ])
    assert.equal(isDependencyInput(name), true, name);
  assert.equal(isDependencyInput("node_modules/pkg/package.json"), false);
});

test("missing donor history fails closed even when installation was allowed", async (t) => {
  const f = await fixture(t);
  f.manifest.sourceRevision = "0".repeat(40);
  await assert.rejects(
    prepareDependencies({ ...f.options, allowInstall: true }),
    /donor commit is unavailable/,
  );
});

test("real pre-build failure hook prunes only its verified clone, retaining source and receipt", async (t) => {
  const f = await fixture(t);
  const { prepareStageDependencies } = await import("./dev-update.mjs");
  const { registerDependencyScratch } = await import("./dev-update-cleanup.mjs");
  let failure;
  try {
    await prepareStageDependencies(
      {
        staging: f.source,
        releases: f.releases,
        dependencyDonor: f.options.donor,
        installDependencies: false,
        minFreeBytes: 0,
        managedRoot: f.managedRoot,
        protectedPaths: [f.donorRoot],
      },
      {
        register: (options) => registerDependencyScratch({ ...options, minFileBytes: 0 }),
        prepare: (options) =>
          prepareDependencies({
            ...options,
            clone: async (plan) => {
              await cloneDependencyEntries(plan);
              throw Error("forced pre-build failure");
            },
          }),
      },
    );
  } catch (error) {
    failure = error;
  }
  assert.match(failure?.message ?? "", /forced pre-build failure/);
  assert.equal(failure.dependencyCleanupError, undefined);
  assert.equal(failure.dependencyCleanup.result.state, "dependencies-pruned");
  await assert.rejects(fs.access(path.join(f.source, "node_modules/electron/dist/electron")), {
    code: "ENOENT",
  });
  await fs.access(path.join(f.source, "package.json"));
  await fs.access(path.join(f.source, ".git"));
  await fs.access(path.join(f.source, ".dependencies-pruned.json"));
  assert.equal(
    await fs.readFile(path.join(f.donorRoot, "node_modules/electron/dist/electron"), "utf8"),
    "fixture executable",
  );
});

test("native clone input/spawn errors do not permit cleanup before child close", async () => {
  const { EventEmitter } = await import("node:events");
  const { runNativeClone } = await import("./dev-update-dependencies.mjs");
  for (const source of ["stdin", "process"]) {
    const child = new EventEmitter();
    child.stdin = new EventEmitter();
    child.stderr = new EventEmitter();
    child.stdin.end = () => {};
    let settled = false;
    const result = runNativeClone({}, { spawnProcess: () => child }).then(
      () => {
        settled = true;
        return undefined;
      },
      (error) => {
        settled = true;
        return error;
      },
    );
    (source === "stdin" ? child.stdin : child).emit("error", Error("early error"));
    await Promise.resolve();
    assert.equal(settled, false);
    child.emit("close", 1);
    assert.match((await result).message, /early error/);
  }
});

test("final scan detects payload, permission, link and missing dependency changes", async (t) => {
  const { verifyDependencyMetadata, assertDependencyManifest } =
    await import("./dev-update-dependencies.mjs");
  const root = await fs.mkdtemp(
    path.join(await fs.realpath(os.tmpdir()), "dependency-final-scan-"),
  );
  t.after(() => fs.rm(root, { recursive: true, force: true }));
  const file = path.join(root, "payload");
  await fs.writeFile(file, "before");
  await fs.symlink("payload", path.join(root, "link"));
  const expected = await scanRelease(root);
  await verifyDependencyMetadata(root, expected);
  assertDependencyManifest(expected, await scanRelease(root));
  await fs.writeFile(file, "after!");
  // Cheap metadata pass is deliberately not a content check.
  await verifyDependencyMetadata(root, expected);
  assert.throws(() => assertDependencyManifest(expected, {}), /payload changed/);
  assert.throws(
    () =>
      assertDependencyManifest(expected, {
        ...expected,
        payload: { ...expected.payload, sha256: "changed" },
      }),
    /payload changed/,
  );
  assert.throws(
    () =>
      assertDependencyManifest(expected, {
        ...expected,
        payload: {
          ...expected.payload,
          executable: !expected.payload.executable,
        },
      }),
    /payload changed/,
  );
  assert.throws(
    () =>
      assertDependencyManifest(expected, {
        ...expected,
        link: { link: "elsewhere" },
      }),
    /payload changed/,
  );
  const changed = await scanRelease(root);
  assert.throws(() => assertDependencyManifest(expected, changed), /payload changed/);
  await fs.chmod(file, 0o755);
  await assert.rejects(verifyDependencyMetadata(root, expected), /payload changed/);
  await fs.chmod(file, 0o644);
  await fs.link(file, path.join(root, "hardlink"));
  await assert.rejects(verifyDependencyMetadata(root, expected), /payload changed/);
});

async function metadataFixture(t, plugin = false, desktop = false) {
  const f = await fixture(t);
  const files = {
    "package.json": {
      name: "paseo",
      version: "1.0.0",
      workspaces: ["packages/app"],
      scripts: { prepare: "lefthook install --force" },
    },
    "packages/app/package.json": {
      name: "@getpaseo/app",
      version: "1.0.0",
      dependencies: { external: "^1.0.0" },
    },
    "package-lock.json": {
      name: "paseo",
      version: "1.0.0",
      packages: {
        "": { name: "paseo", version: "1.0.0" },
        "packages/app": {
          name: "@getpaseo/app",
          version: "1.0.0",
          dependencies: { external: "^1.0.0" },
        },
        "node_modules/external": {
          version: "1.0.1",
          resolved: "https://example.invalid/pkg.tgz",
          integrity: "sha512-original",
        },
      },
    },
    "packages/app/package-lock.json": {
      name: "@getpaseo/app",
      version: "0.9.0",
      packages: {
        "": { name: "@getpaseo/app", version: "0.9.0", dependencies: { external: "^1.0.0" } },
      },
    },
  };
  if (plugin) {
    files["package.json"].workspaces.push("packages/plugin");
    files["packages/plugin/package.json"] = {
      name: "@getpaseo/plugin",
      version: "1.0.0",
      scripts: {
        "typecheck:examples":
          "npm --prefix ../../plugin-examples/markdown-panel install --ignore-scripts --no-audit --no-fund && tsgo -p tsconfig.examples.json --noEmit",
      },
    };
  }
  if (desktop) {
    files["package.json"].workspaces.push("packages/desktop");
    files["packages/desktop/package.json"] = {
      name: "@getpaseo/desktop",
      version: "1.0.0",
      main: "dist/main.js",
      scripts: { "build:main": "tsc -p tsconfig.json" },
    };
    await fs.mkdir(path.join(f.source, "packages/desktop/src"), { recursive: true });
    await fs.writeFile(
      path.join(f.source, "packages/desktop/src/entry.ts"),
      "export const entry = true;\n",
    );
    const objects = (
      await exec("git", ["rev-parse", "--path-format=absolute", "--git-common-dir"])
    ).stdout.trim();
    await fs.mkdir(path.join(f.source, ".git/objects/info"), { recursive: true });
    await fs.writeFile(
      path.join(f.source, ".git/objects/info/alternates"),
      path.join(objects, "objects") + "\n",
    );
  }
  for (const [name, value] of Object.entries(files)) {
    await fs.mkdir(path.dirname(path.join(f.source, name)), { recursive: true });
    await fs.mkdir(path.dirname(path.join(f.donorRoot, name)), { recursive: true });
    const bytes = JSON.stringify(value);
    await fs.writeFile(path.join(f.source, name), bytes);
    await fs.writeFile(path.join(f.donorRoot, name), bytes);
  }
  await exec("git", ["add", "."], { cwd: f.source });
  await exec("git", ["commit", "-m", "metadata baseline"], { cwd: f.source });
  f.manifest.sourceRevision = (
    await exec("git", ["rev-parse", "HEAD"], { cwd: f.source })
  ).stdout.trim();
  f.manifest.entries = await scanRelease(f.donorRoot);
  if (desktop) {
    const tree = (await exec("git", ["rev-parse", "HEAD^{tree}"], { cwd: f.source })).stdout.trim();
    const merged = (
      await exec(
        "git",
        [
          "commit-tree",
          tree,
          "-p",
          f.manifest.sourceRevision,
          "-p",
          "72f79c0eec001bd9d60f1f400b765e6439e1245d",
          "-m",
          "reviewed entry ancestry fixture",
        ],
        { cwd: f.source },
      )
    ).stdout.trim();
    await exec("git", ["update-ref", "HEAD", merged], { cwd: f.source });
  }
  for (const [name, value] of Object.entries(files)) {
    value.version = "1.0.1";
    if (name === "packages/desktop/package.json") value.main = "dist/entry.js";
    if (name === "packages/plugin/package.json")
      value.scripts["typecheck:examples"] = "tsgo -p tsconfig.examples.json --noEmit";
    for (const [key, record] of Object.entries(value.packages ?? {}))
      if (!key.includes("node_modules")) record.version = "1.0.1";
    await fs.writeFile(path.join(f.source, name), JSON.stringify(value));
  }
  if (desktop) {
    await exec("git", ["add", "."], { cwd: f.source });
    await exec("git", ["commit", "-m", "compiled desktop entry"], { cwd: f.source });
  }
  return f;
}

test("metadata-only opt-in retains original donor provenance and exact external graph", async (t) => {
  const f = await metadataFixture(t);
  await assert.rejects(
    prepareDependencies({ ...f.options, clone: async () => {} }),
    /inputs changed/,
  );
  let cloned = false;
  const result = await prepareDependencies({
    ...f.options,
    metadataEquivalentDependencies: true,
    clone: async () => {
      cloned = true;
    },
  });
  assert.ok(cloned);
  assert.equal(result.donor.digest, f.options.donor.digest);
  assert.equal(result.metadataEquivalence.donorRevision, f.manifest.sourceRevision);
  assert.ok(result.metadataEquivalence.deltas.length);
});

test("metadata equivalence rejects external graph, declarations, hooks, names and input additions", async (t) => {
  const f = await metadataFixture(t);
  for (const [file, mutate] of [
    [
      "package-lock.json",
      (v) => {
        v.packages["node_modules/external"].integrity = "changed";
      },
    ],
    [
      "package-lock.json",
      (v) => {
        v.packages["node_modules/external"].resolved = "changed";
      },
    ],
    [
      "packages/app/package.json",
      (v) => {
        v.dependencies.external = "^2.0.0";
      },
    ],
    [
      "packages/app/package.json",
      (v) => {
        v.dependencies.extra = "1.0.0";
      },
    ],
    [
      "packages/app/package.json",
      (v) => {
        v.name = "@getpaseo/other";
      },
    ],
    [
      "packages/app/package.json",
      (v) => {
        v.scripts = { typecheck: "new-command" };
      },
    ],
    [
      "packages/app/package.json",
      (v) => {
        v.scripts = { postinstall: "new-command" };
      },
    ],
  ]) {
    const target = path.join(f.source, file),
      original = await fs.readFile(target, "utf8"),
      value = JSON.parse(original);
    mutate(value);
    await fs.writeFile(target, JSON.stringify(value));
    await assert.rejects(
      prepareDependencies({
        ...f.options,
        metadataEquivalentDependencies: true,
        clone: async () => assert.fail("must not clone"),
      }),
      /equivalence rejected|Unreviewed/,
    );
    await fs.writeFile(target, original);
  }
  await fs.writeFile(path.join(f.source, "new-package-lock.json"), "{}");
  // A recognized newly tracked input must also fail, even with identical external graph.
  await fs.mkdir(path.join(f.source, "extra"));
  await fs.writeFile(path.join(f.source, "extra/package.json"), "{}");
  await exec("git", ["add", "extra/package.json"], { cwd: f.source });
  await assert.rejects(
    prepareDependencies({
      ...f.options,
      metadataEquivalentDependencies: true,
      clone: async () => assert.fail("must not clone"),
    }),
    /equivalence rejected/,
  );
});

test("only the exact reviewed non-install plugin script removal is metadata-equivalent", async (t) => {
  const f = await metadataFixture(t, true);
  const options = { ...f.options, metadataEquivalentDependencies: true, clone: async () => {} };
  const result = await prepareDependencies(options);
  assert.ok(
    result.metadataEquivalence.deltas.some((d) => d.field.includes("reviewed installer removal")),
  );
  const file = path.join(f.source, "packages/plugin/package.json");
  const value = JSON.parse(await fs.readFile(file, "utf8"));
  value.scripts["typecheck:examples"] += " && echo unexpected";
  await fs.writeFile(file, JSON.stringify(value));
  await assert.rejects(prepareDependencies(options), /equivalence rejected/);
});

test("compiled desktop entry metadata requires exact path, build, clean source and reviewed ancestry", async (t) => {
  const f = await metadataFixture(t, false, true);
  const options = { ...f.options, metadataEquivalentDependencies: true, clone: async () => {} };
  const result = await prepareDependencies(options);
  assert.equal(result.donor.digest, f.options.donor.digest);
  assert.equal(
    result.metadataEquivalence.desktopEntry.revision,
    "72f79c0eec001bd9d60f1f400b765e6439e1245d",
  );
  assert.ok(
    result.metadataEquivalence.deltas.some(
      (d) => d.field === "main (reviewed compiled desktop entry)",
    ),
  );
  const target = path.join(f.source, "packages/desktop/package.json");
  const before = await fs.readFile(target, "utf8");
  for (const mutate of [
    (value) => {
      value.main = "dist/other.js";
    },
    (value) => {
      value.main = "../entry.js";
    },
    (value) => {
      value.name = "@getpaseo/other";
    },
    (value) => {
      value.scripts["build:main"] += " && unexpected";
    },
    (value) => {
      value.scripts.postinstall = "unexpected";
    },
    (value) => {
      value.dependencies = { external: "2.0.0" };
    },
  ]) {
    const value = JSON.parse(before);
    mutate(value);
    await fs.writeFile(target, JSON.stringify(value));
    await assert.rejects(
      prepareDependencies(options),
      /equivalence rejected|Unreviewed|committed and clean/,
    );
    await fs.writeFile(target, before);
  }
  const entry = path.join(f.source, "packages/desktop/src/entry.ts");
  const bytes = await fs.readFile(entry, "utf8");
  await fs.writeFile(entry, "dirty");
  await assert.rejects(prepareDependencies(options), /provenance changed/);
  await fs.writeFile(entry, bytes);
  await exec("git", ["rm", "--cached", "packages/desktop/src/entry.ts"], { cwd: f.source });
  await assert.rejects(prepareDependencies(options), /committed and clean/);
  await exec("git", ["reset", "HEAD", "--", "packages/desktop/src/entry.ts"], { cwd: f.source });
  const tree = (await exec("git", ["rev-parse", "HEAD^{tree}"], { cwd: f.source })).stdout.trim();
  const unrelated = (
    await exec("git", ["commit-tree", tree, "-m", "no reviewed provenance"], { cwd: f.source })
  ).stdout.trim();
  await exec("git", ["update-ref", "HEAD", unrelated], { cwd: f.source });
  await assert.rejects(prepareDependencies(options), /Command failed/);
});

test("native clone cancellation and timeout await the real Python writer close before settling", async (t) => {
  const { spawn } = await import("node:child_process");
  const { runNativeClone } = await import("./dev-update-dependencies.mjs");
  const directory = await fs.mkdtemp(path.join(os.tmpdir(), "clone-cancel-"));
  t.after(() => fs.rm(directory, { recursive: true, force: true }));
  for (const mode of ["abort", "timeout"]) {
    const file = path.join(directory, mode);
    const controller = new AbortController();
    let writerClosed = false;
    const signal = controller.signal;
    const result = runNativeClone(
      {},
      {
        signal,
        termGraceMs: 100,
        spawnProcess: (_command, _args, options) => {
          const child = spawn(
            "/usr/bin/python3",
            [
              "-I",
              "-c",
              `import time,sys\nf=open(sys.argv[1], 'a')\nwhile True:\n f.write('x'); f.flush(); time.sleep(.01)`,
              file,
            ],
            options,
          );
          child.once("close", () => {
            writerClosed = true;
          });
          return child;
        },
      },
    );
    const rejection = assert.rejects(result, /clone failed/);
    const readyDeadline = Date.now() + 5000;
    while (
      !(await fs.stat(file).catch((error) => {
        if (error.code === "ENOENT") return null;
        throw error;
      }))
    ) {
      assert.ok(Date.now() < readyDeadline, "native fixture writer did not create its file");
      await new Promise((resolve) => setTimeout(resolve, 10));
    }
    if (mode === "abort") controller.abort(Error("cancel"));
    else {
      const timeout = AbortSignal.timeout(1);
      timeout.addEventListener("abort", () => controller.abort(timeout.reason), { once: true });
    }
    await rejection;
    assert.equal(writerClosed, true);
    const size = (await fs.stat(file)).size;
    await new Promise((resolve) => setTimeout(resolve, 75));
    assert.equal((await fs.stat(file)).size, size);
  }
});

async function checkNativePreparationPackaging(t, revision, reviewedHash) {
  const { proveDependencyMetadataEquivalence } =
    await import("./dependency-metadata-equivalence.mjs");
  const { dependencyInputs } = await import("./dev-update-dependencies.mjs");
  const source = await fs.mkdtemp(
    path.join(await fs.realpath(os.tmpdir()), "preparation-build-proof-"),
  );
  t.after(() => fs.rm(source, { recursive: true, force: true }));
  await exec("git", ["init"], { cwd: source });
  const common = (
    await exec("git", ["rev-parse", "--path-format=absolute", "--git-common-dir"])
  ).stdout.trim();
  await fs.mkdir(path.join(source, ".git/objects/info"), { recursive: true });
  await fs.writeFile(
    path.join(source, ".git/objects/info/alternates"),
    path.join(common, "objects") + "\n",
  );
  const donorRevision = "1a6db24c7203863635868ebfc8f4aad00a627ce5";
  const donorDigest = "d1674c1ef5f98cc423fc9b9e17069a078eeb6fc827fc3076114f3d855b6a6af5";
  await exec("git", ["read-tree", revision], { cwd: source });
  await exec("git", ["update-ref", "HEAD", revision], { cwd: source });
  const tree = async (commit) =>
    (
      await exec("git", ["ls-tree", "-rz", commit], { cwd: source, maxBuffer: 20 * 1024 ** 2 })
    ).stdout
      .split("\0")
      .filter(Boolean)
      .map((entry) => {
        const [meta, name] = entry.split("\t");
        return { name, executable: meta.startsWith("100755 ") };
      });
  const expected = {};
  for (const entry of (await tree(donorRevision)).filter(({ name }) => isDependencyInput(name))) {
    const bytes = (
      await exec("git", ["show", `${donorRevision}:${entry.name}`], {
        cwd: source,
        maxBuffer: 20 * 1024 ** 2,
      })
    ).stdout;
    expected[entry.name] = { sha256: hash(bytes), executable: entry.executable };
  }
  const build = "packages/server/scripts/build-managed-dependencies.mjs";
  for (const entry of (await tree(revision)).filter(
    ({ name }) =>
      isDependencyInput(name) || name === build || name === "packages/desktop/src/entry.ts",
  )) {
    const bytes = (
      await exec("git", ["show", `${revision}:${entry.name}`], {
        cwd: source,
        maxBuffer: 20 * 1024 ** 2,
      })
    ).stdout;
    await fs.mkdir(path.dirname(path.join(source, entry.name)), { recursive: true });
    await fs.writeFile(path.join(source, entry.name), bytes, {
      mode: entry.executable ? 0o755 : 0o644,
    });
  }
  const prove = async (changes = {}) =>
    proveDependencyMetadataEquivalence({
      source,
      donorRevision,
      donorDigest,
      expected,
      actual: await dependencyInputs(source),
      ...changes,
    });
  const proof = await prove();
  assert.equal(proof.preparationBuild.revision, revision);
  assert.equal(proof.preparationBuild.sha256, reviewedHash);
  assert.equal(proof.preparationBuild.donorDigest, donorDigest);
  for (const changes of [{ donorDigest: "0".repeat(64) }, { donorRevision: revision }])
    await assert.rejects(prove(changes), /equivalence rejected/);
  const file = path.join(source, build);
  const bytes = await fs.readFile(file);
  await fs.appendFile(file, "\n// changed\n");
  await assert.rejects(prove(), /provenance changed/);
  await fs.writeFile(file, bytes);
  await fs.chmod(file, 0o755);
  await assert.rejects(prove(), /provenance changed/);
  await fs.chmod(file, 0o644);
  const manifest = path.join(source, "packages/server/package.json");
  const original = await fs.readFile(manifest, "utf8");
  const value = JSON.parse(original);
  value.scripts["build:scripts"] += " && unexpected";
  await fs.writeFile(manifest, JSON.stringify(value));
  await assert.rejects(prove(), /equivalence rejected/);
  await fs.writeFile(manifest, original);
  const rootPackage = path.join(source, "package.json");
  const rootBytes = await fs.readFile(rootPackage, "utf8");
  await fs.writeFile(
    rootPackage,
    JSON.stringify({ ...JSON.parse(rootBytes), description: "unreviewed metadata" }),
  );
  await assert.rejects(prove(), /equivalence rejected/);
  await fs.writeFile(rootPackage, rootBytes);
  const unrelatedTree = (
    await exec("git", ["rev-parse", `${revision}^{tree}`], { cwd: source })
  ).stdout.trim();
  const unrelated = (
    await exec(
      "git",
      [
        "-c",
        "user.name=Fixture",
        "-c",
        "user.email=fixture@example.invalid",
        "commit-tree",
        unrelatedTree,
        "-p",
        "72f79c0eec001bd9d60f1f400b765e6439e1245d",
        "-m",
        "desktop ancestry only",
      ],
      { cwd: source },
    )
  ).stdout.trim();
  await exec("git", ["update-ref", "HEAD", unrelated], { cwd: source });
  await assert.rejects(prove(), { code: "UNVERIFIED_PREPARATION_BUILD" });
}

for (const [kind, revision, reviewedHash] of [
  [
    "original",
    "f8fcddfaa437a4b7b469c21b9586624603f9dc92",
    "726c9468688322cec9624edaca27fd5f5e636584728a2d580160d1daf37f4fa0",
  ],
  [
    "runtime verifier",
    "dd9380853e2b972202c0371ca68dbf387b453db2",
    "2037903bb8be71c7b3f4bf47a7fe4c779359c6773dc1b5935a51d3805124a808",
  ],
  [
    "owned scratch worker",
    "39e4931dd7a7ce3acb4038662459b935ce4ac625",
    "0f929e9bc49b178dbb9a4c8501ff9151c8e8ae35db85816ed13cbfe23695a98a",
  ],
  [
    "kernel writer fence worker",
    "84daaa5118806e1048c91f1b5c7c48712f4bac9d",
    "8c0347539a3cc87d29c594e758241af1b94a72930ec3df306b72f9f4a064bee0",
  ],
]) {
  test(`native preparation packaging equivalence (${kind}) requires the reviewed donor, lineage and exact build file`, (t) =>
    checkNativePreparationPackaging(t, revision, reviewedHash));
}

test("an already canceled clone leaves no parent scaffolding or native writer", async (t) => {
  const f = await fixture(t);
  const controller = new AbortController();
  const reason = Error("canceled before scaffolding");
  controller.abort(reason);
  let writerStarted = false;
  const destination = path.join(f.root, "canceled-target");
  await fs.mkdir(destination);
  await assert.rejects(
    cloneDependencyEntries({
      source: f.donorRoot,
      destination,
      entries: { "node_modules/pkg/file": { sha256: hash(""), executable: false } },
      minFreeBytes: 0,
      signal: controller.signal,
      onWriter: async () => {
        writerStarted = true;
      },
    }),
    (error) => error === reason,
  );
  assert.equal(writerStarted, false);
  assert.deepEqual(await fs.readdir(destination), []);
});
