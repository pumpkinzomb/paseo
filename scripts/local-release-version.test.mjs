import assert from "node:assert/strict";
import { mkdir, mkdtemp, realpath, rm, symlink, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";

import {
  verifyLocalReleaseVersions,
  verifyPackagedLocalReleaseVersions,
} from "./local-release-version.mjs";

const V = "0.16.11";
const BUILD = "20261120.7.0";

async function tree(run) {
  const root = await realpath(await mkdtemp(path.join(os.tmpdir(), "paseo-release-versions-")));
  try {
    const workspaces = ["packages/server", "packages/expo-two-way-audio", "plugins"];
    const rootMeta = { name: "paseo", version: V, workspaces };
    const pkg = {
      "packages/server": {
        name: "@getpaseo/server",
        version: V,
        dependencies: { "@getpaseo/expo-two-way-audio": V },
      },
      "packages/expo-two-way-audio": { name: "@getpaseo/expo-two-way-audio", version: V },
      plugins: {
        name: "@getpaseo/builtin-plugins",
        version: V,
        dependencies: { "@getpaseo/server": "*" },
      },
    };
    const lock = { name: "paseo", version: V, packages: { "": rootMeta } };
    for (const [key, meta] of Object.entries(pkg)) {
      lock.packages[key] = structuredClone(meta);
      lock.packages[`node_modules/${meta.name}`] = { link: true, resolved: key };
    }
    const audio = pkg["packages/expo-two-way-audio"];
    const nested = { name: audio.name, version: V, packages: { "": structuredClone(audio) } };
    const write = async (filename, value) => {
      const file = path.join(root, filename);
      await mkdir(path.dirname(file), { recursive: true });
      await writeFile(file, JSON.stringify(value));
    };
    const flush = async () => {
      await write("package.json", rootMeta);
      await write("package-lock.json", lock);
      for (const [key, meta] of Object.entries(pkg)) await write(`${key}/package.json`, meta);
      await write("packages/expo-two-way-audio/package-lock.json", nested);
    };
    const verify = (expectedVersion = V) =>
      verifyLocalReleaseVersions({ repoRoot: root, expectedVersion });
    await flush();
    await run({ root, lock, nested, pkg, flush, verify });
  } finally {
    await rm(root, { recursive: true, force: true });
  }
}

test("exact declared workspace versions with pinned and linked wildcard internal dependencies", () =>
  tree(async ({ verify }) => {
    assert.deepEqual(await verify(), {
      version: V,
      workspaceVersions: {
        "@getpaseo/server": V,
        "@getpaseo/expo-two-way-audio": V,
        "@getpaseo/builtin-plugins": V,
      },
    });
    await assert.rejects(verify("0.16.10"), /package\.json version:/);
    await assert.rejects(verify(BUILD), /package\.json version:/);
  }));

for (const [name, change, reason] of [
  ["manifest", ({ pkg }) => (pkg.plugins.version = "0.16.10"), /plugins\/package\.json version/],
  ["lock root", ({ lock }) => (lock.version = "0.16.10"), /package-lock\.json version/],
  ["lock workspace", ({ lock }) => (lock.packages.plugins.version = "0.16.10"), /plugins version/],
  ["nested lock", ({ nested }) => (nested.packages[""].version = "0.16.10"), /root entry version/],
  [
    "manifest pin",
    ({ pkg }) => (pkg["packages/server"].dependencies["@getpaseo/expo-two-way-audio"] = "0.16.10"),
    /manifest pin/,
  ],
  [
    "lock pin",
    ({ lock }) => (lock.packages.plugins.dependencies["@getpaseo/server"] = "0.16.10"),
    /lock pin/,
  ],
  [
    "wildcard resolves externally",
    ({ lock }) => (lock.packages["node_modules/@getpaseo/server"].resolved = "packages/external"),
    /resolution/,
  ],
  [
    "shadowed internal",
    ({ lock }) =>
      (lock.packages["packages/server/node_modules/@getpaseo/expo-two-way-audio"] = { version: V }),
    /Shadowed internal/,
  ],
]) {
  test(`refuses ${name} drift`, () =>
    tree(async (f) => {
      change(f);
      await f.flush();
      await assert.rejects(f.verify(), reason);
    }));
}

test("refuses symlinked release metadata even when the version is right", () =>
  tree(async ({ root, verify }) => {
    const p = path.join(root, "plugins/package.json");
    await rm(p);
    const alt = path.join(root, "plugins/alternate.json");
    await writeFile(alt, JSON.stringify({ version: V }));
    await symlink(alt, p);
    await assert.rejects(verify(), /Linked release metadata/);
  }));

function fakePackage() {
  const manifests = {
    "package.json": { name: "@getpaseo/desktop", version: V },
  };
  for (const key of ["cli", "client", "protocol", "relay", "server"])
    manifests[`node_modules/@getpaseo/${key}/package.json`] = {
      name: `@getpaseo/${key}`,
      version: V,
    };
  const plugins = { name: "@getpaseo/builtin-plugins", version: V };
  const plist = { CFBundleShortVersionString: V, CFBundleVersion: BUILD };
  const verify = () =>
    verifyPackagedLocalReleaseVersions({
      expectedVersion: V,
      buildVersion: BUILD,
      plist,
      readManifest: (filename) => manifests[filename],
      readBuiltinManifest: () => plugins,
    });
  return { manifests, plugins, plist, verify };
}

test("packaged desktop and internal runtime manifests match despite a distinct Apple build number", async () => {
  const f = fakePackage();
  assert.equal((await f.verify()).version, V);
  assert.equal((await f.verify()).buildVersion, BUILD);
  f.plist.CFBundleShortVersionString = BUILD;
  await assert.rejects(f.verify(), /Info\.plist release version/);
  f.plist.CFBundleShortVersionString = V;
  f.plist.CFBundleVersion = V;
  await assert.rejects(f.verify(), /Info\.plist build number/);
});

test("packaged gate rejects stale bundled CLI/daemon metadata, stale exact dependency pins and external plugins", async () => {
  const f = fakePackage();
  const cli = f.manifests["node_modules/@getpaseo/cli/package.json"];
  cli.version = "0.16.10";
  await assert.rejects(f.verify(), /cli\/package\.json version/);
  cli.version = V;
  cli.dependencies = { "@getpaseo/server": "0.16.10" };
  await assert.rejects(f.verify(), /dependencies @getpaseo\/server/);
  delete cli.dependencies;
  f.plugins.version = "0.16.10";
  await assert.rejects(f.verify(), /builtin plugins package version/);
});
