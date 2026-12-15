import fs from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { expect, test } from "vitest";
import { compileWorkspaceFileAction, workspaceFileActionSchema } from "./workspace-file-actions.js";
import { runReviewedMacWorkspaceCommand } from "./workspace-command-review.js";

test("rejects paths outside the agreed project and unsupported operations", () => {
  for (const p of ["../notes", "/private/file", "a/../../file", "x\\y", "x\ny"])
    expect(() => compileWorkspaceFileAction({ action: "read", path: p })).toThrow("relative path");
  expect(workspaceFileActionSchema.safeParse({ action: "execute", path: "x" }).success).toBe(false);
});

test.skipIf(process.platform !== "darwin")("runs six ordinary file operations through the scoped workspace runner", async () => {
  const root = await fs.realpath(await fs.mkdtemp(path.join(tmpdir(), "paseo-file-actions-")));
  try {
    let authorized = true;
    const run = (input: Parameters<typeof compileWorkspaceFileAction>[0]) =>
      runReviewedMacWorkspaceCommand({
        cwd: root, workspaceRoot: root, ownerAuthorizedWorkspace: () => authorized,
        command: compileWorkspaceFileAction(input),
      });
    const text = "literal 'quote'; $(touch never-created)\n";
    expect((await run({ action: "create", path: "a.txt", text })).exitCode).toBe(0);
    expect((await run({ action: "list", path: "." })).output).toContain("a.txt");
    expect((await run({ action: "read", path: "a.txt" })).output).toBe(text);
    expect((await run({ action: "copy", path: "a.txt", destination: "b.txt" })).exitCode).toBe(0);
    expect((await run({ action: "replace", path: "a.txt", text: "updated" })).exitCode).toBe(0);
    expect(await fs.readFile(path.join(root, "a.txt"), "utf8")).toBe("updated");
    expect(await fs.readFile(path.join(root, "b.txt"), "utf8")).toBe(text);
    expect((await run({ action: "delete", path: "b.txt" })).exitCode).toBe(0);
    await expect(fs.access(path.join(root, "b.txt"))).rejects.toMatchObject({code:"ENOENT"});
    await expect(fs.access(path.join(root, "never-created"))).rejects.toMatchObject({code:"ENOENT"});
    for (const path of [".", "./", "/", "../x", "safe/..", ".git", "safe/.ssh", "a//b"])
      expect(() => compileWorkspaceFileAction({ action: "deleteDirectory", path, recursive: true })).toThrow();
    await fs.mkdir(path.join(root, "parent/keep"), { recursive: true });
    await fs.symlink("parent", path.join(root, "alias"));
    expect((await run({ action: "deleteDirectory", path: "alias/keep", recursive: true })).exitCode).not.toBe(0);
    expect((await run({ action: "deleteDirectory", path: "parent/keep" })).exitCode).toBe(0);
    const odd = "parent/it's $(touch never-created)";
    await fs.mkdir(path.join(root, odd));
    expect((await run({ action: "deleteDirectory", path: odd, recursive: true })).exitCode).toBe(0);
    await expect(fs.access(path.join(root, "never-created"))).rejects.toMatchObject({code:"ENOENT"});
    authorized = false;
    await expect(run({ action: "delete", path: "a.txt" })).rejects.toThrow("not currently authorized");
    expect(await fs.readFile(path.join(root, "a.txt"), "utf8")).toBe("updated");
  } finally {
    await fs.rm(root, { recursive: true, force: true });
  }
});
