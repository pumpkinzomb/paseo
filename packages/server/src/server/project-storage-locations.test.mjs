import assert from "node:assert/strict";
import test from "node:test";
import { registerHooks } from "node:module";
const hooks = registerHooks({
  resolve(specifier, context, next) {
    return next(
      specifier === "./project-worktree-volume.js" ? "./project-worktree-volume.ts" : specifier,
      context,
    );
  },
});
const { manageProjectStorage, projectStorageError } =
  await import("./project-storage-locations.ts");
hooks.deregister();

const dir = "/Volumes/Test SSD";
const profile = {
  mount: dir,
  volumeUuid: "6d58149a-dc8b-4306-834a-b32b486e99a1",
  worktreesRoot: dir + "/tasks",
  releases: dir + "/donors",
};
const id = "43e939b9-094f-42b9-8f34-f8c542f84819";
const registerOp = {
  kind: "register",
  revision: 0,
  worktreesRoot: profile.worktreesRoot,
  releases: profile.releases,
};
function fixture() {
  let project = { projectId: "project-1", rootPath: "/repos/1", kind: "git", archivedAt: null };
  const status = { allowed: true, mode: "external", bindings: [], edits: 0, paths: [] };
  const ports = {
    canManage: () => status.allowed,
    get: async (key) => (key === project.projectId ? project : null),
    update: async (key, apply) => {
      if (key !== project.projectId) return null;
      project = apply(project);
      status.edits++;
      return project;
    },
    listWorkspaceBindings: async (key) => {
      assert.equal(key, project.projectId);
      return status.bindings;
    },
    resolveSelection: async (paths) => {
      status.paths.push(paths);
      return profile;
    },
    mountCheck: async () => {
      if (status.mode === "wrong") throw Error("raw private diagnostic");
      return { kind: status.mode };
    },
    newId: () => id,
  };
  return {
    ports,
    status,
    get record() {
      return project;
    },
  };
}

test("register owner-selected paths, list connection, set preference or remove only config", async () => {
  const f = fixture();
  const run = (operation) => manageProjectStorage(f.ports, "project-1", operation);
  assert.equal((await run({ kind: "list" })).revision, 0);
  const registered = await run({ ...registerOp, uuid: "injected" });
  assert.equal(registered.placementEnabled, false);
  assert.deepEqual(f.status.paths, [
    { worktreesRoot: profile.worktreesRoot, releases: profile.releases },
  ]);
  assert.equal((await run({ kind: "list" })).locations[0].state, "connected");
  assert.equal(
    (await run({ kind: "prefer", locationId: id, revision: 1 })).preferredLocationId,
    id,
  );
  f.status.mode = "internal";
  assert.equal((await run({ kind: "list" })).locations[0].state, "disconnected");
  f.status.mode = "wrong";
  assert.equal((await run({ kind: "list" })).locations[0].state, "unavailable");
  const removed = await run({ kind: "remove", locationId: id, revision: 2 });
  assert.deepEqual(removed.locations, []);
  assert.equal(removed.preferredLocationId, null);
  assert.equal(f.status.edits, 3);
});

test("reject unauthorized, wrong project, stale config revision, duplicate and revoked access", async () => {
  const f = fixture();
  f.status.allowed = false;
  await assert.rejects(manageProjectStorage(f.ports, "project-1", registerOp), /authorized/);
  assert.equal(f.status.paths.length, 0);
  f.status.allowed = true;
  await assert.rejects(manageProjectStorage(f.ports, "project-2", registerOp), /not found/);
  await manageProjectStorage(f.ports, "project-1", registerOp);
  await assert.rejects(manageProjectStorage(f.ports, "project-1", registerOp), /refresh/);
  await assert.rejects(
    manageProjectStorage(f.ports, "project-1", { ...registerOp, revision: 1 }),
    /already registered/,
  );
  f.ports.mountCheck = async () => {
    f.status.allowed = false;
    return { kind: "external" };
  };
  await assert.rejects(manageProjectStorage(f.ports, "project-1", { kind: "list" }), /authorized/);
  assert.equal(f.status.edits, 1);
});

test("a location bound to an existing task cannot be removed or rewritten", async () => {
  const f = fixture();
  await manageProjectStorage(f.ports, "project-1", registerOp);
  f.status.bindings.push({
    storage: profile,
    projectParent: profile.worktreesRoot + "/p",
    worktreeRoot: profile.worktreesRoot + "/p/task",
  });
  await assert.rejects(
    manageProjectStorage(f.ports, "project-1", {
      kind: "remove",
      locationId: id,
      revision: 1,
    }),
    /bound to existing/,
  );
  assert.equal(f.record.projectStorageLocations.locations.length, 1);
});

test("disconnect before commit, concurrent stale writes, and unknown paths fail closed", async () => {
  const f = fixture();
  f.status.mode = "internal";
  await assert.rejects(manageProjectStorage(f.ports, "project-1", registerOp), /disconnected/);
  f.status.mode = "external";
  const outcomes = await Promise.allSettled([
    manageProjectStorage(f.ports, "project-1", registerOp),
    manageProjectStorage(f.ports, "project-1", registerOp),
  ]);
  assert.equal(outcomes.filter((x) => x.status === "fulfilled").length, 1);
  assert.equal(f.status.edits, 1);
  assert.equal(
    projectStorageError(Error("/private/path")),
    "The selected storage could not be verified or saved",
  );
});

test("register and list emit canonical lowercase UUID evidence supplied by native Disk Utility", async () => {
  const f = fixture();
  f.ports.resolveSelection = async () => ({
    ...profile,
    volumeUuid: profile.volumeUuid.toUpperCase(),
  });
  const registered = await manageProjectStorage(f.ports, "project-1", registerOp);
  assert.equal(registered.locations[0].placement.volumeUuid, profile.volumeUuid);
  assert.equal(
    f.record.projectStorageLocations.locations[0].placement.volumeUuid,
    profile.volumeUuid,
  );
  f.record.projectStorageLocations.locations[0].placement.volumeUuid =
    profile.volumeUuid.toUpperCase();
  const listed = await manageProjectStorage(f.ports, "project-1", { kind: "list" });
  assert.equal(listed.locations[0].placement.volumeUuid, profile.volumeUuid);
  assert.equal(listed.locations[0].state, "connected");
});

test("volume registration requires the installed-owner implementation and does not set preference", async () => {
  const f = fixture();
  const op = { kind: "registerVolume", revision: 0, mount: profile.mount };
  await assert.rejects(manageProjectStorage(f.ports, "project-1", op), /installed host/);
  assert.equal(f.status.edits, 0);
  f.ports.prepareVolume = async (mount, requireAllowed) => {
    assert.equal(mount, profile.mount);
    requireAllowed();
    return profile;
  };
  const saved = await manageProjectStorage(f.ports, "project-1", op);
  assert.equal(saved.preferredLocationId, null);
  assert.equal(saved.locations[0].placement.mount, profile.mount);
  assert.equal(f.status.edits, 1);
});
