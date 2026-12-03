import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

if (process.platform !== "darwin") {
  console.log("macOS final quit fixture only runs on macOS");
  process.exit(0);
}

const electron = createRequire(import.meta.url)("electron");
const watchdog = fileURLToPath(new URL("../dist/daemon/macos-final-quit.js", import.meta.url));
const root = await mkdtemp(join(tmpdir(), "paseo-macos-final-quit-"));
const main = join(root, "main.cjs");

await writeFile(
  main,
  `
const assert = require("node:assert/strict");
const { app, BrowserWindow } = require("electron");
const { armMacFinalQuitWatchdog } = require(${JSON.stringify(watchdog)});
const { join } = require("node:path");
app.setPath("userData", join(__dirname, "profile"));
app.setPath("sessionData", join(__dirname, "profile"));
app.setActivationPolicy("accessory");
app.whenReady().then(() => {
  assert.equal(BrowserWindow.getAllWindows().length, 0);
  app.on("quit", () => {
    process.stdout.write("native quit reached\\n");
    armMacFinalQuitWatchdog({
      graceMs: 700,
      onError: (error) => process.stderr.write(String(error)),
    });
    if (process.argv.includes("--fixture-stall")) {
      Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0);
    }
  });
  app.quit();
});
`,
);

async function verify(stall) {
  const env = { ...process.env };
  delete env.ELECTRON_RUN_AS_NODE;
  const child = spawn(electron, [main, ...(stall ? ["--fixture-stall"] : [])], {
    env,
    stdio: ["ignore", "pipe", "pipe"],
  });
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
    assert.match(output, /native quit reached/);
    if (stall) assert.equal(signal, "SIGKILL", output);
    else assert.equal(code, 0, output);
    console.log(stall ? "PASS: stalled final quit releases the exact GUI" : "PASS: ordinary quit");
  } finally {
    clearTimeout(deadline);
  }
}

try {
  for (let run = 0; run < 3; run += 1) {
    await verify(false);
    await verify(true);
  }
} finally {
  await rm(root, { recursive: true, force: true });
}
