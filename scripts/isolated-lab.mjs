#!/usr/bin/env node
// Build/output separation, not an OS or agent security sandbox.
import { withPinnedReleasePnpm } from "./release-pnpm.mjs";
import fs from "node:fs";
import path from "node:path";
import net from "node:net";
import { spawn, execFileSync } from "node:child_process";
import {
  prepareDependencies,
  isDependencyInput,
  dependencyInputs,
  verifyDependencyEntries,
} from "./dev-update-dependencies.mjs";
import { publishManagedDependencyReceipt } from "./prepare-managed-worktree.mjs";
import {
  registerManagedDependencies,
  trustedLabMaintenanceContext,
} from "./managed-worktree-maintenance.mjs";
import { verifyRelease, hash, atomicJson } from "./dev-update-store.mjs";
import { randomUUID } from "node:crypto";
import { fileURLToPath } from "node:url";

export function inside(root, candidate) {
  const relative = path.relative(root, candidate);
  return (
    relative !== "" &&
    !relative.startsWith(`..${path.sep}`) &&
    relative !== ".." &&
    !path.isAbsolute(relative)
  );
}
function gitOutput(root, ...args) {
  return execFileSync("git", ["-C", root, ...args], { encoding: "utf8" }).trim();
}
function gitPath(root, flag) {
  return fs.realpathSync(gitOutput(root, "rev-parse", "--path-format=absolute", flag));
}
function isNativeTaskV1(root, metadata) {
  const keys = new Set([
    "version",
    "baseRefName",
    "reviewBaseSha",
    "baseRef",
    "changeRequestLookupTarget",
  ]);
  const target = metadata.changeRequestLookupTarget;
  if (
    metadata.version !== 1 ||
    Object.keys(metadata).some((key) => !keys.has(key)) ||
    !/^(?:[a-f0-9]{40}|[a-f0-9]{64})$/.test(metadata.reviewBaseSha ?? "") ||
    !target ||
    Object.keys(target).some((key) => !["headRef", "localBranchName"].includes(key))
  )
    return false;
  // Native task creation still emits v1. Require its pinned base to be a real
  // commit in both this task and its registered source base, not a copied marker.
  return (
    gitOutput(root, "rev-parse", `${metadata.reviewBaseSha}^{commit}`) === metadata.reviewBaseSha &&
    gitOutput(root, "merge-base", metadata.reviewBaseSha, metadata.baseRef) ===
      metadata.reviewBaseSha &&
    gitOutput(root, "merge-base", metadata.reviewBaseSha, "HEAD") === metadata.reviewBaseSha
  );
}
function matchesManagedTask(root, admin, record) {
  const marker = path.join(admin, "paseo", "worktree.json");
  if (
    fs.realpathSync(path.dirname(marker)) !== path.join(admin, "paseo") ||
    !fs.lstatSync(marker).isFile()
  )
    return false;
  const metadata = JSON.parse(fs.readFileSync(marker, "utf8"));
  const branch = path.basename(root);
  return (
    typeof metadata.baseRefName === "string" &&
    metadata.baseRefName.length > 0 &&
    metadata.baseRef === `refs/heads/${metadata.baseRefName}` &&
    metadata.changeRequestLookupTarget?.localBranchName === branch &&
    metadata.changeRequestLookupTarget?.headRef === branch &&
    record.split("\0").includes(`branch refs/heads/${branch}`) &&
    gitOutput(root, "symbolic-ref", "HEAD") === `refs/heads/${branch}` &&
    (metadata.version === 2 || isNativeTaskV1(root, metadata))
  );
}
function isRegisteredSourceWorktree(root, source, managedTask) {
  try {
    if (!fs.lstatSync(path.join(root, ".git")).isFile()) return false;
    const common = gitPath(source, "--git-common-dir");
    const admin = gitPath(root, "--git-dir");
    if (
      gitPath(root, "--show-toplevel") !== root ||
      gitPath(source, "--show-toplevel") !== source ||
      gitPath(root, "--git-common-dir") !== common ||
      !inside(path.join(common, "worktrees"), admin) ||
      fs.realpathSync(fs.readFileSync(path.join(admin, "gitdir"), "utf8").trim()) !==
        path.join(root, ".git")
    )
      return false;
    const records = gitOutput(source, "worktree", "list", "--porcelain", "-z").split("\0\0");
    const record = records.find((entry) => entry.split("\0").includes(`worktree ${root}`));
    if (!record) return false;
    if (!managedTask) return true;
    return matchesManagedTask(root, admin, record);
  } catch {
    return false;
  }
}
function validateManagedTaskIdentity(root, requestedRoot, manifest) {
  const source = manifest.projectSource;
  const taskRelative = typeof source === "string" ? path.relative(source, root) : "";
  const managedTask =
    /^\.dev\/tasks\/[a-z0-9]+\/task-[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}$/.test(
      taskRelative,
    );
  if (
    managedTask &&
    (requestedRoot !== root ||
      manifest.root !== root ||
      fs.realpathSync(source) !== source ||
      !manifest.protectedRoots.includes(source))
  )
    throw new Error("Lab identity mismatch");
  return managedTask;
}
export function resolvePlan(root, manifest) {
  const requestedRoot = path.resolve(root);
  root = fs.realpathSync(root);
  if (manifest.role !== "development-lab" || fs.realpathSync(manifest.root) !== root)
    throw new Error("Lab identity mismatch");
  const source = manifest.projectSource;
  const managedTask = validateManagedTaskIdentity(root, requestedRoot, manifest);
  for (const protectedRoot of manifest.protectedRoots) {
    const resolved = fs.realpathSync(protectedRoot);
    // Exempt only this source ancestor; every other protected root is still checked.
    if (
      source === resolved &&
      (root === path.join(resolved, ".dev", "lab") || managedTask) &&
      isRegisteredSourceWorktree(root, resolved, managedTask)
    )
      continue;
    if (root === resolved || inside(resolved, root) || inside(root, resolved))
      throw new Error("Lab overlaps a protected runtime/source");
  }
  const { daemonPort, metroPort } = manifest;
  for (const port of [daemonPort, metroPort])
    if (
      !Number.isInteger(port) ||
      port < 1024 ||
      port > 65535 ||
      [6767, 6768, 8081, 8082, 8084].includes(port)
    )
      throw new Error("Unsafe lab port");
  if (daemonPort === metroPort) throw new Error("Ports collide");
  const state = path.join(root, ".lab");
  return {
    root,
    state,
    home: path.join(state, "paseo-home"),
    userData: path.join(state, ".dev", "user-data"),
    daemonPort,
    metroPort,
    protectedRoots: manifest.protectedRoots.map((protectedRoot) => fs.realpathSync(protectedRoot)),
  };
}
// Only managed task metadata and Git registration earn the source-ancestor exemption.
export function managedLabTaskPlan(root, sourceRoot) {
  const file = path.join(root, ".lab-config.json"),
    info = fs.lstatSync(file);
  if (
    !info.isFile() ||
    info.nlink !== 1 ||
    info.uid !== process.getuid?.() ||
    info.size > 8192 ||
    fs.realpathSync(file) !== file
  )
    throw new Error("Managed lab manifest must be an owned canonical regular file");
  const state = path.join(root, ".lab");
  if (fs.lstatSync(state, { throwIfNoEntry: false }) && fs.realpathSync(state) !== state)
    throw new Error("Managed lab state alias");
  const manifest = JSON.parse(fs.readFileSync(path.join(root, ".lab-config.json"), "utf8"));
  if (manifest.projectSource !== sourceRoot || !validateManagedTaskIdentity(root, root, manifest))
    throw new Error("Only a registered managed lab task is eligible");
  const plan = resolvePlan(root, manifest);
  if (!isRegisteredSourceWorktree(root, sourceRoot, true))
    throw new Error("Managed lab task registration changed");
  return plan;
}

export function releasePackageManager(manifest) {
  const pin = manifest?.packageManager;
  if (!pin || /^npm@\d+\.\d+\.\d+$/.test(pin)) return "npm";
  if (/^pnpm@\d+\.\d+\.\d+$/.test(pin)) return "pnpm";
  throw new Error("Unsupported or unpinned release package manager");
}

export function assertLocalPaths(plan) {
  if (fs.existsSync(path.join(plan.root, ".dependencies-pruned.json")))
    throw new Error(
      "Disposable dependencies were reclaimed; restore the recorded verified copy before launching this lab",
    );
  for (const rel of [
    ".lab",
    ".lab/paseo-home",
    ".lab/.dev",
    ".lab/.dev/user-data",
    "node_modules",
    "packages",
    "packages/server/dist",
    "packages/client/dist",
    "packages/protocol/dist",
    "packages/desktop/dist",
  ]) {
    const candidate = path.join(plan.root, rel);
    if (fs.existsSync(candidate) && !inside(plan.root, fs.realpathSync(candidate)))
      throw new Error(`Path escapes lab: ${rel}`);
  }
  const links = path.join(plan.root, "node_modules/@getpaseo");
  if (fs.existsSync(links))
    for (const name of fs.readdirSync(links)) {
      if (!inside(plan.root, fs.realpathSync(path.join(links, name))))
        throw new Error(`Workspace dependency escapes lab: ${name}`);
    }
}
export function labEnv(plan, inherited) {
  const env = { ...inherited };
  for (const key of Object.keys(env))
    if (
      key.startsWith("PASEO_") ||
      key.startsWith("EXPO_") ||
      key === "ELECTRON_RUN_AS_NODE" ||
      key === "NODE_OPTIONS"
    )
      delete env[key];
  Object.assign(env, {
    PASEO_SELF_DEVELOPMENT_POLICY: JSON.stringify({
      labRoot: plan.root,
      protectedRoots: plan.protectedRoots,
    }),
    PASEO_ISOLATED_DEV: "1",
    PASEO_HOME: plan.home,
    PASEO_DEV_ROOT: plan.state,
    PASEO_DEV_MANAGED_HOME: "1",
    PASEO_LISTEN: `127.0.0.1:${plan.daemonPort}`,
    PASEO_DAEMON_ENDPOINT: `localhost:${plan.daemonPort}`,
    PASEO_DEV_DAEMON_ENDPOINT: `localhost:${plan.daemonPort}`,
    PASEO_ELECTRON_USER_DATA_DIR: plan.userData,
    EXPO_PORT: String(plan.metroPort),
    EXPO_DEV_URL: `http://localhost:${plan.metroPort}`,
    EXPO_PUBLIC_LOCAL_DAEMON: `localhost:${plan.daemonPort}`,
    EXPO_PUBLIC_PASEO_DEV_BUILD_LABEL: "isolated-lab",
    PATH: `${path.join(plan.root, "node_modules/.bin")}${path.delimiter}${inherited.PATH ?? ""}`,
  });
  return env;
}
export function freePort(port) {
  return new Promise((resolve, reject) => {
    const server = net.createServer();
    server.once("error", () => reject(new Error(`Lab port ${port} in use; nothing was stopped`)));
    server.listen(port, "127.0.0.1", () => server.close(resolve));
  });
}
function releasePreparationLock(fd, lock) {
  const owned = fs.fstatSync(fd);
  try {
    const current = fs.lstatSync(lock);
    if (current.dev === owned.dev && current.ino === owned.ino) fs.unlinkSync(lock);
  } catch (error) {
    if (error.code !== "ENOENT") throw error;
  } finally {
    fs.closeSync(fd);
  }
}

async function labMaintenanceContext(plan, manifest, releases, maintenanceRegistry) {
  return trustedLabMaintenanceContext(
    plan.root,
    manifest.projectSource,
    releases,
    maintenanceRegistry,
    plan.protectedRoots,
  );
}

function privateReceiptJson(file) {
  const stat = fs.lstatSync(file);
  if (
    !stat.isFile() ||
    stat.nlink !== 1 ||
    (stat.mode & 0o777) !== 0o600 ||
    fs.realpathSync(file) !== file ||
    stat.uid !== process.getuid?.() ||
    stat.size > 16 * 1024 ** 2
  )
    throw new Error("Unsafe preparation receipt authority");
  return JSON.parse(fs.readFileSync(file, "utf8"));
}
function assertLabReceiptAuthority(context, root, receipt, pendingFile) {
  const expected = hash(JSON.stringify(receipt));
  const registered = path.join(context.maintenanceRegistry, `${hash(root)}.json`);
  if (fs.lstatSync(pendingFile, { throwIfNoEntry: false })) {
    if (hash(JSON.stringify(privateReceiptJson(pendingFile))) !== expected)
      throw new Error("Pending preparation receipt was substituted");
  } else {
    const record = privateReceiptJson(registered);
    if (record.root !== root || record.receiptDigest !== expected)
      throw new Error("Registered preparation receipt was substituted");
  }
}
function clearLabReceiptAnchor(pendingFile, receipt) {
  if (!fs.lstatSync(pendingFile, { throwIfNoEntry: false })) return;
  if (hash(JSON.stringify(privateReceiptJson(pendingFile))) !== hash(JSON.stringify(receipt)))
    throw new Error("Pending preparation receipt changed");
  fs.unlinkSync(pendingFile);
}

async function verifiedLabPreparation(root, releases, donor, receiptFile, binding) {
  const info = fs.lstatSync(receiptFile);
  if (
    !info.isFile() ||
    info.nlink !== 1 ||
    (info.mode & 0o777) !== 0o600 ||
    info.uid !== process.getuid?.()
  )
    throw new Error("Unsafe preparation receipt");
  const receipt = JSON.parse(fs.readFileSync(receiptFile, "utf8"));
  if (
    receipt.schemaVersion !== 1 ||
    receipt.root !== root ||
    receipt.state ||
    !receipt.preparationId ||
    JSON.stringify(receipt.labPreparation) !== JSON.stringify(binding) ||
    JSON.stringify(receipt.donor) !== JSON.stringify(donor) ||
    JSON.stringify(receipt.inputs) !== JSON.stringify(await dependencyInputs(root))
  )
    throw new Error("Preparation receipt scope changed; explicit review required");
  const verified = await prepareDependencies({
    source: root,
    releases,
    donor,
    metadataEquivalentDependencies: Boolean(receipt.metadataEquivalence),
    minFreeBytes: 0,
    clone: async () => {},
  });
  if (hash(JSON.stringify(verified.entries)) !== hash(JSON.stringify(receipt.entries)))
    throw new Error("Preparation receipt donor changed");
  const donorRoot = (await verifyRelease(releases, donor.id, donor.digest)).root;
  await verifyDependencyEntries(root, receipt.entries, donorRoot);
  await (
    await import("./managed-worktree-retirement.mjs")
  ).exactDependencyTree(root, receipt.entries);
  return receipt;
}

async function prepareFreshLabDependencies({
  plan,
  releases,
  donor,
  metadataEquivalentDependencies,
  minFreeBytes,
  context,
  binding,
  receiptFile,
  pendingFile,
  prepare,
  register,
}) {
  if (fs.lstatSync(pendingFile, { throwIfNoEntry: false }))
    throw new Error("Unfinished preparation requires review before cloning");
  // Refuse partial/reclaimed installs and symlink aliases, not just collisions
  // with donor files. Never delete or silently repair an existing dependency tree.
  function inspect(dir) {
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
      if ([".git", ".lab"].includes(entry.name)) continue;
      const file = path.join(dir, entry.name);
      if (entry.name === "node_modules") {
        if (!entry.isDirectory() || fs.readdirSync(file).length)
          throw new Error("Dependency destinations must be empty real directories");
      } else if (entry.isDirectory()) inspect(file);
      else if (entry.isSymbolicLink() && !inside(plan.root, fs.realpathSync(file)))
        throw new Error("Lab source symlink escapes before dependency preparation");
    }
  }
  inspect(plan.root);
  const untracked = execFileSync("git", ["ls-files", "--others", "-z"], {
    cwd: plan.root,
    encoding: "utf8",
  });
  if (untracked.split("\0").some(isDependencyInput))
    throw new Error("Untracked dependency inputs must be reviewed and tracked first");
  const inputsBefore = JSON.stringify(await dependencyInputs(plan.root));
  const result = await prepare({
    source: plan.root,
    releases,
    donor,
    allowInstall: false,
    metadataEquivalentDependencies,
    minFreeBytes,
  });
  if (result.mode !== "reuse") throw new Error("Lab dependencies require verified reuse");
  if (JSON.stringify(await dependencyInputs(plan.root)) !== inputsBefore)
    throw new Error("Dependency inputs changed during preparation");
  if (!result.entries || result.donor?.id !== donor.id || result.donor?.digest !== donor.digest)
    throw new Error("Verified dependency entries or donor missing");
  if (fs.lstatSync(receiptFile, { throwIfNoEntry: false }))
    throw new Error("Preparation receipt appeared during cloning; review required");
  const preparedReceipt = await publishManagedDependencyReceipt(
    context,
    plan.root,
    result,
    {
      preparationId: randomUUID(),
      labPreparation: binding,
      ...(result.metadataEquivalence ? { metadataEquivalence: result.metadataEquivalence } : {}),
    },
    register,
    async (receipt) => {
      fs.mkdirSync(plan.state, { recursive: true, mode: 0o700 });
      await atomicJson(pendingFile, receipt);
    },
  );
  clearLabReceiptAnchor(pendingFile, preparedReceipt);
  if (result.metadataEquivalence) {
    fs.mkdirSync(path.join(plan.state), { recursive: true, mode: 0o700 });
    fs.writeFileSync(
      path.join(plan.state, "dependency-metadata-equivalence.json"),
      JSON.stringify({ donor: result.donor, ...result.metadataEquivalence }, null, 2),
      { flag: "wx", mode: 0o600 },
    );
  }
  return { mode: result.mode, donor: result.donor, root: plan.root };
}

export async function prepareLabDependencies(
  {
    root,
    releases,
    donor,
    maintenanceRegistry = process.env.PASEO_MANAGED_DEPENDENCY_REGISTRY,
    metadataEquivalentDependencies = false,
    minFreeBytes = 8 * 1024 ** 3,
  },
  { prepare = prepareDependencies, register = registerManagedDependencies } = {},
) {
  if (!donor?.id || !/^[a-f0-9]{64}$/.test(donor.digest ?? ""))
    throw new Error("Explicit sealed donor id and digest required");
  const manifest = JSON.parse(fs.readFileSync(path.join(root, ".lab-config.json"), "utf8"));
  const plan = resolvePlan(root, manifest);
  assertLocalPaths(plan);
  releases = fs.realpathSync(releases);
  if (plan.root === releases || inside(releases, plan.root) || inside(plan.root, releases))
    throw new Error("Lab overlaps release store");
  if (!plan.protectedRoots.length) throw new Error("Explicit protected runtime roots required");
  const context = await labMaintenanceContext(plan, manifest, releases, maintenanceRegistry);
  const lock = path.join(plan.root, ".dependency-preparation.lock");
  const fd = fs.openSync(lock, "wx", 0o600);
  try {
    const receiptFile = path.join(plan.root, ".managed-dependencies.json");
    const pendingFile = path.join(plan.state, "dependency-preparation-receipt.json");
    const rootStat = fs.lstatSync(plan.root);
    const binding = {
      rootIdentity: [rootStat.dev, rootStat.ino],
      maintenanceRegistry,
      releases,
      sourceRoot: manifest.projectSource,
      trustedConfigDigest: context.trustedLabContext.configDigest,
    };
    if (fs.lstatSync(receiptFile, { throwIfNoEntry: false })) {
      const receipt = await verifiedLabPreparation(
        plan.root,
        releases,
        donor,
        receiptFile,
        binding,
      );
      assertLabReceiptAuthority(context, plan.root, receipt, pendingFile);
      await register(context, plan.root, receipt);
      clearLabReceiptAnchor(pendingFile, receipt);
      return { mode: "already-prepared", donor, root: plan.root };
    }
    return await prepareFreshLabDependencies({
      plan,
      releases,
      donor,
      metadataEquivalentDependencies,
      minFreeBytes,
      context,
      binding,
      receiptFile,
      pendingFile,
      prepare,
      register,
    });
  } finally {
    releasePreparationLock(fd, lock);
  }
}

async function main() {
  const action = process.argv[2] ?? "check";
  const options = {};
  for (let i = 3; i < process.argv.length; i += 2) {
    const key = process.argv[i];
    if (key === "--metadata-equivalent-dependencies" && !options[key]) {
      options[key] = true;
      i -= 1;
      continue;
    }
    if (
      ![
        "--root",
        "--releases",
        "--dependency-release",
        "--dependency-digest",
        "--maintenance-registry",
      ].includes(key) ||
      !process.argv[i + 1] ||
      options[key]
    )
      throw new Error("Invalid or duplicate lab option");
    options[key] = process.argv[i + 1];
  }
  const root = path.resolve(
    options["--root"] ?? path.resolve(path.dirname(fileURLToPath(import.meta.url)), ".."),
  );
  if (action === "prepare-dependencies") {
    if (!options["--releases"]) throw new Error("Explicit --releases required");
    console.log(
      JSON.stringify(
        await prepareLabDependencies({
          root,
          maintenanceRegistry: options["--maintenance-registry"],
          metadataEquivalentDependencies: options["--metadata-equivalent-dependencies"] === true,
          releases: options["--releases"],
          donor: { id: options["--dependency-release"], digest: options["--dependency-digest"] },
        }),
        null,
        2,
      ),
    );
    return;
  }
  const manifest = JSON.parse(fs.readFileSync(path.join(root, ".lab-config.json"), "utf8"));
  const plan = resolvePlan(root, manifest);
  assertLocalPaths(plan);
  if (action === "check") {
    console.log(
      JSON.stringify(
        {
          ...plan,
          note: "No runtime processes started; no live data copied. Not a security sandbox.",
        },
        null,
        2,
      ),
    );
    return;
  }
  const commands = {
    build: ["run", "build:server"],
    desktop: ["run", "dev:desktop"],
    server: ["run", "dev:server"],
    app: ["run", "dev:app"],
  };
  if (!Object.hasOwn(commands, action)) throw new Error("Use check, build, desktop, server or app");
  if (action === "desktop")
    await Promise.all([freePort(plan.daemonPort), freePort(plan.metroPort)]);
  if (action === "server") await freePort(plan.daemonPort);
  if (action === "app") await freePort(plan.metroPort);
  fs.mkdirSync(plan.state, { recursive: true });
  const command = releasePackageManager(
    JSON.parse(fs.readFileSync(path.join(root, "package.json"), "utf8")),
  );
  const args = commands[action];
  const env = labEnv(plan, process.env);
  const run = (launchEnv) =>
    new Promise((resolve, reject) => {
      const child = spawn(command, args, { cwd: root, env: launchEnv, stdio: "inherit" });
      const interrupt = () => child.kill("SIGINT");
      const terminate = () => child.kill("SIGTERM");
      process.on("SIGINT", interrupt);
      process.on("SIGTERM", terminate);
      const cleanup = () => {
        process.off("SIGINT", interrupt);
        process.off("SIGTERM", terminate);
      };
      child.once("error", (error) => {
        cleanup();
        reject(error);
      });
      child.once("close", (status) => {
        cleanup();
        resolve(status ?? 1);
      });
    });
  process.exitCode =
    command === "pnpm"
      ? await withPinnedReleasePnpm({ root, tempDirectory: plan.state, env }, run)
      : await run(env);
}
if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url))
  main().catch((e) => {
    console.error(e.message);
    process.exitCode = 1;
  });
