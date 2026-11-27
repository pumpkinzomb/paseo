import assert from "node:assert/strict";
import test from "node:test";
import {
  assertWorkspaceTaskStorage,
  inspectSelectedProjectStorage,
  requirePinnedExternalTaskPlacement,
  selectNewProjectPlacement,
} from "./project-worktree-volume.ts";

const profile = {
  mount: "/Volumes/Test SSD",
  volumeUuid: "22755Ec5-ce66-474d-8250-e47e93745817",
  worktreesRoot: "/Volumes/Test SSD/worktrees",
  releases: "/Volumes/Test SSD/donors",
};
const projectParent = profile.worktreesRoot + "/project1";
const dir = (dev = 22, ino = 11) => ({ dev, ino, isDirectory: () => true });
function fixture() {
  const files = new Map([
    ["/Volumes", dir(21)],
    [profile.mount, dir()],
    [profile.worktreesRoot, dir()],
    [profile.releases, dir()],
    [projectParent, dir()],
  ]);
  const links = new Map();
  const info = {
    MountPoint: profile.mount,
    VolumeUUID: profile.volumeUuid.toUpperCase(),
    FilesystemType: "apfs",
    Internal: false,
  };
  let diskReads = 0;
  const ports = {
    async stat(file) {
      if (!files.has(file)) throw Object.assign(Error("Absent"), { code: "ENOENT" });
      return files.get(file);
    },
    async canonical(file) {
      return links.get(file) ?? file;
    },
    async disk() {
      diskReads++;
      return info;
    },
  };
  return { files, links, info, ports, diskReads: () => diskReads };
}

test("absent mounted profile or mount selects internal without invoking Disk Utility", async () => {
  const f = fixture();
  f.files.delete(profile.mount);
  assert.deepEqual(await selectNewProjectPlacement(undefined, f.ports), { kind: "internal" });
  assert.deepEqual(await selectNewProjectPlacement(profile, f.ports), { kind: "internal" });
  assert.equal(f.diskReads(), 0);
});

test("valid mounted APFS identity and same-device donor select external", async () => {
  const f = fixture();
  const state = await selectNewProjectPlacement(profile, f.ports);
  assert.equal(state.kind, "external");
  assert.deepEqual(state.profile, { ...profile, volumeUuid: profile.volumeUuid.toLowerCase() });
  await state.assertCurrent(projectParent);
  await assert.rejects(state.assertCurrent(projectParent + "/subdir"), /outside/);
});

test("a ready mount that disappears or is replaced never falls back mid-dispatch", async () => {
  const f = fixture();
  const state = await selectNewProjectPlacement(profile, f.ports);
  f.files.delete(profile.mount);
  await assert.rejects(state.assertCurrent(projectParent));
  f.files.set(profile.mount, dir(21));
  await assert.rejects(state.assertCurrent(projectParent), /identity/);
  f.files.set(profile.mount, dir(22, 555));
  await assert.rejects(state.assertCurrent(projectParent), /identity/);
});

test("a shadow /Volumes directory is not a missing disk and does not fall back", async () => {
  const f = fixture();
  f.files.set(profile.mount, dir(21));
  await assert.rejects(selectNewProjectPlacement(profile, f.ports), /identity/);
});

test("wrong-volume UUID, external non-APFS, and internal volumes fail closed", async () => {
  for (const invalid of [
    { VolumeUUID: "different" },
    { FilesystemType: "exfat" },
    { Internal: true },
    { MountPoint: "/Volumes/other" },
  ]) {
    const f = fixture();
    Object.assign(f.info, invalid);
    await assert.rejects(selectNewProjectPlacement(profile, f.ports), /identity/);
  }
});

test("missing, aliased and off-volume donor directories refuse dispatch", async () => {
  const f = fixture();
  f.links.set(profile.releases, "/private/donor");
  await assert.rejects(selectNewProjectPlacement(profile, f.ports), /not on/);
  f.links.clear();
  f.files.set(profile.releases, dir(99));
  await assert.rejects(selectNewProjectPlacement(profile, f.ports), /not on/);
  f.files.delete(profile.releases);
  await assert.rejects(selectNewProjectPlacement(profile, f.ports), { code: "ENOENT" });
});

test("every profile path is canonical, distinct, and beneath one direct mount", async () => {
  const f = fixture();
  for (const bad of [
    { mount: "/Volumes/Test SSD/child" },
    { mount: "/Volumes" },
    { releases: "/Users/example/donors" },
    { releases: profile.worktreesRoot + "/nested" },
    { releases: profile.worktreesRoot },
    { worktreesRoot: profile.mount + "/../escape" },
  ]) {
    await assert.rejects(selectNewProjectPlacement({ ...profile, ...bad }, f.ports), /Invalid/);
  }
  assert.equal(f.diskReads(), 0);
});

test("existing task is irrevocably bound to an exact on-volume workspace", async () => {
  const f = fixture();
  const worktreeRoot = projectParent + "/current";
  const binding = { storage: profile, projectParent, worktreeRoot };
  f.files.set(worktreeRoot, dir());
  assert.equal((await requirePinnedExternalTaskPlacement(binding, f.ports)).kind, "external");
  await assert.rejects(
    requirePinnedExternalTaskPlacement(
      { ...binding, worktreeRoot: projectParent + "/other/nested" },
      f.ports,
    ),
    /exact registered/,
  );
  f.links.set(worktreeRoot, "/private/copy");
  await assert.rejects(requirePinnedExternalTaskPlacement(binding, f.ports), /not on/);
  f.files.delete(profile.mount);
  await assert.rejects(requirePinnedExternalTaskPlacement(binding, f.ports), /Reconnect/);
});

test("registration preview derives identity from verified owner-picked roots", async () => {
  const f = fixture();
  const select = {
    worktreesRoot: profile.worktreesRoot,
    releases: profile.releases,
    volumeUuid: "not trusted",
    mount: "/Volumes/forged",
  };
  const result = await inspectSelectedProjectStorage(select, f.ports);
  assert.equal(result.volumeUuid, f.info.VolumeUUID.toLowerCase());
  assert.equal(result.mount, profile.mount);
  await assert.rejects(
    inspectSelectedProjectStorage({ ...select, releases: "/Volumes/second/storage" }, f.ports),
    /Invalid/,
  );
  f.info.Internal = true;
  await assert.rejects(inspectSelectedProjectStorage(select, f.ports), /identity/);
});

test("registry mutation guard exempts internal records and refuses a detached task", async () => {
  const f = fixture();
  const worktreeRoot = projectParent + "/current";
  const record = {
    worktreeRoot,
    cwd: worktreeRoot,
    workspacePurpose: "task",
    isPaseoOwnedWorktree: true,
    externalTaskPlacement: { storage: profile, projectParent, worktreeRoot },
  };
  f.files.set(worktreeRoot, dir());
  await assertWorkspaceTaskStorage(record, f.ports);
  await assert.rejects(
    assertWorkspaceTaskStorage({ ...record, cwd: "/tmp/copy" }, f.ports),
    /no longer matches/,
  );
  f.files.delete(profile.mount);
  await assert.rejects(assertWorkspaceTaskStorage(record, f.ports), /Reconnect/);
  await assertWorkspaceTaskStorage({ ...record, externalTaskPlacement: undefined }, f.ports);
});
