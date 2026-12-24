import { execFileSync, spawnSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import { mkdir, realpath, writeFile, symlink } from "node:fs/promises";
import { join } from "node:path";
import { expect, it } from "vitest";
import { createTempDir } from "../../test-utils/temp-dir.js";
import type { PersistedWorkspaceRecord } from "../workspace-registry.js";
import { runReviewedMacWorkspaceCommand } from "./providers/workspace-command-review.js";
import { projectGitRoots } from "./project-git-roots.js";

async function fixture() {
  const root = await realpath(await createTempDir("worker git "));
  const branch = "task-" + randomUUID();
  const repo = join(root, "project repo"),
    cwd = join(root, branch);
  await mkdir(repo);
  const git = (...args: string[]) =>
    execFileSync("git", args, { cwd: repo, encoding: "utf8", stdio: "pipe" }).trim();
  git("init", "-b", "main");
  git("config", "user.name", "Test");
  git("config", "user.email", "test@example.invalid");
  git("config", "commit.gpgsign", "false");
  git("commit", "--allow-empty", "-m", "base");
  git("worktree", "add", "-b", branch, cwd);
  await writeFile(join(repo, "tracked"), "test");
  git("add", "tracked");
  git("commit", "-m", "next");
  const record = {
    workspaceId: "w",
    parentWorkspaceId: "parent",
    kind: "worktree",
    workspacePurpose: "task",
    archivedAt: null,
    isPaseoOwnedWorktree: true,
    projectId: "p",
    mainRepoRoot: repo,
    worktreeRoot: cwd,
    cwd,
    branch,
  } as PersistedWorkspaceRecord;
  const roots = (grant = true, managed = false) =>
    projectGitRoots({ get: async () => record }, "w", cwd, { p: grant }, async () => true, managed);
  return { cwd, repo, root, git, record, roots, branch };
}
it("grants only registered linked Git paths and revalidates the active branch and grant", async () => {
  const { roots, repo, git, cwd, record, branch } = await fixture();
  const common = join(repo, ".git"),
    ref = join(common, "refs/heads", branch);
  expect(await roots()).toEqual([
    join(common, "worktrees", branch),
    join(common, "objects"),
    ref,
    ref + ".lock",
    join(common, "logs/refs/heads", branch),
    join(common, "packed-refs.lock"),
  ]);
  expect(await roots(false)).toEqual([]);
  expect(await roots(false, true)).toEqual(await roots());
  record.archivedAt = new Date().toISOString();
  expect(await roots(false, true)).toEqual([]);
  expect(await roots()).toEqual([]);
  record.archivedAt = null;
  git("-C", cwd, "switch", "--detach");
  expect(await roots()).toEqual([]);
  git("-C", cwd, "switch", branch);
  await symlink(join(common, "config"), ref + ".lock");
  expect(await roots()).toEqual([]);
});
it.runIf(process.platform === "darwin" && process.env.NEKO_TEST_CODEX_SANDBOX === "1")(
  "runs merge, add and commit in native Codex while main and config stay protected",
  async () => {
    const { root, git, repo, cwd, roots, branch } = await fixture();
    const home = join(root, "codex-home");
    await mkdir(home);
    const sandbox = (paths: string[], ...args: string[]) =>
      spawnSync(
        "codex",
        [
          "sandbox",
          "-c",
          'sandbox_mode="workspace-write"',
          "-c",
          "sandbox_workspace_write.exclude_slash_tmp=true",
          "-c",
          "sandbox_workspace_write.exclude_tmpdir_env_var=true",
          "-c",
          "sandbox_workspace_write.writable_roots=" + JSON.stringify(paths),
          "--",
          "git",
          ...args,
        ],
        { cwd, env: { ...process.env, CODEX_HOME: home }, encoding: "utf8" },
      );
    const main = git("rev-parse", "main");
    await writeFile(join(cwd, "example"), "content");
    expect(sandbox([], "merge", "--ff-only", main).stderr).toContain("ORIG_HEAD.lock");
    expect(sandbox([], "add", "example").stderr).toContain("index.lock");
    const paths = await roots();
    for (const args of [
      ["merge", "--ff-only", main],
      ["add", "example"],
      ["commit", "-m", "test"],
    ]) {
      const result = sandbox(paths, ...args);
      expect(result.status, result.stderr).toBe(0);
      expect(result.stderr).not.toMatch(/lock.*Operation not permitted/);
    }
    expect(git("rev-parse", branch + "^")).toBe(main);
    expect(git("-C", cwd, "status", "--porcelain")).toBe("");
    expect(sandbox(paths, "update-ref", "refs/heads/main", "HEAD").status).not.toBe(0);
    expect(sandbox(paths, "config", "--local", "test.probe", "true").status).not.toBe(0);
    expect(git("rev-parse", "main")).toBe(main);
    expect(repo).not.toBe(cwd);
  },
);

it.runIf(process.platform === "darwin")(
  "reviewed commands can merge and commit only to the registered task checkout",
  async () => {
    const { cwd, record, git, repo, branch } = await fixture();
    const run = (command: string, managed = true) =>
      runReviewedMacWorkspaceCommand({
        workspaceRoot: cwd,
        cwd,
        command,
        registered: {
          workspaceId: "w",
          projectId: "p",
          workspaceRegistry: { get: async () => record },
        },
        canManage: async () => managed,
        ownerAuthorizedWorkspace: () => true,
      });
    const main = git("rev-parse", "main");
    expect((await run("git status", false)).exitCode).not.toBe(0);
    const result = await run(
      "git merge --ff-only " +
        main +
        " && echo ok > example && git add example && git commit -m test",
    );
    expect(result.exitCode, result.output).toBe(0);
    expect(result.output).not.toContain("xcrun_db");
    expect(git("rev-parse", branch + "^")).toBe(main);
    expect((await run("git update-ref refs/heads/main HEAD")).exitCode).not.toBe(0);
    expect((await run("git config --local user.name changed")).exitCode).not.toBe(0);
    expect(git("rev-parse", "main")).toBe(main);
    expect(git("config", "--get", "user.name")).toBe("Test");
    expect((await run("cat '" + repo + "/tracked'")).exitCode).not.toBe(0);
  },
  30000,
);
