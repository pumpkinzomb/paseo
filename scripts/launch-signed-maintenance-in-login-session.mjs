// Native maintenance keeps its existing exact-plan authority. Dispatch its
// verified staged app through the same macOS launcher as a normal app open,
// rather than inheriting a terminal or automation worker's login context.
import fs from "node:fs/promises";
import { constants } from "node:fs";
import { createHash } from "node:crypto";
import { execFile } from "node:child_process";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { setTimeout as delay } from "node:timers/promises";

const execute = promisify(execFile);
const tokenPattern = /^[0-9a-f]{32}$/;
const shaPattern = /^[0-9a-f]{64}$/;
const revisionPattern = /^[0-9a-f]{40}$/;
const requirement =
  '=anchor apple generic and identifier "sh.paseo.local" and certificate leaf[subject.OU] = "3S673N48Y4"';

export function loginSessionLaunchArgs(app, digest, out, err) {
  if (!shaPattern.test(digest) ||
      ![app, out, err].every((f) => path.isAbsolute(f) && f === path.normalize(f)) ||
      !app.endsWith("/Neko Agent.app") ||
      !tokenPattern.test(path.basename(path.dirname(app))) ||
      !path.dirname(path.dirname(app)).endsWith("/.paseo-installed/candidates") || out === err)
    throw Error("Exact signed maintenance launch required");
  return [
    "-n", "-g", "-j", "-a", app,
    "--stdout", out, "--stderr", err,
    "--args", `--paseo-installed-maintenance=apply:${digest}`,
  ];
}

export function verifyLoginSessionApplyResult(value, digest, revision) {
  if (value?.operation !== "apply" || value.state !== "complete" ||
      value.digest !== digest || value.revision !== revision)
    throw Error("Native maintenance completion is unconfirmed; inspect the journal, do not retry Apply");
  return value;
}

async function privateDirectory(dir) {
  const st = await fs.lstat(dir);
  if (!st.isDirectory() || st.uid !== process.getuid() ||
      (st.mode & 0o777) !== 0o700 || await fs.realpath(dir) !== dir)
    throw Error("Untrusted signed maintenance directory");
}
async function readPrivateText(file) {
  const fd = await fs.open(file, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try {
    const st = await fd.stat();
    if (!st.isFile() || st.uid !== process.getuid() || (st.mode & 0o777) !== 0o600 ||
        st.nlink !== 1 || st.size > 131072) throw Error("Untrusted authorized maintenance plan record");
    return await fd.readFile("utf8");
  } finally {
    await fd.close();
  }
}

export function verifyReviewedMaintenanceBytes(bytes, digest) {
  if (typeof bytes !== "string" || !shaPattern.test(digest) ||
      createHash("sha256").update(bytes).digest("hex") !== digest)
    throw Error("Reviewed maintenance plan bytes do not match the staged digest");
  const plan = JSON.parse(bytes);
  if (JSON.stringify(plan) !== bytes)
    throw Error("Reviewed maintenance plan must use the canonical byte encoding");
  return plan;
}

const inspectPlan = async (file, digest) =>
  verifyReviewedMaintenanceBytes(await readPrivateText(file), digest);

export function completedLoginSessionOutput(text, digest, revision) {
  // Ignore an in-flight last line; Electron publishes newline-terminated
  // JSON frames. A wait/progress frame is never a completion receipt.
  const frames = text.split("\n").slice(0, -1).filter((line) => line.trim());
  for (const line of frames) {
    const event = JSON.parse(line);
    if (event?.operation === "waiting-for-user-normal-shutdown") continue;
    if (event?.ok === false) {
      const conflict = /^Error: Maintenance waits for (?:mapped )?app\/runtime consumers? [0-9,]+$/.test(event.error);
      const reason = conflict ? event.error : "Native maintenance reported failure";
      throw Error(reason + ". Inspect the journal, do not retry Apply");
    }
    return verifyLoginSessionApplyResult(event, digest, revision);
  }
  return null;
}

export async function launchSignedMaintenanceInLoginSession(token, digest) {
  if (process.platform !== "darwin" || !tokenPattern.test(token) || !shaPattern.test(digest))
    throw Error("A macOS signed maintenance token and reviewed digest are required");
  const root = path.join(await fs.realpath(os.homedir()), ".paseo-installed");
  const staged = path.join(root, "candidates", token);
  const control = path.join(root, "maintenance-transactions-v1", token);
  const app = path.join(staged, "Neko Agent.app");
  await Promise.all([privateDirectory(root), privateDirectory(staged), privateDirectory(control)]);
  if (await fs.realpath(app) !== app) throw Error("Signed maintenance candidate path changed");
  const planFile = path.join(control, "approved-plan.json");
  const plan = await inspectPlan(planFile, digest);
  const revision = plan.candidate?.revision;
  if (plan.approval?.capability?.token !== token ||
      !revisionPattern.test(revision) || revision !== plan.approval.capability.nextRevision)
    throw Error("Reviewed maintenance plan does not match the staged candidate");
  await execute("/usr/bin/codesign", ["--verify", "--strict", "--deep", "-R", requirement, app],
    { timeout: 20000, maxBuffer: 65536 });
  await inspectPlan(planFile, digest);
  // Sole launch per packet. Preserve diagnostics when LaunchServices returns
  // an uncertain outcome, including timeout. The signed controller itself
  // independently verifies the ASAR, plan, shutdown and all ownership fences.
  // Keep diagnostics outside the strict transaction schema.
  const outputDir = path.join(staged, "login-session-apply");
  await fs.mkdir(outputDir, { mode: 0o700 });
  const stdout = path.join(outputDir, "stdout.json");
  const stderr = path.join(outputDir, "stderr.log");
  for (const file of [stdout, stderr]) await (await fs.open(file, "wx", 0o600)).close();
  // Never keep open -W alive with the candidate path in argv: the native
  // shutdown inventory would correctly see that reference and wait on itself.
  await execute("/usr/bin/open", loginSessionLaunchArgs(app, digest, stdout, stderr), {
    timeout: 15000, maxBuffer: 65536,
  });
  const deadline = Date.now() + 300000;
  while (Date.now() < deadline) {
    const value = completedLoginSessionOutput(await readPrivateText(stdout), digest, revision);
    if (value) return value;
    await delay(500);
  }
  throw Error("Native maintenance completion timed out; inspect the journal, do not retry Apply");
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  try {
    if (process.argv.length !== 4) throw Error("Usage: TOKEN REVIEWED_PLAN_SHA256");
    console.log(JSON.stringify(await launchSignedMaintenanceInLoginSession(...process.argv.slice(2))));
  } catch (error) {
    console.error(error instanceof Error ? error.message : "Native maintenance launch unconfirmed");
    process.exitCode = 1;
  }
}
