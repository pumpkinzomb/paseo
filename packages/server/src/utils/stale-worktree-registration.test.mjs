import { execFile } from "node:child_process";
import { lstat, mkdtemp, realpath, rename, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import assert from "node:assert/strict";
import test from "node:test";
import { promisify } from "node:util";
import {
  assertUnheldGitWorktreeRemoval,
  releaseMissingWorktreeRegistration,
  removeUnheldGitWorktree,
} from "./stale-worktree-registration.ts";

const exec = promisify(execFile);
async function fixture(t) {
  const home = await realpath(await mkdtemp(path.join(tmpdir(), "paseo-stale-worktree-")));
  t.after(() => rm(home, { recursive: true, force: true }));
  const cwd = path.join(home, "repo");
  const inside = path.join(home, "internal task");
  const sibling = path.join(home, "external sibling");
  await exec("git", ["init", "-q", cwd]);
  const git = async (args, options = { cwd, timeout: 5000 }) => exec("git", args, options);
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
  await git(["worktree", "add", "-qb", "internal", inside]);
  await git(["worktree", "add", "-qb", "external", sibling]);
  const list = async () => (await git(["worktree", "list", "--porcelain", "-z"])).stdout;
  return { git, cwd, inside, sibling, list };
}

test("restore releases exactly its stale registration and preserves unplugged sibling", async (t) => {
  const f = await fixture(t);
  await rename(f.inside, f.inside + ".fixture");
  await rename(f.sibling, f.sibling + ".fixture");
  assert.ok((await f.list()).includes("prunable "));
  assert.equal(
    await releaseMissingWorktreeRegistration(
      {
        cwd: f.cwd,
        worktreePath: f.inside,
        branchName: "internal",
      },
      f.git,
    ),
    true,
  );
  const remaining = await f.list();
  assert.equal(remaining.includes("worktree " + f.inside + "\0"), false);
  assert.ok(remaining.includes("worktree " + f.sibling + "\0"));
  await f.git(["worktree", "add", f.inside, "internal"]);
  assert.ok((await f.list()).includes("worktree " + f.sibling + "\0"));
});

test("existing checkout, incorrect branch, and locked missing registration are retained", async (t) => {
  const f = await fixture(t);
  const input = { cwd: f.cwd, worktreePath: f.inside, branchName: "internal" };
  assert.equal(await releaseMissingWorktreeRegistration(input, f.git), false);
  await rename(f.inside, f.inside + ".fixture");
  assert.equal(
    await releaseMissingWorktreeRegistration({ ...input, branchName: "external" }, f.git),
    false,
  );
  await f.git(["worktree", "lock", "--reason", "portable", f.inside]);
  assert.equal(await releaseMissingWorktreeRegistration(input, f.git), false);
  assert.ok((await f.list()).includes("worktree " + f.inside + "\0"));
});

test("an external root or a target with missing parent never dispatches a Git mutation", async (t) => {
  const f = await fixture(t);
  const git = async () => assert.fail("must not dispatch Git");
  for (const worktreePath of [
    "/Volumes/fictitious/Paseo/task",
    f.inside + "/absent/child",
    "relative/path",
  ])
    assert.equal(
      await releaseMissingWorktreeRegistration(
        { cwd: f.cwd, worktreePath, branchName: "internal" },
        git,
      ),
      false,
    );
});

test("generic deletion refuses an exact Git lock before running remove", async (t) => {
  const f = await fixture(t);
  await f.git(["worktree", "lock", "--reason", "portable", f.inside]);
  const issued = [];
  const observed = async (args, opts) => {
    issued.push(args);
    return f.git(args, opts);
  };
  await assert.rejects(
    assertUnheldGitWorktreeRemoval(f.cwd, f.inside, observed),
    /verified lock-release/,
  );
  await assert.rejects(removeUnheldGitWorktree(f.cwd, f.inside, observed), /verified lock-release/);
  assert.ok(issued.every((args) => args.includes("list")));
  assert.ok((await lstat(f.inside)).isDirectory());
});

test("remove rejection or nominal success does not grant recursive removal while Git retains target", async (t) => {
  const f = await fixture(t);
  for (const mode of ["reject", "false-success"]) {
    const observed = async (args, opts) => {
      if (args.includes("remove")) {
        if (mode === "reject") throw Error("Git remove rejected");
        return { stdout: "" };
      }
      return f.git(args, opts);
    };
    await assert.rejects(removeUnheldGitWorktree(f.cwd, f.inside, observed), /directory was kept/);
    assert.ok((await lstat(f.inside)).isDirectory());
  }
});

test("ordinary exact removal still works and keeps disconnected sibling registered", async (t) => {
  const f = await fixture(t);
  await rename(f.sibling, f.sibling + ".detach");
  await removeUnheldGitWorktree(f.cwd, f.inside, f.git);
  await assert.rejects(lstat(f.inside), { code: "ENOENT" });
  assert.ok((await f.list()).includes("worktree " + f.sibling + "\0"));
});
