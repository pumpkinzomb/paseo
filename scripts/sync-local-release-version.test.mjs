import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdir, mkdtemp, readFile, realpath, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";
import { syncLocalReleaseVersion } from "./sync-local-release-version.mjs";
import { verifyLocalReleaseVersions } from "./local-release-version.mjs";

const previous = "0.16.10",
  next = "0.16.11";
const json = (v) => `${JSON.stringify(v, null, 2)}\n`;

async function fixture(run) {
  const base = await realpath(await mkdtemp(path.join(os.tmpdir(), "paseo-sync-version-")));
  const root = path.join(base, "source");
  const protectedRoot = path.join(base, "live");
  try {
    await mkdir(root);
    await mkdir(protectedRoot);
    const git = (...args) =>
      execFileSync("/usr/bin/git", ["-C", root, "-c", "core.hooksPath=/dev/null", ...args], {
        encoding: "utf8",
      }).trim();
    const write = async (relative, bytes) => {
      const file = path.join(root, relative);
      await mkdir(path.dirname(file), { recursive: true });
      await writeFile(file, bytes);
    };
    const workspaces = ["packages/server", "packages/expo-two-way-audio", "plugins"];
    const manifest = { name: "paseo", version: previous, workspaces };
    const metadata = [
      {
        name: "@getpaseo/server",
        version: "0.16.8",
        dependencies: { "@getpaseo/expo-two-way-audio": "0.16.7", lodash: "2.3.4" },
      },
      { name: "@getpaseo/expo-two-way-audio", version: previous },
      {
        name: "@getpaseo/builtin-plugins",
        version: previous,
        private: true,
        dependencies: { "@getpaseo/server": "*" },
      },
    ];
    const thirdParty = {
      version: "2.3.4",
      resolved: "https://example.com/lodash.tgz",
      integrity: "test",
    };
    const lock = {
      ...manifest,
      workspaces: undefined,
      packages: { "": structuredClone(manifest), "node_modules/lodash": thirdParty },
    };
    for (const [index, workspace] of workspaces.entries()) {
      const meta = metadata[index];
      await write(`${workspace}/package.json`, json(meta));
      lock.packages[workspace] = structuredClone(meta);
      lock.packages[`node_modules/${meta.name}`] = { resolved: workspace, link: true };
    }
    lock.packages["packages/server"].dependencies["@getpaseo/expo-two-way-audio"] = "0.16.6";
    await write("package.json", json(manifest));
    await write("package-lock.json", json(lock));
    await write(
      "packages/expo-two-way-audio/package-lock.json",
      json({
        ...metadata[1],
        packages: { "": { ...metadata[1], version: "0.16.8" } },
      }),
    );
    await write(
      ".lab-config.json",
      json({ role: "development-lab", root, protectedRoots: [protectedRoot] }),
    );
    await write("unrelated.txt", "untouched\n");
    git("init", "-q");
    const commit = () => {
      git("add", "--all");
      git(
        "-c",
        "user.name=Fixture",
        "-c",
        "user.email=fixture@example.invalid",
        "commit",
        "-qm",
        "fixture",
      );
    };
    commit();
    await run({
      root,
      git,
      write,
      commit,
      lock,
      thirdParty,
      sync: (expectedVersion = next) =>
        syncLocalReleaseVersion({ repoRoot: root, expectedVersion }),
    });
  } finally {
    await rm(base, { recursive: true, force: true });
  }
}

test("stale release metadata is synchronized from one target, then ordinary validation passes", () =>
  fixture(async ({ root, git, lock, thirdParty, sync, commit }) => {
    await assert.rejects(
      verifyLocalReleaseVersions({ repoRoot: root, expectedVersion: next }),
      /package.json version/,
    );
    const report = await sync();
    assert.deepEqual(report.changedPaths, [
      "package.json",
      "package-lock.json",
      "packages/server/package.json",
      "packages/expo-two-way-audio/package.json",
      "plugins/package.json",
      "packages/expo-two-way-audio/package-lock.json",
    ]);
    assert.equal(report.sourceCommit, git("rev-parse", "HEAD"));
    assert.equal(
      (await verifyLocalReleaseVersions({ repoRoot: root, expectedVersion: next })).version,
      next,
    );
    const changed = JSON.parse(await readFile(path.join(root, "package-lock.json"), "utf8"));
    assert.deepEqual(changed.packages["node_modules/lodash"], thirdParty);
    assert.deepEqual(
      changed.packages["node_modules/@getpaseo/server"],
      lock.packages["node_modules/@getpaseo/server"],
    );
    assert.equal(changed.packages.plugins.dependencies["@getpaseo/server"], "*");
    assert.equal(changed.packages["packages/server"].dependencies.lodash, "2.3.4");
    assert.equal(await readFile(path.join(root, "unrelated.txt"), "utf8"), "untouched\n");
    commit();
    assert.deepEqual((await sync()).changedPaths, []);
    assert.equal(git("status", "--porcelain"), "");
  }));

test("dirty metadata and untracked source are never overwritten", () =>
  fixture(async ({ root, write, sync }) => {
    const filepath = path.join(root, "package.json");
    await write("package.json", '{ "dirty": true }\n');
    await assert.rejects(sync(), /clean committed isolated checkout/);
    assert.equal(await readFile(filepath, "utf8"), '{ "dirty": true }\n');
  }));

test("an altered lock workspace relationship is not silently rewritten", () =>
  fixture(async ({ root, lock, write, sync, git, commit }) => {
    lock.packages["node_modules/@getpaseo/server"].resolved = "external";
    await write("package-lock.json", json(lock));
    commit();
    await assert.rejects(sync(), /Lock workspace identity or resolution changed/);
    assert.equal(git("status", "--porcelain"), "");
    assert.equal(
      JSON.parse(await readFile(path.join(root, "package.json"), "utf8")).version,
      previous,
    );
  }));

test("linked or conflicting lab roots cannot authorize writes", () =>
  fixture(async ({ root, sync, write, git, commit }) => {
    await write(
      ".lab-config.json",
      json({ role: "development-lab", root, protectedRoots: [root] }),
    );
    commit();
    await assert.rejects(sync(), /overlaps a protected root/);
    assert.equal(git("status", "--porcelain"), "");
  }));

test("version synchronization accepts the existing Git-registered nested lab", () =>
  fixture(async ({ root, git }) => {
    const lab = path.join(root, ".dev", "lab");
    git("worktree", "add", "--quiet", "--detach", lab, "HEAD");
    await writeFile(
      path.join(lab, ".lab-config.json"),
      json({
        role: "development-lab",
        root: lab,
        projectSource: root,
        protectedRoots: [root, path.join(path.dirname(root), "live")],
        daemonPort: 6778,
        metroPort: 8092,
      }),
    );
    git(
      "-C",
      lab,
      "-c",
      "user.name=Fixture",
      "-c",
      "user.email=fixture@example.invalid",
      "commit",
      "--quiet",
      "-am",
      "configure registered lab",
    );
    const result = await syncLocalReleaseVersion({ repoRoot: lab, expectedVersion: next });
    assert.ok(result.changedPaths.includes("package.json"));
    assert.equal(
      JSON.parse(await readFile(path.join(root, "package.json"), "utf8")).version,
      previous,
    );
    assert.equal(JSON.parse(await readFile(path.join(lab, "package.json"), "utf8")).version, next);
  }));

test("a declared source cannot exempt an overlapping lab without Git registration", () =>
  fixture(async ({ root, write, commit, sync }) => {
    const source = path.dirname(root);
    await write(
      ".lab-config.json",
      json({
        role: "development-lab",
        root,
        projectSource: source,
        protectedRoots: [source],
        daemonPort: 6778,
        metroPort: 8092,
      }),
    );
    commit();
    await assert.rejects(sync(), /overlaps a protected/);
    assert.equal(
      JSON.parse(await readFile(path.join(root, "package.json"), "utf8")).version,
      previous,
    );
  }));
