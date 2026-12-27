import fs from "node:fs/promises";
import { createTempDir, removeTempDir } from "../../../test-utils/temp-dir.js";
import { join } from "node:path";
import { expect, test } from "vitest";
import {
  workspaceFileInvocation,
  compileWorkspaceFileAction,
  workspaceFileActionSchema,
} from "./workspace-file-actions.js";
import { runReviewedMacWorkspaceCommand } from "./workspace-command-review.js";

test("rejects paths outside the agreed project and unsupported operations", () => {
  for (const p of ["../notes", "/private/file", "a/../../file", "x\\y", "x\ny"])
    expect(() => compileWorkspaceFileAction({ action: "read", path: p })).toThrow("relative path");
  expect(workspaceFileActionSchema.safeParse({ action: "execute", path: "x" }).success).toBe(false);
});

test.skipIf(process.platform !== "darwin")(
  "runs six ordinary file operations through the scoped workspace runner",
  async () => {
    const root = await fs.realpath(await createTempDir("paseo-file-actions-"));
    try {
      let authorized = true;
      const run = (input: Parameters<typeof compileWorkspaceFileAction>[0]) =>
        runReviewedMacWorkspaceCommand({
          canManage: async () => false,
          cwd: root,
          workspaceRoot: root,
          ownerAuthorizedWorkspace: () => authorized,
          ...workspaceFileInvocation(input),
        });
      const large = "한글 🎨 '\n$(touch never-created)".repeat(5000);
      expect(
        workspaceFileInvocation({ action: "create", path: "long.txt", text: large }).command,
      ).not.toContain("never-created");
      expect((await run({ action: "create", path: "long.txt", text: large })).exitCode).toBe(0);
      expect(
        (await run({ action: "create", path: "long.txt", text: "duplicate" })).exitCode,
      ).not.toBe(0);
      expect(await fs.readFile(join(root, "long.txt"), "utf8")).toBe(large);
      expect(
        (await run({ action: "replace", path: "long.txt", text: large + "end" })).exitCode,
      ).toBe(0);
      expect(await fs.readFile(join(root, "long.txt"), "utf8")).toBe(large + "end");
      await expect(
        run({ action: "replace", path: "long.txt", text: "가".repeat(100000) }),
      ).rejects.toThrow();
      expect(await fs.readFile(join(root, "long.txt"), "utf8")).toBe(large + "end");
      const text = "literal 'quote'; $(touch never-created)\n";
      expect((await run({ action: "create", path: "a.txt", text })).exitCode).toBe(0);
      expect((await run({ action: "list", path: "." })).output).toContain("a.txt");
      expect((await run({ action: "read", path: "a.txt" })).output).toBe(text);
      expect((await run({ action: "copy", path: "a.txt", destination: "b.txt" })).exitCode).toBe(0);
      expect((await run({ action: "replace", path: "a.txt", text: "updated" })).exitCode).toBe(0);
      expect(await fs.readFile(join(root, "a.txt"), "utf8")).toBe("updated");
      expect(await fs.readFile(join(root, "b.txt"), "utf8")).toBe(text);
      expect((await run({ action: "delete", path: "b.txt" })).exitCode).toBe(0);
      await expect(fs.access(join(root, "b.txt"))).rejects.toMatchObject({ code: "ENOENT" });
      await expect(fs.access(join(root, "never-created"))).rejects.toMatchObject({
        code: "ENOENT",
      });
      for (const path of [".", "./", "/", "../x", "safe/..", ".git", "safe/.ssh", "a//b"])
        expect(() =>
          compileWorkspaceFileAction({ action: "deleteDirectory", path, recursive: true }),
        ).toThrow();
      await fs.mkdir(join(root, "parent/keep"), { recursive: true });
      await fs.symlink("parent", join(root, "alias"));
      expect(
        (await run({ action: "deleteDirectory", path: "alias/keep", recursive: true })).exitCode,
      ).not.toBe(0);
      expect((await run({ action: "deleteDirectory", path: "parent/keep" })).exitCode).toBe(0);
      const odd = "parent/it's $(touch never-created)";
      await fs.mkdir(join(root, odd));
      expect((await run({ action: "deleteDirectory", path: odd, recursive: true })).exitCode).toBe(
        0,
      );
      await expect(fs.access(join(root, "never-created"))).rejects.toMatchObject({
        code: "ENOENT",
      });
      authorized = false;
      await expect(run({ action: "delete", path: "a.txt" })).rejects.toThrow(
        "not currently authorized",
      );
      expect(await fs.readFile(join(root, "a.txt"), "utf8")).toBe("updated");
    } finally {
      await removeTempDir(root);
    }
  },
);
