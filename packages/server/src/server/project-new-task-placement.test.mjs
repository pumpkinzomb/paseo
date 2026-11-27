import assert from "node:assert/strict";
import test from "node:test";
import { registerHooks } from "node:module";
const hook = registerHooks({
  resolve(specifier, context, next) {
    return next(
      specifier === "./project-worktree-volume.js" ? "./project-worktree-volume.ts" : specifier,
      context,
    );
  },
});
const { planNewManagedTaskPlacement } = await import("./project-new-task-placement.ts");
hook.deregister();

const mount = "/Volumes/Test Workspace";
const profile = {
  mount,
  volumeUuid: "94e3fb1a-11f4-46ac-8152-8984ff512883",
  worktreesRoot: mount + "/projects",
  releases: mount + "/releases",
};
const source = {
  hostId: "host",
  projectId: "prj_native",
  repository: "/internal/project",
  repositoryIdentity: "canonical-git",
};
const donor = { id: "approved-release", digest: "d".repeat(64) };
function fixture() {
  const state = {
    authorized: true,
    mount: "external",
    attests: 0,
    mounts: 0,
    donorReads: 0,
    repo: {
      projectId: source.projectId,
      rootPath: source.repository,
      kind: "git",
      archivedAt: null,
      projectStorageLocations: {
        revision: 1,
        preferredLocationId: "saved",
        locations: [{ id: "saved", placement: profile }],
      },
    },
    locationProfile: profile,
    lateLoss: false,
    mutateOnAttest: false,
    recipe: {
      hostId: source.hostId,
      projectId: source.projectId,
      sourceRoot: source.repository,
      repositoryIdentity: source.repositoryIdentity,
      donor,
    },
  };
  const ports = {
    authorized: () => state.authorized,
    project: async (id) => (id === state.repo.projectId ? structuredClone(state.repo) : null),
    donor: async () => {
      state.donorReads++;
      return structuredClone(state.recipe);
    },
    mountCheck: async (actual) => {
      state.mounts++;
      assert.deepEqual(actual, profile);
      if (state.mount === "wrong") throw Error("wrong UUID");
      if (state.mount === "absent") return { kind: "internal" };
      return {
        kind: "external",
        profile: state.locationProfile,
        async assertCurrent() {
          if (state.lateLoss) throw Error("mount lost after selection");
        },
      };
    },
    attest: async (plan) => {
      state.attests++;
      assert.equal(plan.locationId, "saved");
      assert.deepEqual(plan.donor, donor);
      if (state.mutateOnAttest) state.repo.projectStorageLocations.revision++;
    },
  };
  return { state, ports };
}

test("explicit internal wins without probing a mounted saved volume; no preference uses old internal path", async () => {
  const f = fixture();
  assert.deepEqual(await planNewManagedTaskPlacement(source, "internal", f.ports), {
    kind: "internal",
    reason: "explicit",
  });
  assert.equal(f.state.mounts, 0);
  assert.equal(f.state.donorReads, 0);
  f.state.repo.projectStorageLocations.preferredLocationId = null;
  assert.deepEqual(await planNewManagedTaskPlacement(source, "automatic", f.ports), {
    kind: "internal",
    reason: "unconfigured",
  });
  assert.equal(f.state.mounts, 0);
});

test("automatic chooses the exact saved mounted project location only after sealed donor proof", async () => {
  const f = fixture();
  const chosen = await planNewManagedTaskPlacement(source, "automatic", f.ports);
  assert.equal(chosen.kind, "external");
  assert.equal(chosen.locationId, "saved");
  assert.equal(chosen.settingsRevision, 1);
  assert.deepEqual(chosen.placement.profile, profile);
  assert.equal(f.state.attests, 1);
  assert.equal(f.state.donorReads, 2);
});

test("genuine absence before first dispatch gives internal; wrong or late change rejects", async () => {
  const f = fixture();
  f.state.mount = "absent";
  assert.deepEqual(await planNewManagedTaskPlacement(source, "automatic", f.ports), {
    kind: "internal",
    reason: "external-absent",
  });
  assert.equal(f.state.donorReads, 0);
  f.state.mount = "wrong";
  await assert.rejects(planNewManagedTaskPlacement(source, "automatic", f.ports), /wrong UUID/);
  f.state.mount = "external";
  f.state.lateLoss = true;
  await assert.rejects(
    planNewManagedTaskPlacement(source, "automatic", f.ports),
    /mount lost after selection/,
  );
});

test("foreign project, substituted identity, donor mismatch, or changed preference reject", async () => {
  const f = fixture();
  await assert.rejects(
    planNewManagedTaskPlacement({ ...source, projectId: "other" }, "automatic", f.ports),
    /outside/,
  );
  f.state.locationProfile = { ...profile, volumeUuid: "e0dda851-417f-4fbb-bb76-943d1972c39f" };
  await assert.rejects(planNewManagedTaskPlacement(source, "automatic", f.ports), /does not match/);
  f.state.locationProfile = profile;
  f.state.recipe.hostId = "unrelated";
  await assert.rejects(
    planNewManagedTaskPlacement(source, "automatic", f.ports),
    /does not have an approved donor/,
  );
  f.state.recipe.hostId = source.hostId;
  f.state.mutateOnAttest = true;
  await assert.rejects(
    planNewManagedTaskPlacement(source, "automatic", f.ports),
    /authority changed/,
  );
});
