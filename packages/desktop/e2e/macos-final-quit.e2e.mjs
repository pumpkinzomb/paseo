import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { createRequire } from "node:module";
import { hostname, tmpdir } from "node:os";
import { once } from "node:events";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

if (process.platform !== "darwin") {
  console.log("macOS final quit fixture only runs on macOS");
  process.exit(0);
}

const electron = createRequire(import.meta.url)("electron");
const watchdog = fileURLToPath(new URL("../dist/daemon/macos-final-quit.js", import.meta.url));
const lifecycle = fileURLToPath(new URL("../dist/daemon/quit-lifecycle.js", import.meta.url));
const ownedStop = fileURLToPath(
  new URL("../dist/daemon/quit-owned-daemon-entrypoint.js", import.meta.url),
);
const root = await mkdtemp(join(tmpdir(), "paseo-macos-final-quit-"));
const main = join(root, "main.cjs");

await writeFile(
  main,
  `
const assert = require("node:assert/strict");
const { app, BrowserWindow } = require("electron");
const { armMacFinalQuitWatchdog } = require(${JSON.stringify(watchdog)});
const { createQuitLifecycle, registerExternalQuitSignals } = require(${JSON.stringify(lifecycle)});
const { join } = require("node:path");
app.setPath("userData", join(__dirname, "profile"));
app.setPath("sessionData", join(__dirname, "profile"));
app.setActivationPolicy("accessory");
app.whenReady().then(() => {
  assert.equal(BrowserWindow.getAllWindows().length, 0);
  const fail = (error) => { throw error; };
  const daemonStall = process.argv.includes("--fixture-daemon-stall");
  const quit = createQuitLifecycle({
    app,
    closeTransportSessions: () => process.stdout.write("transport closed\\n"),
    stopDesktopManagedDaemonIfNeeded: () => daemonStall
      ? new Promise(() => {})
      : Promise.resolve(false),
    onQuitAccepted: () => process.stdout.write("quit accepted\\n"),
    installAppUpdateOnQuit: async () => false,
    createUpdateDeadlineSignal: () => AbortSignal.timeout(2000),
    onStopError: (error) => {
      if (!daemonStall) fail(error);
      else process.stdout.write("daemon wait bounded\\n");
    },
    onUpdateError: fail,
    onTransportCloseError: fail,
    onFinalQuit: () => app.once("quit", () => {
      process.stdout.write("native quit reached\\n");
      armMacFinalQuitWatchdog({
        graceMs: 700,
        onError: fail,
      });
      if (process.argv.includes("--fixture-stall")) {
        Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0);
      }
    }),
  });
  app.on("before-quit", quit.handleBeforeQuit);
  registerExternalQuitSignals({ signals: process, quit: () => app.quit() });
  if (process.argv.includes("--fixture-external-signal")) {
    process.kill(process.pid, "SIGTERM");
  } else {
    app.quit();
  }
});
`,
);

async function verify(stall, signalQuit, daemonStall = false) {
  const env = { ...process.env };
  delete env.ELECTRON_RUN_AS_NODE;
  const args = [main];
  if (stall) args.push("--fixture-stall");
  if (signalQuit) args.push("--fixture-external-signal");
  if (daemonStall) args.push("--fixture-daemon-stall");
  const child = spawn(electron, args, {
    env,
    stdio: ["ignore", "pipe", "pipe"],
  });
  const start = performance.now();
  let output = "";
  child.stdout.on("data", (chunk) => (output += chunk));
  child.stderr.on("data", (chunk) => (output += chunk));
  let timedOut = false;
  const deadline = setTimeout(() => {
    timedOut = true;
    child.kill("SIGKILL");
  }, 12_000);
  try {
    const { code, signal } = await new Promise((resolve, reject) => {
      child.once("error", reject);
      child.once("exit", (code, signal) => resolve({ code, signal }));
    });
    assert.ok(!timedOut, `Isolated Electron did not exit: ${output}`);
    assert.match(output, /transport closed\r?\nquit accepted/);
    assert.match(output, /native quit reached/);
    if (daemonStall) {
      assert.match(output, /daemon wait bounded/);
      assert.ok(performance.now() - start < 6000, "Blocked daemon delayed GUI exit");
    }
    if (stall) assert.equal(signal, "SIGKILL", output);
    else assert.equal(code, 0, output);
    console.log(
      daemonStall
        ? "PASS: blocked daemon does not hold the Electron app open"
        : stall
          ? "PASS: stalled final quit releases the exact GUI"
          : "PASS: ordinary quit",
    );
  } finally {
    clearTimeout(deadline);
  }
}

async function verifyOwnedDaemonStops() {
  const home = join(root, "owned-daemon-home");
  await mkdir(home, { mode: 0o700 });
  // This fixture is the only process recorded in the temporary PID file.
  const daemon = spawn(
    process.execPath,
    ["-e", "process.on('SIGTERM',()=>{}); console.log('ready'); setInterval(()=>{},1000)"],
    { stdio: ["ignore", "pipe", "ignore"] },
  );
  const exited = once(daemon, "exit");
  try {
    await once(daemon.stdout, "data");
    const identity = {
      pid: daemon.pid,
      uid: process.getuid(),
      startedAt: new Date().toISOString(),
      listen: "127.0.0.1:17299",
      serverId: "quit-fixture",
      hostname: hostname(),
      desktopManaged: true,
    };
    await writeFile(join(home, "paseo.pid"), JSON.stringify(identity), { mode: 0o600 });
    const stop = async (owner) => {
      const child = spawn(
        process.execPath,
        [ownedStop, JSON.stringify({ home, identity: owner })],
        {
          stdio: ["ignore", "ignore", "pipe"],
        },
      );
      let stderr = "";
      child.stderr.on("data", (part) => (stderr += part));
      const timeout = setTimeout(() => child.kill("SIGKILL"), 7000);
      try {
        const [status] = await once(child, "close");
        return { status, stderr };
      } finally {
        clearTimeout(timeout);
      }
    };
    const mismatch = await stop({ ...identity, serverId: "different-service" });
    assert.equal(mismatch.status, 1, mismatch.stderr);
    assert.match(mismatch.stderr, /refusing to stop/);
    assert.equal(process.kill(daemon.pid, 0), true);
    const correct = await stop(identity);
    assert.equal(correct.status, 0, correct.stderr);
    const [_code, signal] = await exited;
    assert.equal(signal, "SIGKILL");
    console.log("PASS: bounded quit helper stops only the exact captured local daemon");
  } finally {
    if (daemon.exitCode === null && daemon.signalCode === null) daemon.kill("SIGKILL");
  }
}

try {
  for (let run = 0; run < 3; run += 1) {
    await verify(false, false);
    await verify(true, false);
    await verify(false, true);
    await verify(true, true);
  }
  await verify(false, false, true);
  await verifyOwnedDaemonStops();
} finally {
  await rm(root, { recursive: true, force: true });
}
