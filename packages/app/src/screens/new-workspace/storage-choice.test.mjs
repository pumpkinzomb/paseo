import assert from "node:assert/strict";
import { test } from "node:test";
import { describeNewWorkspaceStorage, workspaceStorageOverride } from "./storage-choice.ts";

const preferred = {
  id: "owner-location",
  placement: { worktreesRoot: "/fixture/external/tasks" },
  state: "connected",
};
const snapshot = { preferredLocationId: preferred.id, locations: [preferred] };

test("a saved inactive preference is not active routing; disconnected active is not internal fallback", () => {
  assert.deepEqual(describeNewWorkspaceStorage({ ...snapshot, placementEnabled: false }), {
    active: false,
    connected: true,
    preferredRoot: preferred.placement.worktreesRoot,
  });
  assert.deepEqual(
    describeNewWorkspaceStorage({
      ...snapshot,
      placementEnabled: true,
      locations: [{ ...preferred, state: "disconnected" }],
    }),
    { active: true, connected: false, preferredRoot: preferred.placement.worktreesRoot },
  );
  assert.equal(
    describeNewWorkspaceStorage({
      ...snapshot,
      preferredLocationId: "missing",
      placementEnabled: true,
    }),
    null,
  );
});

test("the explicit internal override goes only to the same eligible worktree scope", () => {
  const input = {
    worktree: true,
    eligible: true,
    scope: "this-host/project/draft",
    internalScope: "this-host/project/draft",
  };
  assert.deepEqual(workspaceStorageOverride(input), { storageChoice: "internal" });
  for (const change of [
    { worktree: false },
    { eligible: false },
    { scope: "different/project/draft" },
    { internalScope: null },
  ])
    assert.deepEqual(workspaceStorageOverride({ ...input, ...change }), {});
});
