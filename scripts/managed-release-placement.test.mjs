import assert from "node:assert/strict";
import os from "node:os";
import path from "node:path";
import {
  mkdir,
  mkdtemp,
  readFile,
  realpath,
  rename,
  rm,
  symlink,
  writeFile,
} from "node:fs/promises";
import test from "node:test";
import { planManagedReleasePlacement } from "./managed-release-placement.mjs";

async function fixture(t) {
  const root = await mkdtemp(path.join(await realpath(os.tmpdir()), "paseo-release-placement-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const repository = path.join(root, "existing-repository");
  const internalRoot = path.join(root, "internal");
  const releases = path.join(root, "registered-external-releases");
  const worktreeRoot = path.join(root, "existing-task");
  for (const dir of [repository, internalRoot, releases, worktreeRoot])
    await mkdir(dir, { mode: 0o700 });
  await writeFile(path.join(repository, "preserve.txt"), "original checkout");
  await writeFile(path.join(worktreeRoot, "preserve.txt"), "existing task");
  const profile = {
    releases,
    worktreesRoot: "/Volumes/RegisteredVolume/Paseo/worktrees",
    volumeUuid: "08315DA0-AC70-44F5-8304-EBE00E5A88EF",
    mount: "/Volumes/RegisteredVolume",
  };
  const source = {
    projectId: "prj_native",
    repository,
    repositoryIdentity: "verified-repository-id",
  };
  const project = {
    projectId: source.projectId,
    kind: "git",
    rootPath: repository,
    projectStorageLocations: {
      revision: 3,
      preferredLocationId: "exact-registration",
      locations: [{ id: "exact-registration", placement: profile }],
    },
  };
  const task = {
    workspaceId: "known-workspace",
    projectId: source.projectId,
    cwd: worktreeRoot,
    worktreeRoot,
    mainRepoRoot: repository,
    kind: "worktree",
    workspacePurpose: "task",
    isPaseoOwnedWorktree: true,
  };
  let mounted = true;
  let substituted = false;
  const select = async (binding) => {
    if (substituted) throw Error("Foreign device for registered release volume");
    if (!mounted || !binding) return { kind: "internal" };
    return {
      kind: "external",
      profile: binding,
      assertCurrent: async () => {
        if (!mounted || substituted) throw Error("Registered release mount changed");
      },
    };
  };
  const ports = {
    authorized: () => true,
    project: async () => project,
    workspace: async () => task,
    repositoryIdentity: async () => source.repositoryIdentity,
    select,
    requirePinned: async ({ storage }) => select(storage),
  };
  return {
    root,
    repository,
    internalRoot,
    releases,
    worktreeRoot,
    source,
    project,
    task,
    profile,
    ports,
    plan: (workspaceId) =>
      planManagedReleasePlacement({ source, workspaceId, internalRoot }, ports),
    setMounted(value) {
      mounted = value;
    },
    substitute() {
      substituted = true;
    },
  };
}

test("new release uses only registered release directory and leaves existing paths untouched", async (t) => {
  const f = await fixture(t);
  const plan = await f.plan();
  assert.equal(plan.kind, "external");
  assert.equal(plan.scratchParent, f.releases);
  const newProducer = path.join(f.releases, "new-disposable-producer");
  await mkdir(newProducer);
  await plan.assertProducer(newProducer);
  await assert.rejects(plan.assertProducer(f.repository), /escaped/);
  await assert.rejects(plan.assertProducer(f.worktreeRoot), /escaped/);
  assert.equal(
    await readFile(path.join(f.repository, "preserve.txt"), "utf8"),
    "original checkout",
  );
  assert.equal(await readFile(path.join(f.worktreeRoot, "preserve.txt"), "utf8"), "existing task");
  f.setMounted(false);
  await assert.rejects(plan.assertProducer(newProducer), /mount changed/);
});

test("only genuinely new unconfigured or absent preference may use internal fallback", async (t) => {
  const f = await fixture(t);
  f.setMounted(false);
  const plan = await f.plan();
  assert.equal(plan.kind, "internal");
  assert.equal(plan.scratchParent, f.internalRoot);
  f.setMounted(true);
  await assert.rejects(plan.assertCurrent(), /volume returned/);
  f.project.projectStorageLocations.preferredLocationId = null;
  assert.equal((await f.plan()).kind, "internal");
  f.project.projectStorageLocations.preferredLocationId = "missing-binding";
  await assert.rejects(f.plan(), /not uniquely registered/);
});

test("existing task sticks to its enrolled storage and a wrong device never falls back", async (t) => {
  const f = await fixture(t);
  assert.equal((await f.plan(f.task.workspaceId)).kind, "internal");
  f.task.externalTaskPlacement = {
    storage: f.profile,
    worktreeRoot: f.worktreeRoot,
    projectParent: path.dirname(f.worktreeRoot),
  };
  assert.equal((await f.plan(f.task.workspaceId)).kind, "external");
  f.setMounted(false);
  await assert.rejects(f.plan(f.task.workspaceId), /Reconnect the registered/);
  f.setMounted(true);
  f.substitute();
  await assert.rejects(f.plan(), /Foreign device/);
});

test("changing saved policy, a source identity, a directory inode or symlinking fails closed", async (t) => {
  const f = await fixture(t);
  const plan = await f.plan();
  f.project.projectStorageLocations.revision++;
  await assert.rejects(plan.assertCurrent(), /preference changed/);
  const updated = await f.plan();
  const renamed = path.join(f.root, "old-releases");
  await rename(f.releases, renamed);
  await mkdir(f.releases, { mode: 0o700 });
  await assert.rejects(updated.assertCurrent(), /parent identity/);
  const link = path.join(f.releases, "producer-alias");
  await symlink(f.repository, link);
  await assert.rejects((await f.plan()).assertProducer(link), /owned physical directory/);
  f.ports.repositoryIdentity = async () => "wrong-repository";
  await assert.rejects(f.plan(), /repository identity/);
});
