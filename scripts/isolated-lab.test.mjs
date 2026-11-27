import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { execFileSync } from "node:child_process";
import { prepareLabDependencies, resolvePlan, assertLocalPaths, labEnv } from "./isolated-lab.mjs";
function fixture(t) {
  const base = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "paseo-boundary-")));
  t.after(() => fs.rmSync(base, { recursive: true, force: true }));
  const root = path.join(base, "lab"),
    live = path.join(base, "live");
  fs.mkdirSync(root);
  fs.mkdirSync(live);
  return {
    root,
    live,
    m: {
      role: "development-lab",
      root,
      protectedRoots: [live],
      daemonPort: 6778,
      metroPort: 8092,
    },
  };
}
test("lab paths and ports separate from live", (t) => {
  const f = fixture(t),
    p = resolvePlan(f.root, f.m);
  assert.equal(p.home, path.join(fs.realpathSync(f.root), ".lab/paseo-home"));
  assertLocalPaths(p);
});
test("reject live root and reserved ports", (t) => {
  const f = fixture(t);
  assert.throws(() => resolvePlan(f.root, { ...f.m, protectedRoots: [f.root] }), /overlaps/);
  for (const port of [6768, 8084])
    assert.throws(() => resolvePlan(f.root, { ...f.m, daemonPort: port }), /Unsafe/);
});
test("reject outputs and workspace dependencies linked to runtime", (t) => {
  const f = fixture(t),
    p = resolvePlan(f.root, f.m);
  fs.symlinkSync(f.live, path.join(f.root, "node_modules"));
  assert.throws(() => assertLocalPaths(p), /escapes/);
});
test("strip inherited live endpoints and data seeding", (t) => {
  const f = fixture(t),
    p = resolvePlan(f.root, f.m);
  const e = labEnv(p, {
    PATH: "/bin",
    PASEO_HOME: f.live,
    PASEO_DEV_SEED_HOME: f.live,
    PASEO_DEV_RESET_HOME: "1",
    PASEO_LISTEN: "127.0.0.1:6768",
    EXPO_DEV_URL: "http://localhost:8084",
    NODE_OPTIONS: "--import /unwanted",
    ELECTRON_RUN_AS_NODE: "1",
  });
  assert.equal(e.PASEO_HOME, p.home);
  assert.equal(e.PASEO_LISTEN, "127.0.0.1:6778");
  assert.equal(e.EXPO_DEV_URL, "http://localhost:8092");
  assert.equal(e.PASEO_DEV_SEED_HOME, undefined);
  assert.equal(e.PASEO_DEV_RESET_HOME, undefined);
  assert.equal(e.NODE_OPTIONS, undefined);
});
test("reject changed lab identity", (t) => {
  const f = fixture(t);
  assert.throws(() => resolvePlan(f.root, { ...f.m, root: f.live }), /identity/);
});

test("reject live state symlink nested under lab", (t) => {
  const f = fixture(t),
    p = resolvePlan(f.root, f.m);
  fs.mkdirSync(path.join(f.root, ".lab"));
  fs.symlinkSync(f.live, path.join(f.root, ".lab/paseo-home"));
  assert.throws(() => assertLocalPaths(p), /escapes/);
});

function dependencyFixture(t) {
  const f = managedFixture(t);
  fs.writeFileSync(
    path.join(f.source, "package.json"),
    '{"name":"paseo","version":"1.0.0","workspaces":[]}',
  );
  fs.writeFileSync(
    path.join(f.source, "package-lock.json"),
    '{"name":"paseo","version":"1.0.0","lockfileVersion":3,"packages":{"":{"name":"paseo","version":"1.0.0"}}}',
  );
  fs.writeFileSync(
    path.join(f.source, ".gitignore"),
    ".dev/\n.lab/\n.lab-config.json\nnode_modules/\nhistory.png\n.dependency-preparation.lock\n",
  );
  f.git("add", ".");
  f.git(
    "-c",
    "user.name=Fixture",
    "-c",
    "user.email=fixture@example.test",
    "-c",
    "commit.gpgsign=false",
    "commit",
    "-qm",
    "inputs",
  );
  execFileSync("git", ["-C", f.root, "merge", "--ff-only", "main"]);
  fs.writeFileSync(path.join(f.root, ".lab-config.json"), JSON.stringify(f.m));
  const releases = path.join(path.dirname(f.live), "releases");
  const control = path.join(path.dirname(f.live), "control");
  fs.mkdirSync(releases);
  fs.mkdirSync(control, { mode: 0o700 });
  const home = path.join(path.dirname(f.live), "host-home"),
    userData = path.join(path.dirname(f.live), "host-profile");
  fs.mkdirSync(home);
  fs.mkdirSync(userData);
  const config = {
    releases,
    home,
    userData,
    selfDevelopmentPolicy: { labRoot: f.source, protectedRoots: [f.source] },
  };
  fs.writeFileSync(path.join(control, "config.json"), JSON.stringify(config), { mode: 0o600 });
  return {
    ...f,
    control,
    home,
    userData,
    config,
    releases,
    maintenanceRegistry: path.join(control, "managed-worktrees"),
    donor: { id: "sealed", digest: "a".repeat(64) },
  };
}
test("lab preparation uses explicit verified reuse only, including external target", async (t) => {
  const f = dependencyFixture(t);
  fs.writeFileSync(path.join(f.root, "CLAUDE.md"), "lab rules");
  fs.symlinkSync("CLAUDE.md", path.join(f.root, "AGENTS.md"));
  let calls = 0;
  const result = await prepareLabDependencies(f, {
    prepare: async (options) => {
      calls++;
      assert.equal(options.source, fs.realpathSync(f.root));
      assert.equal(options.allowInstall, false);
      assert.equal(options.minFreeBytes, 8 * 1024 ** 3);
      assert.deepEqual(options.donor, f.donor);
      return { mode: "reuse", donor: f.donor, entries: {} };
    },
  });
  assert.equal(calls, 1);
  assert.equal(result.mode, "reuse");
  assert.equal(fs.existsSync(path.join(f.root, ".dependency-preparation.lock")), false);
});
test("lab preparation refuses existing dependencies without changing them", async (t) => {
  const f = dependencyFixture(t);
  fs.mkdirSync(path.join(f.root, "packages/app/node_modules"), { recursive: true });
  const payload = path.join(f.root, "packages/app/node_modules/keep");
  fs.writeFileSync(payload, "keep");
  await assert.rejects(
    prepareLabDependencies(f, { prepare: async () => assert.fail("must not clone") }),
    /empty real/,
  );
  assert.equal(fs.readFileSync(payload, "utf8"), "keep");
});
test("lab preparation rejects missing donor, overlap, untracked inputs and concurrent owner", async (t) => {
  const f = dependencyFixture(t);
  const stub = { prepare: async () => assert.fail("must not clone") };
  await assert.rejects(prepareLabDependencies({ ...f, donor: null }, stub), /donor/);
  await assert.rejects(prepareLabDependencies({ ...f, releases: f.root }, stub), /overlaps/);
  fs.mkdirSync(path.join(f.root, "unknown"));
  fs.writeFileSync(path.join(f.root, "unknown/package.json"), "{}");
  await assert.rejects(prepareLabDependencies(f, stub), /Untracked/);
  fs.unlinkSync(path.join(f.root, "unknown/package.json"));
  const lock = path.join(f.root, ".dependency-preparation.lock");
  fs.writeFileSync(lock, "owner");
  await assert.rejects(prepareLabDependencies(f, stub), /EEXIST/);
  assert.equal(fs.readFileSync(lock, "utf8"), "owner");
});
test("failed lab reuse never installs or retries and releases its lock", async (t) => {
  const f = dependencyFixture(t);
  let calls = 0;
  await assert.rejects(
    prepareLabDependencies(f, {
      prepare: async () => {
        calls++;
        throw new Error("clone unavailable");
      },
    }),
    /clone unavailable/,
  );
  assert.equal(calls, 1);
  assert.equal(fs.existsSync(path.join(f.root, ".dependency-preparation.lock")), false);
});

test("lab preparation retains a replacement lock owned by someone else", async (t) => {
  const f = dependencyFixture(t);
  const lock = path.join(f.root, ".dependency-preparation.lock");
  await prepareLabDependencies(f, {
    prepare: async () => {
      fs.unlinkSync(lock);
      fs.writeFileSync(lock, "replacement owner");
      return { mode: "reuse", donor: f.donor, entries: {} };
    },
  });
  assert.equal(fs.readFileSync(lock, "utf8"), "replacement owner");
});

function managedFixture(t, legacy = false) {
  const f = fixture(t);
  const source = f.live;
  const git = (...args) =>
    execFileSync("git", ["-C", source, ...args], { encoding: "utf8" }).trim();
  git("init", "--quiet", "--initial-branch=main");
  git(
    "-c",
    "user.name=Fixture",
    "-c",
    "user.email=fixture@example.test",
    "commit",
    "--quiet",
    "--allow-empty",
    "-m",
    "base",
  );
  const branch = "task-12345678-1234-1234-1234-123456789abc";
  const root = path.join(source, ".dev", legacy ? "lab" : `tasks/0h19uon7/${branch}`);
  git("worktree", "add", "--quiet", "-b", branch, root);
  const admin = execFileSync("git", ["-C", root, "rev-parse", "--absolute-git-dir"], {
    encoding: "utf8",
  }).trim();
  fs.mkdirSync(path.join(admin, "paseo"));
  const marker = path.join(admin, "paseo/worktree.json");
  const metadata = {
    version: 2,
    baseRefName: "main",
    baseRef: "refs/heads/main",
    changeRequestLookupTarget: { headRef: branch, localBranchName: branch },
  };
  fs.writeFileSync(marker, JSON.stringify(metadata));
  return {
    ...f,
    root,
    source,
    git,
    admin,
    marker,
    metadata,
    m: { ...f.m, root, projectSource: source },
  };
}
test("registered managed task and legacy lab preserve source protection and local state", (t) => {
  for (const legacy of [false, true]) {
    const f = managedFixture(t, legacy);
    const p = resolvePlan(f.root, f.m);
    assert.deepEqual(p.protectedRoots, [f.source]);
    assert.equal(p.home, path.join(f.root, ".lab/paseo-home"));
    assertLocalPaths(p);
  }
});
test("native v1 task accepts only its complete source-bound creation marker", (t) => {
  const f = managedFixture(t);
  const metadata = { ...f.metadata, version: 1, reviewBaseSha: f.git("rev-parse", "HEAD") };
  fs.writeFileSync(f.marker, JSON.stringify(metadata));
  assert.equal(resolvePlan(f.root, f.m).root, f.root);
  f.git("checkout", "--quiet", "--orphan", "unrelated");
  f.git(
    "-c",
    "user.name=Fixture",
    "-c",
    "user.email=fixture@example.test",
    "commit",
    "--quiet",
    "--allow-empty",
    "-m",
    "foreign",
  );
  const foreign = f.git("rev-parse", "HEAD");
  f.git("checkout", "--quiet", "main");
  for (const invalid of [
    { ...metadata, reviewBaseSha: undefined },
    { ...metadata, reviewBaseSha: "bad" },
    { ...metadata, reviewBaseSha: "f".repeat(40) },
    { ...metadata, reviewBaseSha: foreign },
    { ...metadata, extra: true },
    { ...metadata, runtime: { worktreePort: 6791 } },
    { ...metadata, version: 3 },
    { ...metadata, baseRefName: "" },
    { ...metadata, baseRef: "refs/heads/other" },
    {
      ...metadata,
      changeRequestLookupTarget: { ...metadata.changeRequestLookupTarget, headRef: "foreign" },
    },
    {
      ...metadata,
      changeRequestLookupTarget: { ...metadata.changeRequestLookupTarget, extra: true },
    },
  ]) {
    fs.writeFileSync(f.marker, JSON.stringify(invalid));
    assert.throws(() => resolvePlan(f.root, f.m), /overlaps/);
  }
  fs.writeFileSync(f.marker, JSON.stringify(metadata));
  const foreignSource = path.join(f.source, "foreign-source");
  fs.mkdirSync(foreignSource);
  assert.throws(
    () => resolvePlan(f.root, { ...f.m, projectSource: foreignSource }),
    /identity|overlaps/,
  );
});
test("managed task requires registered metadata and exact branch", (t) => {
  const f = managedFixture(t);
  for (const metadata of [
    null,
    {},
    { ...f.metadata, version: 1 },
    { ...f.metadata, baseRef: "refs/heads/other" },
    { ...f.metadata, changeRequestLookupTarget: { headRef: "main", localBranchName: "main" } },
  ]) {
    fs.writeFileSync(f.marker, JSON.stringify(metadata));
    assert.throws(() => resolvePlan(f.root, f.m), /overlaps/);
  }
  fs.writeFileSync(f.marker, JSON.stringify(f.metadata));
  execFileSync("git", ["-C", f.root, "checkout", "--quiet", "--detach"]);
  assert.throws(() => resolvePlan(f.root, f.m), /overlaps/);
  fs.unlinkSync(f.marker);
  assert.throws(() => resolvePlan(f.root, f.m), /overlaps/);
});
test("managed exception does not exempt other protected roots or removed source protection", (t) => {
  const f = managedFixture(t);
  for (const protectedRoot of [f.root, path.dirname(f.root), path.join(f.root, ".lab")]) {
    fs.mkdirSync(protectedRoot, { recursive: true });
    assert.throws(
      () => resolvePlan(f.root, { ...f.m, protectedRoots: [f.source, protectedRoot] }),
      /overlaps/,
    );
  }
  assert.throws(() => resolvePlan(f.root, { ...f.m, protectedRoots: [] }), /identity/);
  assert.throws(() => resolvePlan(f.root, { ...f.m, daemonPort: 6767 }), /Unsafe/);
});
test("managed task rejects aliases, symlink git/metadata, and changed backlink", (t) => {
  const f = managedFixture(t);
  const alias = path.join(f.root, "..", "alias");
  fs.symlinkSync(f.root, alias);
  assert.throws(() => resolvePlan(alias, { ...f.m, root: alias }), /overlaps|identity/);
  for (const file of [path.join(f.root, ".git"), f.marker]) {
    fs.renameSync(file, `${file}.real`);
    fs.symlinkSync(`${file}.real`, file);
    assert.throws(() => resolvePlan(f.root, f.m), /overlaps/);
    fs.unlinkSync(file);
    fs.renameSync(`${file}.real`, file);
  }
  fs.writeFileSync(path.join(f.admin, "gitdir"), path.join(f.source, ".git"));
  assert.throws(() => resolvePlan(f.root, f.m), /overlaps/);
});
test("copied worktree pointer and metadata cannot register an arbitrary nested directory", (t) => {
  const f = managedFixture(t);
  const fake = path.join(path.dirname(f.root), "task-aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa");
  fs.mkdirSync(fake);
  fs.copyFileSync(path.join(f.root, ".git"), path.join(fake, ".git"));
  assert.throws(() => resolvePlan(fake, { ...f.m, root: fake }), /overlaps/);
  fs.writeFileSync(path.join(f.admin, "gitdir"), path.join(fake, ".git"));
  assert.throws(() => resolvePlan(fake, { ...f.m, root: fake }), /overlaps/);
});
test("managed task rejects independent repositories and state/dependency escapes", (t) => {
  const f = managedFixture(t);
  for (const rel of [".lab", "node_modules"]) {
    fs.symlinkSync(f.source, path.join(f.root, rel));
    assert.throws(() => assertLocalPaths(resolvePlan(f.root, f.m)), /escapes/);
    fs.unlinkSync(path.join(f.root, rel));
  }
  fs.unlinkSync(path.join(f.root, ".git"));
  execFileSync("git", ["init", "--quiet", f.root]);
  assert.throws(() => resolvePlan(f.root, f.m), /overlaps/);
});

async function reclaimableLab(t, metadata = false) {
  const f = dependencyFixture(t);
  const { atomicJson, scanRelease, manifestDigest } = await import("./dev-update-store.mjs");
  const donorRoot = path.join(f.releases, "sealed");
  fs.mkdirSync(donorRoot);
  for (const name of ["package.json", "package-lock.json"])
    fs.copyFileSync(path.join(f.root, name), path.join(donorRoot, name));
  fs.mkdirSync(path.join(donorRoot, "node_modules"));
  fs.writeFileSync(path.join(donorRoot, "node_modules/payload"), "dependency");
  const manifest = {
    schemaVersion: 1,
    id: "sealed",
    sourceRevision: f.git("rev-parse", "HEAD"),
    stateCompatibility: "preserve",
    entries: await scanRelease(donorRoot),
  };
  await atomicJson(path.join(donorRoot, "release.json"), manifest);
  f.donor.digest = manifestDigest(manifest);
  let applied = f.donor;
  if (metadata) {
    for (const name of ["package.json", "package-lock.json"]) {
      const file = path.join(f.source, name);
      fs.writeFileSync(file, fs.readFileSync(file, "utf8").replaceAll("1.0.0", "1.0.1"));
    }
    f.git("add", ".");
    f.git(
      "-c",
      "user.name=Fixture",
      "-c",
      "user.email=fixture@example.test",
      "-c",
      "commit.gpgsign=false",
      "commit",
      "-qm",
      "version metadata",
    );
    execFileSync("git", ["-C", f.root, "merge", "--ff-only", "main"]);
    const appliedRoot = path.join(f.releases, "applied");
    fs.mkdirSync(appliedRoot);
    for (const name of ["package.json", "package-lock.json"])
      fs.copyFileSync(path.join(f.source, name), path.join(appliedRoot, name));
    const next = {
      ...manifest,
      id: "applied",
      sourceRevision: f.git("rev-parse", "HEAD"),
      entries: await scanRelease(appliedRoot),
    };
    await atomicJson(path.join(appliedRoot, "release.json"), next);
    applied = { id: "applied", digest: manifestDigest(next) };
  }
  await atomicJson(path.join(path.dirname(f.maintenanceRegistry), "state.json"), {
    current: applied,
  });
  fs.writeFileSync(path.join(f.root, "history.png"), "original user image");
  return {
    ...f,
    metadataEquivalentDependencies: metadata,
    minFreeBytes: 0,
    evidence: { sourceRevision: f.git("rev-parse", "HEAD"), releaseDigest: applied.digest },
  };
}

test("real lab prep publishes discoverable ownership; dry inspection then purge preserves user image", async (t) => {
  const f = await reclaimableLab(t);
  const { hash } = await import("./dev-update-store.mjs");
  const { inspectManagedCandidate } = await import("./managed-worktree-maintenance.mjs");
  const { prepareManagedDetach } = await import("./managed-worktree-retirement.mjs");
  await prepareLabDependencies(f);
  const receiptFile = path.join(f.root, ".managed-dependencies.json");
  const receipt = JSON.parse(fs.readFileSync(receiptFile, "utf8"));
  assert.equal(fs.statSync(receiptFile).mode & 0o777, 0o600);
  assert.deepEqual(receipt.donor, f.donor);
  assert.notEqual(
    fs.statSync(path.join(f.root, "node_modules/payload")).ino,
    fs.statSync(path.join(f.releases, "sealed/node_modules/payload")).ino,
  );
  const file = path.join(f.maintenanceRegistry, `${hash(f.root)}.json`);
  const before = fs.readFileSync(file, "utf8");
  const inventory = await inspectManagedCandidate(
    JSON.parse(before),
    f.evidence,
    f.maintenanceRegistry,
  );
  assert.equal(inventory.reason, "exclusive-maintenance-lease-unavailable");
  assert.equal(fs.readFileSync(file, "utf8"), before);
  const tx = await prepareManagedDetach(f.maintenanceRegistry, hash(f.root), f.evidence);
  tx.commitSync();
  assert.deepEqual(await tx.purge(), { state: "purged", logicalBytes: 10 });
  assert.equal(fs.existsSync(path.join(f.root, "node_modules")), false);
  assert.equal(fs.readFileSync(path.join(f.root, "history.png"), "utf8"), "original user image");
  assert.equal(fs.existsSync(path.join(f.root, "package.json")), true);
});

test("registry publication failure resumes same fresh receipt and re-proves metadata equivalence", async (t) => {
  const f = await reclaimableLab(t, true);
  await assert.rejects(
    prepareLabDependencies(f, {
      register: async () => {
        throw Error("registry unavailable");
      },
    }),
    /registry unavailable/,
  );
  const file = path.join(f.root, ".managed-dependencies.json");
  const original = fs.readFileSync(file, "utf8");
  assert.equal(JSON.parse(original).metadataEquivalence.deltas.length > 0, true);
  const substituted = { ...JSON.parse(original), preparationId: "substituted" };
  fs.writeFileSync(file, JSON.stringify(substituted));
  await assert.rejects(prepareLabDependencies(f), /substituted/);
  fs.writeFileSync(file, original);
  assert.equal((await prepareLabDependencies(f)).mode, "already-prepared");
  assert.equal(fs.readFileSync(file, "utf8"), original);
  assert.equal(fs.existsSync(path.join(f.root, ".lab/dependency-preparation-receipt.json")), false);
  const { hash } = await import("./dev-update-store.mjs");
  const { prepareManagedDetach } = await import("./managed-worktree-retirement.mjs");
  const tx = await prepareManagedDetach(f.maintenanceRegistry, hash(f.root), f.evidence);
  tx.abortSync();
  const pkg = path.join(f.root, "package.json");
  fs.writeFileSync(
    pkg,
    fs
      .readFileSync(pkg, "utf8")
      .replace('"workspaces":[]', '"workspaces":[],"dependencies":{"other":"1"}'),
  );
  await assert.rejects(prepareLabDependencies(f), /scope changed/);
  assert.equal(fs.readFileSync(file, "utf8"), original);
});

test("preparation failure, unregistered existing trees, and missing context never acquire cleanup authority", async (t) => {
  const f = await reclaimableLab(t);
  await assert.rejects(
    prepareLabDependencies({ ...f, maintenanceRegistry: undefined }),
    /maintenance-registry/,
  );
  await assert.rejects(
    prepareLabDependencies(f, {
      prepare: async () => {
        throw Error("clone failed");
      },
    }),
    /clone failed/,
  );
  assert.equal(fs.existsSync(path.join(f.root, ".managed-dependencies.json")), false);
  fs.mkdirSync(path.join(f.root, "node_modules"));
  fs.writeFileSync(path.join(f.root, "node_modules/unknown"), "keep");
  await assert.rejects(prepareLabDependencies(f), /empty real/);
  assert.equal(fs.existsSync(path.join(f.root, ".managed-dependencies.json")), false);
});

test("metadata-equivalent nested task restores through the existing managed helper without losing ownership", async (t) => {
  const f = await reclaimableLab(t, true);
  await prepareLabDependencies(f);
  const { hash } = await import("./dev-update-store.mjs");
  const { prepareManagedDetach, inspectManagedDependencyReceipt } =
    await import("./managed-worktree-retirement.mjs");
  const tx = await prepareManagedDetach(f.maintenanceRegistry, hash(f.root), f.evidence);
  tx.commitSync();
  await tx.purge();
  const { prepareManagedWorktree } = await import("./prepare-managed-worktree.mjs");
  await prepareManagedWorktree({
    PASEO_WORKTREE_PATH: f.root,
    PASEO_WORKTREE_DEPENDENCY_CONTEXT: JSON.stringify({
      sourceRoot: f.source,
      releases: f.releases,
      donor: f.donor,
      protectedRoots: [f.source],
      maintenanceRegistry: f.maintenanceRegistry,
    }),
  });
  assert.equal(fs.readFileSync(path.join(f.root, "node_modules/payload"), "utf8"), "dependency");
  assert.equal(fs.readFileSync(path.join(f.root, "history.png"), "utf8"), "original user image");
  assert.equal((await prepareLabDependencies(f)).mode, "already-prepared");
  assert.match(
    (await inspectManagedDependencyReceipt(f.maintenanceRegistry, f.root)).fingerprint,
    /^[a-f0-9]{64}$/,
  );
});

test("trusted host roots cannot be omitted by the task and unsupported source context fails before clone", async (t) => {
  const f = dependencyFixture(t);
  const stub = { prepare: async () => assert.fail("must not clone") };
  // The task only declares its source; real host-home protection comes from the host.
  fs.writeFileSync(
    path.join(f.control, "config.json"),
    JSON.stringify({ ...f.config, home: f.root }),
    { mode: 0o600 },
  );
  await assert.rejects(prepareLabDependencies(f, stub), /trusted protected/);
  fs.writeFileSync(
    path.join(f.control, "config.json"),
    JSON.stringify({
      ...f.config,
      selfDevelopmentPolicy: { ...f.config.selfDevelopmentPolicy, labRoot: f.home },
    }),
    { mode: 0o600 },
  );
  await assert.rejects(prepareLabDependencies(f, stub), /migration required/);
  assert.equal(fs.existsSync(path.join(f.root, ".managed-dependencies.json")), false);
});

test("changed trusted runtime context blocks prepared retry, read-only receipt inspection and detach", async (t) => {
  const f = await reclaimableLab(t);
  await prepareLabDependencies(f);
  const { hash } = await import("./dev-update-store.mjs");
  const { inspectManagedDependencyReceipt, prepareManagedDetach } =
    await import("./managed-worktree-retirement.mjs");
  const recordFile = path.join(f.maintenanceRegistry, `${hash(f.root)}.json`);
  const record = JSON.parse(fs.readFileSync(recordFile, "utf8"));
  for (const root of [f.home, f.userData, f.releases, f.control, f.source])
    assert.equal(record.protectedRoots.includes(root), true);
  const receipt = fs.readFileSync(path.join(f.root, ".managed-dependencies.json"), "utf8");
  fs.writeFileSync(
    path.join(f.control, "config.json"),
    JSON.stringify({ ...f.config, extraProtectionRevision: 1 }),
    { mode: 0o600 },
  );
  await assert.rejects(prepareLabDependencies(f), /scope changed/);
  await assert.rejects(
    inspectManagedDependencyReceipt(f.maintenanceRegistry, f.root),
    /configuration changed/,
  );
  await assert.rejects(
    prepareManagedDetach(f.maintenanceRegistry, hash(f.root), f.evidence),
    /configuration changed/,
  );
  assert.equal(fs.readFileSync(path.join(f.root, ".managed-dependencies.json"), "utf8"), receipt);
  assert.equal(fs.readFileSync(path.join(f.root, "history.png"), "utf8"), "original user image");
  assert.equal(fs.readFileSync(path.join(f.root, "node_modules/payload"), "utf8"), "dependency");
});
