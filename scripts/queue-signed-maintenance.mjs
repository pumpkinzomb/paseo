import { execFile } from "node:child_process";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { setTimeout as wait } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import {
  launchSignedMaintenanceInLoginSession,
  verifyReviewedMaintenanceBytes,
} from "./launch-signed-maintenance-in-login-session.mjs";

const exec = promisify(execFile);
const source = fileURLToPath(import.meta.url);
const teamRequirement =
  '=anchor apple generic and identifier "sh.paseo.local" and certificate leaf[subject.OU] = "3S673N48Y4"';

function list(value, name) {
  if (!Array.isArray(value)) throw Error(`Unconfirmed ${name} inventory`);
  return value;
}

export function updateBlocker({ agents, permits, terminals }) {
  const rows = list(agents, "session");
  const terminalRows = list(terminals, "terminal");
  if (terminalRows.length) return { kind: "terminals", count: terminalRows.length };
  const pending = list(permits, "approval");
  if (pending.length) return { kind: "pending approval", count: pending.length };
  const running = rows.filter(
    (row) =>
      ["running", "starting", "initializing", "waiting"].includes(row.status) ||
      row.thinking === true ||
      row.pendingPrompts?.length ||
      row.pendingPermissions?.length,
  );
  if (running.length) return { kind: "active sessions", count: running.length };
  return null;
}

const ids = (rows) => rows.map(({ id }) => id).sort();

export async function finishQueuedMaintenance(port) {
  await port.preflight();
  let previous = "";
  while (true) {
    await port.assertCurrentPlan();
    const inventory = await port.inventory();
    const blocker = updateBlocker(inventory);
    if (!blocker) {
      const before = ids(inventory.agents);
      await port.requestNormalQuit();
      if (await port.daemonRunning()) {
        const afterQuit = await port.inventory();
        const blockerAfterQuit = updateBlocker(afterQuit);
        if (blockerAfterQuit || JSON.stringify(ids(afterQuit.agents)) !== JSON.stringify(before)) {
          await port.open();
          throw Error("Work changed before shutdown; did not apply the update");
        }
        await port.stopNormally();
      }
      const result = await port.applyExactlyOnce();
      await port.open();
      await port.verify(result, before);
      return result;
    }
    const detail = JSON.stringify(blocker);
    if (detail !== previous) port.report({ state: "waiting", ...blocker });
    previous = detail;
    if (!(await port.waitForChange())) throw Error(`Deferred before shutdown: ${blocker.kind}`);
  }
}

function validateArguments(token, digest) {
  if (
    process.platform !== "darwin" ||
    !/^[a-f0-9]{32}$/.test(token) ||
    !/^[a-f0-9]{64}$/.test(digest)
  )
    throw Error("A macOS signed maintenance token and reviewed digest are required");
}

async function privateDir(dir, create = false) {
  if (create)
    await fs.mkdir(dir, { mode: 0o700 }).catch((error) => {
      if (error.code !== "EEXIST") throw error;
    });
  const stat = await fs.lstat(dir);
  if (
    !stat.isDirectory() ||
    stat.uid !== process.getuid() ||
    (stat.mode & 0o777) !== 0o700 ||
    (await fs.realpath(dir)) !== dir
  ) {
    throw Error("Untrusted queue directory");
  }
}

async function exactPlan(token, digest) {
  validateArguments(token, digest);
  const home = await fs.realpath(os.homedir());
  const root = path.join(home, ".paseo-installed");
  const control = path.join(root, "maintenance-transactions-v1", token);
  await privateDir(root);
  await privateDir(control);
  const file = path.join(control, "approved-plan.json");
  const stat = await fs.lstat(file);
  if (
    !stat.isFile() ||
    stat.uid !== process.getuid() ||
    stat.nlink !== 1 ||
    (stat.mode & 0o777) !== 0o600 ||
    stat.size > 131072
  )
    throw Error("Untrusted exact maintenance plan");
  const plan = verifyReviewedMaintenanceBytes(await fs.readFile(file, "utf8"), digest);
  const original = plan.approval?.capability?.original;
  if (
    plan.approval?.capability?.token !== token ||
    original?.uid !== process.getuid() ||
    typeof original.home !== "string" ||
    !path.isAbsolute(original.home) ||
    !/^[0-9a-f]{40}$/.test(plan.candidate?.revision ?? "")
  )
    throw Error("Maintenance plan does not match the installed owner or candidate");
  return { home, root, control, plan, original };
}

function report(value) {
  process.stdout.write(JSON.stringify(value) + "\n");
}

// A producer may be a detached clone with a temporary origin. Check the
// canonical checkout and the actual fork before creating any maintenance job.
export async function assertPublishedMain(revision, repository, runGit = exec) {
  const git = async (...args) =>
    (
      await runGit("/usr/bin/git", ["-C", repository, ...args], {
        timeout: 30000,
        env: { ...process.env, GIT_TERMINAL_PROMPT: "0" },
      })
    ).stdout.trim();
  const allowed = new Set([
    "https://github.com/pumpkinzomb/paseo.git",
    "git@github.com:pumpkinzomb/paseo.git",
  ]);
  for (const flags of [[], ["--push"]]) {
    if (!allowed.has(await git("remote", "get-url", ...flags, "--all", "origin")))
      throw Error("Use the canonical Paseo fork checkout for release publication");
  }
  const ref = "refs/heads/main";
  if (
    !/^[0-9a-f]{40}$/.test(revision) ||
    (await git("rev-parse", "--verify", ref)) !== revision ||
    (await git("ls-remote", "--exit-code", "origin", ref)) !== revision + "\t" + ref
  )
    throw Error("Publish the verified candidate on local and remote main before deployment");
}

// The bundled CLI maps the very runtime being exchanged. Until the native
// job finishes, observe only complete records in its private status file.
export async function waitForQueuedResult(readStatus, revision, pause = wait, timeoutMs = 1800000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const lines = (await readStatus()).split("\n").slice(0, -1);
    for (const line of lines) {
      if (!line.trim()) continue;
      const event = JSON.parse(line);
      if (event.state === "failed") throw Error(event.message || "Maintenance failed");
      if (event.state !== "complete") continue;
      if (event.revision !== revision) throw Error("Unexpected installed revision");
      return event;
    }
    await pause(1000);
  }
  throw Error("Installation still unconfirmed. Inspect the queued job without retrying Apply.");
}

async function queue(token, digest, observe) {
  const { root, home, plan } = await exactPlan(token, digest);
  await assertPublishedMain(
    plan.candidate.revision,
    process.env.PASEO_RELEASE_REPOSITORY ?? path.join(home, "workspaces", "paseo"),
  );
  const jobs = path.join(root, "self-update-jobs-v1");
  await privateDir(jobs, true);
  const handle = `${token}-${digest.slice(0, 12)}`;
  const job = path.join(jobs, handle);
  await fs.mkdir(job, { mode: 0o700 });
  const stdout = path.join(job, "status.jsonl");
  const stderr = path.join(job, "stderr.log");
  await Promise.all(
    [stdout, stderr].map((file) => fs.writeFile(file, "", { mode: 0o600, flag: "wx" })),
  );
  const runner = path.join(job, path.basename(source));
  await Promise.all(
    [source, path.join(path.dirname(source), "launch-signed-maintenance-in-login-session.mjs")].map(
      (file) => fs.copyFile(file, path.join(job, path.basename(file))),
    ),
  );
  const label = `sh.paseo.signed-maintenance.${token}`;
  await exec(
    "/bin/launchctl",
    [
      "asuser",
      String(process.getuid()),
      "/bin/launchctl",
      "submit",
      "-l",
      label,
      "-o",
      stdout,
      "-e",
      stderr,
      "--",
      process.execPath,
      runner,
      "run",
      token,
      digest,
    ],
    { timeout: 15000 },
  );
  report({ state: "queued", statusFile: stdout });
  if (observe) {
    report(await waitForQueuedResult(() => fs.readFile(stdout, "utf8"), plan.candidate.revision));
  }
}

// launchctl submit can restart a failed process. Claim each job once before
// even inspecting the bundles: repeated codesign processes block later swaps.
// A crash leaves the claim in place for explicit journal-based recovery.
export async function runSubmittedOnce(job, execute) {
  try {
    await fs.mkdir(path.join(job, "started"), { mode: 0o700 });
  } catch (error) {
    if (error.code === "EEXIST") return;
    throw error;
  }
  return execute();
}

// Launching the signed installer also registers Neko Agent.app under the live
// bundle ID. Refresh only this update's paths, never the user's entire registry.
export async function refreshInstalledRegistration(app, candidate, runCommand = exec) {
  const tool =
    "/System/Library/Frameworks/CoreServices.framework/Frameworks/LaunchServices.framework/Support/lsregister";
  const warnings = [];
  for (const [flag, bundle] of [
    ["-u", candidate],
    ["-f", app],
  ]) {
    try {
      await runCommand(tool, [flag, bundle], { timeout: 10000 });
    } catch {
      // A missing LaunchServices tool or stale entry must never trigger a second Apply.
      warnings.push(flag === "-u" ? "unregister-candidate" : "register-installed");
    }
  }
  return warnings;
}

export async function bookInstallation(home) {
  const base = path.join(home, "Documents", "Paseo");
  const app = path.join(base, "Neko Agent.app");
  const legacy = path.join(base, "Paseo.app");
  const inspect = async (file) => {
    const stat = await fs.lstat(file).catch((err) => {
      if (err.code !== "ENOENT") throw err;
    });
    if (!stat) return null;
    if (!stat.isDirectory() || (await fs.realpath(file)) !== file || stat.uid !== process.getuid())
      throw Error("Unexpected installation path");
    return stat;
  };
  const previous = await inspect(legacy);
  const current = await inspect(app);
  if (!!current === !!previous) throw Error("Expected exactly one installed app");
  const source = previous ? legacy : app;
  const identity = previous ?? current;
  return {
    source,
    app,
    async migrateAfterQuit() {
      const stat = await inspect(source);
      if (stat?.ino !== identity.ino || stat.dev !== identity.dev)
        throw Error("Installation changed during quit");
      if (!previous) return;
      if (await inspect(app)) throw Error("New installation already exists");
      await exec("/bin/mv", ["-n", legacy, app]);
      if ((await inspect(app))?.ino !== previous.ino || (await inspect(legacy)))
        throw Error("Cannot confirm installed app rename");
    },
  };
}

async function run(token, digest) {
  const { home, root, control, plan, original } = await exactPlan(token, digest);
  const install = await bookInstallation(home);
  const { app } = install;
  let active = install.source;
  const candidate = path.join(root, "candidates", token, "Neko Agent.app");
  const name = (
    await exec("/usr/bin/plutil", [
      "-extract",
      "CFBundleExecutable",
      "raw",
      "-o",
      "-",
      path.join(active, "Contents/Info.plist"),
    ])
  ).stdout.trim();
  if (!["Paseo", "Neko Agent"].includes(name)) throw Error("Unexpected installed executable");
  const executable = path.join(active, "Contents", "MacOS", name);
  for (const bundle of [active, candidate]) {
    await exec(
      "/usr/bin/codesign",
      ["--verify", "--strict", "--deep", "-R", teamRequirement, bundle],
      { timeout: 20000 },
    );
  }
  const cliJson = async (...args) =>
    JSON.parse(
      (
        await exec(
          path.join(active, "Contents/Resources/bin/paseo"),
          [...args, "--home", original.home, "--json"],
          {
            timeout: 32000,
            maxBuffer: 4 * 1024 * 1024,
          },
        )
      ).stdout,
    );
  const fixtures = async () => {
    const [agents, permits, terminals] = await Promise.all([
      cliJson("agent", "ls", "--global", "--all"),
      cliJson("permit", "ls"),
      cliJson("terminal", "ls", "--all"),
    ]);
    return { agents, permits, terminals };
  };
  const appPids = async () =>
    (await exec("/bin/ps", ["-axo", "pid=,uid=,comm="])).stdout
      .split("\n")
      .map((line) => /^\s*(\d+)\s+(\d+)\s+(.+)$/.exec(line))
      .filter((match) => match && Number(match[2]) === original.uid && match[3] === executable)
      .map((match) => Number(match[1]));
  const deadline = Date.now() + 10 * 60_000;
  const open = () => exec("/usr/bin/open", [active], { timeout: 15000 });
  await finishQueuedMaintenance({
    report,
    async preflight() {
      const { stdout } = await exec(
        process.execPath,
        [path.join(candidate, "Contents/Resources/neko-dependencies.cjs")],
        { timeout: 320000 },
      );
      report({ dependencies: JSON.parse(stdout) });
    },
    async assertCurrentPlan() {
      await exactPlan(token, digest);
      if ((await fs.readFile(path.join(root, "daemon.json"), "utf8")) !== plan.registration.bytes)
        throw Error("Daemon changed while waiting; a new exact plan is required");
      if ((await fs.readdir(control)).sort().join(",") !== "approved-plan.json")
        throw Error("This plan already started; inspect its journal");
    },
    inventory: fixtures,
    async waitForChange() {
      await wait(2500);
      return Date.now() < deadline;
    },
    async requestNormalQuit() {
      // The installed app maps SIGTERM to app.quit(), including its normal quit lifecycle.
      for (const pid of await appPids()) process.kill(pid, "SIGTERM");
      const until = Date.now() + 30_000;
      while ((await appPids()).length && Date.now() < until) await wait(250);
      if ((await appPids()).length) throw Error("Normal app quit did not complete");
    },
    async daemonRunning() {
      return (await cliJson("daemon", "status", "--no-providers")).localDaemon === "running";
    },
    async stopNormally() {
      try {
        const result = await cliJson("daemon", "stop", "--timeout", "25");
        if (result.action !== "stopped" || result.forced !== false)
          throw Error("Normal daemon shutdown could not be confirmed");
      } catch (error) {
        await open();
        throw error;
      }
    },
    open,
    async applyExactlyOnce() {
      await install.migrateAfterQuit();
      active = app;
      const done = new AbortController();
      const reopen = (async () => {
        for (let attempt = 0; attempt < 600; attempt++) {
          if (done.signal.aborted) return;
          const registration = await fs
            .readFile(path.join(control, "journal", "08-registered.json"), "utf8")
            .then((contents) => JSON.parse(contents))
            .catch(() => null);
          const installed = await fs
            .readFile(path.join(root, "applied-handoff-v1.json"), "utf8")
            .then((contents) => JSON.parse(contents))
            .catch(() => null);
          if (
            registration?.phase === "registered" &&
            registration.digest === digest &&
            installed?.revision === plan.candidate.revision
          ) {
            await open();
            return;
          }
          await wait(500, undefined, { signal: done.signal });
        }
      })().catch(() => undefined);
      // The existing signed installer owns the exchange and published readiness proof.
      // Observe its independently verified registration without triggering a second Apply.
      try {
        return await launchSignedMaintenanceInLoginSession(token, digest);
      } finally {
        done.abort();
        await reopen;
      }
    },
    async verify(result, before) {
      const state = await cliJson("daemon", "status", "--no-providers");
      const after = new Set(
        ids(list(await cliJson("agent", "ls", "--global", "--all"), "session")),
      );
      if (state.localDaemon !== "running" || !before.every((id) => after.has(id)))
        throw Error("Applied, but daemon or session preservation is not verified");
      const registrationWarnings = await refreshInstalledRegistration(app, candidate);
      report({
        state: "complete",
        revision: result.revision,
        sessionsPreserved: before.length,
        ...(registrationWarnings.length ? { registrationWarnings } : {}),
      });
    },
  });
}

if (process.argv[1] && path.resolve(process.argv[1]) === source) {
  try {
    const [mode, token, digest] = process.argv.slice(2);
    if (process.argv.length !== 5 || !["queue", "queue-and-wait", "run"].includes(mode))
      throw Error("Usage: queue-signed-maintenance.mjs queue|queue-and-wait TOKEN PLAN_SHA256");
    if (mode !== "run") await queue(token, digest, mode === "queue-and-wait");
    else {
      validateArguments(token, digest);
      const job = path.join(
        await fs.realpath(os.homedir()),
        ".paseo-installed",
        "self-update-jobs-v1",
        token + "-" + digest.slice(0, 12),
      );
      if (path.dirname(source) !== job) throw Error("Run only the exact queued maintenance job");
      await privateDir(job);
      await runSubmittedOnce(job, () => run(token, digest));
    }
  } catch (error) {
    report({ state: "failed", message: error instanceof Error ? error.message : "Unconfirmed" });
    process.exitCode = 1;
  }
}
