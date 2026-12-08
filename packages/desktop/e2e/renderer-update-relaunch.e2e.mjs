import assert from "node:assert/strict";
import { execFile, spawn } from "node:child_process";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";

if (process.platform !== "darwin") process.exit(0);

const electron = createRequire(import.meta.url)("electron");
const lifecycle = fileURLToPath(new URL("../dist/daemon/quit-lifecycle.js", import.meta.url));
const root = await mkdtemp(join(tmpdir(), "neko-renderer-relaunch-"));
const main = join(root, "main.cjs");
const marker = join(root, "reactivated");
const env = { ...process.env };
delete env.ELECTRON_RUN_AS_NODE;

// Fixture process only. No installed daemon, profile, config, or provider is accessed.
const background = spawn(process.execPath, ["-e", "setInterval(() => {}, 1000)"]);
try {
  await writeFile(
    main,
    `
const assert = require("node:assert/strict");
const { writeFileSync } = require("node:fs");
const { app, BrowserWindow } = require("electron");
const { createQuitLifecycle } = require(${JSON.stringify(lifecycle)});
const { join } = require("node:path");
app.setPath("userData", join(__dirname, "profile"));
app.setPath("sessionData", join(__dirname, "profile"));
app.setActivationPolicy("accessory");
const fixturePid = ${background.pid};
app.whenReady().then(() => {
  assert.equal(BrowserWindow.getAllWindows().length, 0);
  process.kill(fixturePid, 0);
  if (process.argv.includes("--reopened")) {
    writeFileSync(${JSON.stringify(marker)}, JSON.stringify({ ui: process.pid, background: fixturePid }));
    app.exit(0);
    return;
  }
  const quit = createQuitLifecycle({
    app,
    closeTransportSessions: () => {},
    stopDesktopManagedDaemonIfNeeded: async () => { process.kill(fixturePid); throw new Error("unexpected daemon stop"); },
    installAppUpdateOnQuit: async () => { throw new Error("unexpected full update"); },
    createUpdateDeadlineSignal: () => AbortSignal.timeout(1000),
    relaunchApp: () => app.relaunch({ args: [${JSON.stringify(main)}, "--reopened"] }),
    onStopError: (error) => { throw error; },
    onUpdateError: (error) => { throw error; },
  });
  app.on("before-quit", quit.handleBeforeQuit);
  assert.equal(quit.requestRendererUpdateRelaunch(() => app.quit()), true);
  assert.equal(quit.requestRendererUpdateRelaunch(() => app.quit()), false);
  console.log("initial-ui", process.pid);
});
`,
  );
  const first = await promisify(execFile)(electron, [main], { env, timeout: 8000 });
  const firstPid = Number(/initial-ui (\d+)/.exec(first.stdout)?.[1]);
  assert.ok(firstPid > 0);
  for (let attempt = 0; attempt < 80; attempt++) {
    const resumed = await readFile(marker, "utf8").then(JSON.parse, () => null);
    if (resumed) {
      assert.notEqual(resumed.ui, firstPid);
      assert.equal(resumed.background, background.pid);
      assert.doesNotThrow(() => process.kill(background.pid, 0));
      console.log("PASS: native Electron relaunched with the original fixture background process");
      break;
    }
    assert.notEqual(attempt, 79, "Isolated Electron did not relaunch");
    await sleep(100);
  }
} finally {
  background.kill();
  await rm(root, { recursive: true, force: true });
}
