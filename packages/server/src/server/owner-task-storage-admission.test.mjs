import assert from "node:assert/strict";
import { registerHooks } from "node:module";
import test from "node:test";
import {
  assertOwnerTaskStorageAdmission,
  isAuthenticatedOwnerTaskSource,
  issueOwnerTaskStorageAdmission,
} from "./owner-task-storage-admission.ts";

registerHooks({
  resolve(specifier, context, next) {
    if (
      [
        "./owner-task-storage-admission.js",
        "./project-new-task-placement.js",
        "./project-worktree-volume.js",
      ].includes(specifier)
    ) {
      return next(specifier.replace(/\.js$/, ".ts"), context);
    }
    return next(specifier, context);
  },
});
const { prepareOwnerNewTaskPlacement } = await import("./owner-new-task-placement.ts");

const owner = {
  principalId: "owner",
  sessionKind: "reconnectable",
  virtualSource: false,
  credentialVerified: true,
  attached: true,
};
const source = {
  hostId: "host",
  projectId: "project",
  repository: "/repo",
  repositoryIdentity: "repo-identity",
};
const location = {
  mount: "/Volumes/fixture",
  volumeUuid: "12345678-1234-1234-1234-123456789012",
  worktreesRoot: "/Volumes/fixture/Paseo/worktrees",
  releases: "/Volumes/fixture/Paseo/releases",
};
const state = {
  projectId: "project",
  kind: "git",
  rootPath: "/repo",
  archivedAt: null,
  projectStorageLocations: {
    preferredLocationId: "location",
    revision: 1,
    locations: [{ id: "location", placement: location }],
  },
};

test("only authenticated attached native owner sources qualify; proof is exact and revocable", () => {
  assert.equal(isAuthenticatedOwnerTaskSource(owner), true);
  for (const change of [
    { principalId: "collaborator" },
    { sessionKind: "ephemeral-plugin" },
    { virtualSource: true },
    { credentialVerified: false },
    { attached: false },
  ]) {
    assert.equal(isAuthenticatedOwnerTaskSource({ ...owner, ...change }), false);
  }
  let live = true;
  const admission = issueOwnerTaskStorageAdmission({
    workspaceId: "native-id",
    projectId: "project",
    trustedSourceCurrent: () => live && isAuthenticatedOwnerTaskSource(owner),
    permissionsCurrent: () => true,
  });
  assertOwnerTaskStorageAdmission(admission, "project", "native-id");
  assert.throws(
    () => assertOwnerTaskStorageAdmission({ ...admission }, "project", "native-id"),
    /does not belong/,
  );
  assert.throws(
    () => assertOwnerTaskStorageAdmission(admission, "other", "native-id"),
    /does not belong/,
  );
  live = false;
  assert.throws(
    () => assertOwnerTaskStorageAdmission(admission, "project", "native-id"),
    /no longer current/,
  );
});

test("owner planning uses internal for genuine absence or override and never creates a worktree", async () => {
  const admission = issueOwnerTaskStorageAdmission({
    workspaceId: "native-id",
    projectId: "project",
    trustedSourceCurrent: () => true,
    permissionsCurrent: () => true,
  });
  let checks = 0;
  const ports = {
    authorized: () => true,
    project: async () => state,
    mountCheck: async () => {
      checks++;
      return { kind: "internal" };
    },
    donor: () => assert.fail("no donor for internal"),
    attest: () => assert.fail("no external attest"),
    prepareBranch: () => assert.fail("no external branch"),
  };
  const input = { admission, workspaceId: "native-id", source, choice: "automatic" };
  assert.deepEqual(await prepareOwnerNewTaskPlacement(input, ports), {
    kind: "internal",
    reason: "external-absent",
  });
  assert.deepEqual(await prepareOwnerNewTaskPlacement({ ...input, choice: "internal" }, ports), {
    kind: "internal",
    reason: "explicit",
  });
  assert.equal(checks, 1);
  await assert.rejects(
    prepareOwnerNewTaskPlacement({ ...input, admission: { ...admission } }, ports),
    /does not belong/,
  );
  assert.equal(checks, 1);
});

test("mounted placement revalidates the originating owner even after branch preparation", async () => {
  let attached = true;
  const admission = issueOwnerTaskStorageAdmission({
    workspaceId: "native-id",
    projectId: "project",
    trustedSourceCurrent: () => attached,
    permissionsCurrent: () => true,
  });
  let prepared = 0;
  const input = { admission, workspaceId: "native-id", source, choice: "automatic" };
  const ports = {
    authorized: () => true,
    project: async () => state,
    mountCheck: async () => ({
      kind: "external",
      profile: location,
      assertCurrent: async () => {},
    }),
    donor: async () => ({
      hostId: "host",
      projectId: "project",
      sourceRoot: "/repo",
      repositoryIdentity: "repo-identity",
      donor: { id: "approved", digest: "a".repeat(64) },
    }),
    attest: async () => {},
    prepareBranch: async () => {
      prepared++;
      return { slug: "candidate" };
    },
  };
  const first = await prepareOwnerNewTaskPlacement(input, ports);
  assert.equal(first.kind, "external");
  assert.deepEqual(first.branch, { slug: "candidate" });
  await assert.rejects(
    prepareOwnerNewTaskPlacement(input, {
      ...ports,
      prepareBranch: async () => {
        attached = false;
        return { slug: "no-dispatch" };
      },
    }),
    /no longer current/,
  );
  assert.equal(prepared, 1);
});
