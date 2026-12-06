import { execFileSync } from "node:child_process";
import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { checkpointLocalReleaseVersion, readCommittedLocalRelease } from "./managed-local-release-source.mjs";

test("candidate preparation pins the new tree without requiring a historical Git object", () => {
  const predecessor = "a".repeat(40), revision = "b".repeat(40), tree = "c".repeat(40);
  const git = (_root, ...args) => {
    const key = args.join(" ");
    const outputs = {
      "rev-parse --show-toplevel": "/isolated",
      "status --porcelain": "",
      "show HEAD:packages/desktop/package.json": '{"version":"0.16.57"}',
      "rev-parse HEAD": revision,
      "rev-parse HEAD^{tree}": tree,
    };
    assert.ok(Object.hasOwn(outputs, key), key);
    return outputs[key];
  };
  assert.deepEqual(
    readCommittedLocalRelease("/isolated", "20261128.1.0", predecessor, git),
    { nextRevision: revision, sourceTree: tree, nextVersion: "0.16.57", buildVersion: "20261128.1.0", predecessorRevision: predecessor },
  );
});

async function fixture(t) {
  const root = await fs.mkdtemp(
    path.join(await fs.realpath(os.tmpdir()), "paseo-managed-version-"),
  );
  t.after(() => fs.rm(root, { recursive: true, force: true }));
  const git = (cwd, ...args) =>
    execFileSync("/usr/bin/git", ["-C", cwd, ...args], { encoding: "utf8" });
  const g = (...args) => git(root, ...args).trim();
  g("init", "-q");
  g("config", "user.name", "Fixture");
  g("config", "user.email", "fixture@example.invalid");
  g("config", "core.hooksPath", ".git/hooks");
  await fs.writeFile(path.join(root, "package.json"), '{"version":"0.16.10"}\n');
  await fs.writeFile(path.join(root, "user-edit.txt"), "keep me\n");
  g("add", ".");
  g("commit", "-qm", "fixture");
  await fs.writeFile(
    path.join(root, ".git/hooks/pre-commit"),
    "#!/bin/sh\nprintf 'ordinary hook' > .git/hook-result\n",
    { mode: 0o700 },
  );
  const sync = async ({ repoRoot, expectedVersion }) => {
    assert.equal(repoRoot, root);
    const tracked = path.join(repoRoot, "package.json");
    await fs.writeFile(tracked, JSON.stringify({ version: expectedVersion }) + "\n");
    return { changedPaths: ["package.json"] };
  };
  const deps = { git, lab: async () => ({ root, state: path.join(root, ".lab") }), sync };
  return { root, g, deps, input: { root, releaseVersion: "0.16.11" } };
}

test("a clean isolated correction creates one metadata-only commit using normal hooks", async (t) => {
  const f = await fixture(t);
  const old = f.g("rev-parse", "HEAD");
  const result = await checkpointLocalReleaseVersion(f.input, f.deps);
  assert.deepEqual(result.synced, ["package.json"]);
  assert.equal(result.revision, f.g("rev-parse", "HEAD"));
  assert.equal(f.g("rev-parse", "HEAD^"), old);
  assert.equal(f.g("show", "--stat", "--format=", "HEAD").includes("package.json"), true);
  assert.equal(await fs.readFile(path.join(f.root, ".git/hook-result"), "utf8"), "ordinary hook");
  assert.equal(await fs.readFile(path.join(f.root, "user-edit.txt"), "utf8"), "keep me\n");
  assert.equal(f.g("status", "--porcelain"), "");
});

test("a dirty checkout or unexpected non-version output stops before making a commit", async (t) => {
  const f = await fixture(t);
  const old = f.g("rev-parse", "HEAD");
  const userFile = path.join(f.root, "user-edit.txt");
  await fs.writeFile(userFile, "user's ongoing edit\n");
  await assert.rejects(
    checkpointLocalReleaseVersion(f.input, {
      ...f.deps,
      sync: async () => assert.fail("must not sync dirty"),
    }),
    /clean isolated/,
  );
  assert.equal(await fs.readFile(userFile, "utf8"), "user's ongoing edit\n");
  await fs.writeFile(userFile, "keep me\n");
  await assert.rejects(
    checkpointLocalReleaseVersion(f.input, {
      ...f.deps,
      sync: async (args) => {
        const changed = await f.deps.sync(args);
        await fs.writeFile(userFile, "unrelated concurrent change\n");
        return changed;
      },
    }),
    /unexpected worktree/,
  );
  assert.equal(f.g("rev-parse", "HEAD"), old);
  assert.equal(await fs.readFile(userFile, "utf8"), "unrelated concurrent change\n");
});
