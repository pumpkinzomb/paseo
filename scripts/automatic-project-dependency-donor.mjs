import { execFile } from "node:child_process";
import { constants } from "node:fs";
import fs from "node:fs/promises";
import path from "node:path";
import os from "node:os";
import { configuredTaskPnpm } from "./task-pnpm.mjs";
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
const npmFiles = ["package-lock.json", "package.json"];
const jobs = new Map();
const absent = (error) => error?.code === "ENOENT";
function unsupported(message) {
  return Object.assign(Error(message), { code: "unsupported_dependency_manager" });
}

/** Freeze all dependency inputs against the selected committed task, without
 * running workspace scripts or resolving package data from the source checkout. */
export async function frozenAutomaticDependencyInputs(source) {
  const git = (...args) =>
    run("/usr/bin/git", args, {
      cwd: source,
      env: gitEnv,
      timeout: 10_000,
      maxBuffer: 20 * 1024 ** 2,
    }).then(({ stdout }) => stdout);
  const listed = (await git("ls-files", "-z")).split("\0").filter(Boolean);
  const pnpm = listed.includes("pnpm-lock.yaml") && listed.includes("pnpm-workspace.yaml");
  if (
    !pnpm &&
    !listed.includes("package.json") &&
    listed.some((name) => name.endsWith("/pnpm-lock.yaml"))
  ) {
    throw Object.assign(
      Error(
        "Nested pnpm projects detected. Root setup does not apply. In the relevant tracked package directory, verify existing local dependencies and run its checks first. Only if missing, use its pinned pnpm with install --offline --frozen-lockfile --ignore-scripts --ignore-pnpmfile. Preserve existing files and do not install every project.",
      ),
      { code: "nested_project" },
    );
  }
  if (
    listed.some((name) => /(^|\/)(yarn\.lock|bun\.lockb?|\.?pnpmfile\.[^/]+)$/.test(name)) ||
    (!pnpm &&
      listed.some((name) => /(^|\/)(pnpm-lock\.yaml|pnpm-workspace\.yaml|\.npmrc)$/.test(name)))
  )
    throw unsupported("Unsupported automatic package manager or custom code/configuration.");
  const inputs = await dependencyInputs(source);
  const files = Object.keys(inputs).sort();
  if (!pnpm && files.join("\0") !== npmFiles.join("\0"))
    throw unsupported(
      "Automatic npm preparation requires a standalone root manifest and lockfile.",
    );
  const revision = (await git("rev-parse", "--verify", "HEAD^{commit}")).trim();
  if (!/^[a-f0-9]{40}$/.test(revision)) throw Error("Invalid dependency source revision");
  const contents = {};
  for (const name of files) {
    const body = await git("show", revision + ":" + name);
    if (
      hash(body) !== inputs[name].sha256 ||
      (inputs[name].executable && !(pnpm && name === "packages/cli/bin/paseo"))
    )
      throw Error("Dependency inputs differ from the task's committed revision");
    contents[name] = body;
  }
  if (pnpm) {
    verifyFrozenPnpmOptions(contents);
    return { inputs, revision, contents, files, manager: "pnpm" };
  }
  verifyFrozenNpmOptions(contents);
  return { inputs, revision, contents, files, manager: "npm" };
}

function verifyFrozenNpmOptions(contents) {
  const manifest = JSON.parse(contents["package.json"]);
  const lock = JSON.parse(contents["package-lock.json"]);
  if (
    manifest.workspaces ||
    (manifest.packageManager && !String(manifest.packageManager).startsWith("npm@")) ||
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
      !pkg.resolved.startsWith("https://registry.npmjs.org/") ||
      typeof pkg.integrity !== "string" ||
      !/^sha(?:512|384|256)-[A-Za-z0-9+/=]+$/.test(pkg.integrity)
    )
      throw unsupported(
        "Automatic preparation only accepts integrity-pinned packages from the public npm registry.",
      );
  }
}

function verifyFrozenPnpmOptions(contents) {
  const packageManager = JSON.parse(contents["package.json"]).packageManager;
  if (!/^pnpm@\d+\.\d+\.\d+$/u.test(packageManager ?? "") || contents["package-lock.json"])
    throw unsupported("Automatic pnpm preparation needs one pinned pnpm lockfile.");
  verifyNpmConfig(contents);
  const settings = readWorkspaceSettings(contents);
  if (
    !Array.isArray(settings.get("packages")) ||
    settings
      .get("packages")
      .some(
        (name) =>
          typeof name !== "string" ||
          !/^[A-Za-z0-9_*.-]+(?:\/[A-Za-z0-9_*.-]+)*$/u.test(name) ||
          name.split("/").some((part) => part === "." || part === "..") ||
          name.includes("node_modules"),
      )
  )
    throw unsupported("Automatic pnpm workspace paths must stay inside the checkout.");
  if (settings.has("nodeLinker") && settings.get("nodeLinker") !== "hoisted")
    throw unsupported("Unverified pnpm linker layout; use a reviewed donor.");
  for (const patch of Object.values(settings.get("patchedDependencies") ?? {}))
    if (
      typeof patch !== "string" ||
      !/^patches-pnpm\/[^/]+\.patch$/u.test(patch) ||
      !contents[patch]
    )
      throw unsupported("The pnpm patch must be a tracked in-tree dependency input.");
  if (
    !/^lockfileVersion:\s*['"]?9\.0['"]?\s*$/mu.test(contents["pnpm-lock.yaml"]) ||
    /(?:^|[\s,{])(?:tarball|directory|repo|git):/mu.test(contents["pnpm-lock.yaml"]) ||
    /(?:^|\s)(?:file|portal|git\+https?|git\+ssh|github):/mu.test(contents["pnpm-lock.yaml"])
  )
    throw unsupported(
      "Automatic preparation needs the standard pnpm lock graph without external source inputs.",
    );
}

function verifyNpmConfig(contents) {
  for (const [name, value] of Object.entries(contents)) {
    if (!/(^|\/)\.npmrc$/u.test(name)) continue;
    const root = name === ".npmrc" && /^\s*(?:save-exact=true)?\s*$/u.test(value);
    const appExample =
      name === "packages/app/gpui/.npmrc" &&
      value
        .split(/\r?\n/u)
        .every(
          (line) =>
            !line.trim() ||
            line.trim().startsWith("#") ||
            ["workspaces=false", "legacy-peer-deps=true", "install-links=true"].includes(
              line.trim(),
            ),
        );
    if (!root && !appExample)
      throw unsupported("Automatic pnpm preparation does not accept custom npm configuration.");
  }
}

function readWorkspaceSettings(contents) {
  // Limit automatic setup to declarative workspace configurations. Unknown
  // options and executable pnpm hooks still require a reviewed explicit donor.
  const allowed = new Set([
    "packages",
    "nodeLinker",
    "overrides",
    "onlyBuiltDependencies",
    "patchedDependencies",
  ]);
  const settings = new Map();
  for (const line of contents["pnpm-workspace.yaml"].split(/\r?\n/u)) {
    if (!line.trim() || line.startsWith("#")) continue;
    const match = /^([A-Za-z]+):\s*(.+)$/u.exec(line);
    if (!match || !allowed.has(match[1]) || settings.has(match[1]))
      throw unsupported("Unsupported automatic pnpm workspace configuration.");
    let value;
    try {
      value = JSON.parse(match[2]);
    } catch {
      throw unsupported("Use a reviewed donor for nonliteral pnpm workspace settings.");
    }
    settings.set(match[1], value);
  }
  return settings;
}

/** pnpm's hoisted layout can leave redundant nested .bin aliases to packages
 * which are hoisted out of that subtree. Only remove in-tree, dangling aliases
 * made in our own scratch tree; never repair a live checkout or accept escapes. */
async function clearDanglingPnpmAliases(root) {
  async function visit(directory) {
    for (const item of await fs.readdir(directory, { withFileTypes: true })) {
      const target = path.join(directory, item.name);
      if (item.isDirectory()) await visit(target);
      if (
        !item.isSymbolicLink() ||
        path.basename(directory) !== ".bin" ||
        !path.relative(root, directory).split(path.sep).includes("node_modules")
      )
        continue;
      const link = await fs.readlink(target);
      const relative = path.relative(root, path.resolve(directory, link));
      if (
        path.isAbsolute(link) ||
        relative === ".." ||
        relative.startsWith(".." + path.sep) ||
        path.isAbsolute(relative)
      )
        throw Error("Installed pnpm binary alias escapes the private donor");
      try {
        await fs.realpath(target);
      } catch (error) {
        if (error.code !== "ENOENT") throw error;
        await fs.unlink(target);
      }
    }
  }
  await visit(root);
}

async function installPnpm(root, signal) {
  signal.throwIfAborted();
  const originalHome = os.homedir();
  const home = path.join(root, ".pnpm-private");
  await fs.mkdir(home, { mode: 0o700 });
  try {
    const runPnpm = await configuredTaskPnpm(root, root, {
      PATH: "/opt/homebrew/bin:/usr/local/bin:/usr/bin:/bin",
      HOME: home,
      LANG: "C",
      CI: "true",
      COREPACK_HOME: path.join(originalHome, ".cache", "node", "corepack"),
      NPM_CONFIG_USERCONFIG: "/dev/null",
      NPM_CONFIG_GLOBALCONFIG: "/dev/null",
    });
    signal.throwIfAborted();
    await runPnpm(
      [
        "install",
        "--offline",
        "--frozen-lockfile",
        "--ignore-scripts",
        "--ignore-pnpmfile",
        "--package-import-method=copy",
        "--store-dir",
        path.join(originalHome, "Library", "pnpm", "store"),
      ],
      { signal },
    );
  } catch (error) {
    const output = String(error?.stdout ?? "").concat("\n", String(error?.stderr ?? ""));
    if (output.includes("ERR_PNPM_NO_OFFLINE_TARBALL"))
      throw Object.assign(
        new Error(
          "The pinned pnpm cache is incomplete. Seed it from the frozen project lock before retrying automatic setup.",
        ),
        { code: "pnpm_offline_cache_miss", cause: error },
      );
    throw error;
  } finally {
    await fs.rm(home, { recursive: true, force: true });
  }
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
  { install } = {},
) {
  const frozen = await frozenAutomaticDependencyInputs(source);
  await privateDirectory(releases);
  const [taskStat, poolStat] = await Promise.all([fs.lstat(source), fs.lstat(releases)]);
  if (process.platform === "darwin" && taskStat.dev !== poolStat.dev)
    throw Error("The task and its automatic donor cache must be on the same volume");
  const id =
    frozen.manager +
    "-" +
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
    for (const name of frozen.files)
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
      for (const name of frozen.files) {
        const target = path.join(scratch, name);
        await fs.mkdir(path.dirname(target), { recursive: true, mode: 0o700 });
        await fs.writeFile(target, frozen.contents[name], {
          flag: "wx",
          mode: frozen.inputs[name].executable ? 0o700 : 0o600,
        });
      }
      signal.throwIfAborted();
      await (install ?? (frozen.manager === "pnpm" ? installPnpm : defaultInstaller))(
        scratch,
        signal,
      );
      signal.throwIfAborted();
      if (frozen.manager === "pnpm") await clearDanglingPnpmAliases(scratch);
      await assertDiskReserve(source, 8 * 1024 ** 3);
      await detachStagingHardlinks(scratch);
      const entries = await scanRelease(scratch);
      for (const name of frozen.files)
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
