import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { execFileSync } from "node:child_process";
import { createRequire } from "node:module";
import { fileURLToPath } from "node:url";
import { prepareManagedWorktree } from "./prepare-managed-worktree.mjs";
import { hash, manifestDigest } from "./dev-update-store.mjs";

const physicalFs = process.versions.electron
  ? createRequire(import.meta.url)("original-fs").promises
  : fs;

async function fixture(t) {
  const base = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), "managed-worktree-")));
  t.after(() => physicalFs.rm(base, { recursive: true, force: true }));
  const source = path.join(base, "source"),
    root = path.join(base, "child"),
    live = path.join(base, "live");
  await fs.mkdir(source);
  await fs.mkdir(live);
  const git = (...args) => execFileSync("git", args, { cwd: source, stdio: "pipe" });
  git("init", "-q");
  await fs.writeFile(path.join(source, "package.json"), '{"name":"fixture"}');
  await fs.writeFile(path.join(source, "package-lock.json"), "{}");
  git("add", ".");
  git(
    "-c",
    "user.name=Test",
    "-c",
    "user.email=test@example.invalid",
    "-c",
    "commit.gpgsign=false",
    "commit",
    "-qm",
    "fixture",
  );
  git("worktree", "add", "-q", "--detach", root);
  const context = {
    releases: live,
    maintenanceRegistry: path.join(live, "managed-worktrees"),
    donor: { id: "release", digest: "a".repeat(64) },
    protectedRoots: [live],
    sourceRoot: source,
  };
  const env = {
    PASEO_WORKTREE_PATH: root,
    PASEO_WORKTREE_DEPENDENCY_CONTEXT: JSON.stringify(context),
  };
  return { source, root, live, context, env };
}
test("missing managed context cannot install", async () => {
  await assert.rejects(prepareManagedWorktree({}), /context is required/);
});
test("separate managed worktree reuses dependencies without installing or seeding state", async (t) => {
  const f = await fixture(t);
  let calls = 0;
  const result = await prepareManagedWorktree(f.env, {
    prepare: async (options) => {
      calls++;
      assert.equal(options.allowInstall, false);
      assert.equal(options.minFreeBytes, 8 * 1024 ** 3);
      assert.equal(options.source, f.root);
      assert.deepEqual(options.donor, f.context.donor);
      return { mode: "reuse", donor: options.donor, entries: {} };
    },
  });
  assert.equal(result.mode, "reuse");
  assert.equal(calls, 1);
  assert.equal((await fs.readdir(f.context.maintenanceRegistry)).length, 1);
  assert.equal((await prepareManagedWorktree(f.env)).mode, "already-prepared");
  await assert.rejects(fs.stat(path.join(f.root, ".dev")), { code: "ENOENT" });
});
test("source checkout, alias, protected overlap, and existing dependency installs are rejected", async (t) => {
  const f = await fixture(t),
    stub = { prepare: async () => assert.fail("must not prepare") };
  await assert.rejects(
    prepareManagedWorktree({ ...f.env, PASEO_WORKTREE_PATH: f.source }, stub),
    /separate worktree/,
  );
  const alias = path.join(path.dirname(f.root), "alias");
  await fs.symlink(f.root, alias);
  await assert.rejects(
    prepareManagedWorktree({ ...f.env, PASEO_WORKTREE_PATH: alias }, stub),
    /alias/,
  );
  await assert.rejects(
    prepareManagedWorktree(
      {
        ...f.env,
        PASEO_WORKTREE_DEPENDENCY_CONTEXT: JSON.stringify({
          ...f.context,
          protectedRoots: [f.root],
        }),
      },
      stub,
    ),
    /overlaps/,
  );
  await fs.mkdir(path.join(f.root, "node_modules"));
  await fs.writeFile(path.join(f.root, "node_modules", "keep"), "keep");
  await assert.rejects(prepareManagedWorktree(f.env, stub), /Existing dependencies/);
  assert.equal(await fs.readFile(path.join(f.root, "node_modules", "keep"), "utf8"), "keep");
});
test("setup failure releases lock without falling back to installation", async (t) => {
  const f = await fixture(t);
  let calls = 0;
  await assert.rejects(
    prepareManagedWorktree(f.env, {
      prepare: async () => {
        calls++;
        throw new Error("CoW unavailable");
      },
    }),
    /CoW unavailable/,
  );
  assert.equal(calls, 1);
  await assert.rejects(fs.stat(path.join(f.root, ".managed-dependency-setup.lock")), {
    code: "ENOENT",
  });
});
test("repository worktree setup has no install or state/cache copying commands", async () => {
  const config = JSON.parse(await fs.readFile(new URL("../paseo.json", import.meta.url), "utf8"));
  assert.equal(config.worktree.setup[0], "node ./scripts/prepare-managed-worktree.mjs");
  assert.equal(
    config.worktree.setup.some((command) => /npm (ci|install)|seed-/.test(command)),
    false,
  );
});

test("runtime supplies the current sealed donor and trusted setup helper", async () => {
  const { managedWorktreeEnvironment } = await import("./dev-update-runtime.mjs");
  const config = {
    releases: "/releases",
    home: "/home",
    userData: "/data",
    selfDevelopmentPolicy: { labRoot: "/lab" },
  };
  const manifest = { id: "current", sourceRevision: "abc" };
  const env = managedWorktreeEnvironment(config, "/releases/current", "/control", manifest);
  const context = JSON.parse(env.PASEO_WORKTREE_DEPENDENCY_CONTEXT);
  assert.deepEqual(context.donor, { id: "current", digest: manifestDigest(manifest) });
  assert.equal(context.sourceRoot, "/lab");
  assert.deepEqual(context.protectedRoots, ["/releases/current", "/home", "/data", "/control"]);
  assert.equal(
    env.PASEO_WORKTREE_SETUP_HELPER,
    "/releases/current/scripts/prepare-managed-worktree.mjs",
  );
  assert.deepEqual(managedWorktreeEnvironment({}, "/release", "/control", manifest), {});
});

test("server project producer does not adopt an existing user dependency tree", async (t) => {
  const f = await fixture(t);
  const { prepareProjectDependencies } = await import("./project-dependency-preparation.mjs");
  const stat = await fs.stat(f.root);
  const contextFile = path.join(f.live, "context.json");
  await fs.mkdir(path.join(f.root, "node_modules"));
  const original = path.join(f.root, "node_modules", "original.png");
  await fs.writeFile(original, "user original");
  await fs.writeFile(
    contextFile,
    JSON.stringify({
      preparation: { root: f.root, rootDev: stat.dev, rootIno: stat.ino, sourceRoot: f.source },
      recipe: { releases: f.live, donor: f.context.donor },
      protectedRoots: [f.live],
    }),
    { mode: 0o600 },
  );
  await assert.rejects(
    prepareProjectDependencies(contextFile),
    /Existing dependencies need review/,
  );
  assert.equal(await fs.readFile(original, "utf8"), "user original");
  await assert.rejects(fs.stat(path.join(f.root, ".managed-dependencies.json")), {
    code: "ENOENT",
  });
});

test("the project worker verifies and clones an ASAR as one physical file", async (t) => {
  const f = await fixture(t);
  const beforeImport = process.noAsar;
  await import("./project-dependency-preparation.mjs");
  assert.equal(process.noAsar, beforeImport);

  const id = "release";
  const donorRoot = path.join(f.live, id);
  const archivePath = "node_modules/example/package.asar";
  const archive = path.join(donorRoot, archivePath);
  await fs.mkdir(path.dirname(archive), { recursive: true });
  const entries = {};
  for (const file of ["package-lock.json", "package.json"]) {
    const bytes = await fs.readFile(path.join(f.root, file));
    await fs.writeFile(path.join(donorRoot, file), bytes);
    entries[file] = { sha256: hash(bytes), executable: false };
  }

  // ASAR's size pickle and JSON header pickle, followed by the single member.
  const content = Buffer.from("original");
  const index = Buffer.from(
    JSON.stringify({ files: { "member.txt": { size: content.length, offset: "0" } } }),
  );
  const paddedLength = Math.ceil(index.length / 4) * 4;
  const header = Buffer.alloc(16 + paddedLength);
  header.writeUInt32LE(4, 0);
  header.writeUInt32LE(8 + paddedLength, 4);
  header.writeUInt32LE(4 + paddedLength, 8);
  header.writeUInt32LE(index.length, 12);
  index.copy(header, 16);
  const bytes = Buffer.concat([header, content]);
  await physicalFs.writeFile(archive, bytes);
  assert.equal((await physicalFs.lstat(archive)).isFile(), true);
  if (process.versions.electron) {
    assert.equal((await fs.lstat(archive)).isDirectory(), true);
    assert.equal(await fs.readFile(archive + "/member.txt", "utf8"), "original");
  }
  entries[archivePath] = { sha256: hash(bytes), executable: false };
  const manifest = {
    schemaVersion: 1,
    id,
    sourceRevision: execFileSync("git", ["rev-parse", "HEAD"], {
      cwd: f.root,
      encoding: "utf8",
    }).trim(),
    stateCompatibility: "preserve",
    entries: Object.fromEntries(
      Object.entries(entries).sort(([left], [right]) => left.localeCompare(right)),
    ),
  };
  await fs.writeFile(path.join(donorRoot, "release.json"), JSON.stringify(manifest));
  const stat = await fs.stat(f.root);
  const context = path.join(f.live, "context.json");
  await fs.writeFile(
    context,
    JSON.stringify({
      preparation: {
        root: f.root,
        rootDev: stat.dev,
        rootIno: stat.ino,
        sourceRoot: f.source,
        preparationId: "asar-fixture",
        generation: 1,
      },
      recipe: { releases: f.live, donor: { id, digest: manifestDigest(manifest) } },
      protectedRoots: [f.live],
    }),
    { mode: 0o600 },
  );
  const env = { ...process.env };
  delete env.ELECTRON_NO_ASAR;
  if (process.versions.electron) env.ELECTRON_RUN_AS_NODE = "1";
  const worker = fileURLToPath(new URL("./project-dependency-preparation.mjs", import.meta.url));
  const prepare = () => execFileSync(process.execPath, [worker, context], { env, timeout: 10000 });
  const receiptPath = path.join(f.root, ".managed-dependencies.json");

  const tampered = Buffer.from(bytes);
  tampered[tampered.length - 1] ^= 1;
  await physicalFs.writeFile(archive, tampered);
  assert.throws(prepare, /Dependency preparation failed: donor_invalid/);
  await assert.rejects(fs.lstat(path.join(f.root, "node_modules")), { code: "ENOENT" });
  await assert.rejects(fs.lstat(receiptPath), { code: "ENOENT" });

  await physicalFs.writeFile(archive, bytes);
  prepare();
  const receipt = JSON.parse(await fs.readFile(receiptPath, "utf8"));
  assert.deepEqual(receipt.entries, { [archivePath]: entries[archivePath] });
  const prepared = path.join(f.root, archivePath);
  const copied = await physicalFs.lstat(prepared);
  assert.equal(copied.isFile(), true);
  assert.notEqual(copied.ino, (await physicalFs.lstat(archive)).ino);
  assert.deepEqual(await physicalFs.readFile(prepared), bytes);
});
