import { prepareManagedProjectRelease } from "./prepare-managed-local-release.mjs";
import { withBuildWorkspace, sweepBuildWorkspaces } from "./release-build-workspace.mjs";
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import {
  mkdir,
  mkdtemp,
  readFile,
  readdir,
  realpath,
  rm,
  symlink,
  writeFile,
} from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import assert from "node:assert/strict";
import test from "node:test";
import {
  assertRegisteredReleaseSpool,
  ensureInternalProjectReleaseSpool,
  readRegisteredReleaseSpool,
  readInstalledProjectViaPinnedCli,
} from "./registered-release-spool.mjs";

const daemon = {
  pid: 14,
  startedAt: "start",
  listen: "local",
  version: "0.16.45",
  serverId: "current",
};
const projectId = "prj_exact";
const storage = {
  mount: "/Volumes/fixture",
  volumeUuid: "11111111-1111-1111-1111-111111111111",
  releases: "/Volumes/fixture/Paseo/a-different-releases-root",
  worktreesRoot: "/Volumes/fixture/Paseo/worktrees",
};
const gitIdentity = { common: "/fixture/source/.git", dev: "1", ino: "8" };
const releases = { dev: "2", ino: "7" };
function fixture() {
  const project = {
    projectId,
    repository: "/fixture/source",
    settingsRevision: 4,
    preferredLocationId: "preferred",
    locations: [{ id: "preferred", placement: storage }],
  };
  const ports = {
    read: async () => ({ daemon, project: structuredClone(project) }),
    repositoryIdentity: async () => gitIdentity,
    directoryIdentity: async () => releases,
    select: async (profile) => ({
      kind: "external",
      profile,
      assertCurrent: async () => {},
    }),
  };
  return { project, ports };
}

test("publishes only the exact authenticated registered storage tuple", async () => {
  const { project, ports } = fixture();
  const selected = await readRegisteredReleaseSpool(projectId, daemon, ports);
  assert.equal(selected.proof.storage.releases, storage.releases);
  await assertRegisteredReleaseSpool({ registration: selected.proof }, daemon, ports);
  project.settingsRevision++;
  await assert.rejects(
    assertRegisteredReleaseSpool({ registration: selected.proof }, daemon, ports),
    /independent project proof/,
  );
});

test("replacement daemon, drift, wrong physical identity, and disconnection cannot use the old proof", async () => {
  const { project, ports } = fixture();
  const { proof } = await readRegisteredReleaseSpool(projectId, daemon, ports);
  await assert.rejects(
    assertRegisteredReleaseSpool({ registration: proof }, { ...daemon, pid: 15 }, ports),
    /installed project authority/,
  );
  await assert.rejects(
    assertRegisteredReleaseSpool({ registration: proof }, daemon, {
      ...ports,
      directoryIdentity: async () => ({ ...releases, ino: "8" }),
    }),
    /independent project proof/,
  );
  await assert.rejects(
    readRegisteredReleaseSpool(projectId, daemon, {
      ...ports,
      select: async (profile) => ({
        kind: "external",
        profile,
        assertCurrent: async () => {
          project.settingsRevision++;
        },
      }),
    }),
    /source or storage changed/,
  );
  const absent = { ...ports, select: async () => ({ kind: "internal" }) };
  assert.equal(
    (await readRegisteredReleaseSpool(projectId, daemon, absent)).reason,
    "external-absent",
  );
  await assert.rejects(
    assertRegisteredReleaseSpool({ registration: proof }, daemon, absent),
    /independent project proof/,
  );
});

test("tracked operator reads through its exact pinned CLI without inheriting ambient endpoints", async () => {
  const root = await mkdtemp(path.join(await realpath(os.tmpdir()), "paseo-release-read-"));
  try {
    const cli = path.join(root, "cli.mjs");
    const contents =
      "console.log(JSON.stringify({ args: process.argv.slice(2), inherited: process.env.PASEO_PASSWORD ?? null }));";
    await writeFile(cli, contents);
    const binding = {
      cli,
      cliSha256: createHash("sha256").update(contents).digest("hex"),
      home: root,
      daemonHome: path.join(root, "fixture-home"),
    };
    const observed = await readInstalledProjectViaPinnedCli(binding, projectId);
    assert.deepEqual(observed, {
      args: [
        "daemon",
        "project-storage-inspect",
        "--home",
        binding.daemonHome,
        "--project-id",
        projectId,
        "--json",
      ],
      inherited: null,
    });
    await writeFile(cli, contents + " ");
    await assert.rejects(
      readInstalledProjectViaPinnedCli(binding, projectId),
      /Reviewed project inspection CLI changed/,
    );
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("internal releases always reuse the same project-scoped manager and reject redirected roots", async (t) => {
  const home = await mkdtemp(path.join(await realpath(os.tmpdir()), "paseo-release-home-"));
  t.after(() => rm(home, { recursive: true, force: true }));
  const expected = path.join(home, "workspaces", "Paseo Releases", projectId);
  assert.equal(await ensureInternalProjectReleaseSpool(home, projectId), expected);
  assert.equal(await ensureInternalProjectReleaseSpool(home, projectId), expected);
  assert.notEqual(await ensureInternalProjectReleaseSpool(home, "prj_second"), expected);
  await assert.rejects(
    ensureInternalProjectReleaseSpool(home, "../project"),
    /registered release project ID/,
  );
  const target = path.join(home, "other");
  await mkdir(target, { mode: 0o700 });
  await symlink(target, path.join(path.dirname(expected), "prj_redirected"));
  await assert.rejects(
    ensureInternalProjectReleaseSpool(home, "prj_redirected"),
    /private and physical/,
  );
});

async function releaseFixture(t) {
  const base = await mkdtemp(path.join(await realpath(os.tmpdir()), "paseo-isolated-run-"));
  t.after(() => rm(base, { recursive: true, force: true }));
  const repo = path.join(base, "repo"),
    parent = path.join(base, "releases");
  await mkdir(parent);
  const git = (...args) => execFileSync("/usr/bin/git", args, { cwd: base, stdio: "pipe" });
  git("init", "-q", repo);
  git(
    "-C",
    repo,
    "-c",
    "user.email=test@example.test",
    "-c",
    "user.name=test",
    "commit",
    "--allow-empty",
    "-m",
    "fixture",
  );
  const context = {
    home: base,
    build: "20261215.1.0",
    inUse: async () => false,
    control: { assertHeld: async () => {}, readActive: async () => null },
    placement: {
      scratchParent: parent,
      source: { projectId, repository: repo },
      assertCurrent: async () => {},
      assertProducer: async () => {},
    },
  };
  const provision = async ({ producerRoot, logDir, tmpdir }) => {
    git("clone", "--no-local", "-q", repo, producerRoot);
    await writeFile(path.join(tmpdir, "scratch"), "large files");
    await writeFile(path.join(logDir, "build.log"), "diagnostics");
    return producerRoot;
  };
  const state = async (dir) => JSON.parse(await readFile(path.join(dir, "build.json"), "utf8"));
  return { context, provision, parent, state };
}

test("same version gets distinct folders and failed work is removed without losing logs", async (t) => {
  const { context, provision, parent, state } = await releaseFixture(t);
  for (let i = 0; i < 2; i++)
    await assert.rejects(
      withBuildWorkspace(context, provision, async () => {
        throw Error("compile failed");
      }),
      /compile failed/,
    );
  const dirs = await readdir(parent);
  assert.equal(dirs.length, 2);
  for (const name of dirs) {
    const dir = path.join(parent, name);
    assert.match(name, /^build-20261215\.1\.0-/);
    assert.equal((await state(dir)).state, "reclaimed");
    assert.equal(await readFile(path.join(dir, "logs/build.log"), "utf8"), "diagnostics");
    assert.deepEqual((await readdir(dir)).sort(), ["build.json", "logs"]);
  }
});

test("published workspace waits for exact retirement proof and inactive clone", async (t) => {
  const { context, provision, state } = await releaseFixture(t);
  const token = "a".repeat(32);
  const { buildDirectory: dir } = await withBuildWorkspace(context, provision, async () => ({
    state: "verified-in-isolated-scratch",
    approvalToken: token,
  }));
  const row = await state(dir);
  const receipts = path.join(context.home, ".paseo-installed/published-scratch-retirements-v1");
  await mkdir(receipts, { recursive: true });
  const write = async (revision) =>
    writeFile(
      path.join(receipts, token + ".json"),
      JSON.stringify({
        kind: "published-scratch-retirement",
        artifact: { token, build: row.build, revision },
      }),
      { mode: 0o600 },
    );
  await write("b".repeat(40));
  await sweepBuildWorkspaces(context);
  assert.equal((await state(dir)).state, "verified");
  await write(row.head);
  await sweepBuildWorkspaces({ ...context, inUse: async () => true });
  assert.equal((await state(dir)).state, "verified");
  await sweepBuildWorkspaces(context);
  assert.equal((await state(dir)).state, "reclaimed");
});

test("uncommitted files and foreign workspaces survive failure and repeat inventory", async (t) => {
  const { context, provision, parent } = await releaseFixture(t);
  const keeper = path.join(parent, "legacy");
  await mkdir(keeper);
  await symlink(keeper, path.join(parent, "build-20261215.1.0-abcdef"));
  const { buildDirectory: dir } = await withBuildWorkspace(context, provision, async (root) => {
    await writeFile(path.join(root, "user.txt"), "keep");
    return { state: "failed-signing-cleaned" };
  });
  await sweepBuildWorkspaces(context);
  assert.equal(await readFile(path.join(dir, "work/source/user.txt"), "utf8"), "keep");
  assert.deepEqual(await readdir(keeper), []);
});

test("verification-only builds and failed provisioning clean up disposable clones", async (t) => {
  const { context, provision, parent, state } = await releaseFixture(t);
  await assert.rejects(
    withBuildWorkspace(
      context,
      async (paths) => {
        await provision(paths);
        throw Error("dependency installation failed");
      },
      async () => assert.fail("unexpected build"),
    ),
    /dependency installation failed/,
  );
  const result = await withBuildWorkspace(context, provision, async () => ({
    state: "test-passed",
  }));
  assert.equal((await state(result.buildDirectory)).outcome, "tested");
  for (const name of await readdir(parent))
    assert.equal((await state(path.join(parent, name))).state, "reclaimed");
});

test("a signed attempt and rollback evidence survive an interrupted verification", async (t) => {
  const { context, provision, parent } = await releaseFixture(t);
  await assert.rejects(
    withBuildWorkspace(context, provision, async (root) => {
      const dir = path.join(root, ".lab/developer-id-attempts/attempt-A1b2C3");
      await mkdir(dir, { recursive: true });
      await writeFile(path.join(dir, "candidate.zip"), "protected");
      throw Error("uncertain verification");
    }),
    /uncertain verification/,
  );
  await sweepBuildWorkspaces(context);
  const [name] = await readdir(parent);
  const zip = path.join(
    parent,
    name,
    "work/source/.lab/developer-id-attempts/attempt-A1b2C3/candidate.zip",
  );
  assert.equal(await readFile(zip, "utf8"), "protected");
});

test("the registered verification path bypasses signing and leaves only its own diagnostics", async (t) => {
  const { context, provision, parent, state } = await releaseFixture(t);
  const source = { ...context.placement.source, repositoryIdentity: "test-fixture" };
  const result = await prepareManagedProjectRelease(
    {
      placementInput: { source, internalRoot: parent },
      buildVersion: context.build,
      isolateBuild: true,
      provisionIsolatedProducer: provision,
      async verifyOnly({ root, logDir, tmpdir }) {
        assert.equal(path.dirname(root), path.dirname(tmpdir));
        assert.equal(path.dirname(logDir), path.dirname(path.dirname(root)));
        await writeFile(path.join(logDir, "verified.log"), "passed");
      },
    },
    {
      authorized: () => true,
      repositoryIdentity: async () => source.repositoryIdentity,
      project: async () => ({ projectId, kind: "git", rootPath: source.repository }),
    },
    {
      producerGuard: (run) => run(context.control),
      signing: () => assert.fail("test build cannot sign"),
    },
  );
  assert.equal(result.status, 0);
  assert.equal((await state(result.buildDirectory)).state, "reclaimed");
  assert.equal(
    await readFile(path.join(result.buildDirectory, "logs/verified.log"), "utf8"),
    "passed",
  );
});

test("interrupted builds require the producer lease, recorded clone and no active signing job", async (t) => {
  const { context, provision, state } = await releaseFixture(t);
  const { buildDirectory: dir } = await withBuildWorkspace(
    { ...context, inUse: async () => true },
    provision,
    async () => ({ state: "test-passed" }),
  );
  const row = await state(dir);
  await writeFile(path.join(dir, "build.json"), JSON.stringify({ ...row, state: "preparing" }));
  await sweepBuildWorkspaces({
    ...context,
    control: {
      ...context.control,
      readActive: async () => ({ phase: "signing" }),
    },
  });
  assert.equal((await state(dir)).state, "preparing");
  await sweepBuildWorkspaces(context);
  assert.equal((await state(dir)).state, "reclaimed");
});

test("empty worktree metadata is disposable, registered children and packed stashes survive", async (t) => {
  const { context, provision, state } = await releaseFixture(t);
  const { buildDirectory: dir } = await withBuildWorkspace(
    { ...context, inUse: async () => true },
    provision,
    async () => ({ state: "test-passed" }),
  );
  const cwd = path.join(dir, "work/source");
  const entries = path.join(cwd, ".git/worktrees");
  await mkdir(path.join(entries, "child"), { recursive: true });
  await sweepBuildWorkspaces(context);
  assert.equal((await state(dir)).state, "tested");
  await rm(path.join(entries, "child"), { recursive: true });
  const git = (...args) => execFileSync("/usr/bin/git", args, { cwd });
  git("update-ref", "refs/stash", "HEAD");
  git("pack-refs", "--all", "--prune");
  await sweepBuildWorkspaces(context);
  assert.equal((await state(dir)).state, "tested");
  git("update-ref", "-d", "refs/stash");
  await sweepBuildWorkspaces(context);
  assert.equal((await state(dir)).state, "reclaimed");
});
