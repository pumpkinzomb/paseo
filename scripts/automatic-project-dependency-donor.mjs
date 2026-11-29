import { execFile } from "node:child_process";
import { constants } from "node:fs";
import fs from "node:fs/promises";
import path from "node:path";
import { promisify } from "node:util";
import {
  acquireLock,
  atomicJson,
  detachStagingHardlinks,
  hash,
  manifestDigest,
  privateDirectory,
  readJson,
  scanRelease,
  verifyRelease,
} from "./dev-update-store.mjs";
import {
  assertDiskReserve,
  dependencyInputs,
  selectDependencyEntries,
} from "./dev-update-dependencies.mjs";

const run = promisify(execFile);
const gitEnv = {
  PATH: "/usr/bin:/bin",
  LANG: "C",
  GIT_CONFIG_NOSYSTEM: "1",
  GIT_CONFIG_GLOBAL: "/dev/null",
  GIT_OPTIONAL_LOCKS: "0",
};
const files = ["package-lock.json", "package.json"];
const jobs = new Map();
const absent = (error) => error?.code === "ENOENT";
function unsupported(message) {
  return Object.assign(Error(message), { code: "unsupported_dependency_manager" });
}

/** Only isolated npm lockfile installs are currently supported. Never infer a
 * package manager from binaries on PATH or execute repository install hooks. */
export async function frozenAutomaticDependencyInputs(source) {
  const git = (...args) =>
    run("/usr/bin/git", args, {
      cwd: source,
      env: gitEnv,
      timeout: 10_000,
      maxBuffer: 8 * 1024 ** 2,
    }).then(({ stdout }) => stdout);
  const listed = (await git("ls-files", "-z")).split("\0");
  if (listed.some((name) => /(^|\/)(pnpm-lock\.yaml|yarn\.lock|bun\.lockb?|\.npmrc)$/.test(name)))
    throw unsupported(
      "Automatic preparation currently supports npm lockfiles without custom package-manager configuration. Use a reviewed donor for this project.",
    );
  const inputs = await dependencyInputs(source);
  if (Object.keys(inputs).sort().join("\0") !== files.join("\0"))
    throw unsupported(
      "Automatic preparation requires a standalone npm project with only a root package.json and package-lock.json.",
    );
  const revision = (await git("rev-parse", "--verify", "HEAD^{commit}")).trim();
  if (!/^[a-f0-9]{40}$/.test(revision)) throw Error("Invalid dependency source revision");
  const contents = {};
  for (const name of files) {
    const text = await git("show", revision + ":" + name);
    if (hash(text) !== inputs[name].sha256 || inputs[name].executable)
      throw Error("Dependency inputs differ from the task's committed revision");
    contents[name] = text;
  }
  const manifest = JSON.parse(contents["package.json"]);
  const lock = JSON.parse(contents["package-lock.json"]);
  if (
    manifest.workspaces ||
    (manifest.packageManager && !/^npm@/.test(manifest.packageManager)) ||
    lock.lockfileVersion !== 3 ||
    !lock.packages ||
    typeof lock.packages !== "object"
  )
    throw unsupported("Automatic preparation requires npm lockfile v3 without workspaces.");
  for (const [name, pkg] of Object.entries(lock.packages)) {
    if (!name) continue;
    if (
      !name.startsWith("node_modules/") ||
      pkg.link ||
      typeof pkg.resolved !== "string" ||
      !/^https:\/\/registry\.npmjs\.org\//.test(pkg.resolved) ||
      typeof pkg.integrity !== "string" ||
      !/^sha(?:512|384|256)-[A-Za-z0-9+/=]+$/.test(pkg.integrity)
    )
      throw unsupported(
        "Automatic preparation only accepts integrity-pinned packages from the public npm registry.",
      );
  }
  return { inputs, revision, contents };
}

async function defaultInstaller(root, signal) {
  // Explicit trusted machine installation; no project-directory shims.
  const bin = "/opt/homebrew/bin";
  await fs.access(path.join(bin, "npm"), constants.X_OK);
  const globals = path.join(root, ".global-npmrc");
  const logHome = path.join(root, ".npm-private");
  await fs.mkdir(logHome, { mode: 0o700 });
  try {
    await run(
      path.join(bin, "npm"),
      [
        "ci",
        "--offline",
        "--ignore-scripts",
        "--include=dev",
        "--no-audit",
        "--no-fund",
        "--userconfig=/dev/null",
        "--globalconfig=" + globals,
      ],
      {
        cwd: root,
        signal,
        timeout: 120_000,
        maxBuffer: 1024 * 1024,
        env: {
          HOME: logHome,
          PATH: bin + ":/usr/bin:/bin",
          LANG: "C",
          npm_config_cache: path.join((await import("node:os")).homedir(), ".npm"),
        },
      },
    );
  } finally {
    await fs.rm(logHome, { recursive: true, force: true });
  }
}

export async function automaticProjectDependencyDonor(
  { source, releases, repository, signal = new AbortController().signal },
  { install = defaultInstaller } = {},
) {
  const frozen = await frozenAutomaticDependencyInputs(source);
  await privateDirectory(releases);
  const [taskStat, poolStat] = await Promise.all([fs.lstat(source), fs.lstat(releases)]);
  if (process.platform === "darwin" && taskStat.dev !== poolStat.dev)
    throw Error("The task and its automatic donor cache must be on the same volume");
  const id =
    "npm-" +
    hash(
      JSON.stringify({
        repository,
        inputs: frozen.inputs,
        platform: process.platform,
        arch: process.arch,
        node: process.versions.node,
        abi: process.versions.modules,
      }),
    );
  const root = path.join(releases, id);
  const key = root;
  const verify = async () => {
    const manifest = await readJson(path.join(root, "release.json"));
    for (const name of files)
      if (JSON.stringify(manifest.entries?.[name]) !== JSON.stringify(frozen.inputs[name]))
        throw Error("Cached donor dependency input differs");
    const donor = { id, digest: manifestDigest(manifest) };
    await verifyRelease(releases, id, donor.digest);
    return { releases, donor };
  };
  const existing = async () => {
    const stat = await fs.lstat(root).catch((error) => {
      if (absent(error)) return null;
      throw error;
    });
    if (!stat) return null;
    await privateDirectory(root);
    return verify();
  };
  signal.throwIfAborted();
  if (jobs.has(key)) return jobs.get(key);
  const task = (async () => {
    const before = await existing();
    if (before) return before;
    const releaseLock = await acquireLock(releases, id + ".lock");
    let scratch;
    try {
      const after = await existing();
      if (after) return after;
      await assertDiskReserve(source, 8 * 1024 ** 3);
      scratch = await fs.mkdtemp(path.join(releases, ".preparing-"));
      for (const name of files)
        await fs.writeFile(path.join(scratch, name), frozen.contents[name], {
          flag: "wx",
          mode: 0o600,
        });
      signal.throwIfAborted();
      await install(scratch, signal);
      signal.throwIfAborted();
      await detachStagingHardlinks(scratch);
      const entries = await scanRelease(scratch);
      for (const name of files)
        if (entries[name]?.sha256 !== frozen.inputs[name].sha256)
          throw Error("Frozen dependency input changed during install");
      const manifest = {
        schemaVersion: 1,
        id,
        sourceRevision: frozen.revision,
        stateCompatibility: "preserve",
        entries,
      };
      selectDependencyEntries(manifest);
      await atomicJson(path.join(scratch, "release.json"), manifest);
      if (
        await fs.lstat(root).then(
          () => true,
          (error) => {
            if (absent(error)) return false;
            throw error;
          },
        )
      )
        throw Error("Automatic donor destination already exists");
      await fs.rename(scratch, root);
      scratch = undefined;
      return await verify();
    } finally {
      try {
        if (scratch) await fs.rm(scratch, { recursive: true, force: true });
      } finally {
        await releaseLock();
      }
    }
  })();
  jobs.set(key, task);
  try {
    return await task;
  } finally {
    jobs.delete(key);
  }
}
