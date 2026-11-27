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
const { resolvePinnedExternalTaskRecipe } = await import("./external-task-recipe-binding.ts");
hooks.deregister();

const mount = "/Volumes/test";
const storage = {
  mount,
  volumeUuid: "94e3fb1a-11f4-46ac-8152-8984ff512883",
  worktreesRoot: mount + "/tasks",
  releases: mount + "/sealed",
};
const projectParent = storage.worktreesRoot + "/project";
const worktreeRoot = projectParent + "/task";
const donor = { id: "approved", digest: "b".repeat(64) };
const task = {
  workspaceId: "wks_test",
  projectId: "prj_test",
  worktreeRoot,
  externalDependencyDonor: donor,
  externalTaskPlacement: { storage, projectParent, worktreeRoot },
};
const approved = {
  projectId: task.projectId,
  hostId: "server",
  donor,
  internalFingerprint: "a".repeat(64),
};

test("internal workspace leaves the previous recipe and authority byte-for-byte", () => {
  assert.equal(
    resolvePinnedExternalTaskRecipe(
      { ...task, externalTaskPlacement: undefined, externalDependencyDonor: undefined },
      approved,
      [storage],
    ),
    null,
  );
  assert.equal(approved.internalFingerprint, "a".repeat(64));
});

test("bound external workspace uses its persisted route, not other registrations or preference", () => {
  const alternate = { ...storage, releases: mount + "/other-seal" };
  const a = resolvePinnedExternalTaskRecipe(task, approved, [storage, alternate]);
  const b = resolvePinnedExternalTaskRecipe(task, approved, [alternate, storage]);
  assert.deepEqual(a, b);
  assert.deepEqual(
    a,
    resolvePinnedExternalTaskRecipe(task, approved, [
      { ...storage, volumeUuid: storage.volumeUuid.toUpperCase() },
    ]),
  );
  assert.equal(a.releases, storage.releases);
  assert.deepEqual(a.donor, donor);
  assert.notEqual(a.recipeFingerprint, approved.internalFingerprint);
  assert.notEqual(
    resolvePinnedExternalTaskRecipe({ ...task, workspaceId: "other" }, approved, [storage])
      .recipeFingerprint,
    a.recipeFingerprint,
  );
});

test("missing, substituted and ambiguous registration never falls back to internal", () => {
  for (const candidates of [
    [],
    [{ ...storage, releases: mount + "/pointer" }],
    [{ ...storage, volumeUuid: "e0dda851-417f-4fbb-bb76-943d1972c39f" }],
    [storage, storage],
  ])
    assert.throws(
      () => resolvePinnedExternalTaskRecipe(task, approved, candidates),
      /exact registered/,
    );
});

test("foreign donor, host/project context, root or issued generation reject", () => {
  for (const changed of [
    { ...approved, donor: { ...donor, digest: "c".repeat(64) } },
    { ...approved, projectId: "foreign" },
    { ...approved, hostId: "" },
  ])
    assert.throws(
      () => resolvePinnedExternalTaskRecipe(task, changed, [storage]),
      /does not match/,
    );
  for (const altered of [
    { ...task, worktreeRoot: "/internal/copy" },
    { ...task, externalDependencyDonor: undefined },
    { ...task, managedDependencyPreparation: {} },
  ])
    assert.throws(
      () => resolvePinnedExternalTaskRecipe(altered, approved, [storage]),
      /does not match/,
    );
  assert.throws(
    () =>
      resolvePinnedExternalTaskRecipe({ ...task, externalTaskPlacement: undefined }, approved, [
        storage,
      ]),
    /no pinned/,
  );
});
