import type { AgentPermissionRequest } from "../agent-sdk-types.js";
import { recordProjectCommand, reviewedProjectGit } from "./project-git-review.js";
import { execFileSync } from "node:child_process";
import { expect, test } from "vitest";
import { mkdir, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { createTempDir } from "../../../test-utils/temp-dir.js";
import {
  delegationRef,
  isolateDevelopmentTask,
  developmentTaskPrompt,
  developmentTaskResultGuidance,
  type TaskWorkspace,
} from "./development-task.js";
async function source(git = true): Promise<TaskWorkspace> {
  const cwd = await createTempDir("paseo-task-isolation-");
  if (git) await mkdir(join(cwd, ".git"));
  return { cwd, workspaceId: "parent" };
}
test("delegation keeps the actual parent task branch or detached commit and reports it to both sides", async () => {
  const { cwd } = await source(false);
  const git = (...args: string[]) =>
    execFileSync("git", ["-C", cwd, ...args], { encoding: "utf8", stdio: "pipe" }).trim();
  git("init", "-b", "main");
  git("checkout", "-b", "feature/parent");
  git(
    "-c",
    "user.name=Test",
    "-c",
    "user.email=test@example.invalid",
    "-c",
    "commit.gpgsign=false",
    "commit",
    "--allow-empty",
    "-m",
    "parent",
  );
  const ref = await delegationRef(cwd);
  expect(ref).toBe("refs/heads/feature/parent");
  const commit = git("rev-parse", "HEAD");
  expect(await delegationRef(cwd, commit.slice(0, 8))).toBe(commit);
  await expect(delegationRef(cwd, "main")).rejects.toThrow();
  git("branch", "main");
  expect(await delegationRef(cwd, "main")).toBe("refs/heads/main");
  await expect(delegationRef(cwd, "upstream/main")).rejects.toThrow();
  await expect(delegationRef(cwd, "00000000")).rejects.toThrow();
  const workspace = {
    cwd,
    workspaceId: "worker",
    branchName: "child",
    origin: { workspaceId: "source", ref, commit },
  };
  for (const text of [
    developmentTaskPrompt(workspace, "continue"),
    developmentTaskResultGuidance(workspace),
  ]) {
    expect(text).toContain(ref);
    expect(text).toContain(commit);
  }
  git("checkout", "--detach", commit);
  expect(await delegationRef(cwd)).toBe(commit);
});
test("parallel Git children receive unique branches without modifying their source", async () => {
  const parent = await source();
  await writeFile(join(parent.cwd, "unfinished.txt"), "parent work");
  const create = async (_source: TaskWorkspace, slug: string) => ({
    cwd: join(parent.cwd, slug),
    workspaceId: slug,
    branchName: slug,
  });
  const children = await Promise.all(
    [1, 2].map(() => isolateDevelopmentTask({ source: parent, isSubagent: true }, create)),
  );
  expect(children[0]?.cwd).not.toBe(children[1]?.cwd);
  expect(children[0]?.workspaceId).not.toBe(parent.workspaceId);
  expect(children[0]?.branchName).toMatch(/^task-/);
});
test("read-only and top-level conversations do not provision worktrees", async () => {
  const parent = await source();
  const unexpected = async (): Promise<TaskWorkspace> => {
    throw new Error("must not provision");
  };
  expect(
    await isolateDevelopmentTask(
      { source: parent, isSubagent: true, taskKind: "read-only" },
      unexpected,
    ),
  ).toBe(null);
  expect(await isolateDevelopmentTask({ source: parent, isSubagent: false }, unexpected)).toBe(
    null,
  );
});
test("non-Git conversation stays shared but explicit development requires a project", async () => {
  const parent = await source(false);
  const unexpected = async (): Promise<TaskWorkspace> => {
    throw new Error("must not provision");
  };
  expect(await isolateDevelopmentTask({ source: parent, isSubagent: true }, unexpected)).toBe(null);
  await expect(
    isolateDevelopmentTask(
      { source: parent, isSubagent: true, taskKind: "development" },
      unexpected,
    ),
  ).rejects.toThrow("Git checkout");
});
test("Git worktree .git files and nested project directories are recognized", async () => {
  const parent = await source(false);
  await writeFile(join(parent.cwd, ".git"), "gitdir: elsewhere");
  const cwd = join(parent.cwd, "packages", "app");
  await mkdir(cwd, { recursive: true });
  let observed = "";
  const child = await isolateDevelopmentTask(
    { source: { ...parent, cwd }, isSubagent: true },
    async (selected) => {
      observed = selected.cwd;
      return { cwd: "/new/packages/app", workspaceId: "child" };
    },
  );
  expect(observed).toBe(cwd);
  expect(child?.cwd).toBe("/new/packages/app");
});
test("provisioning failure never falls back to shared editing", async () => {
  const parent = await source();
  await expect(
    isolateDevelopmentTask({ source: parent, isSubagent: true }, async () => {
      throw new Error("setup failed");
    }),
  ).rejects.toThrow("setup failed");
});
test("cwd-locked callers cannot escape their scope through automatic worktrees", async () => {
  const parent = await source();
  await expect(
    isolateDevelopmentTask(
      { source: parent, isSubagent: true, lockedCwd: parent.cwd },
      async () => parent,
    ),
  ).rejects.toThrow("cwd-locked");
});
test("child guidance requires review before integration and preserves original task", () => {
  const prompt = developmentTaskPrompt(
    { cwd: "/task", workspaceId: "child", branchName: "task-1" },
    "Fix the voice UI",
  );
  expect(prompt).toMatch(/^Neko Agent created a separate workspace/);
  expect(prompt).not.toMatch(/\bPaseo\b/);
  expect(prompt).toContain("Parent uncommitted edits are not copied");
  expect(prompt).toContain("ensure_task_dependencies");
  expect(prompt).toContain("node scripts/verify-task-dependencies.mjs");
  expect(prompt).toContain("Continue source-only work if preparation is blocked");
  expect(prompt).toContain("report the first failed stage and its exact error");
  expect(prompt).toContain("Check the actual task and configured project IDs");
  expect(prompt).toContain("Label unverified causes as hypotheses");
  expect(prompt).toContain("Do not merge, deploy, restart");
  expect(prompt).toContain("full tested candidate commit SHA, changed files and overlap risks");
  expect(prompt).toContain("Only the owning lead integrates into the shared target");
  expect(prompt).toContain("Finishing a turn is not proof of integration");
  expect(prompt).toContain("list_workspace_scripts in your assigned workspace");
  expect(prompt).toContain("start_workspace_script");
  expect(prompt).toContain("only managed workspace services are eligible");
  expect(prompt.endsWith("Fix the voice UI")).toBe(true);
});

test("dependency guidance takes the project-native route only when the task needs it", () => {
  const prompt = developmentTaskPrompt(
    { cwd: "/task", workspaceId: "child", branchName: "task-1" },
    "Inspect a source file without running a build",
  );
  expect(prompt).toContain("Skip setup for work that does not need a dependency-backed command");
  expect(prompt).toContain("lockfile-preserving install once");
  expect(prompt).toContain("let Cargo handle its dependencies");
  expect(prompt).toContain("do not fetch or build ahead of time");
  expect(prompt).toContain("pinned pnpm fallback or another supported offline recipe");
  expect(prompt).toContain(
    "does not require a managed receipt, use the documented project-native path",
  );
  expect(prompt).toContain("Do not run a second installer over an in-flight managed setup");
  expect(prompt).toContain("Never copy node_modules or use another checkout's dependencies");
  expect(prompt).not.toContain("Before dependency-backed work, call");
});

test("lead handoff requires an explicit declaration and verified retirement before reporting completion", () => {
  const guidance = developmentTaskResultGuidance({
    cwd: "/task",
    workspaceId: "child",
    branchName: "task-1",
  });
  expect(guidance).toContain(
    "complete_task (workspaceId, headSha, sourceWorkspaceId, declareComplete:true)",
  );
  expect(guidance).toContain("one candidate at a time per target branch");
  expect(guidance).toContain(
    "test its merge in an isolated checkout based on the latest target tip",
  );
  expect(guidance).toContain("retest if either SHA changes");
  expect(guidance).toContain("Never automatically declare completion from idle or a finished turn");
  expect(guidance).toContain(
    "finalization pending until finalization.status() reports phase retired",
  );
});

test("only verified live task fast forwards and staged commits reach project review", async () => {
  const { cwd } = await source(false);
  const git = (...args: string[]) =>
    execFileSync(
      "git",
      [
        "-C",
        cwd,
        "-c",
        "user.name=Test",
        "-c",
        "user.email=test@example.invalid",
        "-c",
        "commit.gpgsign=false",
        ...args,
      ],
      { encoding: "utf8", stdio: "pipe" },
    ).trim();
  git("init", "-b", "main");
  git("commit", "--allow-empty", "-m", "base");
  git("branch", "task-test");
  await writeFile(join(cwd, "a.txt"), "new");
  git("add", "a.txt");
  git("commit", "-m", "next");
  const tip = git("rev-parse", "HEAD");
  git("checkout", "task-test");
  const agent = {
    cwd,
    provider: "codex",
    workspaceId: "w",
    currentModeId: "project-write",
  } as const;
  const w = {
    cwd,
    workspaceId: "w",
    branch: "task-test",
    worktreeRoot: cwd,
    isPaseoOwnedWorktree: true,
    kind: "worktree",
    workspacePurpose: "task",
    archivedAt: null,
  };
  const registry = { get: async () => w } as unknown as Parameters<typeof reviewedProjectGit>[2];
  const review = async (command: string) => {
    const req: AgentPermissionRequest = {
      id: "a",
      name: "CodexBash",
      provider: "codex",
      kind: "tool",
      input: { cwd, command },
    };
    recordProjectCommand(req, cwd, command);
    expect(await reviewedProjectGit({ ...req }, agent, registry)).toBeUndefined();
    return reviewedProjectGit(req, agent, registry);
  };
  const ff = "git merge --ff-only " + tip;
  expect(await review(ff)).toBeDefined();
  w.branch = "main";
  expect(await review(ff)).toBeUndefined();
  w.branch = "task-test";
  for (const cmd of [
    ff + "; echo hi",
    "git reset --hard",
    "git push",
    'git commit -m "$(whoami)"',
    "ps -axo command",
  ])
    expect(await review(cmd)).toBeUndefined();
  await writeFile(join(cwd, "b.txt"), "safe");
  git("add", "b.txt");
  expect(await review("git commit -m 'update'")).toBeDefined();
  await writeFile(join(cwd, ".env"), "fixture");
  git("add", ".env");
  expect(await review("git commit -m 'update'")).toBeUndefined();
});
