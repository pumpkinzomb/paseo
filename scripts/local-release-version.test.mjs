import assert from "node:assert/strict";
import test from "node:test";
import { verifyPackagedLocalReleaseVersions } from "./local-release-version.mjs";

function fixture(pnpm = true) {
  const expectedVersion = "0.21.2";
  const prefix = "node_modules/@getpaseo/";
  const files = new Map();
  for (const name of ["desktop", "cli", "client", "protocol", "relay", "server", "highlight", "plugin"]) {
    files.set(name === "desktop" ? "package.json" : prefix + name + "/package.json", {
      name: "@getpaseo/" + name,
      version: expectedVersion,
    });
  }
  files.get("package.json").dependencies = { "@getpaseo/server": pnpm ? "workspace:*" : "*" };
  files.get(prefix + "server/package.json").dependencies = {
    "@getpaseo/highlight": pnpm ? "workspace:" + expectedVersion : expectedVersion,
  };
  files.get(prefix + "highlight/package.json").dependencies = { "@getpaseo/plugin": "workspace:*" };
  const run = () => verifyPackagedLocalReleaseVersions({
    expectedVersion,
    buildVersion: "33",
    plist: { CFBundleShortVersionString: expectedVersion, CFBundleVersion: "33" },
    readManifest: name => {
      if (!files.has(name)) throw Error("Missing manifest " + name);
      return files.get(name);
    },
    readBuiltinManifest: () => ({ name: "@getpaseo/builtin-plugins", version: expectedVersion }),
  });
  return { run, files, prefix };
}

test("pnpm packaging checks transitive workspace versions without requiring dev dependencies", async () => {
  const { run, files, prefix } = fixture();
  files.get(prefix + "plugin/package.json").devDependencies = {
    "@getpaseo/app": "workspace:0.21.2",
  };
  assert.equal((await run()).manifests.length, 8);
});

test("pnpm packaging rejects a missing or wrong-version transitive runtime package", async () => {
  const { run, files, prefix } = fixture();
  const name = prefix + "plugin/package.json";
  files.get(name).version = "0.21.1";
  await assert.rejects(run, /plugin.*version/);
  files.delete(name);
  await assert.rejects(run, /Missing manifest .*plugin/);
});

test("pnpm packaging rejects mixed pins and keeps previous npm checks", async () => {
  const { run, files, prefix } = fixture();
  files.get(prefix + "server/package.json").dependencies["@getpaseo/highlight"] = "0.21.2";
  await assert.rejects(run, /workspace:0.21.2/);
  const legacy = fixture(false);
  assert.equal((await legacy.run()).manifests.length, 6);
  legacy.files.get(legacy.prefix + "server/package.json").dependencies["@getpaseo/highlight"] = "0.21.1";
  await assert.rejects(legacy.run, /highlight/);
});
