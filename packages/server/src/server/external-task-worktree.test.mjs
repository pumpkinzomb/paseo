import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { lstat, mkdir, mkdtemp, realpath, rename, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import test from "node:test";
import { promisify } from "node:util";
import { enrollExternalTaskWorktree } from "./external-task-worktree.ts";

const exec = promisify(execFile);
async function fixture(t) {
  const home = await realpath(await mkdtemp(path.join(tmpdir(), "paseo-external-git-")));
  t.after(() => rm(home, { recursive: true, force: true }));
  const repository = path.join(home, "main source");
  const projectParent = path.join(home, "mock selected volume", "tasks", "owned-project");
  await mkdir(projectParent, { recursive: true });
  await exec("git", ["init", "-q", repository]);
  const commands = [];
  const git = async (args, options = { cwd: repository, timeout: 5000 }) => {
    commands.push({ args, cwd: options.cwd });
    return exec("git", args, options);
  };
  await git([
    "-c",
    "user.name=Fixture",
    "-c",
    "user.email=fixture@example.invalid",
    "commit",
    "-qm",
    "seed",
    "--allow-empty",
  ]);
  const baseCommit = (await git(["rev-parse", "HEAD"])).stdout.trim();
  const state = { selected: true, checks: 0 };
  const placement = {
    kind: "external",
    profile: {
      mount: path.join(home, "mock selected volume"),
      volumeUuid: "e0dda851-417f-4fbb-bb76-943d1972c39f",
      worktreesRoot: path.dirname(projectParent),
      releases: path.join(home, "mock selected volume", "donors"),
    },
    async assertCurrent(parent, target) {
      state.checks++;
      assert.equal(parent, projectParent);
      if (!state.selected) throw Error("Selected external volume identity changed");
      if (target) assert.ok((await lstat(target)).isDirectory());
    },
  };
  const input = {
    placement,
    repository,
    projectParent,
    commonGitDir: path.join(repository, ".git"),
    baseCommit,
    slug: "task-child",
    branch: "paseo/task-child",
  };
  const target = path.join(projectParent, input.slug);
  const list = async () => (await git(["worktree", "list", "--porcelain", "-z"])).stdout;
  return { git, commands, input, state, target, list };
}

test("native Git creates a registered persistent lock inside the selected cwd only", async (t) => {
  const f = await fixture(t);
  const binding = await enrollExternalTaskWorktree(f.input, f.git);
  assert.deepEqual(binding, {
    storage: f.input.placement.profile,
    projectParent: f.input.projectParent,
    worktreeRoot: f.target,
  });
  const add = f.commands.find((x) => x.args.includes("add"));
  assert.equal(add.cwd, f.input.projectParent);
  assert.ok(add.args.includes("--lock"));
  assert.equal(add.args.at(-2), f.input.slug);
  assert.ok((await f.list()).includes("locked Paseo managed external storage"));
  // Model a disk disconnect without touching a native mounted volume.
  await rename(f.input.projectParent, f.input.projectParent + ".detached");
  await f.git(["worktree", "prune", "--expire", "now"]);
  assert.ok((await f.list()).includes("worktree " + f.target + "\0"));
});

test("loss before dispatch refuses Git add and does not select another location", async (t) => {
  const f = await fixture(t);
  const original = f.input.placement.assertCurrent;
  f.input.placement.assertCurrent = async (...args) => {
    if (f.state.checks === 1) f.state.selected = false;
    return original(...args);
  };
  await assert.rejects(enrollExternalTaskWorktree(f.input, f.git), /volume identity changed/);
  assert.ok(f.commands.every((x) => !x.args.includes("add")));
  await assert.rejects(lstat(f.target), { code: "ENOENT" });
});

test("loss immediately after dispatch preserves lock and never returns admission", async (t) => {
  const f = await fixture(t);
  const lossAfterAdd = async (...args) => {
    const result = await f.git(...args);
    if (args[0].includes("add")) {
      f.state.selected = false;
      await rename(f.input.projectParent, f.input.projectParent + ".detached");
    }
    return result;
  };
  await assert.rejects(
    enrollExternalTaskWorktree(f.input, lossAfterAdd),
    /exact locked registration before retrying/,
  );
  assert.equal(f.commands.filter((x) => x.args.includes("add")).length, 1);
  assert.ok(f.commands.every((x) => !x.args.includes("remove") && !x.args.includes("unlock")));
  assert.ok((await f.list()).includes("locked Paseo managed external storage"));
});

test("incorrect common Git dir or existing target never dispatches", async (t) => {
  const f = await fixture(t);
  await assert.rejects(
    enrollExternalTaskWorktree({ ...f.input, commonGitDir: f.input.projectParent }, f.git),
    /physical primary Git/,
  );
  await mkdir(f.target);
  await assert.rejects(enrollExternalTaskWorktree(f.input, f.git), /already exists/);
  assert.ok(f.commands.every((x) => !x.args.includes("add")));
});
