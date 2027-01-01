const { spawn, spawnSync } = require("node:child_process");
const fs = require("node:fs");
const net = require("node:net");
const os = require("node:os");
const path = require("node:path");
const { setTimeout: delay } = require("node:timers/promises");
const { chromium } = require("playwright");
const { extractFile, createPackage } = require("@electron/asar");
const { WebSocket } = require("ws");
const assert = require("node:assert/strict");

const EXECUTABLE_NAME = process.platform === "darwin" ? "Neko Agent" : "Paseo";
const SMOKE_TIMEOUT_MS = 60_000;
const DAEMON_STATUS_CALL_TIMEOUT_MS = 10_000;
const ARTIFACT_PAGE_TIMEOUT_MS = 5_000;
const EXIT_TIMEOUT_MS = 10_000;
const TERMINAL_CAPTURE_ATTEMPTS = 20;
const TERMINAL_CAPTURE_INTERVAL_MS = 500;
const REQUIRED_DESKTOP_BRIDGE_KEYS = [
  "platform",
  "invoke",
  "getPendingOpenProject",
  "events",
  "window",
  "dialog",
  "notification",
  "opener",
  "editor",
  "webUtils",
  "menu",
  "browser",
];

function createTempDir(prefix) {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

async function assertBuiltinPluginsStarted(listen) {
  const { DaemonClient } = await import("@getpaseo/client/internal/daemon-client");
  const { builtinPlugins } =
    await import("../../server/dist/server/server/plugins/builtin/index.js");
  const client = new DaemonClient({
    url: `ws://${listen}/ws`,
    clientId: "packaged-builtin-smoke",
    webSocketFactory: (url, options) =>
      new WebSocket(url, options?.protocols, { headers: options?.headers }),
  });
  try {
    await client.connect();
    const catalog = await client.getPluginCatalog();
    assert.deepEqual(
      catalog.map(({ id }) => id).sort(),
      [...builtinPlugins].sort(),
      "Every built-in plugin must start in the packaged desktop daemon",
    );
  } finally {
    await client.close();
  }
}

function assertExecutable(filePath, label) {
  if (!fs.existsSync(filePath)) {
    throw new Error(`${label} does not exist: ${filePath}`);
  }
  if (process.platform !== "win32") {
    fs.accessSync(filePath, fs.constants.X_OK);
  }
}

function getExecutablePath(appPath) {
  if (process.platform === "darwin") {
    return getMacMainExecutablePath(appPath);
  }

  if (process.platform === "win32") {
    return path.join(appPath, `${EXECUTABLE_NAME}.exe`);
  }

  return path.join(appPath, EXECUTABLE_NAME);
}

function getCliShimPath(appPath) {
  if (process.platform === "darwin") {
    return path.join(appPath, "Contents", "Resources", "bin", "paseo");
  }

  if (process.platform === "win32") {
    return path.join(appPath, "resources", "bin", "paseo.cmd");
  }

  return path.join(appPath, "resources", "bin", "paseo");
}

function getMacMainExecutablePath(appPath) {
  // A staged signed bundle may be renamed (e.g. Neko Agent.app) without
  // renaming its executable or its helper family.
  const plist = path.join(appPath, "Contents", "Info.plist");
  const query = spawnSync("/usr/libexec/PlistBuddy", ["-c", "Print CFBundleExecutable", plist], {
    encoding: "utf8",
  });
  const executable = query.stdout?.trim();
  if (query.status !== 0 || !executable || path.basename(executable) !== executable) {
    throw new Error("Packaged app has no valid CFBundleExecutable");
  }
  return path.join(appPath, "Contents", "MacOS", executable);
}

function getMacHelperBundlePath(appPath, suffix = "") {
  return path.join(appPath, "Contents", "Frameworks", `${EXECUTABLE_NAME} Helper${suffix}.app`);
}

function getMacHelperExecutablePath(appPath, suffix = "") {
  return path.join(
    getMacHelperBundlePath(appPath, suffix),
    "Contents",
    "MacOS",
    `${EXECUTABLE_NAME} Helper${suffix}`,
  );
}

function getLaunchCommand(executablePath, args) {
  if (process.platform !== "linux") {
    return {
      command: executablePath,
      args,
    };
  }

  return {
    command: "xvfb-run",
    args: ["-a", "--server-args=-screen 0 1280x800x24", executablePath, ...args],
  };
}

function shellQuote(value) {
  return `'${value.replace(/'/g, "'\\''")}'`;
}

function shellQuoteCliArg(value) {
  if (process.platform === "win32") {
    return `"${String(value).replace(/"/g, '""')}"`;
  }

  return shellQuote(String(value));
}

function getTerminalHookSmokeCommand(marker) {
  if (process.platform === "win32") {
    const script = [
      "& $env:PASEO_HOOK_CLI hooks codex Stop",
      "if ($LASTEXITCODE -ne 0) { exit $LASTEXITCODE }",
      `Write-Output '${marker}'`,
    ].join("; ");
    const encodedScript = Buffer.from(script, "utf16le").toString("base64");
    return `powershell.exe -NoProfile -NonInteractive -EncodedCommand ${encodedScript}`;
  }

  return `"$PASEO_HOOK_CLI" hooks codex Stop && echo ${marker}`;
}

function getShellCommand(script) {
  if (process.platform === "win32") {
    return {
      command: "cmd.exe",
      args: ["/d", "/c", script],
    };
  }

  return {
    command: "/bin/sh",
    args: ["-lc", script],
  };
}

function createDefaultDaemonEnv(extraEnv) {
  return {
    ...Object.fromEntries(Object.entries(process.env).filter(([key]) => !key.startsWith("PASEO_"))),
    ...extraEnv,
  };
}

function createIsolatedDesktopEnv({ home, listen, userData, cdpPort }) {
  return {
    ...createDefaultDaemonEnv({ HOME: home, USERPROFILE: home }),
    PASEO_HOME: home,
    PASEO_LISTEN: listen,
    PASEO_ELECTRON_USER_DATA_DIR: userData,
    PASEO_ELECTRON_FLAGS: `--remote-debugging-address=127.0.0.1 --remote-debugging-port=${cdpPort}`,
  };
}

function configureIsolatedDaemonHome(home, listen) {
  fs.writeFileSync(
    path.join(home, "config.json"),
    `${JSON.stringify(
      {
        version: 1,
        daemon: {
          listen,
          relay: { enabled: false },
          mcp: { enabled: false, injectIntoAgents: false },
        },
      },
      null,
      2,
    )}\n`,
  );
}

function reserveLocalTcpPort() {
  return new Promise((resolve, reject) => {
    const server = net.createServer();
    server.unref();
    server.once("error", reject);
    server.listen(0, "127.0.0.1", () => {
      const address = server.address();
      if (!address || typeof address === "string") {
        server.close(() => reject(new Error("Failed to reserve a TCP port for smoke test")));
        return;
      }
      const { port } = address;
      server.close((error) => {
        if (error) {
          reject(error);
          return;
        }
        resolve(port);
      });
    });
  });
}

async function waitForFile(filePath, label) {
  const deadline = Date.now() + SMOKE_TIMEOUT_MS;
  while (Date.now() < deadline) {
    if (fs.existsSync(filePath)) {
      const contents = fs.readFileSync(filePath, "utf8");
      if (contents.trim().length > 0) {
        return contents;
      }
    }
    await delay(250);
  }
  throw new Error(`Timed out waiting for ${label}: ${filePath}`);
}

async function waitForChildPids(parentPid) {
  const deadline = Date.now() + 10_000;
  while (Date.now() < deadline) {
    const childPids = listChildPids(parentPid);
    if (childPids.length > 0) {
      return childPids;
    }
    await delay(250);
  }
  throw new Error(`Timed out waiting for daemon worker child of supervisor PID ${parentPid}`);
}

function listChildPids(parentPid) {
  const result = spawnSync("ps", ["-axo", "pid=,ppid="], { encoding: "utf8" });
  if (result.error) {
    throw result.error;
  }
  if (result.status !== 0) {
    throw new Error(`ps failed while listing child processes: ${result.stderr.trim()}`);
  }

  const children = [];
  for (const line of result.stdout.split(/\r?\n/)) {
    const [pidText, ppidText] = line.trim().split(/\s+/);
    const pid = Number(pidText);
    const ppid = Number(ppidText);
    if (Number.isInteger(pid) && ppid === parentPid) {
      children.push(pid);
    }
  }
  return children;
}

function listDarwinTextExecutables(pid) {
  const result = spawnSync("lsof", ["-a", "-p", String(pid), "-d", "txt", "-Fn"], {
    encoding: "utf8",
  });
  if (result.error) {
    throw result.error;
  }
  if (result.status !== 0) {
    throw new Error(
      `lsof failed while inspecting PID ${pid}: ${
        result.stderr.trim() || result.stdout.trim() || "<empty>"
      }`,
    );
  }

  return result.stdout
    .split(/\r?\n/)
    .filter((line) => line.startsWith("n"))
    .map((line) => line.slice(1));
}

function parsePlistTrueKeys(xml) {
  const keys = [];
  const pattern = /<key>([^<]+)<\/key>\s*<(true|false)\/>/g;
  for (const match of xml.matchAll(pattern)) {
    if (match[2] === "true") {
      keys.push(match[1]);
    }
  }
  return keys.sort();
}

function readDarwinBundleEntitlements(bundlePath, runSync = spawnSync) {
  const result = runSync("codesign", ["-d", "--entitlements", ":-", bundlePath], {
    encoding: "utf8",
    timeout: 15_000,
  });
  if (result.error) {
    throw result.error;
  }
  if (result.status !== 0) {
    throw new Error(
      `codesign -d --entitlements failed for ${bundlePath} (code ${result.status}): ${
        result.stderr?.trim() || result.stdout?.trim() || "<empty>"
      }`,
    );
  }
  return parsePlistTrueKeys(result.stdout ?? "");
}

function findBundledDarwinPtyAddon(appPath, arch = process.arch) {
  const unpackedRoot = path.join(appPath, "Contents", "Resources", "app.asar.unpacked");
  const expectedSuffix = path.join("node-pty", "prebuilds", `darwin-${arch}`, "pty.node");
  const directCandidates = [
    path.join(unpackedRoot, "node_modules", expectedSuffix),
    path.join(unpackedRoot, "node_modules", "@getpaseo", "server", "node_modules", expectedSuffix),
  ];
  for (const candidate of directCandidates) {
    if (fs.existsSync(candidate)) {
      return candidate;
    }
  }

  if (fs.existsSync(unpackedRoot)) {
    for (const entry of fs.readdirSync(unpackedRoot, { withFileTypes: true, recursive: true })) {
      if (!entry.isFile() || entry.name !== "pty.node") {
        continue;
      }
      const fullPath = path.join(entry.parentPath || entry.path, entry.name);
      if (fullPath.endsWith(expectedSuffix)) {
        return fullPath;
      }
    }
  }

  throw new Error(`Bundled darwin-${arch} pty.node not found under ${unpackedRoot}`);
}

const DARWIN_TCC_ENTITLEMENT_PATTERN =
  /^com\.apple\.security\.(device|personal-information|automation)\./;
const DARWIN_HARDENED_RUNTIME_FLAG_PATTERN = /flags=0x[0-9a-f]+\([^)]*\bruntime\b[^)]*\)/i;
const DARWIN_LIBRARY_VALIDATION_ERROR_PATTERN =
  /not valid for use in process|different Team IDs|mapping process and mapped file|library validation|code signature/i;

function assertDarwinHardenedRuntimeFlag(bundlePath, label, runSync) {
  const result = runSyncChecked(runSync, "codesign", ["-d", "-v", bundlePath], {
    encoding: "utf8",
    timeout: 15_000,
  });
  const output = `${result.stderr ?? ""}\n${result.stdout ?? ""}`.trim();
  if (result.status !== 0 || !DARWIN_HARDENED_RUNTIME_FLAG_PATTERN.test(output)) {
    throw new Error(
      `Expected Hardened Runtime flag on ${label} (${bundlePath}), got code ${result.status}.\nOutput:\n${
        output || "<empty>"
      }`,
    );
  }
}

function readDarwinSipStatus(runSync) {
  const result = runSync("csrutil", ["status"], {
    encoding: "utf8",
    timeout: 10_000,
  });
  if (result.error) {
    return { enabled: true, raw: `<csrutil error: ${result.error.message}>` };
  }
  const raw = `${result.stdout ?? ""}\n${result.stderr ?? ""}`.trim();
  const disabled = /System Integrity Protection status:\s*disabled/i.test(raw);
  return { enabled: !disabled, raw: raw || `<exit ${result.status}>` };
}

function assertDarwinBundleEntitlements(appPath, { runSync, log }) {
  const expectedBundles = [
    {
      label: `${EXECUTABLE_NAME}.app`,
      bundlePath: appPath,
      expectedKeys: [
        "com.apple.security.automation.apple-events",
        "com.apple.security.cs.allow-jit",
        "com.apple.security.device.audio-input",
        "com.apple.security.personal-information.calendars",
      ],
    },
    {
      label: `${EXECUTABLE_NAME} Helper.app`,
      bundlePath: getMacHelperBundlePath(appPath, ""),
      expectedKeys: ["com.apple.security.cs.allow-jit"],
    },
    {
      label: `${EXECUTABLE_NAME} Helper (GPU).app`,
      bundlePath: getMacHelperBundlePath(appPath, " (GPU)"),
      expectedKeys: ["com.apple.security.cs.allow-jit"],
    },
    {
      label: `${EXECUTABLE_NAME} Helper (Renderer).app`,
      bundlePath: getMacHelperBundlePath(appPath, " (Renderer)"),
      expectedKeys: ["com.apple.security.cs.allow-jit"],
    },
    {
      label: `${EXECUTABLE_NAME} Helper (Plugin).app`,
      bundlePath: getMacHelperBundlePath(appPath, " (Plugin)"),
      expectedKeys: [
        "com.apple.security.cs.allow-jit",
        "com.apple.security.cs.allow-unsigned-executable-memory",
        "com.apple.security.cs.disable-library-validation",
      ],
    },
  ];

  for (const { label, bundlePath, expectedKeys } of expectedBundles) {
    assertDarwinHardenedRuntimeFlag(bundlePath, label, runSync);
    const actualKeys = readDarwinBundleEntitlements(bundlePath, runSync);
    log(`Packaged desktop smoke: entitlements for ${label}: ${actualKeys.join(", ") || "<none>"}`);
    assert.deepEqual(
      actualKeys,
      expectedKeys,
      `Unexpected macOS entitlements on ${label} (${bundlePath})`,
    );
    if (label === `${EXECUTABLE_NAME} Helper (Plugin).app`) {
      const forbiddenTccKey = actualKeys.find((key) => DARWIN_TCC_ENTITLEMENT_PATTERN.test(key));
      if (forbiddenTccKey) {
        throw new Error(`${label} must not carry macOS TCC entitlement ${forbiddenTccKey}`);
      }
    }
  }
}

function runSyncChecked(runSync, command, args, options) {
  const result = runSync(command, args, options);
  if (result.error) {
    throw result.error;
  }
  return result;
}

function assertDarwinAdhocAddonLibraryValidation(appPath, { runSync, arch, log, findAddon }) {
  const pluginHelperExecutable = getMacHelperExecutablePath(appPath, " (Plugin)");
  const genericHelperExecutable = getMacHelperExecutablePath(appPath, "");
  assertExecutable(pluginHelperExecutable, "Packaged Plugin Helper executable");
  assertExecutable(genericHelperExecutable, "Packaged generic Helper executable");

  const bundledPtyAddon = findAddon(appPath, arch);
  const addonTempDir = createTempDir("paseo-smoke-addon-");
  try {
    const tempAddonPath = path.join(addonTempDir, "pty.node");
    fs.copyFileSync(bundledPtyAddon, tempAddonPath);

    const adhocSign = runSyncChecked(
      runSync,
      "codesign",
      ["--force", "--sign", "-", tempAddonPath],
      { encoding: "utf8", timeout: 15_000 },
    );
    if (adhocSign.status !== 0) {
      throw new Error(
        `Ad-hoc codesign failed for ${tempAddonPath} (code ${adhocSign.status}): ${
          adhocSign.stderr?.trim() || adhocSign.stdout?.trim() || "<empty>"
        }`,
      );
    }

    const dlopenScript =
      'const mod = { exports: {} }; process.dlopen(mod, process.argv[1]); console.log(Object.keys(mod.exports).sort().join(","));';
    const execOptions = {
      encoding: "utf8",
      env: { ...process.env, ELECTRON_RUN_AS_NODE: "1" },
      timeout: 15_000,
    };

    const pluginLoad = runSyncChecked(
      runSync,
      pluginHelperExecutable,
      ["-e", dlopenScript, tempAddonPath],
      execOptions,
    );
    const pluginStdout = (pluginLoad.stdout ?? "").trim();
    if (pluginLoad.status !== 0 || !pluginStdout.includes("fork")) {
      throw new Error(
        `Expected Helper (Plugin) to dlopen ad-hoc-signed addon ${tempAddonPath}, got code ${pluginLoad.status}.\nStdout:\n${
          pluginStdout || "<empty>"
        }\nStderr:\n${pluginLoad.stderr?.trim() || "<empty>"}`,
      );
    }
    log(
      `Packaged desktop smoke: Helper (Plugin) loaded ad-hoc-signed pty.node (exports: ${pluginStdout})`,
    );

    const sip = readDarwinSipStatus(runSync);
    const genericLoad = runSyncChecked(
      runSync,
      genericHelperExecutable,
      ["-e", dlopenScript, tempAddonPath],
      execOptions,
    );
    const genericOutput = `${genericLoad.stderr ?? ""}\n${genericLoad.stdout ?? ""}`.trim();
    const rejectedByLibraryValidation =
      genericLoad.status !== 0 && DARWIN_LIBRARY_VALIDATION_ERROR_PATTERN.test(genericOutput);

    if (rejectedByLibraryValidation) {
      const rejectionSummary =
        genericOutput.split(/\r?\n/).find((line) => line.trim().length > 0) ?? "";
      log(
        `Packaged desktop smoke: generic Helper rejected ad-hoc-signed pty.node under Library Validation (code ${genericLoad.status}): ${rejectionSummary.slice(0, 300)}`,
      );
      return;
    }

    if (!sip.enabled && genericLoad.status === 0) {
      log(
        `Packaged desktop smoke: generic Helper loaded ad-hoc-signed pty.node because host SIP is disabled (${sip.raw}); Hardened Runtime flag and entitlements were verified via codesign`,
      );
      return;
    }

    throw new Error(
      `Expected generic Helper to reject ad-hoc-signed addon ${tempAddonPath} under Library Validation (SIP status: ${sip.raw}), got code ${genericLoad.status}.\nOutput:\n${
        genericOutput || "<empty>"
      }`,
    );
  } finally {
    fs.rmSync(addonTempDir, { recursive: true, force: true });
  }
}

function assertDarwinSigningAndLibraryValidation(appPath, deps = {}) {
  if ((deps.platform ?? process.platform) !== "darwin") {
    return;
  }

  const runSync = deps.spawnSync ?? spawnSync;
  const log = deps.log ?? console.log;
  assertDarwinBundleEntitlements(appPath, { runSync, log });
  assertDarwinAdhocAddonLibraryValidation(appPath, {
    runSync,
    arch: deps.arch ?? process.arch,
    log,
    findAddon: deps.findBundledDarwinPtyAddon ?? findBundledDarwinPtyAddon,
  });
}

function assertDarwinProcessUsesPluginHelper({ appPath, pid, label }) {
  const mainExecutablePath = getMacMainExecutablePath(appPath);
  const pluginHelperPath = getMacHelperExecutablePath(appPath, " (Plugin)");
  assertExecutable(mainExecutablePath, "Packaged app executable");
  assertExecutable(pluginHelperPath, "Packaged Plugin Helper executable");

  const textExecutables = listDarwinTextExecutables(pid);
  if (textExecutables.includes(mainExecutablePath)) {
    throw new Error(
      `${label} PID ${pid} launched through the main app executable ${mainExecutablePath}.\nText executables:\n${textExecutables.join(
        "\n",
      )}`,
    );
  }
  const expectedPaths = new Set([pluginHelperPath]);
  try {
    expectedPaths.add(fs.realpathSync(pluginHelperPath));
  } catch {}
  if (!textExecutables.some((entry) => expectedPaths.has(entry))) {
    throw new Error(
      `${label} PID ${pid} did not launch through Plugin Helper ${pluginHelperPath}.\nText executables:\n${textExecutables.join(
        "\n",
      )}`,
    );
  }
}

function readIfExists(filePath) {
  return fs.existsSync(filePath) ? fs.readFileSync(filePath, "utf8") : null;
}

function captureProcessList() {
  if (process.platform === "win32") {
    return null;
  }

  const result = spawnSync("ps", ["-axo", "pid,ppid,%cpu,%mem,rss,state,comm,args"], {
    encoding: "utf8",
    timeout: 10_000,
  });
  if (result.error) {
    return `<ps error: ${result.error.message}>`;
  }
  if (result.status !== 0) {
    return `<ps exited ${result.status}: ${result.stderr.trim() || "<empty>"}>`;
  }
  return result.stdout.trim();
}

function captureVmStat() {
  if (process.platform !== "darwin") {
    return null;
  }

  const result = spawnSync("vm_stat", [], {
    encoding: "utf8",
    timeout: 10_000,
  });
  if (result.error) {
    return `<vm_stat error: ${result.error.message}>`;
  }
  if (result.status !== 0) {
    return `<vm_stat exited ${result.status}: ${result.stderr.trim() || "<empty>"}>`;
  }
  return result.stdout.trim();
}

function extractPaseoElectronPids(processList) {
  if (!processList) {
    return [];
  }

  const pids = [];
  for (const line of processList.split(/\r?\n/).slice(1)) {
    if (!line.includes("Neko Agent.app/Contents/")) {
      continue;
    }
    const match = line.trim().match(/^(\d+)\s+/);
    if (match) {
      pids.push(Number(match[1]));
    }
  }
  return pids.slice(0, 6);
}

function captureDarwinSamples(artifactDir, processList) {
  if (process.platform !== "darwin") {
    return;
  }

  for (const pid of extractPaseoElectronPids(processList)) {
    const result = spawnSync("sample", [String(pid), "1"], {
      encoding: "utf8",
      timeout: 10_000,
    });
    const output = result.error
      ? `<sample error for pid ${pid}: ${result.error.message}>`
      : [result.stdout, result.stderr].filter(Boolean).join("\n");
    fs.writeFileSync(path.join(artifactDir, `sample-${pid}.txt`), `${output}\n`);
  }
}

function filterRelevantProcesses(processList) {
  if (!processList) {
    return null;
  }

  const lines = processList.split(/\r?\n/);
  const header = lines[0] ?? "";
  const matching = lines.slice(1).filter((line) => /paseo|node/i.test(line));
  return [header, ...matching].filter(Boolean).join("\n") || "<none>";
}

function raceWithTimeout(promise, timeoutMs, label) {
  // Prevent unhandled rejections if the inner promise rejects after the timeout wins.
  promise.catch(() => undefined);
  let timer = null;
  const timeoutPromise = new Promise((_, reject) => {
    timer = setTimeout(() => {
      reject(new Error(`${label} timed out after ${timeoutMs}ms`));
    }, timeoutMs);
  });
  return Promise.race([promise, timeoutPromise]).finally(() => {
    if (timer !== null) {
      clearTimeout(timer);
    }
  });
}

function formatLogs({
  stdout,
  stderr,
  userData,
  daemonHome,
  processList = captureProcessList(),
  vmStat = captureVmStat(),
}) {
  const desktopLog = readIfExists(path.join(userData, "logs", "main.log"));
  const daemonLog = readIfExists(path.join(daemonHome, "daemon.log"));
  const relevantProcesses = filterRelevantProcesses(processList);
  return [
    `App stdout:\n${stdout.join("").trim() || "<empty>"}`,
    `App stderr:\n${stderr.join("").trim() || "<empty>"}`,
    `Desktop log:\n${desktopLog?.trim() || "<missing>"}`,
    `Daemon log:\n${daemonLog?.trim() || "<missing>"}`,
    `Live processes (paseo|node):\n${relevantProcesses || "<unavailable>"}`,
    ...(vmStat !== null ? [`vm_stat:\n${vmStat}`] : []),
  ].join("\n\n");
}

async function writeSmokeArtifacts({ page, stdout, stderr, userData, daemonHome, error }) {
  const artifactDir = process.env.PASEO_DESKTOP_SMOKE_ARTIFACT_DIR?.trim();
  if (!artifactDir) {
    return;
  }

  const processList = captureProcessList();
  const vmStat = captureVmStat();
  fs.mkdirSync(artifactDir, { recursive: true });
  fs.writeFileSync(
    path.join(artifactDir, error ? "failure.txt" : "success.txt"),
    `${error instanceof Error ? (error.stack ?? error.message) : String(error ?? "Packaged desktop smoke passed")}\n\n${formatLogs(
      {
        stdout,
        stderr,
        userData,
        daemonHome,
        processList,
        vmStat,
      },
    )}\n`,
  );

  if (processList !== null) {
    fs.writeFileSync(path.join(artifactDir, "ps.txt"), `${processList}\n`);
  }
  if (vmStat !== null) {
    fs.writeFileSync(path.join(artifactDir, "vm_stat.txt"), `${vmStat}\n`);
  }
  if (error) {
    captureDarwinSamples(artifactDir, processList);
  }
  const desktopLog = readIfExists(path.join(userData, "logs", "main.log"));
  if (desktopLog !== null) {
    fs.writeFileSync(path.join(artifactDir, "desktop-main.log"), desktopLog);
  }
  const daemonLog = readIfExists(path.join(daemonHome, "daemon.log"));
  if (daemonLog !== null) {
    fs.writeFileSync(path.join(artifactDir, "daemon.log"), daemonLog);
  }

  if (page) {
    const renderer = await raceWithTimeout(
      page.evaluate(() => ({
        url: window.location.href,
        title: document.title,
        rootChildCount: document.querySelector("#root")?.childElementCount ?? 0,
        rootText: document.querySelector("#root")?.textContent?.trim().slice(0, 2_000) ?? "",
        bridgeKeys:
          typeof window.paseoDesktop === "object" && window.paseoDesktop !== null
            ? Object.keys(window.paseoDesktop)
            : [],
      })),
      ARTIFACT_PAGE_TIMEOUT_MS,
      "renderer artifact capture",
    ).catch((evaluationError) => ({ evaluationError: String(evaluationError) }));
    fs.writeFileSync(
      path.join(artifactDir, "renderer.json"),
      `${JSON.stringify(renderer, null, 2)}\n`,
    );
    await raceWithTimeout(
      page.screenshot({ path: path.join(artifactDir, "renderer.png"), fullPage: true }),
      ARTIFACT_PAGE_TIMEOUT_MS,
      "renderer screenshot capture",
    ).catch(() => undefined);
  }
}

function isRunning(child) {
  return child.exitCode === null && child.signalCode === null;
}

function terminateChild(child, signal = "SIGTERM") {
  if (!isRunning(child)) {
    return;
  }

  if (process.platform === "win32" && child.pid) {
    spawnSync("taskkill.exe", ["/pid", String(child.pid), "/t", "/f"], { stdio: "ignore" });
    return;
  }

  if (child.pid) {
    try {
      process.kill(-child.pid, signal);
      return;
    } catch {}
  }

  child.kill(signal);
}

function waitForChildExit(child, timeoutMs = EXIT_TIMEOUT_MS) {
  if (!isRunning(child)) {
    return Promise.resolve(true);
  }

  let onExit;
  const exitPromise = new Promise((resolve) => {
    onExit = () => resolve(true);
    child.once("exit", onExit);
  });

  return Promise.race([exitPromise, delay(timeoutMs, false)]).finally(() => {
    child.off("exit", onExit);
  });
}

function releaseChildHandles(child) {
  child.stdin?.destroy();
  child.stdout?.destroy();
  child.stderr?.destroy();
  child.unref();
}

async function removeTempDir(tempDir) {
  for (let attempt = 0; attempt < 5; attempt += 1) {
    try {
      fs.rmSync(tempDir, { recursive: true, force: true });
      return;
    } catch (error) {
      if (!["EBUSY", "ENOTEMPTY", "EPERM"].includes(error?.code) || attempt === 4) {
        console.warn(`Packaged desktop smoke: failed to remove temp dir ${tempDir}: ${error}`);
        return;
      }
      await delay(250);
    }
  }
}

function remainingTime(deadline) {
  return Math.max(1, deadline - Date.now());
}

async function connectToPackagedApp({
  child,
  cdpPort,
  stdout,
  stderr,
  userData,
  daemonHome,
  deadline,
}) {
  let lastError = null;

  while (Date.now() < deadline) {
    if (!isRunning(child)) {
      throw new Error(
        `Packaged app exited before opening its debugging endpoint (code ${child.exitCode}, signal ${
          child.signalCode ?? "none"
        }).\n${formatLogs({ stdout, stderr, userData, daemonHome })}`,
      );
    }

    try {
      return await chromium.connectOverCDP(`http://127.0.0.1:${cdpPort}`);
    } catch (error) {
      lastError = error;
      await delay(250);
    }
  }

  throw new Error(
    `Timed out connecting to the packaged app over CDP: ${lastError}.\n${formatLogs({
      stdout,
      stderr,
      userData,
      daemonHome,
    })}`,
  );
}

async function waitForPackagedAppPage(browser, deadline) {
  while (Date.now() < deadline) {
    const page = browser
      .contexts()
      .flatMap((context) => context.pages())
      .find((candidate) => candidate.url().startsWith("paseo://app/"));
    if (page) {
      return page;
    }
    await delay(250);
  }
  throw new Error("Timed out waiting for the packaged paseo://app/ renderer");
}

async function assertPackagedRendererLoaded(page, deadline) {
  await page.waitForFunction(
    () => {
      const root = document.querySelector("#root");
      return root instanceof HTMLElement && root.childElementCount > 0;
    },
    undefined,
    { timeout: remainingTime(deadline) },
  );

  const bridgeKeys = await page.evaluate(() =>
    typeof window.paseoDesktop === "object" && window.paseoDesktop !== null
      ? Object.keys(window.paseoDesktop)
      : [],
  );
  const missingBridgeKeys = REQUIRED_DESKTOP_BRIDGE_KEYS.filter((key) => !bridgeKeys.includes(key));
  if (missingBridgeKeys.length > 0) {
    throw new Error(
      `Packaged renderer is missing desktop preload bridge keys: ${missingBridgeKeys.join(", ")}. Present keys: ${bridgeKeys.join(", ") || "<none>"}`,
    );
  }
}

async function waitForRendererStartedDaemon({
  page,
  daemonHome,
  listen,
  stdout,
  stderr,
  userData,
  deadline,
}) {
  let lastStatus = null;
  let lastError = null;
  let loggedFirstOutcome = false;
  let attempt = 0;

  while (Date.now() < deadline) {
    attempt += 1;
    const callTimeoutMs = Math.min(DAEMON_STATUS_CALL_TIMEOUT_MS, remainingTime(deadline));
    try {
      lastStatus = await raceWithTimeout(
        page.evaluate(() => window.paseoDesktop.invoke("desktop_daemon_status")),
        callTimeoutMs,
        "desktop_daemon_status",
      );
      if (!loggedFirstOutcome) {
        loggedFirstOutcome = true;
        console.log(
          `Packaged desktop smoke: first desktop_daemon_status response (attempt ${attempt}): ${JSON.stringify(lastStatus)}`,
        );
      }
      if (
        lastStatus?.status === "running" &&
        lastStatus.desktopManaged === true &&
        typeof lastStatus.pid === "number" &&
        typeof lastStatus.serverId === "string" &&
        lastStatus.serverId.length > 0 &&
        lastStatus.listen === listen &&
        path.resolve(lastStatus.home) === path.resolve(daemonHome)
      ) {
        return lastStatus;
      }
    } catch (error) {
      lastError = error;
      if (!loggedFirstOutcome || String(error).includes("timed out")) {
        loggedFirstOutcome = true;
        console.warn(
          `Packaged desktop smoke: desktop_daemon_status attempt ${attempt} failed: ${error}`,
        );
      }
    }
    if (Date.now() < deadline) {
      await delay(Math.min(250, remainingTime(deadline)));
    }
  }

  throw new Error(
    `Packaged renderer did not start its desktop-managed daemon. Last status: ${JSON.stringify(lastStatus)}. Last error: ${lastError}.\n${formatLogs({ stdout, stderr, userData, daemonHome })}`,
  );
}

function runShellCommand({ script, env, label }) {
  return new Promise((resolve, reject) => {
    let settled = false;
    const shell = getShellCommand(script);
    const child = spawn(shell.command, shell.args, {
      detached: process.platform !== "win32",
      env,
      stdio: ["ignore", "pipe", "pipe"],
      windowsVerbatimArguments: process.platform === "win32",
    });
    const stdout = [];
    const stderr = [];

    const finish = (callback, value) => {
      if (settled) {
        return;
      }
      settled = true;
      clearTimeout(timer);
      releaseChildHandles(child);
      callback(value);
    };

    const timer = setTimeout(() => {
      terminateChild(child);
      finish(
        reject,
        new Error(
          `${label} timed out.\nStdout:\n${stdout.join("").trim() || "<empty>"}\n\nStderr:\n${
            stderr.join("").trim() || "<empty>"
          }`,
        ),
      );
    }, SMOKE_TIMEOUT_MS);

    child.stdout.on("data", (chunk) => stdout.push(chunk.toString()));
    child.stderr.on("data", (chunk) => stderr.push(chunk.toString()));
    child.once("error", (error) => finish(reject, error));
    child.once("exit", (code, signal) => {
      if (code === 0) {
        finish(resolve, {
          stdout: stdout.join(""),
          stderr: stderr.join(""),
        });
        return;
      }

      finish(
        reject,
        new Error(
          `${label} failed (code ${code}, signal ${signal ?? "none"}).\nStdout:\n${
            stdout.join("").trim() || "<empty>"
          }\n\nStderr:\n${stderr.join("").trim() || "<empty>"}`,
        ),
      );
    });
  });
}

function getCliShimScript(cliShimPath, args) {
  const commandArgs = args.map(shellQuoteCliArg).join(" ");
  if (process.platform === "win32") {
    return `call "${cliShimPath}" ${commandArgs}`;
  }

  return `${shellQuote(cliShimPath)} ${commandArgs}`;
}

async function runCliShimCommand({ appPath, env, args, label }) {
  const cliShimPath = getCliShimPath(appPath);
  assertExecutable(cliShimPath, "Bundled CLI shim");

  return await runShellCommand({
    script: getCliShimScript(cliShimPath, args),
    env,
    label,
  });
}

async function runCliShimJsonCommand({ appPath, env, args, label }) {
  const result = await runCliShimCommand({
    appPath,
    env,
    args: [...args, "--json"],
    label,
  });
  const output = result.stdout.trim();
  if (!output) {
    throw new Error(`${label} produced empty JSON output`);
  }

  try {
    return JSON.parse(output);
  } catch (error) {
    throw new Error(`${label} produced invalid JSON: ${output}`, { cause: error });
  }
}

async function smokeCliShim({ appPath, env }) {
  console.log("Packaged desktop smoke: running bundled CLI shim daemon status");
  const result = await runCliShimCommand({
    appPath,
    env,
    args: ["daemon", "status"],
    label: "Bundled CLI shim daemon status",
  });
  assertCleanDaemonStatusOutput(`${result.stdout}\n${result.stderr}`);
}

function smokeDesktopCliPassthrough({ appPath, env }) {
  // xvfb-run can merge stderr into stdout. Keep the launcher's diagnostics separate.
  const launch = getLaunchCommand("sh", [
    "-c",
    'exec "$@" 2>&3',
    "sh",
    getExecutablePath(appPath),
    "plugin",
    "ls",
    "--json",
  ]);
  const result = spawnSync(launch.command, launch.args, {
    env,
    encoding: "utf8",
    stdio: ["ignore", "pipe", "pipe", "pipe"],
    timeout: DAEMON_STATUS_CALL_TIMEOUT_MS,
  });
  if (result.error) throw result.error;
  assert.equal(
    result.status,
    0,
    `Desktop CLI passthrough failed: ${result.stderr}${result.output[3]}`,
  );
  const plugins = JSON.parse(result.stdout);
  assert.ok(Array.isArray(plugins), "Desktop CLI passthrough must emit a JSON plugin list");
  console.log("Packaged desktop smoke: direct CLI passthrough emitted a clean JSON plugin list");
}

async function smokeColdCliDaemonStart({ appPath }) {
  const home = createTempDir("paseo-smoke-cli-daemon-home-");
  const pidPath = path.join(home, "paseo.pid");
  const port = await reserveLocalTcpPort();
  const listen = `127.0.0.1:${port}`;
  const env = createDefaultDaemonEnv({ HOME: home, USERPROFILE: home });
  configureIsolatedDaemonHome(home, listen);

  try {
    console.log("Packaged desktop smoke: cold-starting daemon through bundled CLI shim");
    await runCliShimCommand({
      appPath,
      env,
      args: ["daemon", "start", "--home", home],
      label: "Bundled CLI shim cold daemon start",
    });

    const pidInfo = JSON.parse(await waitForFile(pidPath, "cold CLI daemon pid file"));
    if (!pidInfo || typeof pidInfo.pid !== "number") {
      throw new Error(`Cold CLI daemon wrote invalid pid file: ${JSON.stringify(pidInfo)}`);
    }

    if (process.platform === "darwin") {
      assertDarwinProcessUsesPluginHelper({
        appPath,
        pid: pidInfo.pid,
        label: "Cold CLI daemon supervisor",
      });
      const childPids = await waitForChildPids(pidInfo.pid);
      for (const childPid of childPids) {
        assertDarwinProcessUsesPluginHelper({
          appPath,
          pid: childPid,
          label: "Cold CLI daemon worker",
        });
      }
    }
  } finally {
    if (fs.existsSync(pidPath)) {
      await runCliShimCommand({
        appPath,
        env,
        args: ["daemon", "stop", "--home", home, "--force"],
        label: "Bundled CLI shim cold daemon stop",
      }).catch((error) => {
        console.warn(`Packaged desktop smoke: failed to stop cold CLI daemon: ${error}`);
      });
    }
    await removeTempDir(home);
  }
}

function assertCleanDaemonStatusOutput(output) {
  const failureNeedles = [
    "Get-CimInstance",
    "Get-Process :",
    "Cannot bind parameter",
    "wmic failed",
  ];
  const failure = failureNeedles.find((needle) => output.includes(needle));
  if (failure) {
    throw new Error(`Bundled CLI shim daemon status included process lookup failure: ${failure}`);
  }
}

async function smokeCliTerminal({ appPath, env }) {
  const cwd = createTempDir("paseo-smoke-terminal-cwd-");
  const marker = `paseo-packaged-terminal-smoke-${Date.now()}`;
  const name = `packaged-smoke-${process.pid}-${Date.now()}`;
  let terminalId = null;

  try {
    console.log("Packaged desktop smoke: creating terminal through bundled CLI shim");
    const created = await runCliShimJsonCommand({
      appPath,
      env,
      args: ["terminal", "create", "--cwd", cwd, "--name", name],
      label: "Bundled CLI shim terminal create",
    });
    if (!created || typeof created.id !== "string" || created.id.length === 0) {
      throw new Error(`Terminal create returned unexpected payload: ${JSON.stringify(created)}`);
    }
    terminalId = created.id;

    const terminals = await runCliShimJsonCommand({
      appPath,
      env,
      args: ["terminal", "ls", "--all"],
      label: "Bundled CLI shim terminal ls",
    });
    if (!Array.isArray(terminals) || !terminals.some((terminal) => terminal.id === terminalId)) {
      throw new Error(`Terminal ${terminalId} was not listed after create`);
    }

    await runCliShimJsonCommand({
      appPath,
      env,
      args: ["terminal", "send-keys", terminalId, getTerminalHookSmokeCommand(marker), "Enter"],
      label: "Bundled CLI shim terminal hook command",
    });

    for (let attempt = 1; attempt <= TERMINAL_CAPTURE_ATTEMPTS; attempt += 1) {
      const capture = await runCliShimJsonCommand({
        appPath,
        env,
        args: ["terminal", "capture", terminalId, "--scrollback"],
        label: "Bundled CLI shim terminal capture",
      });
      const lines = Array.isArray(capture?.lines) ? capture.lines : [];
      if (lines.join("\n").includes(marker)) {
        console.log("Packaged desktop smoke: terminal hook command completed");
        return;
      }

      if (attempt < TERMINAL_CAPTURE_ATTEMPTS) {
        await delay(TERMINAL_CAPTURE_INTERVAL_MS);
      }
    }

    throw new Error(`Timed out waiting for terminal capture marker ${marker}`);
  } finally {
    if (terminalId) {
      await runCliShimJsonCommand({
        appPath,
        env,
        args: ["terminal", "kill", terminalId],
        label: "Bundled CLI shim terminal kill",
      }).catch((error) => {
        console.warn(`Packaged desktop smoke: failed to kill terminal ${terminalId}: ${error}`);
      });
    }
    await removeTempDir(cwd);
  }
}

async function stopCliDaemon({ appPath, env }) {
  console.log("Packaged desktop smoke: stopping daemon through bundled CLI shim");
  await runCliShimCommand({
    appPath,
    env,
    args: ["daemon", "stop", "--force"],
    label: "Bundled CLI shim daemon stop",
  });
}

async function expectPageDownKeepsWorkspaceAligned(page) {
  const composer = page.getByRole("textbox", { name: "Message agent..." });
  const newTab = page.getByRole("button", { name: "New tab", exact: true });
  await composer.fill("Keep the workspace in place");
  await composer.press("ArrowLeft");
  const before = await newTab.boundingBox();
  assert.ok(before, "Workspace tab controls are visible before Page Down");

  await composer.press("PageDown");
  await page.evaluate(
    () =>
      new Promise((resolve) => {
        requestAnimationFrame(() => requestAnimationFrame(() => resolve()));
      }),
  );

  const after = await newTab.boundingBox();
  assert.ok(after, "Workspace tab controls are visible after Page Down");
  assert.equal(after.x, before.x, "Page Down in the chat draft keeps the workspace aligned");
}

async function openSmokeWorkspace({ appPath, env, page, daemonHome }) {
  const projectPath = path.join(daemonHome, "sandbox-smoke-project");
  fs.mkdirSync(projectPath);
  fs.writeFileSync(path.join(projectPath, "README.md"), "Packaged Linux sandbox smoke\n");
  const workspace = await runCliShimJsonCommand({
    appPath,
    env,
    args: [
      "workspace",
      "create",
      "--isolation",
      "local",
      "--path",
      projectPath,
      "--title",
      "Sandbox smoke workspace",
    ],
    label: "Create packaged smoke workspace",
  });
  // The fresh daemon had no projects at launch, so first-run setup is open over the sidebar.
  await page.evaluate(() =>
    localStorage.setItem("@paseo:onboarding", JSON.stringify({ completedAt: "1970-01-01" })),
  );
  // A fresh smoke profile may prompt for client-side plugin execution on
  // reload. Keep the real workspace click and decline only this optional prompt.
  await page.addLocatorHandler(
    page.getByTestId("plugin-execution-approval-decline"),
    async (decline) => {
      await decline.click();
    },
  );
  await page.reload();
  await page.getByRole("button", { name: "Sandbox smoke workspace", exact: true }).click();
  await page.waitForURL((url) => url.pathname.endsWith(`/workspace/${workspace.workspaceId}`));
  await page.getByRole("button", { name: "Agent", exact: true }).click();
  await expectPageDownKeepsWorkspaceAligned(page);
  console.log(`Packaged desktop smoke: renderer opened workspace ${workspace.workspaceId}`);
}

async function assertSandboxState({ browser, page, expectedSandbox, stdout, stderr }) {
  const diagnostics = await page.evaluate(() =>
    window.paseoDesktop.invoke("desktop_sandbox_diagnostics"),
  );
  if (diagnostics.enabled !== expectedSandbox) {
    throw new Error(
      `Unexpected sandbox decision: ${JSON.stringify(diagnostics)}; expected enabled=${expectedSandbox}`,
    );
  }
  if (!stdout.join("").includes("[desktop] app startup")) {
    throw new Error("Missing production app startup log");
  }
  const session = await browser.newBrowserCDPSession();
  const { processInfo } = await session.send("SystemInfo.getProcessInfo");
  await session.detach();
  const renderers = processInfo.filter((info) => info.type === "renderer");
  if (renderers.length === 0) throw new Error("No renderer process found");
  for (const renderer of renderers) {
    const status = fs.readFileSync(`/proc/${renderer.id}/status`, "utf8");
    const security = status
      .split("\n")
      .filter((line) => /^(NoNewPrivs|Seccomp|Uid|Gid):/.test(line))
      .join("; ");
    const report = `Sandbox evidence: enabled=${expectedSandbox}; ${diagnostics.reason}; renderer ${renderer.id}: ${security}`;
    console.log(report);
    stdout.push(`${report}\n`);
    if (
      expectedSandbox &&
      (!/^NoNewPrivs:\s+1$/m.test(status) || !/^Seccomp:\s+2$/m.test(status))
    ) {
      throw new Error(`Renderer lacks OS sandbox: ${report}\n${stderr.join("")}`);
    }
  }
}

function assertLinuxDesktopIcon(appPath) {
  const desktop = path.resolve(__dirname, "..");
  const config = require("js-yaml").load(
    fs.readFileSync(path.join(desktop, "electron-builder.yml"), "utf8"),
  );
  const expected = fs.readFileSync(path.resolve(desktop, config.linux.icon));
  const actual = fs.readFileSync(path.join(appPath, "resources", "icon.png"));
  // Avoid formatting hundreds of thousands of bytes as a failing assertion diff.
  assert.ok(
    actual.equals(expected),
    `Packaged Linux resources/icon.png differs from ${config.linux.icon}`,
  );
}

function assertLinuxDesktopIdentity(appPath) {
  if (process.platform === "linux") {
    assertLinuxDesktopIcon(appPath);
    const metadata = JSON.parse(
      extractFile(path.join(appPath, "resources", "app.asar"), "package.json").toString(),
    );
    if (metadata.desktopName !== `${EXECUTABLE_NAME}.desktop`) {
      throw new Error(
        `Packaged Linux desktop identity ${JSON.stringify(metadata.desktopName)} does not match ${EXECUTABLE_NAME}.desktop`,
      );
    }
  }
}

async function smokeMaintenanceExclusiveRename({ helperBinary }) {
  const crypto = require("node:crypto");
  const sha = (bytes) => crypto.createHash("sha256").update(bytes).digest("hex");
  const cases = [];
  function fixture() {
    const home = createTempDir("paseo-exclusive-rename-");
    fs.chmodSync(home, 0o700);
    const root = path.join(home, ".paseo-installed"),
      catalog = path.join(root, "maintenance-transactions-v1"),
      token = "d".repeat(32),
      control = path.join(catalog, token),
      transaction = path.join(root, "daemon-update-v1"),
      nonce = "a".repeat(64),
      stage = path.join(control, `.acquire-${nonce}`);
    for (const directory of [root, catalog, control, transaction, stage])
      fs.mkdirSync(directory, { mode: 0o700 });
    for (const name of ["owner", "provision", "handoff"])
      fs.mkdirSync(path.join(stage, name), { mode: 0o700 });
    const identity = (file) => {
      const stat = fs.lstatSync(file);
      return { dev: stat.dev, ino: stat.ino };
    };
    const plan = JSON.stringify({
        fixture: "immutable reviewed native rename intent",
        approval: { capability: { token } },
      }),
      digest = sha(plan);
    const owner = JSON.stringify({ marker: { planDigest: digest, candidateToken: token } });
    fs.writeFileSync(path.join(control, "approved-plan.json"), plan, { mode: 0o600 });
    fs.writeFileSync(path.join(stage, "owner/owner.json"), owner, { mode: 0o600 });
    const intent = {
      schemaVersion: 1,
      digest,
      nonce,
      stage: identity(stage),
      locks: Object.fromEntries(
        ["owner", "provision", "handoff"].map((name) => [name, identity(path.join(stage, name))]),
      ),
      ownerHash: sha(owner),
    };
    const raw = JSON.stringify(intent);
    fs.writeFileSync(path.join(control, "acquisition-intent.json"), raw, { mode: 0o600 });
    const binary = path.join(
      root,
      "candidates",
      token,
      "Neko Agent.app/Contents/Helpers/paseo-maintenance-rename",
    );
    fs.mkdirSync(path.dirname(binary), { recursive: true, mode: 0o700 });
    fs.copyFileSync(helperBinary, binary);
    fs.chmodSync(binary, 0o755);
    const destinations = {
      owner: path.join(control, "owner.lock"),
      provision: path.join(root, "provision.lock"),
      handoff: path.join(transaction, "handoff.lock"),
    };
    const run = (operation, extra = []) =>
      spawnSync(binary, [sha(raw), operation, ...extra], {
        env: { PATH: "/usr/bin:/bin", HOME: home },
        encoding: "utf8",
        timeout: 10000,
      });
    return {
      home,
      root,
      control,
      transaction,
      stage,
      intent,
      binary,
      run,
      identity,
      destinations,
      raw,
    };
  }
  const positive = fixture();
  for (const name of ["owner", "provision", "handoff"]) {
    const result = positive.run(name);
    assert.equal(result.status, 0, result.stderr);
    assert.deepEqual(positive.identity(positive.destinations[name]), positive.intent.locks[name]);
  }
  cases.push("three exact fixed operations");
  const existing = fixture();
  fs.mkdirSync(existing.destinations.owner, { mode: 0o700 });
  const foreign = existing.identity(existing.destinations.owner);
  assert.notEqual(existing.run("owner").status, 0);
  assert.deepEqual(existing.identity(existing.destinations.owner), foreign);
  assert.deepEqual(
    existing.identity(path.join(existing.stage, "owner")),
    existing.intent.locks.owner,
  );
  cases.push("atomic EEXIST preserves empty foreign directory");
  for (let attempt = 0; attempt < 4; attempt++) {
    const race = fixture();
    const child = spawn(race.binary, [sha(race.raw), "owner"], {
      env: { PATH: "/usr/bin:/bin", HOME: race.home },
      stdio: "ignore",
    });
    const closed = new Promise((resolve, reject) => {
      child.once("error", reject);
      child.once("close", resolve);
    });
    let competing;
    try {
      fs.mkdirSync(race.destinations.owner, { mode: 0o700 });
      competing = race.identity(race.destinations.owner);
    } catch (error) {
      if (error.code !== "EEXIST") throw error;
    }
    const code = await closed;
    if (competing) {
      assert.notEqual(code, 0);
      assert.deepEqual(race.identity(race.destinations.owner), competing);
    } else {
      assert.equal(code, 0);
      assert.deepEqual(race.identity(race.destinations.owner), race.intent.locks.owner);
    }
  }
  cases.push("raced empty destination remains exclusive");
  const device = fixture();
  device.intent.stage.dev += 1;
  const deviceRaw = JSON.stringify(device.intent);
  fs.writeFileSync(path.join(device.control, "acquisition-intent.json"), deviceRaw, {
    mode: 0o600,
  });
  const deviceResult = spawnSync(device.binary, [sha(deviceRaw), "owner"], {
    env: { PATH: "/usr/bin:/bin", HOME: device.home },
    encoding: "utf8",
    timeout: 10000,
  });
  assert.notEqual(deviceResult.status, 0);
  assert.equal(fs.existsSync(device.destinations.owner), false);
  cases.push("device identity mismatch refused before rename");

  for (const operation of ["unknown", "../owner", "/tmp/arbitrary"]) {
    const f = fixture();
    assert.notEqual(f.run(operation).status, 0);
    assert.equal(fs.existsSync(f.destinations.owner), false);
  }
  cases.push("unknown operations and path arguments refused");
  const args = fixture();
  assert.notEqual(args.run("owner", ["/tmp/arbitrary"]).status, 0);
  assert.equal(fs.existsSync(args.destinations.owner), false);
  const source = fixture();
  fs.renameSync(path.join(source.stage, "handoff"), path.join(source.stage, "preserved-old"));
  fs.mkdirSync(path.join(source.stage, "handoff"), { mode: 0o700 });
  assert.notEqual(source.run("handoff").status, 0);
  assert.equal(fs.existsSync(source.destinations.handoff), false);
  cases.push("substituted source inode refused");
  const alias = fixture(),
    original = alias.stage + "-preserved";
  fs.renameSync(alias.stage, original);
  fs.symlinkSync(original, alias.stage);
  assert.notEqual(alias.run("owner").status, 0);
  cases.push("symlink stage refused");
  const hardlink = fixture();
  fs.linkSync(
    path.join(hardlink.control, "approved-plan.json"),
    path.join(hardlink.control, "foreign-link"),
  );
  assert.notEqual(hardlink.run("owner").status, 0);
  cases.push("hardlinked review record refused");
  return {
    nativeExclusiveRename: true,
    cases,
    scope:
      "real macOS syscall on fixture directories; not signed external-owner or GUI ownership proof",
  };
}

async function smokePhysicalAsarHash({ appPath, utilityPath }) {
  const resources =
    process.platform === "darwin"
      ? path.join(appPath, "Contents", "Resources")
      : path.join(appPath, "resources");
  const archive = path.join(resources, "app.asar");
  const executable =
    process.platform === "darwin"
      ? path.join(
          appPath,
          "Contents",
          "Frameworks",
          `${path.basename(getMacMainExecutablePath(appPath))} Helper.app`,
          "Contents",
          "MacOS",
          `${path.basename(getMacMainExecutablePath(appPath))} Helper`,
        )
      : getExecutablePath(appPath);
  const home = createTempDir("paseo-physical-asar-");
  const probe = path.join(home, "probe.cjs");
  for (const revision of ["a", "b"]) {
    const directory = path.join(home, revision);
    fs.mkdirSync(directory);
    fs.writeFileSync(
      path.join(directory, "package.json"),
      JSON.stringify({
        version: "0.15.10",
        paseoDistribution: { sourceRevision: revision.repeat(40), updatePolicy: "local-only" },
      }),
    );
    await createPackage(directory, path.join(home, `${revision}.asar`));
  }

  const hash = require("node:crypto").createHash("sha256");
  for await (const bytes of fs.createReadStream(archive)) hash.update(bytes);
  const expected = hash.digest("hex");
  fs.writeFileSync(
    probe,
    `
const assert = require('node:assert/strict');
const physical = require('original-fs');
const [archive, utility, expected] = process.argv.slice(2);
(async () => {
  const before = await physical.promises.lstat(archive);
  assert.equal(before.isFile(), true);
  const { hashPhysicalBundleFile, readPhysicalAsarPackage } = require(utility);
  await assert.rejects(
    hashPhysicalBundleFile(archive, { ...before, ino: before.ino + 1 }),
    /Signed bundle changed during hashing/,
  );
  const result = await hashPhysicalBundleFile(archive, before);
  assert.equal(result.content, expected);
  const pkg = JSON.parse(await require('node:fs').promises.readFile(archive + '/package.json', 'utf8'));
  assert.equal(pkg.name, '@getpaseo/desktop');
  const path = require('node:path'), crypto = require('node:crypto'), home = path.dirname(__filename);
  const rawHash = file => crypto.createHash('sha256').update(physical.readFileSync(file)).digest('hex');
  const changed = path.join(home, 'a.asar'), replacement = path.join(home, 'b.asar');
  const cached = JSON.parse(require('node:fs').readFileSync(changed + '/package.json', 'utf8'));
  const beforeBytes = physical.readFileSync(changed), nextBytes = physical.readFileSync(replacement);
  physical.renameSync(replacement, changed);
  assert.equal(JSON.parse(require('node:fs').readFileSync(changed + '/package.json', 'utf8')).paseoDistribution.sourceRevision, cached.paseoDistribution.sourceRevision);
  assert.equal((await readPhysicalAsarPackage(changed, rawHash(changed))).paseoDistribution.sourceRevision, 'b'.repeat(40));
  await assert.rejects(readPhysicalAsarPackage(changed, '0'.repeat(64)), /Physical ASAR changed/);
  const malformed = [Buffer.alloc(8), beforeBytes.subarray(0, 12), Buffer.from(beforeBytes), Buffer.from(beforeBytes)];
  malformed[2].writeUInt32LE(0xffffffff, 4);
  malformed[3].writeUInt32LE(0xffffffff, 12);
  for (const [index, bytes] of malformed.entries()) {
    const file = path.join(home, 'malformed-' + index + '.asar'); physical.writeFileSync(file, bytes);
    await assert.rejects(readPhysicalAsarPackage(file, rawHash(file)));
  }
  const encode = entry => {
    const json = Buffer.from(JSON.stringify({files:{'package.json':entry}})), payload = Math.ceil((json.length+4)/4)*4, header = Buffer.alloc(payload+4), prefix = Buffer.alloc(8);
    header.writeUInt32LE(payload,0);header.writeUInt32LE(json.length,4);json.copy(header,8);prefix.writeUInt32LE(4,0);prefix.writeUInt32LE(header.length,4);
    return Buffer.concat([prefix,header,Buffer.from('{}')]);
  };
  for (const [index, entry] of [
    {size:2,offset:'9007199254740992'}, {size:1048577,offset:'0'}, {size:2,offset:'9'},
    {size:2,offset:'0',unpacked:true}, {size:2,offset:'0',link:'other'}, {size:2,offset:'0',compressed:true},
  ].entries()) { const file=path.join(home,'entry-'+index+'.asar');physical.writeFileSync(file,encode(entry));await assert.rejects(readPhysicalAsarPackage(file,rawHash(file))); }
  const race = path.join(home,'race.asar'), incoming=path.join(home,'incoming.asar');physical.writeFileSync(race,beforeBytes);physical.writeFileSync(incoming,nextBytes);
  const originalOpen=physical.promises.open;
  physical.promises.open=async (...args)=>{const handle=await originalOpen(...args);if(args[0]===race){const read=handle.read.bind(handle);let once=false;handle.read=async(...readArgs)=>{const result=await read(...readArgs);if(!once){once=true;physical.renameSync(incoming,race);}return result;};}return handle;};
  delete require.cache[require.resolve(utility)];const raceReader=require(utility).readPhysicalAsarPackage;physical.promises.open=originalOpen;
  await assert.rejects(raceReader(race,crypto.createHash('sha256').update(beforeBytes).digest('hex')),/Physical ASAR changed/);
  console.log(JSON.stringify({ physicalAsarHash: result.content, virtualMetadata: true, cachedReplacementBypassed: true, malformedRejected: 10, identityRaceRejected: true }));
})().catch(error => { console.error(error); process.exitCode = 1; });
`,
    { mode: 0o600 },
  );
  const environment = Object.fromEntries(
    ["PATH", "SystemRoot", "WINDIR", "LANG"]
      .filter((key) => process.env[key])
      .map((key) => [key, process.env[key]]),
  );
  const result = spawnSync(
    executable,
    [
      probe,
      archive,
      utilityPath ?? path.join(archive, "dist", "local-update", "signed-installed-bundle.js"),
      expected,
    ],
    {
      env: {
        ...environment,
        ELECTRON_RUN_AS_NODE: "1",
        HOME: home,
        USERPROFILE: home,
        TMPDIR: home,
        TMP: home,
        TEMP: home,
      },
      encoding: "utf8",
      timeout: 30000,
    },
  );
  assert.equal(result.status, 0, `Physical ASAR preflight failed: ${result.stderr}`);
  return JSON.parse(result.stdout.trim());
}

async function smokePackagedDesktopApp({
  appPath,
  executablePath = getExecutablePath(appPath),
  launchArgs = [],
  expectedSandbox,
}) {
  assertExecutable(executablePath, "Packaged app executable");
  assertLinuxDesktopIdentity(appPath);
  await smokePhysicalAsarHash({ appPath });
  if (process.platform === "darwin") {
    await smokeMaintenanceExclusiveRename({
      helperBinary: path.join(appPath, "Contents/Helpers/paseo-maintenance-rename"),
    });
  }
  assertDarwinSigningAndLibraryValidation(appPath);
  await smokeColdCliDaemonStart({ appPath });

  const userData = createTempDir("paseo-smoke-user-data-");
  const daemonHome = createTempDir("paseo-smoke-daemon-home-");
  const daemonPort = await reserveLocalTcpPort();
  let cdpPort = await reserveLocalTcpPort();
  for (let attempt = 0; cdpPort === daemonPort && attempt < 10; attempt += 1) {
    cdpPort = await reserveLocalTcpPort();
  }
  if (cdpPort === daemonPort) {
    throw new Error("Failed to reserve distinct TCP ports for the daemon and CDP");
  }
  const listen = `127.0.0.1:${daemonPort}`;
  configureIsolatedDaemonHome(daemonHome, listen);
  const env = createIsolatedDesktopEnv({
    home: daemonHome,
    listen,
    userData,
    cdpPort,
  });

  const stdout = [];
  const stderr = [];
  const launch = getLaunchCommand(executablePath, launchArgs);
  console.log(`Packaged desktop smoke: launching ${launch.command} ${launch.args.join(" ")}`);
  const child = spawn(launch.command, launch.args, {
    detached: process.platform !== "win32",
    env,
    stdio: ["pipe", "pipe", "pipe"],
  });
  child.stdout.on("data", (chunk) => stdout.push(chunk.toString()));
  child.stderr.on("data", (chunk) => stderr.push(chunk.toString()));
  child.once("error", (error) =>
    stderr.push(`Packaged app launch error: ${error.stack ?? error}\n`),
  );
  const deadline = Date.now() + SMOKE_TIMEOUT_MS;

  let browser = null;
  let page = null;
  let daemonStopped = false;

  const stopDaemonForCleanup = async () => {
    if (daemonStopped) {
      return;
    }

    await stopCliDaemon({ appPath, env });
    daemonStopped = true;
  };

  try {
    browser = await connectToPackagedApp({
      child,
      cdpPort,
      stdout,
      stderr,
      userData,
      daemonHome,
      deadline,
    });
    page = await waitForPackagedAppPage(browser, deadline);
    await assertPackagedRendererLoaded(page, deadline);
    console.log("Packaged desktop smoke: real app renderer and preload bridge loaded");
    const status = await waitForRendererStartedDaemon({
      page,
      daemonHome,
      listen,
      stdout,
      stderr,
      userData,
      deadline,
    });
    console.log("Packaged desktop smoke: renderer-started desktop daemon reported running");
    await assertBuiltinPluginsStarted(listen);
    console.log("Packaged desktop smoke: every built-in plugin started");
    await smokeCliShim({ appPath, env });
    if (process.platform === "linux") {
      smokeDesktopCliPassthrough({ appPath, env });
    }
    await smokeCliTerminal({ appPath, env });
    if (expectedSandbox !== undefined) {
      await assertSandboxState({ browser, page, expectedSandbox, stdout, stderr });
      await openSmokeWorkspace({ appPath, env, page, daemonHome });
    }
    await writeSmokeArtifacts({ page, stdout, stderr, userData, daemonHome });
    await stopDaemonForCleanup();
    console.log(
      `Packaged desktop smoke passed: real renderer and preload loaded; renderer-started desktop daemon pid ${status.pid}, listen ${status.listen}; CLI shim daemon status and terminal smoke succeeded`,
    );
  } catch (error) {
    await writeSmokeArtifacts({ page, stdout, stderr, userData, daemonHome, error }).catch(
      (artifactError) => {
        console.warn(`Packaged desktop smoke: failed to write failure artifacts: ${artifactError}`);
      },
    );
    if (!daemonStopped) {
      try {
        await stopDaemonForCleanup();
      } catch {}
    }
    throw error;
  } finally {
    await browser?.close().catch(() => undefined);
    if (isRunning(child)) {
      terminateChild(child);
      if (!(await waitForChildExit(child))) {
        terminateChild(child, "SIGKILL");
        await waitForChildExit(child);
      }
    }
    releaseChildHandles(child);
    await removeTempDir(userData);
    await removeTempDir(daemonHome);
  }
}

module.exports = {
  assertLinuxDesktopIcon,
  smokePhysicalAsarHash,
  smokeMaintenanceExclusiveRename,
  assertDarwinSigningAndLibraryValidation,
  smokeDesktopCliPassthrough,
  smokePackagedDesktopApp,
};

if (require.main === module) {
  const appIndex = process.argv.indexOf("--app");
  const appPath = appIndex >= 0 ? process.argv[appIndex + 1] : null;
  if (!appPath) {
    process.stderr.write("Usage: node smoke-packaged-desktop-app.js --app <path-to-app>\n");
    process.exit(2);
  }

  smokePackagedDesktopApp({ appPath }).catch((error) => {
    const message = error instanceof Error ? (error.stack ?? error.message) : String(error);
    process.stderr.write(`${message}\n`);
    process.exit(1);
  });
}
