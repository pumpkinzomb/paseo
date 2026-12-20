import { expect, test } from "vitest";
import { createPersistedProjectRecord, resolveProjectDisplayName } from "./workspace-registry.js";

test("the Neko fork uses its brand without renaming unrelated repositories or overriding user choices", () => {
  const now = "2026-12-01T00:00:00.000Z";
  const project = createPersistedProjectRecord({
    projectId: "prj_test",
    rootPath: "/repo/paseo",
    kind: "git",
    displayName: "paseo",
    projectKey: "remote:github.com/pumpkinzomb/paseo",
    createdAt: now,
    updatedAt: now,
  });
  expect(resolveProjectDisplayName(project)).toBe("Neko Agent");
  expect(resolveProjectDisplayName({ ...project, customName: "Sunny" })).toBe("Sunny");
  expect(resolveProjectDisplayName({ ...project, displayName: "Review" })).toBe("Review");
  expect(
    resolveProjectDisplayName({ ...project, projectKey: "remote:github.com/other/paseo" }),
  ).toBe("paseo");
  expect(resolveProjectDisplayName({ ...project, projectKey: null })).toBe("paseo");
  expect(project.displayName).toBe("paseo");
});
