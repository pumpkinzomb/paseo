#!/usr/bin/env node
// Explicit maintenance for this wrapper's own future attempts, never legacy outputs.
import * as fs from "node:fs/promises";
import { constants } from "node:fs";
import path from "node:path";
import os from "node:os";
import { spawn, execFile } from "node:child_process";
import { createHash } from "node:crypto";
import { createRequire } from "node:module";
import { promisify } from "node:util";
import { fileURLToPath } from "node:url";
import { resolvePlan, assertLocalPaths, labEnv, releasePackageManager } from "./isolated-lab.mjs";
import { processesUsing } from "./stopped-build-dependencies.mjs";
import { withPinnedReleasePnpm } from "./release-pnpm.mjs";

const exec = promisify(execFile);
const repoRoot = fileURLToPath(new URL("../", import.meta.url)).replace(/\/$/, "");
const idPattern = /^attempt-[A-Za-z0-9]{6}$/;
const hashPattern = /^[a-f0-9]{64}$/;
const minRetentionMs = 24 * 60 * 60 * 1000;
const bundleRelativePath = path.join("output", "mac-arm64", "Neko Agent.app");
const mainRelativePath = path.join("Contents", "MacOS", "Neko Agent");
const receiptName = "failed-signing.json";
const successEvidenceNames = ["managed-release-proof.json", "candidate.zip", ".paseo-installed"];
const reclaimRecordName = "failed-signing-reclaim.json";

function sha256(value) {
  return createHash("sha256").update(value).digest("hex");
}
function reclaimDigest(ownerBytes, failureBytes) {
  return sha256(JSON.stringify([sha256(ownerBytes), sha256(failureBytes)]));
}
function identity(stat) {
  return { dev: String(stat.dev), ino: String(stat.ino) };
}
function sameIdentity(stat, expected) {
  if (!stat || !expected) return false;
  const actual = identity(stat);
  return actual.dev === expected.dev && actual.ino === expected.ino;
}
function confined(root, candidate) {
  const relative = path.relative(root, candidate);
  return relative !== "" && !relative.startsWith("..") && !path.isAbsolute(relative);
}
async function inspect(file) {
  return fs.lstat(file, { bigint: true }).catch((err) => {
    if (err.code !== "ENOENT") throw err;
    return null;
  });
}
async function privateDirectory(dir) {
  const stat = await inspect(dir);
  if (
    !stat?.isDirectory() ||
    stat.uid !== BigInt(process.getuid()) ||
    (stat.mode & 0o777n) !== 0o700n ||
    (await fs.realpath(dir)) !== dir
  )
    throw new Error("Expected an owned, private, physical attempt directory");
  return stat;
}
async function readPrivate(file, maxBytes) {
  const handle = await fs.open(
    file,
    constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK,
  );
  try {
    const stat = await handle.stat({ bigint: true });
    if (
      !stat.isFile() ||
      stat.nlink !== 1n ||
      stat.uid !== BigInt(process.getuid()) ||
      (stat.mode & 0o777n) !== 0o600n ||
      stat.size > BigInt(maxBytes)
    )
      throw new Error("Unsafe private record");
    const bytes = Buffer.alloc(Number(stat.size) + 1);
    const { bytesRead } = await handle.read(bytes, 0, bytes.length, 0);
    const after = await handle.stat({ bigint: true });
    if (
      bytesRead !== Number(stat.size) ||
      !sameIdentity(await inspect(file), identity(stat)) ||
      after.mtimeNs !== stat.mtimeNs ||
      after.ctimeNs !== stat.ctimeNs
    )
      throw new Error("Private record changed");
    return bytes.subarray(0, bytesRead);
  } finally {
    await handle.close();
  }
}

export async function verifyLocalSigningLab(root) {
  const manifestPath = path.join(root, ".lab-config.json");
  const info = await inspect(manifestPath);
  if (
    !info?.isFile() ||
    info.uid !== BigInt(process.getuid()) ||
    info.nlink !== 1n ||
    info.mode & 0o022n ||
    info.size > 8192n ||
    (await fs.realpath(manifestPath)) !== manifestPath
  )
    throw new Error("Expected an owned physical lab manifest");
  const plan = resolvePlan(root, JSON.parse(await fs.readFile(manifestPath, "utf8")));
  if (plan.root !== root || !plan.protectedRoots.length) throw new Error("Unsafe lab scope");
  assertLocalPaths(plan);
  return plan;
}

function storeFor(plan) {
  return path.join(plan.state, "developer-id-attempts");
}
async function verifyLabState(plan) {
  const state = await inspect(plan.state);
  if (
    !state?.isDirectory() ||
    state.uid !== BigInt(process.getuid()) ||
    state.mode & 0o022n ||
    (await fs.realpath(plan.state)) !== plan.state
  )
    throw new Error("Expected a physical lab state directory");
}
async function verifyStore(plan) {
  await verifyLabState(plan);
  return privateDirectory(storeFor(plan));
}
function attemptFor(plan, id) {
  if (!idPattern.test(id)) throw new Error("Expected an exact managed attempt ID");
  return path.join(storeFor(plan), id);
}

// Fingerprint metadata, never follow symlinks while walking, refuse links out
// of the bundle or across filesystems. Timestamp changes invalidate the plan.
async function bundleSnapshot(bundle) {
  const root = await inspect(bundle);
  if (!root?.isDirectory() || (await fs.realpath(bundle)) !== bundle)
    throw new Error("Expected a physical failed bundle");
  const hash = createHash("sha256");
  const detachedHash = createHash("sha256");
  let files = 0;
  async function walk(file, relative) {
    const info = await fs.lstat(file, { bigint: true });
    if (
      info.uid !== BigInt(process.getuid()) ||
      info.dev !== root.dev ||
      (!info.isDirectory() && !info.isSymbolicLink() && (!info.isFile() || info.nlink !== 1n))
    )
      throw new Error("Unowned, shared or unsupported bundle entry");
    const symlink = info.isSymbolicLink() ? await fs.readlink(file) : null;
    if (
      symlink !== null &&
      (path.isAbsolute(symlink) || !confined(bundle, await fs.realpath(file)))
    )
      throw new Error("Bundle link escapes its owned root");
    const entry = [
      relative,
      symlink,
      identity(info),
      String(info.nlink),
      String(info.mode),
      String(info.size),
      String(info.mtimeNs),
    ];
    hash.update(JSON.stringify([...entry, String(info.ctimeNs)]));
    // Renaming the bundle changes its root ctime; descendants remain immutable.
    detachedHash.update(JSON.stringify([...entry, relative === "." ? "" : String(info.ctimeNs)]));
    if (!info.isDirectory()) {
      files++;
      return;
    }
    for (const name of (await fs.readdir(file)).sort())
      await walk(path.join(file, name), path.join(relative, name));
  }
  await walk(bundle, ".");
  return {
    identity: identity(root),
    fingerprint: hash.digest("hex"),
    detachedFingerprint: detachedHash.digest("hex"),
    files,
  };
}

export async function attemptInUse(attempt) {
  if (await processesUsing(attempt)) return true;
  try {
    // Unlike the command/cwd/exec scan, this also catches processes with a
    // regular open descriptor under our own small directory tree.
    const { stdout, stderr } = await exec(
      "/usr/sbin/lsof",
      ["-a", "-u", String(process.getuid()), "-t", "+D", attempt],
      { maxBuffer: 1024 ** 2 },
    );
    if (stderr) throw new Error("Attempt open-file scan unavailable");
    return stdout.split(/\s+/).some((pid) => pid && Number(pid) !== process.pid);
  } catch (error) {
    if (error.code === 1 && !error.stderr) {
      if (!error.stdout) return false;
      // Darwin lsof may list a known open file and still exit 1. Exact
      // positive evidence is enough to retain, never to authorize deletion.
      const pids = error.stdout.trim().split(/\s+/);
      if (pids.every((pid) => /^\d+$/.test(pid)) && pids.some((pid) => Number(pid) !== process.pid))
        return true;
    }
    throw new Error("Attempt open-file scan unavailable", { cause: error });
  }
}

async function isDefinitelyUnsigned(executable) {
  try {
    await exec("/usr/bin/codesign", ["--display", "--verbose=2", executable], { maxBuffer: 65536 });
    return false;
  } catch (error) {
    // Permission, trust, damaged Mach-O, and keychain/network errors do not
    // prove unsigned status. Match only the exact diagnostic for this file.
    return (
      error.code === 1 && error.stderr?.trim() === `${executable}: code object is not signed at all`
    );
  }
}

export function localBuilderLaunch(manifest, node, cli, builderArgs, detectedVersion) {
  const manager = releasePackageManager(manifest);
  if (manager === "npm") return { program: node, args: [cli, ...builderArgs] };
  const expected = manifest.packageManager.slice("pnpm@".length);
  if (detectedVersion?.trim() !== expected)
    throw new Error(
      `Release requires pnpm ${expected}; found ${detectedVersion?.trim() || "none"}`,
    );
  return { program: "pnpm", args: ["exec", node, cli, ...builderArgs] };
}

async function builder({ plan, output, buildVersion, log, env }) {
  const desktop = path.join(plan.root, "packages", "desktop");
  const cli = createRequire(path.join(desktop, "package.json")).resolve("electron-builder/cli.js");
  if (!confined(plan.root, await fs.realpath(cli))) throw new Error("Builder escapes lab");
  const manifest = JSON.parse(await fs.readFile(path.join(plan.root, "package.json"), "utf8"));
  const detected =
    releasePackageManager(manifest) === "pnpm"
      ? await exec("pnpm", ["--version"], { cwd: desktop, env, timeout: 10000 })
      : null;
  const { program, args } = localBuilderLaunch(
    manifest,
    process.execPath,
    cli,
    [
      "--config",
      "electron-builder.developer-id.cjs",
      "--mac",
      "dir",
      "--arm64",
      "--publish",
      "never",
      `--config.directories.output=${output}`,
      `--config.buildVersion=${buildVersion}`,
    ],
    detected?.stdout,
  );
  const child = spawn(program, args, { cwd: desktop, env, stdio: ["ignore", log.fd, log.fd] });
  // Stop only this child on an interrupt, and do not mark the result prunable.
  let interrupted = false;
  const interrupt = () => {
    interrupted = true;
    child.kill("SIGTERM");
  };
  process.on("SIGINT", interrupt);
  process.on("SIGTERM", interrupt);
  try {
    return await new Promise((resolve, reject) => {
      child.once("error", reject);
      child.once("close", (status, signal) => resolve({ status, signal, interrupted }));
    });
  } finally {
    process.off("SIGINT", interrupt);
    process.off("SIGTERM", interrupt);
  }
}

function normalExit(result) {
  return (
    Number.isInteger(result.status) && result.status >= 0 && !result.signal && !result.interrupted
  );
}

async function captureUnsignedFailure(attempt, unsigned, active) {
  const bundle = path.join(attempt, bundleRelativePath);
  const executable = path.join(bundle, mainRelativePath);
  const stat = await inspect(executable);
  if (!stat?.isFile() || (await fs.realpath(executable)) !== executable || (await active(attempt)))
    return null;
  const snapshot = await bundleSnapshot(bundle);
  if (!(await unsigned(executable))) return null;
  const checked = await bundleSnapshot(bundle);
  return exactBundle(snapshot, checked) ? checked : null;
}

function signingEnvironment(plan, predecessorRevision) {
  const env = labEnv(plan, process.env);
  for (const key of [
    "PASEO_SIGNING_TEAM_ID",
    "PASEO_SIGNING_IDENTITY",
    "PASEO_GOOGLE_DESKTOP_OAUTH_FILE",
    "NEKO_WEB_AUTHN_PROFILE",
    "PASEO_LOCAL_UPDATE_PREDECESSOR_REVISION",
  ]) {
    if (process.env[key] !== undefined) env[key] = process.env[key];
  }
  if (predecessorRevision) env.PASEO_LOCAL_UPDATE_PREDECESSOR_REVISION = predecessorRevision;
  return env;
}

/** Claim one private attempt before production/build/sign helpers can write into it. */
export async function createManagedSigningAttempt(root, binding = null) {
  const plan = await verifyLocalSigningLab(root);
  if (!(await inspect(plan.state))) await fs.mkdir(plan.state, { mode: 0o700 });
  await verifyLabState(plan);
  const store = storeFor(plan);
  if (!(await inspect(store))) await fs.mkdir(store, { mode: 0o700 });
  const storeIdentity = identity(await verifyStore(plan));
  const attempt = await fs.mkdtemp(path.join(store, "attempt-"));
  const id = path.basename(attempt);
  const attemptIdentity = identity(await privateDirectory(attempt));
  if (storeIdentity.dev !== attemptIdentity.dev) throw Error("Signing attempt changed volume");
  const proof = { schema: 1, root, id, attempt, storeIdentity, attemptIdentity, binding };
  const marker = await fs.open(path.join(attempt, "producer-ownership.json"), "wx", 0o600);
  try {
    await marker.writeFile(JSON.stringify(proof));
    await marker.sync();
  } finally {
    await marker.close();
  }
  for (const directory of [attempt, store]) {
    const handle = await fs.open(directory, "r");
    try {
      await handle.sync();
    } finally {
      await handle.close();
    }
  }
  return proof;
}

export async function verifyManagedSigningAttempt(root, owned) {
  const plan = await verifyLocalSigningLab(root);
  if (
    !owned ||
    owned.root !== root ||
    attemptFor(plan, owned.id) !== owned.attempt ||
    !sameIdentity(await verifyStore(plan), owned.storeIdentity) ||
    !sameIdentity(await privateDirectory(owned.attempt), owned.attemptIdentity) ||
    String(await readPrivate(path.join(owned.attempt, "producer-ownership.json"), 8192)) !==
      JSON.stringify(owned)
  )
    throw Error("Managed production attempt identity changed");
  return plan;
}

// Shell ancestors waiting on this exact invocation are not old writers.
async function priorReleaseWorktreeInUse(root) {
  const { stdout, stderr } = await exec("/bin/ps", ["-axo", "pid=,ppid="], {
    maxBuffer: 4 * 1024 * 1024,
  });
  if (stderr) throw Error("Release process ancestry unavailable");
  const relation = new Map(
    stdout
      .trim()
      .split("\n")
      .map((line) => line.trim().split(/\s+/).map(Number)),
  );
  const own = new Set([process.pid]);
  let cursor = process.pid;
  while (relation.has(cursor)) {
    const parent = relation.get(cursor);
    if (!parent || own.has(parent)) break;
    own.add(parent);
    cursor = parent;
  }
  if (own.size === 1) throw Error("Release process ancestry unavailable");
  return processesUsing(root, { excludePids: own });
}

/** Only issued under the physical producer lease before signing has started.
 * Keep the tiny ownership marker in quarantine so a crash mid-removal is
 * resumable without blessing an unrecognized path or deleting worktree files. */
export async function reclaimManagedPreSignAttempt(
  root,
  owned,
  assertHeld,
  { active = attemptInUse, rootInUse = priorReleaseWorktreeInUse } = {},
) {
  if (typeof assertHeld !== "function") throw Error("Exact release producer lease required");
  const plan = await verifyLocalSigningLab(root);
  const store = storeFor(plan),
    original = attemptFor(plan, owned.id);
  if (
    owned.root !== root ||
    owned.attempt !== original ||
    !sameIdentity(await verifyStore(plan), owned.storeIdentity)
  )
    throw Error("Unknown pre-sign attempt ownership");
  const quarantine = path.join(store, `reclaimed-pre-sign-${owned.id}`);
  const receipt = path.join(store, `reclaimed-pre-sign-${owned.id}.json`);
  const retired = JSON.stringify({ schema: 1, purpose: "retired-pre-sign-attempt", owned });
  const confirmRetired = async () => {
    if (String(await readPrivate(receipt, 8192)) !== retired)
      throw Error("Pre-sign retirement receipt changed");
  };
  const syncDir = async (file) => {
    const fd = await fs.open(file, "r");
    try {
      await fd.sync();
    } finally {
      await fd.close();
    }
  };
  const finishProven = async () => {
    await assertHeld();
    await confirmRetired();
    if (await inspect(original)) throw Error("Original pre-sign path reappeared");
    if (!(await inspect(quarantine))) return;
    if (!sameIdentity(await privateDirectory(quarantine), owned.attemptIdentity))
      throw Error("Pre-sign retirement quarantine changed");
    if (await active(quarantine)) throw Error("Quarantined pre-sign scratch is in use");
    const names = await fs.readdir(quarantine);
    if (names.length === 1 && names[0] === "producer-ownership.json") {
      if (
        String(await readPrivate(path.join(quarantine, names[0]), 8192)) !== JSON.stringify(owned)
      )
        throw Error("Pre-sign retirement marker changed");
      await fs.unlink(path.join(quarantine, names[0]));
      await syncDir(quarantine);
    } else if (names.length) throw Error("Pre-sign retirement quarantine is not empty");
    await fs.rmdir(quarantine);
    await syncDir(store);
  };
  const ownedPath = async (file) => {
    const s = await privateDirectory(file);
    if (
      !sameIdentity(s, owned.attemptIdentity) ||
      String(await readPrivate(path.join(file, "producer-ownership.json"), 8192)) !==
        JSON.stringify(owned)
    )
      throw Error("Pre-sign attempt changed before cleanup");
    return s;
  };
  const allowed = async (file) => {
    const names = await fs.readdir(file);
    if (names.some((name) => !["producer-ownership.json", "production", "tmp"].includes(name)))
      throw Error("Pre-sign attempt contains possible signing or foreign output");
    for (const name of ["production", "tmp"]) {
      const item = path.join(file, name);
      for (const f of await walkOwnedPreSignFiles(item, owned.attemptIdentity.dev)) {
        if (!confined(file, f)) throw Error("Pre-sign scratch escapes owned attempt");
      }
    }
  };
  await assertHeld();
  if (await rootInUse(root)) throw Error("Earlier release worktree may still be in use");
  if (await inspect(receipt)) {
    await finishProven();
    return;
  }
  const sourcePresent = Boolean(await inspect(original));
  const current = sourcePresent ? original : quarantine;
  await ownedPath(current);
  await allowed(current);
  if (await active(current)) throw Error("Earlier pre-sign scratch is still in use");
  if (sourcePresent) {
    if (await inspect(quarantine)) throw Error("Unexpected pre-sign quarantine already exists");
    await assertHeld();
    await ownedPath(original);
    await fs.rename(original, quarantine);
    const fd = await fs.open(store, "r");
    try {
      await fd.sync();
    } finally {
      await fd.close();
    }
  }
  for (const name of ["tmp", "production"]) {
    await assertHeld();
    await ownedPath(quarantine);
    await allowed(quarantine);
    if (await active(quarantine)) throw Error("Quarantined pre-sign scratch is in use");
    if (await inspect(original)) throw Error("Original pre-sign path reappeared");
    await fs.rm(path.join(quarantine, name), { recursive: true, force: true });
  }
  await ownedPath(quarantine);
  if (JSON.stringify(await fs.readdir(quarantine)) !== JSON.stringify(["producer-ownership.json"]))
    throw Error("Pre-sign retirement contains unexpected files");
  await writeDurableRecord(store, path.basename(receipt), retired);
  await finishProven();
}

async function walkOwnedPreSignFiles(file, dev) {
  let remaining = 60000;
  const found = [];
  async function walk(child) {
    const s = await inspect(child);
    if (!s) return;
    if (
      --remaining < 0 ||
      String(s.dev) !== dev ||
      s.uid !== BigInt(process.getuid()) ||
      !(s.isDirectory() || s.isFile() || s.isSymbolicLink())
    )
      throw Error("Untrusted pre-sign scratch entry");
    found.push(child);
    if (s.isDirectory())
      for (const name of await fs.readdir(child)) await walk(path.join(child, name));
  }
  await walk(file);
  return found;
}

async function writeDurableRecord(attempt, name, bytes) {
  const file = await fs.open(path.join(attempt, name), "wx", 0o600);
  try {
    await file.writeFile(bytes);
    await file.sync();
  } finally {
    await file.close();
  }
  const directory = await fs.open(attempt, "r");
  try {
    await directory.sync();
  } finally {
    await directory.close();
  }
}

async function assertNoReleaseEvidence(attempt) {
  for (const name of successEvidenceNames) {
    if (await inspect(path.join(attempt, name)))
      throw new Error("Attempt also contains release evidence; retain its output");
  }
}

function exactBundle(evidence, actual) {
  return (
    evidence?.identity?.dev === actual.identity.dev &&
    evidence.identity.ino === actual.identity.ino &&
    evidence.fingerprint === actual.fingerprint &&
    (evidence.detachedFingerprint === undefined ||
      evidence.detachedFingerprint === actual.detachedFingerprint) &&
    evidence.files === actual.files
  );
}

export async function runManagedSigning(
  root,
  buildVersion,
  {
    now = Date.now,
    run = builder,
    unsigned = isDefinitelyUnsigned,
    active = attemptInUse,
    autoReclaim = true,
    predecessorRevision,
    ownedAttempt,
  } = {},
) {
  if (!/^\d{8}\.\d+\.\d+$/.test(buildVersion))
    throw new Error("Expected an explicit build version");
  const claimed = ownedAttempt ?? (await createManagedSigningAttempt(root));
  const plan = await verifyManagedSigningAttempt(root, claimed);
  const { attempt, attemptIdentity, id } = claimed;
  const output = path.join(attempt, "output");
  await fs.mkdir(output, { mode: 0o700 });
  const log = await fs.open(path.join(attempt, "builder.log"), "wx", 0o600);
  const signingTemp = path.join(attempt, "signing-tmp");
  await fs.mkdir(signingTemp, { mode: 0o700 });
  const env = {
    ...signingEnvironment(plan, predecessorRevision),
    TMPDIR: signingTemp,
    TMP: signingTemp,
    TEMP: signingTemp,
  };
  let result;
  try {
    const manifest = JSON.parse(await fs.readFile(path.join(root, "package.json"), "utf8"));
    const invoke = (launchEnv) => run({ plan, output, log, env: launchEnv, buildVersion });
    result =
      releasePackageManager(manifest) === "pnpm"
        ? await withPinnedReleasePnpm({ root, tempDirectory: signingTemp, env }, invoke)
        : await invoke(env);
    await log.sync();
  } finally {
    await log.close();
  }
  if (normalExit(result) && result.status === 0)
    return { id, state: "build-complete", status: 0, output };
  // The normal producer may retire this private attempt immediately after a
  // terminal builder failure. Keep a bounded diagnostic in the supervisor log.
  try {
    const detail = await fs.open(
      path.join(attempt, "builder.log"),
      constants.O_RDONLY | constants.O_NOFOLLOW,
    );
    try {
      const { size } = await detail.stat();
      const tail = Buffer.alloc(Math.min(size, 8192));
      const { bytesRead } = await detail.read(
        tail,
        0,
        tail.length,
        Math.max(0, size - tail.length),
      );
      if (bytesRead > 0) console.error(tail.subarray(0, bytesRead).toString("utf8"));
    } finally {
      await detail.close();
    }
  } catch {
    // A diagnostic failure must not change failure ownership or cleanup behavior.
  }
  const retained = { id, state: "failure-retained", status: result.status || 1 };
  if (!normalExit(result)) return retained;
  if (claimed.binding?.approvalToken && Number.isSafeInteger(result.status) && result.status > 0)
    await writeDurableRecord(
      attempt,
      "terminal-builder-exit.json",
      JSON.stringify({ id, status: result.status }),
    );
  // Only a definitively unsigned bundle in our own newly-created attempt is
  // eligible; failed verification of a signed app never makes it disposable.
  const owned = await captureUnsignedFailure(attempt, unsigned, active);
  if (!owned) return retained;
  if (!sameIdentity(await privateDirectory(attempt), attemptIdentity))
    throw new Error("Signing attempt ownership changed");
  const bytes = JSON.stringify({
    schema: 1,
    id,
    failedAt: now(),
    exitStatus: result.status,
    attemptIdentity,
    bundle: owned,
  });
  await writeDurableRecord(attempt, receiptName, bytes);
  if (!autoReclaim) return { ...retained, state: "unsigned-failure-recorded" };
  try {
    const reclaim = await maintainSigning(
      root,
      id,
      {
        planDigest: reclaimDigest(JSON.stringify(claimed), bytes),
        freshIdentity: attemptIdentity,
      },
      { now, active },
    );
    return {
      ...retained,
      state:
        reclaim.state === "pruned" ? "unsigned-failure-reclaimed" : "unsigned-failure-recorded",
      reclaim,
    };
  } catch (error) {
    // Preserve failure/diagnostic status even when cleanup independently fails.
    return { ...retained, cleanupError: error.message };
  }
}

/** Retire only a terminal attempt claimed by the official producer. Current
 * app, update references and unknown output are never cleanup inputs. */
async function assertDiscardableVerificationFailure(attempt) {
  if (await inspect(path.join(attempt, "managed-release-proof.json")))
    throw Error("A proven release must use the normal unoffered retirement path");
  if (await inspect(path.join(attempt, ".paseo-installed")))
    throw Error("Enrolled attempt state belongs to the published retirement path");
  const load = async (name) =>
    JSON.parse(String(await readPrivate(path.join(attempt, name), 2048)));
  const intent = await load("verification-extract-cleanup-intent.json");
  const { state, ...result } = await load("verification-extract-cleanup-result.json");
  const scratch = path.join(attempt, "verified-extract");
  const zip = await inspect(path.join(attempt, "candidate.zip"));
  if (
    state !== "reclaimed" ||
    intent.schemaVersion !== 1 ||
    intent.outcome !== "verification-failed" ||
    JSON.stringify(result) !== JSON.stringify(intent) ||
    !hashPattern.test(intent.snapshot?.treeDigest ?? "") ||
    !sameIdentity(await privateDirectory(scratch), intent.extraction) ||
    (await fs.readdir(scratch)).length !== 0 ||
    !zip?.isFile() ||
    zip.isSymbolicLink() ||
    zip.nlink !== 1n ||
    zip.uid !== BigInt(process.getuid()) ||
    (zip.mode & 0o777n) !== 0o600n
  )
    throw Error("Release verification failure is not proven terminal");
}

export async function retireTerminalManagedAttempt(
  root,
  owned,
  reason,
  assertHeld,
  { userHome = os.homedir(), active = attemptInUse } = {},
) {
  if (
    typeof assertHeld !== "function" ||
    !["failed-signing", "discarded-unoffered", "discarded-verification-failed"].includes(reason)
  )
    throw Error("Exact terminal producer authority required");
  const plan = await verifyLocalSigningLab(root);
  const store = storeFor(plan),
    original = attemptFor(plan, owned.id);
  if (
    owned.root !== root ||
    owned.attempt !== original ||
    !sameIdentity(await verifyStore(plan), owned.storeIdentity)
  )
    throw Error("Unknown terminal release attempt");
  const token = owned.binding?.approvalToken;
  if (!/^[a-f0-9]{32}$/.test(token ?? "")) throw Error("Managed release token required");
  const quarantine = path.join(store, `retired-terminal-${owned.id}`);
  const receipt = path.join(store, `retired-terminal-${owned.id}.json`);
  const ownerBytes = JSON.stringify(owned);
  const recorded = JSON.stringify({
    schema: 1,
    reason,
    ownerSha256: sha256(ownerBytes),
    attemptIdentity: owned.attemptIdentity,
    token,
  });
  const verifyNoReferences = async () => {
    const installed = path.join(userHome, ".paseo-installed");
    for (const name of [
      `candidates/${token}`,
      `version-references-v1/${token}.json`,
      `maintenance-transactions-v1/${token}`,
      `published-scratch-retirements-v1/${token}.json`,
    ])
      if (await inspect(path.join(installed, name)))
        throw Error("Release is referenced by installed state");
    for (const name of [
      "approved-update.json",
      "applied-handoff-v1.json",
      "daemon-update-v1/approval.json",
    ]) {
      const file = path.join(installed, name);
      if (!(await inspect(file))) continue;
      const row = JSON.parse(String(await readPrivate(file, 65536)));
      if ((row.capability?.token ?? row.token) === token)
        throw Error("Release is current or approved");
    }
  };
  await assertHeld();
  await verifyNoReferences();
  if (!(await inspect(receipt))) {
    await verifyManagedSigningAttempt(root, owned);
    if (await active(original)) throw Error("Terminal release attempt is in use");
    if (reason === "failed-signing") {
      await assertNoReleaseEvidence(original);
      const failure = JSON.parse(
        String(await readPrivate(path.join(original, "terminal-builder-exit.json"), 2048)),
      );
      if (failure.id !== owned.id || !Number.isSafeInteger(failure.status) || failure.status <= 0)
        throw Error("Builder termination is unverified");
    } else if (reason === "discarded-verification-failed") {
      if (!owned.binding.request) throw Error("Expected an exact verification request");
      await assertDiscardableVerificationFailure(original);
    } else {
      const proof = JSON.parse(
        String(await readPrivate(path.join(original, "managed-release-proof.json"), 131072)),
      );
      const zip = await inspect(path.join(original, "candidate.zip"));
      if (
        !owned.binding.request ||
        proof.signed !== true ||
        proof.artifact?.token !== token ||
        proof.artifact?.nextRevision !== owned.binding.request.nextRevision ||
        proof.request?.buildVersion !== owned.binding.request.buildVersion ||
        !hashPattern.test(proof.archive?.sha256 ?? "") ||
        !zip?.isFile() ||
        zip.isSymbolicLink() ||
        zip.nlink !== 1n ||
        !sameIdentity(zip, proof.archiveIdentity)
      )
        throw Error("Superseded release proof is unverified");
    }
    await writeDurableRecord(store, path.basename(receipt), recorded);
  }
  if (String(await readPrivate(receipt, 8192)) !== recorded)
    throw Error("Terminal retirement receipt changed");
  if (await inspect(original)) {
    await verifyManagedSigningAttempt(root, owned);
    if ((await active(original)) || (await inspect(quarantine)))
      throw Error("Terminal release attempt cannot be isolated");
    await assertHeld();
    await verifyNoReferences();
    await fs.rename(original, quarantine);
  }
  if (await inspect(quarantine)) {
    if (
      !sameIdentity(await privateDirectory(quarantine), owned.attemptIdentity) ||
      (await active(quarantine))
    )
      throw Error("Terminal release quarantine changed or is in use");
    await assertHeld();
    await verifyNoReferences();
    await fs.rm(quarantine, { recursive: true });
  }
  return { state: "retired", reason };
}

/** For an interrupted lease after terminal retirement but before its active slot cleared. */
export async function readSigningTerminalReason(owned) {
  try {
    const receipt = JSON.parse(
      String(
        await readPrivate(
          path.join(path.dirname(owned.attempt), `retired-terminal-${owned.id}.json`),
          2048,
        ),
      ),
    );
    if (!["failed-signing", "discarded-verification-failed"].includes(receipt.reason))
      throw Error("Unexpected active producer terminal state");
    return receipt.reason;
  } catch (error) {
    if (error.code === "ENOENT") return null;
    throw error;
  }
}

export function inspectOrPruneSigning(root, id, { planDigest } = {}, dependencies = {}) {
  return maintainSigning(root, id, { planDigest }, dependencies);
}

async function assertDetachedFailure({ discarded, checked, active, attempt, receipt }) {
  const detached = await inspect(discarded);
  if (
    !detached?.isDirectory() ||
    !sameIdentity(detached, checked.bundleIdentity) ||
    (await fs.realpath(discarded)) !== discarded ||
    (await active(attempt))
  )
    throw new Error("Detached bundle ownership changed or attempt became active");
  await assertNoReleaseEvidence(attempt);
  if (
    !sameIdentity(await privateDirectory(attempt), checked.attemptIdentity) ||
    sha256(await readPrivate(receipt, 4096)) !== checked.receiptDigest ||
    sha256(await readPrivate(path.join(attempt, "producer-ownership.json"), 8192)) !==
      checked.ownerDigest ||
    (await bundleSnapshot(discarded)).detachedFingerprint !== checked.detachedFingerprint
  )
    throw new Error("Detached failed bundle or receipt changed during prune");
}

async function maintainSigning(
  root,
  id,
  { planDigest, freshIdentity },
  { now = Date.now, active = attemptInUse } = {},
) {
  if (planDigest !== undefined && !hashPattern.test(planDigest))
    throw new Error("Exact dry-run plan digest required");
  const plan = await verifyLocalSigningLab(root);
  await verifyStore(plan);
  const attempt = attemptFor(plan, id);
  const bundle = path.join(attempt, bundleRelativePath);
  const discarded = path.join(attempt, "reclaimed-bundle.pending");
  const lock = path.join(attempt, "prune.lock");
  const receipt = path.join(attempt, receiptName);
  async function eligible() {
    const attemptStat = await privateDirectory(attempt);
    if (await inspect(discarded)) throw new Error("Uncertain interrupted prune");
    if (!(await inspect(receipt)))
      return { id, state: "retained", reason: "no-owned-unsigned-failure" };
    const ownerPath = path.join(attempt, "producer-ownership.json");
    const ownerBytes = await readPrivate(ownerPath, 8192);
    const owner = JSON.parse(ownerBytes.toString());
    if (owner.id !== id || owner.attempt !== attempt)
      throw new Error("Failed attempt ownership names another attempt");
    await verifyManagedSigningAttempt(root, owner);
    const bytes = await readPrivate(receipt, 4096);
    const evidence = JSON.parse(bytes.toString());
    if (
      evidence.schema !== 1 ||
      evidence.id !== id ||
      !sameIdentity(attemptStat, evidence.attemptIdentity) ||
      !Number.isSafeInteger(evidence.failedAt) ||
      evidence.failedAt <= 0 ||
      (evidence.exitStatus !== undefined &&
        (!Number.isInteger(evidence.exitStatus) || evidence.exitStatus <= 0))
    )
      throw new Error("Invalid attempt receipt");
    if (!(await inspect(bundle))) return { id, state: "retained", reason: "no-bundle" };
    await assertNoReleaseEvidence(attempt);
    if (await inspect(path.join(attempt, reclaimRecordName)))
      throw new Error("Previously reclaimed attempt has unexpected output");
    if (!sameIdentity(attemptStat, freshIdentity) && now() - evidence.failedAt < minRetentionMs)
      return { id, state: "retained", reason: "retention-window" };
    if (await active(attempt)) return { id, state: "retained", reason: "attempt-in-use" };
    const current = await bundleSnapshot(bundle);
    if (!exactBundle(evidence.bundle, current))
      throw new Error("Failed bundle changed since signing attempt");
    return {
      id,
      state: "eligible",
      files: current.files,
      digest: reclaimDigest(ownerBytes, bytes),
      receiptDigest: sha256(bytes),
      bundleIdentity: current.identity,
      detachedFingerprint: current.detachedFingerprint,
      attemptIdentity: identity(attemptStat),
      ownerDigest: sha256(ownerBytes),
    };
  }
  if (await inspect(lock)) throw new Error("Attempt has an active or uncertain prune lock");
  if (planDigest === undefined) return eligible();
  const handle = await fs.open(lock, "wx", 0o600);
  const lockIdentity = identity(await handle.stat({ bigint: true }));
  try {
    const checked = await eligible();
    if (checked.state !== "eligible") return checked;
    if (checked.digest !== planDigest) throw new Error("Dry-run plan digest changed");
    if (!sameIdentity(await privateDirectory(attempt), checked.attemptIdentity))
      throw new Error("Failed attempt changed during prune");
    await assertNoReleaseEvidence(attempt);
    await fs.rename(bundle, discarded);
    await assertDetachedFailure({ discarded, checked, active, attempt, receipt });
    // A crash or error leaves the exact tombstone for separate review; never
    // resume against a guessed path or remove the attempt or original log.
    await fs.rm(discarded, { recursive: true });
    await writeDurableRecord(
      attempt,
      reclaimRecordName,
      JSON.stringify({
        schema: 1,
        id,
        planDigest: checked.digest,
        receiptDigest: checked.receiptDigest,
        bundleIdentity: checked.bundleIdentity,
        detachedFingerprint: checked.detachedFingerprint,
        terminal: "unsigned-signing-failure",
        state: "pruned",
      }),
    );
    return { ...checked, state: "pruned" };
  } finally {
    await handle.close();
    if (sameIdentity(await inspect(lock), lockIdentity)) await fs.unlink(lock);
  }
}

async function main([command, id, digest, ...extra]) {
  if (command === "build")
    throw Error(
      "Direct signing is retired. Use prepare-managed-local-release.mjs prepare so the exact build is shared and verified.",
    );
  if (
    extra.length ||
    !id ||
    !["dry-run", "prune"].includes(command) ||
    (command === "prune") !== (digest !== undefined)
  )
    throw Error("Use dry-run ATTEMPT_ID | prune ATTEMPT_ID PLAN_SHA256");
  const result = await inspectOrPruneSigning(repoRoot, id, { planDigest: digest });
  console.log(JSON.stringify(result, null, 2));
}
if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url))
  main(process.argv.slice(2)).catch((error) => {
    console.error(error.message);
    process.exitCode = 1;
  });
