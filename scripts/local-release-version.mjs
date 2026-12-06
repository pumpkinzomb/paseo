import { readFile, realpath } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";

const releaseVersion = /^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)(?:-beta\.[1-9]\d*)?$/;
const macBuildVersion = /^\d+(?:\.\d+){0,2}$/;
const internal = /^@getpaseo\//;
const dependencyFields = [
  "dependencies",
  "devDependencies",
  "optionalDependencies",
  "peerDependencies",
];
const bundledNames = ["cli", "client", "protocol", "relay", "server"];

const markdownWorkspace = "packages/react-native-enriched-markdown";
const markdownName = "react-native-enriched-markdown";

export function releaseWorkspaceIdentity(workspace, name) {
  return workspace === markdownWorkspace
    ? name === markdownName
    : typeof name === "string" && /^@getpaseo\/[a-z\d-]+$/.test(name);
}

export function releaseWorkspaceLockName(workspace, name, lockName) {
  // npm omits name in a workspace lock entry when it equals the folder name.
  return lockName === name ||
    (workspace === markdownWorkspace && name === markdownName && lockName === undefined);
}

export function releaseWorkspaceVersion(workspace, name, current, expected) {
  if (workspace === "packages/workflows" && name === "@getpaseo/workflows") {
    assertReleaseVersion(current);
    return current; // Upstream workflows has an independent release lifecycle.
  }
  return expected;
}

function assertSame(actual, expected, label) {
  if (actual !== expected)
    throw Error(`${label}: expected ${JSON.stringify(expected)}, found ${JSON.stringify(actual)}`);
}

function assertReleaseVersion(value) {
  if (typeof value !== "string" || !releaseVersion.test(value))
    throw Error("Expected one explicit Paseo release version (X.Y.Z or X.Y.Z-beta.N)");
}

function assertObject(value, label) {
  if (!value || typeof value !== "object" || Array.isArray(value))
    throw Error(`Missing or invalid ${label}`);
  return value;
}

async function readRepoJson(root, relativePath) {
  const file = path.join(root, relativePath);
  if ((await realpath(file)) !== file) throw Error(`Linked release metadata: ${relativePath}`);
  return assertObject(JSON.parse(await readFile(file, "utf8")), relativePath);
}

function verifyPins(manifest, locked, workspaceNames, version, label) {
  for (const field of dependencyFields) {
    const sourcePins = manifest[field] ?? {};
    const lockPins = locked[field] ?? {};
    for (const name of new Set([...Object.keys(sourcePins), ...Object.keys(lockPins)])) {
      if (!internal.test(name)) continue;
      if (!workspaceNames.has(name)) throw Error(`${label} references non-workspace ${name}`);
      const key = `${label} ${field} ${name}`;
      const pin = sourcePins[name];
      // Deliberate wildcard declarations are unchanged, but the lock must link
      // to the exact workspace and no shadow copies may override that resolution.
      if (pin !== "*") assertSame(pin, version, `${key} manifest pin`);
      assertSame(lockPins[name], pin, `${key} lock pin`);
    }
  }
}

/** Verify all declared first-party workspace versions and their existing lock graph. No writes. */
export async function verifyLocalReleaseVersions({ repoRoot, expectedVersion }) {
  assertReleaseVersion(expectedVersion);
  const root = await realpath(repoRoot);
  const manifest = await readRepoJson(root, "package.json");
  const lock = await readRepoJson(root, "package-lock.json");
  assertSame(manifest.version, expectedVersion, "package.json version");
  assertSame(lock.version, expectedVersion, "package-lock.json version");
  assertSame(lock.name, manifest.name, "package-lock.json root name");
  const entries = assertObject(lock.packages, "package-lock.json packages");
  const lockRoot = assertObject(entries[""], "package-lock.json root entry");
  assertSame(lockRoot.name, manifest.name, "package-lock.json root entry name");
  assertSame(lockRoot.version, expectedVersion, "package-lock.json root entry version");
  if (
    !Array.isArray(manifest.workspaces) ||
    !manifest.workspaces.length ||
    manifest.workspaces.some(
      (item) => typeof item !== "string" || !/^(?:plugins|packages\/[a-z\d-]+)$/.test(item),
    ) ||
    new Set(manifest.workspaces).size !== manifest.workspaces.length
  )
    throw Error("Expected unique explicit first-party workspace paths");
  if (JSON.stringify(lockRoot.workspaces) !== JSON.stringify(manifest.workspaces))
    throw Error(
      "Workspace declarations differ between package.json and package-lock.json root entry",
    );
  const workspaceVersions = {};
  const workspaceNames = new Set();
  const validated = [];
  for (const workspace of manifest.workspaces) {
    const item = await readRepoJson(root, `${workspace}/package.json`);
    const name = item.name;
    if (
      !releaseWorkspaceIdentity(workspace, name) ||
      workspaceNames.has(name)
    )
      throw Error(`Invalid or duplicate package name at ${workspace}`);
    workspaceNames.add(name);
    const workspaceVersion = releaseWorkspaceVersion(workspace, name, item.version, expectedVersion);
    assertSame(item.version, workspaceVersion, `${workspace}/package.json version`);
    const lockItem = assertObject(entries[workspace], `package-lock.json ${workspace} entry`);
    if (!releaseWorkspaceLockName(workspace, name, lockItem.name))
      throw Error(`package-lock.json ${workspace} name mismatch`);
    assertSame(lockItem.version, workspaceVersion, `package-lock.json ${workspace} version`);
    const link = assertObject(
      entries[`node_modules/${name}`],
      `package-lock.json workspace link ${name}`,
    );
    assertSame(link.link, true, `package-lock.json ${name} link`);
    assertSame(link.resolved, workspace, `package-lock.json ${name} resolution`);
    validated.push([workspace, item, lockItem]);
    workspaceVersions[name] = item.version;
  }
  for (const name of Object.keys(entries))
    if (/\/node_modules\/@getpaseo\//.test(name))
      throw Error(`Shadowed internal package in package-lock.json: ${name}`);
  verifyPins(manifest, lockRoot, workspaceNames, expectedVersion, "root");
  for (const [workspace, item, lockItem] of validated)
    verifyPins(item, lockItem, workspaceNames, expectedVersion, workspace);

  const expo = validated.find(([workspace]) => workspace === "packages/expo-two-way-audio");
  if (expo) {
    const [workspace, item] = expo;
    const label = `${workspace}/package-lock.json`;
    const nested = await readRepoJson(root, label);
    const nestedRoot = assertObject(nested.packages?.[""], `${label} root entry`);
    assertSame(nested.name, item.name, `${label} name`);
    assertSame(nested.version, expectedVersion, `${label} version`);
    assertSame(nestedRoot.name, item.name, `${label} root entry name`);
    assertSame(nestedRoot.version, expectedVersion, `${label} root entry version`);
    verifyPins(item, nestedRoot, workspaceNames, expectedVersion, label);
  }
  return { version: expectedVersion, workspaceVersions };
}

/** Check signed package metadata through read-only package readers. Apple build numbering is independent. */
export async function verifyPackagedLocalReleaseVersions({
  expectedVersion,
  buildVersion,
  plist,
  readManifest,
  readBuiltinManifest,
}) {
  assertReleaseVersion(expectedVersion);
  if (typeof buildVersion !== "string" || !macBuildVersion.test(buildVersion))
    throw Error("Expected Apple build number separately from the release version");
  assertSame(plist.CFBundleShortVersionString, expectedVersion, "app Info.plist release version");
  assertSame(plist.CFBundleVersion, buildVersion, "app Info.plist build number");
  const manifests = [["package.json", "@getpaseo/desktop"]];
  for (const name of bundledNames)
    manifests.push([`node_modules/@getpaseo/${name}/package.json`, `@getpaseo/${name}`]);
  for (const [relative, name] of manifests) {
    const manifest = assertObject(await readManifest(relative), relative);
    assertSame(manifest.name, name, `ASAR ${relative} name`);
    assertSame(manifest.version, expectedVersion, `ASAR ${relative} version`);
    for (const field of dependencyFields)
      for (const [dependency, pin] of Object.entries(manifest[field] ?? {}))
        if (internal.test(dependency) && pin !== "*")
          assertSame(pin, expectedVersion, `ASAR ${relative} ${field} ${dependency}`);
  }
  const plugins = assertObject(await readBuiltinManifest(), "bundled builtin plugins package");
  assertSame(plugins.name, "@getpaseo/builtin-plugins", "bundled builtin plugins package name");
  assertSame(plugins.version, expectedVersion, "bundled builtin plugins package version");
  return { version: expectedVersion, buildVersion, manifests: manifests.map(([, name]) => name) };
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  try {
    const [flag, expectedVersion] = process.argv.slice(2);
    if (flag !== "--version" || process.argv.length !== 4)
      throw Error("Usage: node scripts/local-release-version.mjs --version X.Y.Z");
    console.log(
      JSON.stringify(
        await verifyLocalReleaseVersions({ repoRoot: process.cwd(), expectedVersion }),
      ),
    );
  } catch (error) {
    console.error(error.message);
    process.exitCode = 1;
  }
}
