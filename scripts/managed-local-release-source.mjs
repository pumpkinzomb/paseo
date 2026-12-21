// Exact isolated worktree preparation; normal git hooks remain enabled.
import fs from "node:fs/promises";
import { constants } from "node:fs";
import path from "node:path";
import { execFileSync, spawn } from "node:child_process";
import { createRequire } from "node:module";
import { verifyLocalSigningLab, verifyManagedSigningAttempt } from "./local-signing-attempts.mjs";
import { syncLocalReleaseVersion } from "./sync-local-release-version.mjs";
import { releasePackageManager } from "./isolated-lab.mjs";
import { withPinnedReleasePnpm } from "./release-pnpm.mjs";

const require = createRequire(import.meta.url);
const isRootPnpmLock = (file) => file === "pnpm-lock.yaml";
const allowedMetadataPath = /^(?:(?:packages\/[a-z0-9-]+|plugins)\/)?package(?:-lock)?\.json$/;
const revision = /^[a-f0-9]{40}$/;

function defaultGit(root, ...args) {
  return execFileSync("/usr/bin/git", ["--no-optional-locks", "-C", root, ...args], {
    encoding: "utf8",
    timeout: 180000,
    stdio: ["ignore", "pipe", "pipe"],
  });
}

export function readCommittedLocalRelease(
  root,
  buildVersion,
  predecessorRevision,
  git = defaultGit,
) {
  if (!revision.test(predecessorRevision))
    throw Error("Expected an exact installed predecessor revision");
  assertCleanRoot(root, git);
  const packageMetadata = JSON.parse(git(root, "show", "HEAD:packages/desktop/package.json"));
  const nextRevision = git(root, "rev-parse", "HEAD").trim();
  // Building a candidate does not authorize publication or installation.
  // Publication separately verifies the exact signed installed predecessor.
  // A historical Git object is not needed to compile this committed source.
  const sourceTree = git(root, "rev-parse", "HEAD^{tree}").trim();
  return {
    nextRevision,
    sourceTree,
    nextVersion: packageMetadata.version,
    buildVersion,
    predecessorRevision,
  };
}

function assertCleanRoot(root, git) {
  if (
    git(root, "rev-parse", "--show-toplevel").trim() !== root ||
    git(root, "status", "--porcelain")
  )
    throw Error("Managed release requires a clean isolated committed source");
}

function pathsFromGit(text) {
  return text.split("\0").filter(Boolean).sort();
}

export async function checkpointLocalReleaseVersion(
  { root, releaseVersion },
  { git = defaultGit, lab = verifyLocalSigningLab, sync = syncLocalReleaseVersion } = {},
) {
  const plan = await lab(root); // before any source write
  assertCleanRoot(root, git);
  const before = git(root, "rev-parse", "HEAD").trim();
  const changed = await sync({ repoRoot: root, expectedVersion: releaseVersion });
  const actual = pathsFromGit(git(root, "diff", "--name-only", "-z"));
  if (
    git(root, "rev-parse", "HEAD").trim() !== before ||
    git(root, "diff", "--cached", "--name-only", "-z") ||
    git(root, "ls-files", "-z", "--others", "--exclude-standard") ||
    !Array.isArray(changed.changedPaths) ||
    actual.some((file) => !allowedMetadataPath.test(file) && !isRootPnpmLock(file)) ||
    JSON.stringify(actual) !== JSON.stringify([...changed.changedPaths].sort())
  )
    throw Error("Version synchronization touched unexpected worktree state; no build was started");
  if (actual.length) {
    // --only isolates this commit even though the clean-lab and index were
    // checked. Do not bypass hooks or clean up a user/concurrent edit on error.
    git(
      root,
      "commit",
      "--only",
      "-m",
      `Prepare Paseo ${releaseVersion} local release`,
      "--",
      ...actual,
    );
    const actualCommit = pathsFromGit(
      git(root, "diff-tree", "--no-commit-id", "--name-only", "-r", "-z", "HEAD"),
    );
    if (
      git(root, "rev-parse", "HEAD^").trim() !== before ||
      JSON.stringify(actualCommit) !== JSON.stringify(actual)
    )
      throw Error("Version commit did not contain only the checked metadata changes");
  }
  assertCleanRoot(root, git);
  return { plan, synced: actual, revision: git(root, "rev-parse", "HEAD").trim() };
}

async function command(program, args, { cwd, env, logFile }) {
  const file = await fs.open(logFile, "wx", 0o600);
  try {
    const child = spawn(program, args, { cwd, env, stdio: ["ignore", file.fd, file.fd] });
    const status = await new Promise((resolve, reject) => {
      child.once("error", reject);
      child.once("close", resolve);
    });
    await file.sync();
    if (status !== 0)
      throw Error(`Local production build failed; retain ${path.basename(logFile)}`);
  } finally {
    await file.close();
  }
}

// pnpm can install the Electron JS package without running its binary installer.
export async function verifyLocalElectronDist(root) {
  const desktop = path.join(root, "packages/desktop/package.json");
  try {
    const wanted = JSON.parse(await fs.readFile(desktop, "utf8")).devDependencies.electron;
    const manifest = await fs.realpath(createRequire(desktop).resolve("electron/package.json"));
    const dist = await fs.realpath(path.join(path.dirname(manifest), "dist"));
    const binary = await fs.realpath(path.join(dist, "Electron.app/Contents/MacOS/Electron"));
    const inRoot = (candidate) => {
      const relative = path.relative(root, candidate);
      return (
        relative !== "" &&
        relative !== ".." &&
        !relative.startsWith(".." + path.sep) &&
        !path.isAbsolute(relative)
      );
    };
    const installed = JSON.parse(await fs.readFile(manifest, "utf8")).version;
    const version = (await fs.readFile(path.join(dist, "version"), "utf8"))
      .trim()
      .replace(/^v/, "");
    if (![manifest, dist, binary].every(inRoot) || installed !== wanted || version !== wanted)
      throw Error("Electron dependency escapes the lab or has the wrong version");
    const info = await fs.stat(binary);
    if (!info.isFile()) throw Error("Electron executable is not a regular file");
    await fs.access(binary, constants.X_OK);
    return { version, binary };
  } catch (cause) {
    throw Error(
      "Pinned macOS Electron executable is missing or invalid in this lab. Initialize the pinned Electron dependency before building.",
      { cause },
    );
  }
}

// A prepared dependency tree is required. These are fixed production build
// launches, no dependency installation, new dependency acquisition or runtime start.
export async function buildManagedProductionInputs({
  root,
  plan,
  approvalToken,
  ownedAttempt,
  diagnostics,
}) {
  if (!/^[a-f0-9]{32}$/.test(approvalToken) || plan.root !== root)
    throw Error("Production build requires the exact isolated lab plan");
  const lab = await verifyManagedSigningAttempt(root, ownedAttempt);
  if (lab.state !== plan.state || ownedAttempt.binding?.approvalToken !== approvalToken)
    throw Error("Exact isolated release attempt changed");
  await verifyLocalElectronDist(root);
  const logDir = path.join(ownedAttempt.attempt, "production");
  await fs.mkdir(logDir, { mode: 0o700 });
  const expo = require.resolve("expo/bin/cli");
  const relative = path.relative(root, await fs.realpath(expo));
  if (!relative || relative.startsWith("..") || path.isAbsolute(relative))
    throw Error("Expo CLI does not belong to the isolated dependency tree");
  const temp = path.join(ownedAttempt.attempt, "tmp");
  await fs.mkdir(temp, { mode: 0o700 });
  const env = {
    TMPDIR: temp,
    TMP: temp,
    TEMP: temp,
    PATH: process.env.PATH,
    HOME: process.env.HOME,
    LANG: process.env.LANG,
    CI: "1",
    EXPO_NO_DOTENV: "1",
    EXPO_NO_TELEMETRY: "1",
    npm_config_offline: "true",
    npm_config_audit: "false",
    npm_config_fund: "false",
  };
  const manager = releasePackageManager(
    JSON.parse(await fs.readFile(path.join(root, "package.json"), "utf8")),
  );
  const desktopMain =
    manager === "pnpm"
      ? ["--filter", "@getpaseo/desktop", "run", "build:main"]
      : ["run", "build:main", "--workspace=@getpaseo/desktop"];
  const steps = [
    [process.execPath, [path.join(root, "scripts/isolated-lab.mjs"), "build"], root, {}, "daemon"],
    [manager, ["run", "test:agent-regressions"], root, {}, "agent-regressions"],
    [manager, ["run", "build:app-deps"], root, {}, "app-deps"],
    [
      process.execPath,
      [expo, "export", "--platform", "web", "--max-workers", "1"],
      path.join(root, "packages/app"),
      { PASEO_WEB_PLATFORM: "electron" },
      "renderer",
    ],
    [manager, desktopMain, root, {}, "desktop-main"],
  ];
  const build = async (launchEnv) => {
    for (const [program, args, cwd, extraEnv, stage] of steps) {
      // Fixtures must not inherit the lab Git root. Long paths also exceed
      // macOS Unix socket limits for the Codex transport contract.
      const scratch =
        stage === "agent-regressions" && process.platform === "darwin"
          ? await fs.mkdtemp("/private/tmp/neko-regression-")
          : null;
      try {
        await command(program, args, {
          cwd,
          env: {
            ...launchEnv,
            ...extraEnv,
            ...(scratch && { TMPDIR: scratch, TMP: scratch, TEMP: scratch }),
          },
          logFile: path.join(diagnostics ?? logDir, `${stage}.log`),
        });
      } finally {
        if (scratch) await fs.rm(scratch, { recursive: true, force: true });
      }
    }
  };
  if (manager === "pnpm") await withPinnedReleasePnpm({ root, tempDirectory: temp, env }, build);
  else await build(env);
  return { logDir };
}
