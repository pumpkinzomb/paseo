import { execFileSync } from "node:child_process";
import { mkdir, mkdtemp, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, test } from "vitest";
import { inspectLocalProject } from "./inspect-local-project.js";

test("exact local project explorer reads names only, detects Git, and never traverses outside", async () => {
  const root = await mkdtemp(join(tmpdir(), "local-project-"));
  const workspacesRoot = join(root, "workspaces");
  const project = join(workspacesRoot, "gauntlet");
  const outside = join(root, "outside");
  try {
    await mkdir(join(project, "src"), { recursive: true });
    await mkdir(join(project, "node_modules"), { recursive: true });
    await mkdir(outside);
    await writeFile(join(project, "src", "index.ts"), "do not return contents");
    await writeFile(join(project, ".env"), "not for the model");
    await writeFile(join(project, "node_modules", "ignored"), "skip");
    await symlink(outside, join(project, "escape"));
    await symlink(outside, join(workspacesRoot, "escape"));
    await expect(inspectLocalProject({ workspacesRoot, project: "../outside" })).rejects.toThrow();
    await expect(inspectLocalProject({ workspacesRoot, project: "escape" })).rejects.toThrow();
    const first = await inspectLocalProject({ workspacesRoot, project: "gauntlet" });
    expect(first.paths).toEqual(["src/", "src/index.ts"]);
    expect(first.git.kind).toBe("not_git");
    expect(JSON.stringify(first)).not.toContain("contents");
    execFileSync("git", ["-C", project, "init", "-b", "test-branch"], { stdio: "ignore" });
    const second = await inspectLocalProject({ workspacesRoot, project: "gauntlet" });
    expect(second.git).toMatchObject({
      kind: "git",
      branch: expect.stringContaining("test-branch"),
    });
    expect(
      (await inspectLocalProject({ workspacesRoot, project: "gauntlet", maxEntries: 1 })).truncated,
    ).toBe(true);
  } finally {
    await rm(root, { force: true, recursive: true });
  }
});
