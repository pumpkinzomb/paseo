import { describe, expect, test } from "vitest";
import { isMissingWorkspaceFolder } from "./missing-workspace-folder";

describe("missing workspace folder action", () => {
  test.each([
    "ENOENT: no such file or directory, realpath '/data/project'",
    "ENOTDIR: not a directory, realpath '/data/project'",
  ])("matches the daemon's exact root error: %s", (error) => {
    expect(isMissingWorkspaceFolder(error, "/data/project")).toBe(true);
  });
  test.each([
    "ENOENT: no such file or directory, realpath '/data/project/file'",
    "ENOENT: no such file or directory, open '/data/project'",
    "EACCES: permission denied, realpath '/data/project'",
    "Host disconnected",
    null,
  ])("does not offer reassignment for %s", (error) => {
    expect(isMissingWorkspaceFolder(error, "/data/project")).toBe(false);
  });
});
