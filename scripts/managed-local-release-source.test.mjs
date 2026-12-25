import { withBuildScratch } from "./build-scratch.mjs";
import { execFileSync, spawnSync } from "node:child_process";
import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import {
  checkpointLocalReleaseVersion,
  readCommittedLocalRelease,
} from "./managed-local-release-source.mjs";

test("candidate preparation pins the new tree without requiring a historical Git object", () => {
  const predecessor = "a".repeat(40),
    revision = "b".repeat(40),
    tree = "c".repeat(40);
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
  assert.deepEqual(readCommittedLocalRelease("/isolated", "20261128.1.0", predecessor, git), {
    nextRevision: revision,
    sourceTree: tree,
    nextVersion: "0.16.57",
    buildVersion: "20261128.1.0",
    predecessorRevision: predecessor,
  });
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

test("build scratch removes successful and failed output without following links", async (t) => {
  const parent = await fs.mkdtemp(path.join(os.tmpdir(), "nk-test-"));
  t.after(() => fs.rm(parent, { recursive: true, force: true }));
  const root = path.join(parent, "scratch");
  const options = { root, busy: async () => false };
  const keep = path.join(parent, "source");
  await fs.mkdir(keep);
  const result = await withBuildScratch(
    "ok",
    async (dir) => {
      await fs.symlink(keep, path.join(dir, "source"), "junction");
      return 42;
    },
    options,
  );
  assert.equal(result, 42);
  await assert.rejects(
    withBuildScratch(
      "failed",
      async (dir) => {
        await fs.writeFile(path.join(dir, "output"), "build");
        throw Error("build failed");
      },
      options,
    ),
    /build failed/,
  );
  assert.deepEqual(await fs.readdir(root), []);
  assert.ok((await fs.stat(keep)).isDirectory());
});

test("a killed producer is reclaimed on retry, while busy, replaced and unknown folders survive", async (t) => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), "nk-test-"));
  t.after(() => fs.rm(root, { recursive: true, force: true }));
  const url = new URL("./build-scratch.mjs", import.meta.url).href;
  const script = `import { withBuildScratch } from ${JSON.stringify(url)};
 await withBuildScratch("aborted",async dir=>{
   process.kill(process.pid,"SIGKILL");
 },{root:process.argv[1],busy:async()=>true});`;
  const child = spawnSync(process.execPath, ["--input-type=module", "-e", script, root]);
  assert.equal(child.signal, "SIGKILL", child.stderr.toString());
  const name = (await fs.readdir(root)).find((n) => !n.endsWith(".json"));
  const original = path.join(root, name);
  const unknown = path.join(root, "12345678-ABCDEF");
  await fs.mkdir(unknown);
  const retry = (busy) =>
    withBuildScratch("retry", async () => {}, {
      root,
      busy: async (dir) => dir === original && busy,
    });
  await retry(true);
  assert.ok((await fs.stat(original)).isDirectory());
  await fs.rename(original, original + ".saved");
  await fs.mkdir(original);
  await retry(false);
  await fs.rmdir(original);
  await fs.rename(original + ".saved", original);
  await retry(false);
  assert.deepEqual(await fs.readdir(root), [path.basename(unknown)]);
});

test("disposable verification isolates HEAD and cleans failed checks with read-only app caches", async (t) => {
  const { verifyInScratch } = await import("./verify-in-scratch.mjs");
  const repo = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), "verify-source-")));
  t.after(() => fs.rm(repo, { recursive: true, force: true }));
  const root = path.join(repo, "scratch");
  const git = (...args) => execFileSync("git", args, { cwd: repo });
  git("init", "-q");
  await fs.writeFile(path.join(repo, "sample"), "committed");
  git("add", "sample");
  git(
    "-c",
    "user.name=test",
    "-c",
    "user.email=test@example.com",
    "-c",
    "commit.gpgsign=false",
    "commit",
    "-qm",
    "test",
  );
  await fs.writeFile(path.join(repo, "sample"), "dirty");
  for (const code of [0, 17]) {
    const run = verifyInScratch(
      repo,
      process.execPath,
      [
        "-e",
        `
 const fs=require('fs');
 if(fs.readFileSync("sample","utf8")!=="committed"||fs.existsSync(".git/objects/info/alternates")) process.exit(99);
 fs.mkdirSync("test.app"); fs.writeFileSync("test.app/CodeResources","cache");
 fs.symlinkSync(${JSON.stringify(repo)},"original");
 fs.chmodSync("test.app",0o555); process.exit(${code});`,
      ],
      { root, busy: async () => false },
    );
    if (code) await assert.rejects(run, { status: code });
    else await run;
    assert.deepEqual(await fs.readdir(root), []);
    assert.equal(await fs.readFile(path.join(repo, "sample"), "utf8"), "dirty");
  }
});
