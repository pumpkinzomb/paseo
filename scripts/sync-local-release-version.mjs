import { execFileSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import { lstat, open, readFile, realpath, rename, unlink } from "node:fs/promises";
import path from "node:path";
import { isDeepStrictEqual } from "node:util";
import { fileURLToPath } from "node:url";
import {
  releaseWorkspaceIdentity, releaseWorkspaceLockName, releaseWorkspaceVersion,
  verifyLocalReleaseVersions,
} from "./local-release-version.mjs";
import { resolvePlan } from "./isolated-lab.mjs";

const semver = /^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)(?:-beta\.[1-9]\d*)?$/;
const fields = ["dependencies", "devDependencies", "optionalDependencies", "peerDependencies"];
const isScope = (item) =>
  typeof item === "string" && /^(?:plugins|packages\/[a-z\d-]+)$/.test(item);
const printable = (data) => `${JSON.stringify(data, null, 2)}\n`;
const inside = (a, b) => a === b || a.startsWith(b + path.sep);

async function readPhysical(root, relative, parse = JSON.parse) {
  const file = path.join(root, relative);
  const stat = await lstat(file, { bigint: true });
  if (
    !stat.isFile() ||
    stat.nlink !== 1n ||
    stat.uid !== BigInt(process.getuid()) ||
    stat.mode & 0o022n ||
    (await realpath(file)) !== file
  )
    throw Error(`Unsafe version metadata: ${relative}`);
  const original = await readFile(file, "utf8");
  const data = parse(original);
  if (!data || typeof data !== "object" || Array.isArray(data))
    throw Error(`Invalid version metadata: ${relative}`);
  return { file, relative, stat, original, data };
}

async function assertLab(root) {
  const { data: config } = await readPhysical(root, ".lab-config.json");
  if (
    config.role !== "development-lab" ||
    config.root !== root ||
    !Array.isArray(config.protectedRoots) ||
    config.protectedRoots.length === 0
  )
    throw Error("Version sync requires an expressly isolated physical development lab");
  for (const item of config.protectedRoots) {
    if (typeof item !== "string" || !path.isAbsolute(item) || path.resolve(item) !== item)
      throw Error("Invalid protected root for version sync");
    const physical = await realpath(item);
    if (inside(root, physical) || inside(physical, root)) {
      if (physical === config.projectSource && physical !== root) {
        // Reuse the shared Git-registered lab/task exception, never a path-only exemption.
        resolvePlan(root, config);
        continue;
      }
      throw Error("Version synchronization overlaps a protected root");
    }
  }
}

function git(root, ...args) {
  return execFileSync("/usr/bin/git", ["--no-optional-locks", "-C", root, ...args], {
    encoding: "utf8",
    timeout: 10000,
    maxBuffer: 4 * 1024 * 1024,
  }).trim();
}

function updateVersion(entry, version, label) {
  if (!entry || !semver.test(entry.version)) throw Error(`Missing release version: ${label}`);
  entry.version = version;
}

function updatePins(entry, names, version, label) {
  for (const field of fields) {
    for (const [name, value] of Object.entries(entry[field] ?? {})) {
      if (!name.startsWith("@getpaseo/")) continue;
      if (!names.has(name)) throw Error(`Unknown first-party release pin: ${label} ${name}`);
      if (value === "*") continue;
      if (typeof value !== "string" || !semver.test(value))
        throw Error(`Unexpected non-exact first-party release pin: ${label} ${name}`);
      entry[field][name] = version;
    }
  }
}

function assertPinShape(left, right, label) {
  for (const field of fields) {
    const scope = (entry) =>
      Object.entries(entry[field] ?? {}).filter(([name]) => name.startsWith("@getpaseo/"));
    const l = Object.fromEntries(scope(left)),
      r = Object.fromEntries(scope(right));
    for (const name of new Set([...Object.keys(l), ...Object.keys(r)]))
      if (!(name in l) || !(name in r) || (l[name] === "*") !== (r[name] === "*"))
        throw Error(`Manifest/lock relationship would change: ${label} ${field} ${name}`);
  }
}

async function sameOriginal(entry) {
  const now = await lstat(entry.file, { bigint: true });
  return (
    now.dev === entry.stat.dev &&
    now.ino === entry.stat.ino &&
    now.ctimeNs === entry.stat.ctimeNs &&
    (await readFile(entry.file, "utf8")) === entry.original
  );
}

async function atomicReplace(entry, bytes, before) {
  const stage = `${entry.file}.version-sync-${randomUUID()}`;
  let created = false;
  try {
    const f = await open(stage, "wx", Number(entry.stat.mode & 0o777n));
    created = true;
    try {
      await f.chmod(Number(entry.stat.mode & 0o777n));
      await f.writeFile(bytes);
      await f.sync();
    } finally {
      await f.close();
    }
    if (!(await before())) throw Error(`Version metadata changed concurrently: ${entry.relative}`);
    await rename(stage, entry.file);
    created = false;
  } finally {
    if (created) await unlink(stage);
  }
}

async function appendNestedLocks(root, workspaces, metas, pairs, expectedVersion) {
  const nested = [];
  const expoIndex = workspaces.indexOf("packages/expo-two-way-audio");
  if (expoIndex !== -1) {
    const expo = metas[expoIndex].data;
    const audioLock = await readPhysical(root, "packages/expo-two-way-audio/package-lock.json");
    const audioRoot = audioLock.data.packages?.[""];
    if (audioLock.data.name !== expo.name || audioRoot?.name !== expo.name)
      throw Error("Expo nested lock identity changed");
    updateVersion(audioLock.data, expectedVersion, audioLock.relative);
    pairs.push([expo, audioRoot, audioLock.relative]);
    nested.push(audioLock);
  }
  return nested;
}

async function verifyGraph(root, rootMeta, lock) {
  const { workspaces } = rootMeta.data;
  if (
    !Array.isArray(workspaces) ||
    !workspaces.length ||
    !workspaces.every(isScope) ||
    new Set(workspaces).size !== workspaces.length
  )
    throw Error("Expected explicit unique first-party workspaces");
  const metas = await Promise.all(
    workspaces.map((workspace) => readPhysical(root, `${workspace}/package.json`)),
  );
  const names = new Set(metas.map(({ data }) => data.name));
  if (
    names.size !== workspaces.length ||
    metas.some(({ data }, index) => !releaseWorkspaceIdentity(workspaces[index], data.name))
  )
    throw Error("Expected unique first-party workspace package identities");
  const records = lock.data.packages;
  if (
    !records ||
    records[""]?.name !== rootMeta.data.name ||
    lock.data.name !== rootMeta.data.name ||
    JSON.stringify(records[""].workspaces) !== JSON.stringify(workspaces)
  )
    throw Error("Repository lock root or workspace graph changed");
  if (Object.keys(records).some((name) => /\/node_modules\/@getpaseo\//.test(name)))
    throw Error("Shadowed internal workspace resolution");
  return { workspaces, metas, names, records };
}

async function buildPnpmPlan(root, rootMeta, expectedVersion) {
  const current = rootMeta.data.version;
  const verified = await verifyLocalReleaseVersions({ repoRoot: root, expectedVersion: current });
  if (current === expectedVersion) return [];
  const { default: yaml } = await import("js-yaml");
  const config = await readPhysical(root, "pnpm-workspace.yaml", yaml.load);
  const lock = await readPhysical(root, "pnpm-lock.yaml", yaml.load);
  const dirs = config.data.packages;
  const manifests = [rootMeta, ...await Promise.all(
    dirs.map((dir) => readPhysical(root, `${dir}/package.json`)),
  )];
  const nextVersions = Object.fromEntries(dirs.map((dir, index) => {
    const { name, version } = manifests[index + 1].data;
    return [name, releaseWorkspaceVersion(dir, name, version, expectedVersion)];
  }));
  const oldPin = `workspace:${current}`;
  const newPin = `workspace:${expectedVersion}`;
  const predictedLock = structuredClone(lock.data);

  for (const importer of Object.values(predictedLock.importers)) {
    for (const field of fields) {
      for (const [name, entry] of Object.entries(importer[field] ?? {})) {
        const target = nextVersions[name];
        if (!Object.hasOwn(nextVersions, name) || !entry.specifier.startsWith("workspace:") ||
            entry.specifier === "workspace:*" || verified.workspaceVersions[name] === target) continue;
        if (entry.specifier !== oldPin || target !== expectedVersion)
          throw Error(`Unexpected workspace version synchronization: ${name}`);
        entry.specifier = newPin;
      }
    }
  }
  lock.next = lock.original.replace(/^([ ]+specifier: )workspace:[^\s]+$/gm,
    (line, prefix) => line === prefix + oldPin ? prefix + newPin : line);
  if (!isDeepStrictEqual(yaml.load(lock.next), predictedLock))
    throw Error("pnpm lockfile edit would touch more than exact first-party version specifiers");

  for (const entry of manifests) {
    if (printable(entry.data) !== entry.original)
      throw Error(`Refusing to reformat noncanonical release metadata: ${entry.relative}`);
    const item = entry.data;
    updateVersion(item, entry === rootMeta ? expectedVersion : nextVersions[item.name], entry.relative);
    for (const field of fields) {
      for (const [name, pin] of Object.entries(item[field] ?? {})) {
        if (Object.hasOwn(nextVersions, name) && pin !== "workspace:*")
          item[field][name] = `workspace:${nextVersions[name]}`;
      }
    }
    entry.next = printable(item);
  }
  for (const entry of [...manifests, config, lock]) {
    const index = git(root, "ls-files", "--stage", "--", entry.relative);
    if (!/^100644 [a-f\d]{40} 0\t[^\n]+$/.test(index))
      throw Error(`Release metadata must be a regular tracked file: ${entry.relative}`);
  }
  return [...manifests, lock].filter(({ original, next }) => original !== next);
}

async function buildPlan(root, expectedVersion) {
  const rootMeta = await readPhysical(root, "package.json");
  if (/^pnpm@\d+\.\d+\.\d+$/.test(rootMeta.data.packageManager ?? ""))
    return buildPnpmPlan(root, rootMeta, expectedVersion);
  const lock = await readPhysical(root, "package-lock.json");
  const { workspaces, metas, names, records } = await verifyGraph(root, rootMeta, lock);
  const pairs = [[rootMeta.data, records[""], "root"]];
  for (const [index, workspace] of workspaces.entries()) {
    const { data } = metas[index],
      locked = records[workspace],
      link = records[`node_modules/${data.name}`];
    if (!locked || !releaseWorkspaceLockName(workspace, data.name, locked.name) || link?.link !== true || link.resolved !== workspace)
      throw Error(`Lock workspace identity or resolution changed: ${workspace}`);
    pairs.push([data, locked, workspace, releaseWorkspaceVersion(workspace, data.name, data.version, expectedVersion)]);
  }
  const nested = await appendNestedLocks(root, workspaces, metas, pairs, expectedVersion);
  updateVersion(lock.data, expectedVersion, "package-lock.json");
  for (const [left, right, label, workspaceVersion = expectedVersion] of pairs) {
    assertPinShape(left, right, label);
    for (const entry of [left, right]) {
      updateVersion(entry, workspaceVersion, label);
      updatePins(entry, names, expectedVersion, label);
    }
  }
  const files = [rootMeta, lock, ...metas, ...nested];
  for (const entry of files) {
    if (printable(JSON.parse(entry.original)) !== entry.original)
      throw Error(`Refusing to reformat noncanonical release metadata: ${entry.relative}`);
    const index = git(root, "ls-files", "--stage", "--", entry.relative);
    if (!/^100644 [a-f\d]{40} 0\t[^\n]+$/.test(index))
      throw Error(`Release metadata must be a regular tracked file: ${entry.relative}`);
    entry.next = printable(entry.data);
  }
  return files.filter(({ original, next }) => original !== next);
}

/** Prepare an exact recorded release version in a clean, isolated checkout only. No install or publication. */
export async function syncLocalReleaseVersion({ repoRoot, expectedVersion }) {
  if (typeof expectedVersion !== "string" || !semver.test(expectedVersion))
    throw Error("Expected one explicit Paseo release version (X.Y.Z or X.Y.Z-beta.N)");
  const root = await realpath(repoRoot);
  if (root !== path.resolve(repoRoot)) throw Error("Expected physical isolated repository path");
  await assertLab(root);
  if (
    git(root, "rev-parse", "--show-toplevel") !== root ||
    git(root, "status", "--porcelain=v1", "--untracked-files=all")
  )
    throw Error("Version sync requires a clean committed isolated checkout");
  const sourceCommit = git(root, "rev-parse", "HEAD");
  const changed = await buildPlan(root, expectedVersion);
  if (
    sourceCommit !== git(root, "rev-parse", "HEAD") ||
    git(root, "status", "--porcelain=v1", "--untracked-files=all")
  )
    throw Error("Isolated source changed during version plan");
  const applied = [];
  try {
    for (const entry of changed) {
      await atomicReplace(entry, entry.next, () => sameOriginal(entry));
      applied.push(entry);
    }
    const verified = await verifyLocalReleaseVersions({ repoRoot: root, expectedVersion });
    return { ...verified, sourceCommit, changedPaths: changed.map(({ relative }) => relative) };
  } catch (error) {
    const rollback = [];
    for (const entry of applied.toReversed()) {
      try {
        await atomicReplace(
          entry,
          entry.original,
          async () =>
            (await realpath(entry.file)) === entry.file &&
            (await readFile(entry.file, "utf8")) === entry.next,
        );
      } catch {
        rollback.push(entry.relative);
      }
    }
    if (rollback.length)
      throw Error(`Version sync interrupted; inspect ${rollback.join(", ")}`, { cause: error });
    throw error;
  }
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  try {
    const [flag, expectedVersion] = process.argv.slice(2);
    if (flag !== "--version" || process.argv.length !== 4)
      throw Error("Usage: node scripts/sync-local-release-version.mjs --version X.Y.Z");
    console.log(
      JSON.stringify(await syncLocalReleaseVersion({ repoRoot: process.cwd(), expectedVersion })),
    );
  } catch (error) {
    console.error(error.message);
    process.exitCode = 1;
  }
}
