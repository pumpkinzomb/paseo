import { test } from "node:test";
import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { mkdtemp, mkdir, readFile, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { prepareDevelopmentWorktree } from "./prepare-worktree-for-development.mjs";
import { selectPinnedPnpm } from "./task-pnpm.mjs";

async function fixture(t) {
  const temp = await realpath(await mkdtemp(path.join(tmpdir(), "paseo-task-pnpm-")));
  t.after(() => rm(temp, { recursive: true, force: true }));
  const repo = path.join(temp, "repo"),
    task = path.join(temp, "task");
  await mkdir(repo);
  const git = (...args) => execFileSync("git", args, { cwd: repo, stdio: "ignore" });
  git("init", "-b", "main");
  await writeFile(
    path.join(repo, "package.json"),
    JSON.stringify({
      name: "paseo-task-fixture",
      version: "1.0.0",
      private: true,
      packageManager: "pnpm@10.34.9",
      scripts: { prepare: "node -e 'throw Error(\"must not run root prepare hook\")'" },
    }),
  );
  await writeFile(path.join(repo, "pnpm-workspace.yaml"), 'packages: ["packages/*"]\n');
  await writeFile(
    path.join(repo, "pnpm-lock.yaml"),
    "lockfileVersion: '9.0'\n\nsettings:\n  autoInstallPeers: true\n  excludeLinksFromLockfile: false\n\nimporters:\n\n  .: {}\n",
  );
  git("add", ".");
  git(
    "-c",
    "user.name=Test",
    "-c",
    "user.email=test@example.test",
    "-c",
    "commit.gpgSign=false",
    "commit",
    "-m",
    "fixture",
  );
  git("worktree", "add", "-b", "task", task);
  return { repo, task, env: { PASEO_WORKTREE_PATH: task } };
}

test("only runs the pin, frozen install and named rebuild in a task checkout", async (t) => {
  const f = await fixture(t);
  const calls = [];
  const run = async (args) => calls.push(args);
  assert.equal((await prepareDevelopmentWorktree(f.task, f.env, { run })).mode, "project-pnpm");
  assert.deepEqual(calls[0], ["install", "--frozen-lockfile", "--ignore-scripts"]);
  assert.equal(calls[1][0], "rebuild");
  await assert.rejects(
    prepareDevelopmentWorktree(f.repo, { PASEO_WORKTREE_PATH: f.repo }, { run }),
    /separate Git worktree/,
  );
  await writeFile(path.join(f.task, ".managed-dependencies.json"), "{}");
  await assert.rejects(prepareDevelopmentWorktree(f.task, f.env, { run }), /receipt/);
  assert.equal(calls.length, 2);
});

test("uses the existing managed donor without running project-native install", async () => {
  const env = { PASEO_WORKTREE_DEPENDENCY_CONTEXT: "{}" };
  assert.equal(
    await prepareDevelopmentWorktree("/unused", env, {
      prepareManaged(actual) {
        assert.equal(actual, env);
        return "sealed-donor";
      },
      run() {
        assert.fail("must not install over managed dependencies");
      },
    }),
    "sealed-donor",
  );
});

test("wrong pnpm falls back only to a verified pinned Corepack version", () => {
  const calls = [];
  const choice = selectPinnedPnpm("10.34.9", (bin, args) => {
    calls.push([bin, ...args]);
    return bin === "pnpm" ? "9.10.0" : "10.34.9";
  });
  assert.notEqual(choice.command, "pnpm");
  assert.deepEqual(calls[1].slice(1), ["pnpm@10.34.9", "--version"]);
  assert.throws(() => selectPinnedPnpm("10.34.9", () => "9.10.0"), /requires pnpm/);
});

test(
  "runs real pinned pnpm in a disposable Git worktree without changing the lock or running prepare",
  {
    skip: spawnSync("pnpm", ["--version"], { encoding: "utf8" }).stdout?.trim() !== "10.34.9",
  },
  async (t) => {
    const f = await fixture(t);
    const lock = await readFile(path.join(f.task, "pnpm-lock.yaml"), "utf8");
    assert.equal(
      (await prepareDevelopmentWorktree(f.task, { ...process.env, ...f.env })).mode,
      "project-pnpm",
    );
    assert.equal(await readFile(path.join(f.task, "pnpm-lock.yaml"), "utf8"), lock);
  },
);
