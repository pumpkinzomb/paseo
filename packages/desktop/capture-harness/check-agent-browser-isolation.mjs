import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { mkdir, mkdtemp, readFile, rm } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { createRequire } from "node:module";
import { createHash } from "node:crypto";
import { startLoginFixture } from "./agent-browser-login-fixture.mjs";

const here = path.dirname(fileURLToPath(import.meta.url));
const root = path.resolve(here, "../../..");

// Exercises Electron's partition contract before wiring the real agent tab factory.
// Does not load Paseo's installed app or imply that its current UI is isolated.
if (process.versions.electron) {
  if (!process.env.PASEO_AGENT_BROWSER_FIXTURE_USER_DATA) {
    throw new Error("Launch this harness with Node to provision an isolated Electron profile");
  }
  // Electron emits ready after its asynchronous ESM entrypoint finishes evaluating.
  void checkNativePartitionContract(process.env.PASEO_AGENT_BROWSER_FIXTURE_USER_DATA);
} else {
  const { resolvePlan, assertLocalPaths, labEnv } =
    await import("../../../scripts/isolated-lab.mjs");
  const config = JSON.parse(await readFile(path.join(root, ".lab-config.json"), "utf8"));
  const plan = resolvePlan(root, config);
  assertLocalPaths(plan);
  await mkdir(plan.state, { recursive: true });
  const userData = await mkdtemp(path.join(plan.state, "agent-browser-isolation-"));
  try {
    const electron = createRequire(import.meta.url)("electron");
    const child = spawn(electron, [fileURLToPath(import.meta.url)], {
      cwd: root,
      env: {
        ...labEnv(plan, process.env),
        PASEO_AGENT_BROWSER_FIXTURE_USER_DATA: userData,
      },
      stdio: "inherit",
    });
    process.exitCode = await new Promise((resolve, reject) => {
      child.once("error", reject);
      child.once("exit", (code) => resolve(code ?? 1));
    });
  } finally {
    await rm(userData, { recursive: true, force: true });
  }
}

async function checkNativePartitionContract(userData) {
  const { app, BrowserWindow } = await import("electron");
  app.setPath("userData", userData);
  app.commandLine.appendSwitch("disable-background-networking");
  if (process.platform === "darwin") app.setActivationPolicy("accessory");
  const windows = [];
  let fixture;
  let status = 1;
  let stage = "Electron initialization";
  const deadline = setTimeout(() => {
    console.error("Agent browser isolation fixture timed out during " + stage);
    app.exit(1);
  }, 30_000);
  try {
    await app.whenReady();
    stage = "loopback fixture startup";
    fixture = await startLoginFixture();
    const personal = "persist:paseo-isolation-fixture-human";
    const partitionFor = (...scope) =>
      "paseo-isolation-fixture-agent-" +
      createHash("sha256").update(JSON.stringify(scope)).digest("hex");
    const a = partitionFor("daemon-one", "workspace-one", "agent-a");
    const b = partitionFor("daemon-one", "workspace-one", "agent-b");
    const aOtherWorkspace = partitionFor("daemon-one", "workspace-two", "agent-a");
    const aOtherDaemon = partitionFor("daemon-two", "workspace-one", "agent-a");

    async function open(partition) {
      const win = new BrowserWindow({
        show: false,
        focusable: false,
        skipTaskbar: true,
        width: 640,
        height: 480,
        webPreferences: {
          partition,
          sandbox: true,
          contextIsolation: true,
          nodeIntegration: false,
          backgroundThrottling: false,
          autoplayPolicy: "user-gesture-required",
        },
      });
      windows.push(win);
      win.webContents.setAudioMuted(true);
      win.webContents.setWindowOpenHandler(() => ({ action: "deny" }));
      await assertIdentity(win, "none");
      return win;
    }

    async function assertIdentity(win, expected) {
      stage = "navigation for " + expected;
      await win.loadURL(fixture.url + "/");
      stage = "reading hidden page for " + expected;
      const observed = await win.webContents.executeJavaScript(
        "({ http: document.querySelector('h1').dataset.cookie, local: localStorage.getItem('paseo_qa') ?? 'none' })",
      );
      assert.deepEqual(observed, { http: expected, local: expected });
      assert.equal(win.isVisible(), false);
      assert.equal(win.isFocused(), false);
    }
    async function signIn(win, sentinel) {
      stage = "setting fake login for " + sentinel;
      await win.loadURL(fixture.url + "/sign-in/" + sentinel);
      await assertIdentity(win, sentinel);
    }

    const human = await open(personal);
    await signIn(human, "human");
    const firstAgent = await open(a);
    await signIn(firstAgent, "agent-a");
    const secondAgent = await open(b);
    await signIn(secondAgent, "agent-b");
    await open(aOtherWorkspace);
    await open(aOtherDaemon);
    // Same partition must share cookies/localStorage on a new tab, unlike another agent.
    const secondTab = new BrowserWindow({
      show: false,
      focusable: false,
      skipTaskbar: true,
      webPreferences: {
        partition: a,
        sandbox: true,
        contextIsolation: true,
        backgroundThrottling: false,
      },
    });
    windows.push(secondTab);
    assert.equal(firstAgent.webContents.session, secondTab.webContents.session);
    assert.notEqual(firstAgent.webContents.session, secondAgent.webContents.session);
    assert.notEqual(firstAgent.webContents.session, human.webContents.session);
    assert.equal(firstAgent.webContents.session.getStoragePath(), null);
    assert.ok(human.webContents.session.getStoragePath());
    await assertIdentity(secondTab, "agent-a");
    firstAgent.destroy();
    await assertIdentity(secondTab, "agent-a");
    await assertIdentity(secondAgent, "agent-b");
    await assertIdentity(human, "human");
    console.log("PASS: hidden Electron tabs isolate login by agent, workspace, and daemon");
    console.log("PASS: one agent shares login across its tabs, without changing Personal Browser");
    status = 0;
  } catch (error) {
    console.error(error);
  } finally {
    clearTimeout(deadline);
    for (const win of windows) if (!win.isDestroyed()) win.destroy();
    await fixture?.close();
    app.exit(status);
  }
}
