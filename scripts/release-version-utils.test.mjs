import assert from "node:assert/strict";
import test from "node:test";
import { execFileSync } from "node:child_process";
import { existsSync, readdirSync, readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { PUBLISH_WORKSPACES } from "./publish-release-packages.mjs";
import {
  compareReleaseVersions,
  computeNextReleaseVersion,
  getReleaseInfoFromSourceTag,
  parseReleaseVersion,
} from "./release-version-utils.mjs";

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");

test("computes the next beta patch from a stable version", () => {
  assert.equal(computeNextReleaseVersion("0.1.59", "beta-patch"), "0.1.60-beta.1");
});

test("advances beta versions", () => {
  assert.equal(computeNextReleaseVersion("0.1.60-beta.1", "beta-next"), "0.1.60-beta.2");
});

test("promotes beta versions to stable", () => {
  assert.equal(computeNextReleaseVersion("0.1.60-beta.2", "promote"), "0.1.60");
});

test("parses beta release metadata", () => {
  assert.deepEqual(parseReleaseVersion("0.1.60-beta.1"), {
    version: "0.1.60-beta.1",
    major: 0,
    minor: 1,
    patch: 60,
    prerelease: "beta.1",
    baseVersion: "0.1.60",
    isPrerelease: true,
    isBeta: true,
    betaNumber: 1,
    isNightly: false,
    nightlyDate: null,
    nightlyBuild: null,
  });
});

test("emits beta release info from tags", () => {
  assert.deepEqual(getReleaseInfoFromSourceTag("v0.1.60-beta.1"), {
    sourceTag: "v0.1.60-beta.1",
    releaseTag: "v0.1.60-beta.1",
    version: "0.1.60-beta.1",
    baseVersion: "0.1.60",
    prerelease: "beta.1",
    isPrerelease: true,
    isBeta: true,
    betaNumber: 1,
    releaseType: "prerelease",
    releaseChannel: "beta",
    isSmokeTag: false,
  });
});

test("rejects non-beta prerelease versions", () => {
  assert.throws(() => parseReleaseVersion("0.1.60-canary.1"), /Expected beta prerelease versions/);
});

test("compares stable and beta release versions in semver order", () => {
  assert.equal(compareReleaseVersions("0.17.0-beta.1", "0.16.2"), 1);
  assert.equal(compareReleaseVersions("0.17.0-beta.2", "0.17.0-beta.1"), 1);
  assert.equal(compareReleaseVersions("0.17.0", "0.17.0-beta.2"), 1);
  assert.equal(compareReleaseVersions("0.17.0-beta.2", "0.17.0"), -1);
  assert.equal(compareReleaseVersions("0.16.3", "0.17.0-beta.1"), -1);
  assert.equal(compareReleaseVersions("0.16.3", "0.16.2"), 1);
  assert.equal(compareReleaseVersions("0.17.0", "0.17.0"), 0);
  assert.equal(compareReleaseVersions("0.17.0-beta.2", "0.17.0-beta.2"), 0);
});

const exactVersion =
  /^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)(?:-(?:0|[1-9]\d*|\d*[a-zA-Z-][0-9a-zA-Z-]*)(?:\.(?:0|[1-9]\d*|\d*[a-zA-Z-][0-9a-zA-Z-]*))*)?(?:\+[0-9a-zA-Z-]+(?:\.[0-9a-zA-Z-]+)*)?$/;

test("exact versions reject ranges and accept prerelease and build metadata", () => {
  for (const version of ["1.2.3", "1.2.3-beta.1", "1.2.3+build.1"]) {
    assert.match(version, exactVersion);
  }
  for (const version of ["^1.2.3", "~1.2.3", "*", ">=1.2.3", "1.2.3 || 2.0.0", "1.2", "1.2.3-01"]) {
    assert.doesNotMatch(version, exactVersion);
  }
});

const workspaceDirs = JSON.parse(
  execFileSync(
    "ruby",
    [
      "-ryaml",
      "-rjson",
      "-e",
      'puts JSON.generate(YAML.safe_load(File.read("pnpm-workspace.yaml")).fetch("packages"))',
    ],
    { cwd: repoRoot, encoding: "utf8" },
  ),
);
const workspacePackagesByName = new Map(
  workspaceDirs.map((workspaceDir) => {
    const directory = path.join(repoRoot, workspaceDir);
    const manifest = JSON.parse(readFileSync(path.join(directory, "package.json"), "utf8"));
    return [manifest.name, { directory, version: manifest.version }];
  }),
);

test("Neko tracks the latest integrated upstream release across workspaces", () => {
  // Selective integrations are not ancestors of HEAD. Fetched tags can be newer.
  const history = readFileSync(
    path.join(repoRoot, "docs/project-knowledge/upstream-merge.md"),
    "utf8",
  );
  const versions = [...history.matchAll(/^## (.+)$/gm)]
    .flatMap((match) => match[1].match(/\b\d+\.\d+\.\d+\b/g) ?? [])
    .sort(compareReleaseVersions);
  const integrated = versions.at(-1);
  assert.ok(integrated);
  const root = JSON.parse(readFileSync(path.join(repoRoot, "package.json"), "utf8"));
  assert.ok(
    compareReleaseVersions(root.version, integrated) >= 0,
    "Expected at least " + integrated,
  );
  for (const [name, pkg] of workspacePackagesByName) {
    if (name !== "@getpaseo/workflows") assert.equal(pkg.version, root.version, name);
  }
});

function publishedPin(dependency, specifier) {
  if (!specifier.startsWith("workspace:")) return specifier;
  const version = specifier.slice("workspace:".length);
  assert.equal(version, workspacePackagesByName.get(dependency)?.version, dependency);
  return version;
}

const publishedManifests = PUBLISH_WORKSPACES.map((packageName) => {
  const workspace = packageName.replace("@getpaseo/", "");
  const manifest = JSON.parse(
    readFileSync(new URL(`../packages/${workspace}/package.json`, import.meta.url), "utf8"),
  );
  return { workspace, manifest };
});

test("published runtime dependencies use exact versions", () => {
  for (const { workspace, manifest } of publishedManifests) {
    for (const section of ["dependencies", "optionalDependencies"]) {
      for (const [name, version] of Object.entries(manifest[section] ?? {})) {
        assert.match(
          publishedPin(name, version),
          exactVersion,
          `${workspace} ${section}: ${name}@${version}`,
        );
      }
    }
  }
});

// `npm install -g` resolves each published package on its own, without our lockfile.
// Two versions of one library then meet at runtime, as two copies of zod did in #12393.
// Peers count: npm installs them for a global package too.
test("published workspaces agree on each shared dependency version", () => {
  // The plugin SDK speaks ACP 1.x and the daemon's own ACP client is still on 0.x.
  const separateVersions = new Set(["@agentclientprotocol/sdk"]);
  const declarations = new Map();
  for (const { workspace, manifest } of publishedManifests) {
    for (const section of ["dependencies", "optionalDependencies", "peerDependencies"]) {
      for (const [name, version] of Object.entries(manifest[section] ?? {})) {
        if (separateVersions.has(name)) continue;
        declarations.set(name, [
          ...(declarations.get(name) ?? []),
          { workspace, version: publishedPin(name, version) },
        ]);
      }
    }
  }

  for (const [name, declared] of declarations) {
    if (declared.length === 1) continue;
    const summary = declared.map(({ workspace, version }) => `${workspace} ${version}`).join(", ");
    assert.equal(new Set(declared.map(({ version }) => version)).size, 1, `${name}: ${summary}`);
    assert.match(declared[0].version, exactVersion, `${name}: ${summary}`);
  }
});

const ignoredPackageDirs = new Set([
  "node_modules",
  ".git",
  ".dev",
  ".artifacts",
  "dist",
  "build",
  ".expo",
  ".next",
  "out",
  "target",
  ".cache",
  "release",
]);

const pinnedReleaseTarballUrl =
  /^https:\/\/github\.com\/[^/]+\/[^/]+\/releases\/download\/[^/#?\s]+\/[^/#?\s]+\.tgz$/;

function findPackageManifests(dir, results = []) {
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    if (entry.isDirectory()) {
      if (ignoredPackageDirs.has(entry.name)) continue;
      findPackageManifests(path.join(dir, entry.name), results);
    } else if (entry.isFile() && entry.name === "package.json") {
      results.push(path.join(dir, entry.name));
    }
  }
  return results;
}

function isAllowedDependencySpec({ relativePath, manifest, name, version }) {
  if (exactVersion.test(version)) {
    return true;
  }

  const workspace = workspacePackagesByName.get(name);
  const isPublished = PUBLISH_WORKSPACES.includes(manifest.name);
  if (version.startsWith("workspace:")) {
    if (!workspace) return false;
    const pin = version.slice("workspace:".length);
    if (pin === "*") return !isPublished && manifest.private === true;
    return pin === workspace.version && exactVersion.test(pin);
  }

  if (!isPublished && manifest.private === true && workspace) {
    if (version === "*") return true;
    if (relativePath.startsWith("plugin-examples/") && version.startsWith("file:")) {
      const targetDir = path.resolve(
        repoRoot,
        path.dirname(relativePath),
        version.slice("file:".length),
      );
      return targetDir === workspace.directory;
    }
  }

  if (relativePath === "packages/protocol/package.json" && name === "zod-aot") {
    return /^https:\/\/github\.com\/getpaseo\/zod-aot\/releases\/download\/v(\d+\.\d+\.\d+-paseo\.\d+)\/zod-aot-\1\.tgz$/.test(
      version,
    );
  }

  // packages/app/gpui consumes exact immutable release tarballs for react-native-gpui/reanimated forks.
  if (relativePath === "packages/app/gpui/package.json" && pinnedReleaseTarballUrl.test(version)) {
    return true;
  }

  return false;
}

function collectOverrideEntries(overrides, prefix = "", results = []) {
  for (const [key, value] of Object.entries(overrides ?? {})) {
    const label = prefix ? `${prefix} > ${key}` : key;
    if (typeof value === "string") {
      results.push({ label, version: value });
    } else if (value && typeof value === "object") {
      collectOverrideEntries(value, label, results);
    }
  }
  return results;
}

test("repo .npmrc enforces save-exact=true", () => {
  const npmrcPath = path.join(repoRoot, ".npmrc");
  assert.equal(existsSync(npmrcPath), true, "root .npmrc must exist");
  const lines = readFileSync(npmrcPath, "utf8")
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter((line) => line.length > 0 && !line.startsWith("#") && !line.startsWith(";"));
  assert.ok(lines.includes("save-exact=true"), ".npmrc must contain save-exact=true");
});

test("all root, workspace, and package dependencies use exact pinned versions", () => {
  const manifestPaths = findPackageManifests(repoRoot).sort();
  const relativePaths = new Set(
    manifestPaths.map((manifestPath) =>
      path.relative(repoRoot, manifestPath).split(path.sep).join("/"),
    ),
  );

  assert.ok(relativePaths.has("package.json"), "root package.json must be checked");
  for (const workspaceDir of workspaceDirs) {
    assert.ok(
      relativePaths.has(`${workspaceDir}/package.json`),
      `workspace ${workspaceDir}/package.json must be checked`,
    );
  }

  const violations = [];
  for (const manifestPath of manifestPaths) {
    const relativePath = path.relative(repoRoot, manifestPath).split(path.sep).join("/");
    const manifest = JSON.parse(readFileSync(manifestPath, "utf8"));
    for (const section of ["dependencies", "devDependencies", "optionalDependencies"]) {
      for (const [name, version] of Object.entries(manifest[section] ?? {})) {
        if (
          !isAllowedDependencySpec({
            relativePath,
            manifest,
            name,
            version,
          })
        ) {
          violations.push(`${relativePath} ${section}: ${name}@${version}`);
        }
      }
    }
    for (const { label, version } of collectOverrideEntries(manifest.overrides)) {
      if (!exactVersion.test(version)) {
        violations.push(`${relativePath} overrides: ${label}@${version}`);
      }
    }
  }

  assert.deepEqual(violations, []);
});

test("exact pin policy rejects floating ranges and external wildcards while allowing internal workspace links", () => {
  assert.equal(
    isAllowedDependencySpec({
      relativePath: "packages/app/package.json",
      manifest: { name: "@getpaseo/app", private: true },
      name: "@getpaseo/plugin",
      version: "workspace:*",
    }),
    true,
  );
  assert.equal(
    isAllowedDependencySpec({
      relativePath: "packages/app/package.json",
      manifest: { name: "@getpaseo/app", private: true },
      name: "react-native-enriched-markdown",
      version: "workspace:*",
    }),
    true,
  );
  assert.equal(
    isAllowedDependencySpec({
      relativePath: "packages/server/package.json",
      manifest: { name: "@getpaseo/server" },
      name: "@getpaseo/plugin",
      version: "workspace:*",
    }),
    false,
  );
  const actualVersion = workspacePackagesByName.get("@getpaseo/plugin").version;
  for (const [version, allowed] of [
    [actualVersion, true],
    ["999.0.0", false],
    ["^" + actualVersion, false],
  ]) {
    assert.equal(
      isAllowedDependencySpec({
        relativePath: "packages/server/package.json",
        manifest: { name: "@getpaseo/server" },
        name: "@getpaseo/plugin",
        version: "workspace:" + version,
      }),
      allowed,
    );
  }
  for (const badVersion of ["^1.2.3", "~1.2.3", "*", ">=1.2.3", "latest", "github:foo/bar#main"]) {
    assert.equal(
      isAllowedDependencySpec({
        relativePath: "packages/app/package.json",
        manifest: { name: "@getpaseo/app", private: true },
        name: "zod",
        version: badVersion,
      }),
      false,
      badVersion,
    );
  }
});
