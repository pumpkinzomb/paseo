import {
  readDevUpdateDaemonHandoff,
  writeDevUpdateDaemonOwnership,
} from "../dev-update/daemon-handoff.js";
import { readFileSync } from "node:fs";
import { spawn } from "node:child_process";
import { matchesOwnedQuitDaemon, type OwnedQuitTarget } from "./quit-owned-daemon.js";
import path from "node:path";
import os from "node:os";
import { assertRegisteredPortVacant } from "../profile/registered-port-vacancy.js";
import {
  readRegisteredDaemon,
  isRegisteredCredentialTarget,
  assertRegisteredDaemonEvidence,
  assertDaemonLifecycleAllowed,
  type RegisteredDaemon,
} from "../profile/registered-daemon.js";
import { ensureRegisteredDaemon } from "../profile/registered-daemon-start.js";
import { installedDaemonEnv } from "../local-update/installed-daemon-env.js";
import { maintenanceRecord } from "../local-update/installed-maintenance.js";
import { registerInstalledColdStart } from "../local-update/installed-registration-cas.js";
import { verifySignedInstalledBundle } from "../local-update/signed-installed-bundle.js";
import { app, ipcMain, powerMonitor } from "electron";
import log from "electron-log/main";
import {
  resolvePaseoHome,
  startDaemonInstance,
  DaemonInstanceError,
  stopDaemonInstance,
  readDaemonInstance,
  readInstalledMaintenancePredecessor,
  INSTALLED_MAINTENANCE_TRUST,
  isSameDaemonInstance,
  readLocalCredentialForTarget,
  type DaemonInstance,
} from "@getpaseo/server/daemon-control";
import {
  createDesktopAttachmentManager,
  type DesktopAttachmentManager,
} from "../features/attachments.js";
import {
  checkForAppUpdate,
  downloadAndInstallUpdate,
  type AppUpdateCheckIntent,
  type AppReleaseChannel,
} from "../features/auto-updater.js";
import {
  getBundledCliShimPath,
  getCliInstallStatus,
  installCli,
  uninstallCli,
} from "../integrations/cli-install/index.js";
import {
  openLocalTransportSession,
  sendLocalTransportMessage,
  closeLocalTransportSession,
} from "./local-transport.js";
import { createNodeEntrypointInvocation, resolveDaemonRunnerEntrypoint } from "./runtime-paths.js";
import {
  ExternalCliCommandError,
  runExternalCliJsonCommand,
  runExternalCliTextCommand,
} from "./cli/external.js";
import {
  createDesktopSettingsCommandHandlers,
  type DesktopCommandHandler,
} from "../settings/desktop-settings-commands.js";
import type { DesktopSettings } from "../settings/desktop-settings.js";
import { getDesktopSettingsStore } from "../settings/desktop-settings-electron.js";
import { isRunningUnderARM64Translation } from "../system/arm64-translation.js";
import { describeSandbox } from "../diagnostics/sandbox.js";
import { getDesktopAppLogs } from "../diagnostics/app-logs.js";
import { getDesktopUpdaterDiagnostics } from "../diagnostics/updater.js";
import {
  deleteLegacySkillSelection,
  readLegacySkillSelection,
} from "../integrations/legacy-skill-selection.js";
import { tailFile } from "../diagnostics/tail-file.js";

const DAEMON_LOG_FILENAME = "daemon.log";
let ownedLaunch: { home: string; instance: DaemonInstance; retained?: boolean } | null = null;
let checkedDevUpdateDaemonHandoff = false;
let registeredDaemon: RegisteredDaemon | null = null;
let ownedRegisteredQuit: OwnedQuitTarget | null = null;

export async function initializeRegisteredDaemonConnection(): Promise<void> {
  if (!app.isPackaged) return;
  const metadata: unknown = JSON.parse(
    readFileSync(path.join(app.getAppPath(), "package.json"), "utf8"),
  );
  registeredDaemon = readRegisteredDaemon({
    packaged: app.isPackaged,
    metadata,
    userHome: os.homedir(),
    version: app.getVersion(),
  });
  if (!registeredDaemon) return;
  if (
    process.env.PASEO_ELECTRON_USER_DATA_DIR ||
    process.env.PASEO_HOME ||
    process.env.PASEO_DISABLE_SINGLE_INSTANCE_LOCK
  )
    throw new Error("Registered installed connection refuses development profile overrides");
  const previous = registeredDaemon;
  let startedHere = false;
  registeredDaemon = await ensureRegisteredDaemon(previous, {
    uid: process.getuid!(),
    readLive: () => readDaemonInstance(previous.home),
    verify: async (expected) => {
      await validateRegisteredConnection(expected);
    },
    registerColdStart: (expected, start) =>
      registerInstalledColdStart(os.homedir(), expected, start),
    authorizeColdStart: async () => {
      const bundle = path.join(os.homedir(), "Documents", "Paseo", "Paseo.app");
      if (app.getAppPath() !== path.join(bundle, "Contents", "Resources", "app.asar"))
        throw Error("Cold server start requires the installed Neko Agent app");
      const signed = await verifySignedInstalledBundle(bundle, INSTALLED_MAINTENANCE_TRUST.teamId);
      const { receipt } = await readInstalledMaintenancePredecessor(os.homedir());
      if (
        signed.version !== previous.version ||
        signed.revision !== receipt.revision ||
        receipt.instance.uid !== process.getuid!() ||
        !(["home", "serverId", "listen", "version"] as const).every(
          (key) => receipt.instance[key] === previous[key],
        ) ||
        (await maintenanceRecord(path.join(previous.home, "server-id"))).bytes.trim() !==
          previous.serverId
      )
        throw Error("The signed app does not match the registered server and workspace");
      await assertRegisteredPortVacant(previous.listen);
    },
    start: () => {
      const invocation = createNodeEntrypointInvocation({
        entrypoint: resolveDaemonRunnerEntrypoint(),
        argvMode: "node-script",
        args: [],
        baseEnv: installedDaemonEnv({
          HOME: os.homedir(),
          USER: os.userInfo().username,
          PATH: "/usr/bin:/bin:/usr/sbin:/sbin",
          LANG: process.env.LANG,
        }),
      });
      return startDaemonInstance({
        home: previous.home,
        ...invocation,
        env: {
          ...invocation.env,
          PASEO_CLI: getBundledCliShimPath(),
          PASEO_LISTEN: previous.listen,
          PASEO_INSTALLED_UPDATE_CONTROL: "1",
        },
        mode: "managed",
        desktopManaged: false,
        timeoutMs: 30_000,
        signal: AbortSignal.timeout(29_000),
      }).then((result) => {
        startedHere = result.spawned;
        return result;
      });
    },
  });
  if (startedHere) {
    // Do not acquire ownership from an existing registered connection.
    const live = await readDaemonInstance(registeredDaemon.home);
    if (
      live &&
      live.pid === registeredDaemon.pid &&
      live.startedAt === registeredDaemon.startedAt &&
      live.listen === registeredDaemon.listen &&
      live.serverId === registeredDaemon.serverId &&
      live.uid === process.getuid!()
    ) {
      ownedRegisteredQuit = { home: registeredDaemon.home, identity: live };
    }
  }
}
async function validateRegisteredConnection(
  expected = registeredDaemon,
): Promise<Record<string, unknown>> {
  if (!expected) throw new Error("No registered daemon");
  const instance = await readDaemonInstance(expected.home);
  const status = (await runExternalCliJsonCommand([
    "daemon",
    "status",
    "--home",
    expected.home,
    "--json",
  ])) as Record<string, unknown>;
  assertRegisteredDaemonEvidence(expected, instance, status);
  return status;
}

type DesktopDaemonState = "starting" | "running" | "stopped" | "errored";
const DESKTOP_DAEMON_STOP_REASON_VALUES = [
  "manual_ipc",
  "settings",
  "host_remove",
  "quit",
  "app_update",
  "version_mismatch",
  "restart",
] as const;
export type DesktopDaemonStopReason = (typeof DESKTOP_DAEMON_STOP_REASON_VALUES)[number];

const DESKTOP_DAEMON_STOP_REASONS = new Set<string>(DESKTOP_DAEMON_STOP_REASON_VALUES);
const DEFAULT_DESKTOP_DAEMON_STOP_REASON: DesktopDaemonStopReason = "manual_ipc";

export interface DesktopDaemonStatus {
  serverId: string;
  status: DesktopDaemonState;
  listen: string | null;
  hostname: string | null;
  pid: number | null;
  home: string;
  version: string | null;
  desktopManaged: boolean;
  ownedByDesktop: boolean;
  startedAt: string | null;
  error: string | null;
}

interface DesktopDaemonLogs {
  logPath: string;
  contents: string;
}

function parseReleaseChannel(
  args: Record<string, unknown> | undefined,
): AppReleaseChannel | undefined {
  if (args?.releaseChannel === "beta") {
    return "beta";
  }
  if (args?.releaseChannel === "stable") {
    return "stable";
  }
  return undefined;
}

function parseAppUpdateCheckIntent(
  args: Record<string, unknown> | undefined,
): AppUpdateCheckIntent {
  return args?.intent === "manual" ? "manual" : "automatic";
}

function parseDesktopDaemonStopReason(
  args: Record<string, unknown> | undefined,
): DesktopDaemonStopReason {
  const reason = args?.reason;
  if (typeof reason === "string" && DESKTOP_DAEMON_STOP_REASONS.has(reason)) {
    return reason as DesktopDaemonStopReason;
  }
  return DEFAULT_DESKTOP_DAEMON_STOP_REASON;
}

// ---------------------------------------------------------------------------
// Utilities
// ---------------------------------------------------------------------------

function getPaseoHome(): string {
  return registeredDaemon?.home ?? resolvePaseoHome(process.env);
}

/** The local credential, only when `listen` is the daemon this desktop app manages. */
export async function readDesktopManagedLocalCredential(listen: string): Promise<string | null> {
  if (registeredDaemon) {
    const registration = registeredDaemon;
    if (!isRegisteredCredentialTarget(registration, listen)) return null;
    const status = await validateRegisteredConnection(registration);
    assertRegisteredDaemonEvidence(
      registration,
      await readDaemonInstance(registration.home),
      status,
    );
    const credential = readLocalCredentialForTarget(registration.home, registration.listen);
    assertRegisteredDaemonEvidence(
      registration,
      await readDaemonInstance(registration.home),
      status,
    );
    return credential;
  }
  const instance = await readDaemonInstance(getPaseoHome());
  if (!instance?.desktopManaged) return null;
  return readLocalCredentialForTarget(getPaseoHome(), listen);
}

function logFilePath(): string {
  return path.join(getPaseoHome(), DAEMON_LOG_FILENAME);
}

function getOwnedQuitTarget(): OwnedQuitTarget | null {
  const target = registeredDaemon
    ? ownedRegisteredQuit
    : ownedLaunch
      ? { home: ownedLaunch.home, identity: ownedLaunch.instance }
      : null;
  if (!target) return null;
  try {
    const lock = JSON.parse(readFileSync(path.join(target.home, "paseo.pid"), "utf8"));
    const uid = process.getuid?.() ?? target.identity.uid;
    // The ordinary supervisor publishes its endpoint and server ID after
    // acquisition. Accept that promotion only for the exact owned PID and
    // start stamp, then send the helper the current, complete identity.
    return matchesOwnedQuitDaemon(target.identity, lock, uid, !registeredDaemon) &&
      isProcessRunning(lock.pid)
      ? { home: target.home, identity: lock }
      : null;
  } catch {
    return null;
  }
}

export function isDesktopManagedDaemonRunningSync(): boolean {
  return getOwnedQuitTarget() !== null;
}

/** Keep a bounded, exact stop in flight even after the desktop UI exits. */
export async function stopOwnedDaemonWhenQuitting(): Promise<void> {
  // Keep Windows's existing graceful lifecycle RPC; a raw local force stop
  // there would skip the graceful channel entirely.
  if (process.platform === "win32") {
    await stopDesktopDaemon("quit");
    return;
  }
  const target = getOwnedQuitTarget();
  if (!target) return;
  const invocation = createNodeEntrypointInvocation({
    entrypoint: {
      entryPath: path.join(__dirname, "quit-owned-daemon-entrypoint.js"),
      execArgv: [],
    },
    argvMode: "node-script",
    args: [JSON.stringify(target)],
    baseEnv: process.env,
  });
  await new Promise<void>((resolve, reject) => {
    const helper = spawn(invocation.command, invocation.args, {
      detached: true,
      stdio: "ignore",
      windowsHide: true,
      env: invocation.env,
    });
    helper.once("error", reject);
    helper.once("exit", (code) => {
      if (code === 0) resolve();
      else reject(new Error("The desktop daemon quit helper could not confirm shutdown"));
    });
    helper.unref();
  });
}

function isProcessRunning(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    if (typeof err === "object" && err !== null && "code" in err && err.code === "EPERM") {
      return true;
    }
    return false;
  }
}

function logDesktopDaemonLifecycle(message: string, details?: Record<string, unknown>): void {
  log.info("[desktop daemon]", message, {
    pid: process.pid,
    ...details,
  });
}

function statusFromDaemonProbe(
  payload: Record<string, unknown>,
  home: string,
): DesktopDaemonStatus {
  const local = typeof payload.localDaemon === "string" ? payload.localDaemon : "stopped";
  const processAlive = local === "running" || local === "not_ready";
  let status: DesktopDaemonState = "stopped";
  if (local === "not_ready") status = "starting";
  if (local === "running") status = "running";
  return {
    serverId: typeof payload.serverId === "string" ? payload.serverId : "",
    status,
    listen: typeof payload.listen === "string" ? payload.listen : null,
    hostname:
      status === "running" && typeof payload.hostname === "string" ? payload.hostname : null,
    pid: processAlive && typeof payload.pid === "number" ? payload.pid : null,
    home,
    version: typeof payload.daemonVersion === "string" ? payload.daemonVersion : null,
    desktopManaged: payload.desktopManaged === true,
    startedAt: typeof payload.startedAt === "string" ? payload.startedAt : null,
    ownedByDesktop: Boolean(
      ownedLaunch &&
      ownedLaunch.home === home &&
      payload.pid === ownedLaunch.instance.pid &&
      payload.startedAt === ownedLaunch.instance.startedAt,
    ),
    error: null,
  };
}

function resolveDesktopAppVersion(): string {
  if (app.isPackaged) {
    return app.getVersion();
  }

  try {
    const packageJsonPath = path.join(__dirname, "..", "..", "package.json");
    const pkg = JSON.parse(readFileSync(packageJsonPath, "utf-8")) as {
      version?: unknown;
    };
    if (typeof pkg.version === "string" && pkg.version.trim().length > 0) {
      return pkg.version.trim();
    }
  } catch {
    // Fall back to Electron's default version if the package metadata is unavailable.
  }

  return app.getVersion();
}

// ---------------------------------------------------------------------------
// Daemon lifecycle
// ---------------------------------------------------------------------------

export async function resolveDesktopDaemonStatus(): Promise<DesktopDaemonStatus> {
  const home = getPaseoHome();

  try {
    // The app polls this while no local daemon runs. Answer that case in-process,
    // since launching the CLI once per poll keeps spawning processes while idle.
    if (registeredDaemon)
      return statusFromDaemonProbe(await validateRegisteredConnection(), registeredDaemon.home);
    const instance = await readDaemonInstance(home);
    if (!checkedDevUpdateDaemonHandoff && instance && !ownedLaunch && !app.isPackaged) {
      checkedDevUpdateDaemonHandoff = true;
      const handoff = {
        isPackaged: app.isPackaged,
        directory: process.env.PASEO_DEV_UPDATE_CONTROL_DIR,
        generation: process.env.PASEO_DEV_UPDATE_GENERATION,
        home,
        instance,
      };
      const adopted = readDevUpdateDaemonHandoff(handoff);
      if (adopted) {
        writeDevUpdateDaemonOwnership(handoff);
        ownedLaunch = { home, instance: adopted, retained: true };
        logDesktopDaemonLifecycle("adopted retained supervisor", { pid: adopted.pid });
      }
    }
    if (!instance) {
      return statusFromDaemonProbe({ localDaemon: "stopped" }, home);
    }

    const payload = (await runExternalCliJsonCommand([
      "daemon",
      "status",
      "--home",
      home,
      "--json",
    ])) as Record<string, unknown>;
    return statusFromDaemonProbe(payload, home);
  } catch (error) {
    const errorMessage = error instanceof Error ? error.message : String(error);
    logDesktopDaemonLifecycle("resolveStatus failed", { error: errorMessage });
    return {
      serverId: "",
      status: "errored",
      listen: null,
      hostname: null,
      pid: null,
      home,
      version: null,
      desktopManaged: false,
      ownedByDesktop: false,
      startedAt: null,
      error: errorMessage,
    };
  }
}

function normalizeVersion(version: string | null): string | null {
  const trimmed = version?.trim();
  if (!trimmed) return null;
  return trimmed.replace(/^v/i, "");
}

function shouldRestartForVersion(current: DesktopDaemonStatus): boolean {
  if (!current.desktopManaged) return false;
  const appVersion = normalizeVersion(resolveDesktopAppVersion());
  const daemonVersion = normalizeVersion(current.version);
  return Boolean(appVersion && daemonVersion && appVersion !== daemonVersion);
}

function assertBuiltInDaemonManagementEnabled(settings: DesktopSettings): void {
  if (!settings.daemon.manageBuiltInDaemon) {
    throw new Error("Built-in daemon management is disabled.");
  }
}

async function startDaemon(): Promise<DesktopDaemonStatus> {
  if (registeredDaemon)
    return statusFromDaemonProbe(await validateRegisteredConnection(), registeredDaemon.home);
  assertBuiltInDaemonManagementEnabled(await getDesktopSettingsStore().get());

  const current = await resolveDesktopDaemonStatus();
  logDesktopDaemonLifecycle("initial status check before start", {
    status: current.status,
    pid: current.pid,
    listen: current.listen,
    serverId: current.serverId || null,
    error: current.error,
    desktopManaged: current.desktopManaged,
  });
  if (current.status === "running" || current.status === "starting") {
    if (shouldRestartForVersion(current)) {
      logDesktopDaemonLifecycle("daemon version mismatch, restarting", {
        appVersion: normalizeVersion(resolveDesktopAppVersion()),
        daemonVersion: normalizeVersion(current.version),
      });
      await stopDesktopDaemon("version_mismatch");
    } else {
      return current;
    }
  }

  const home = getPaseoHome();
  const invocation = createNodeEntrypointInvocation({
    entrypoint: resolveDaemonRunnerEntrypoint(),
    argvMode: "node-script",
    args: [],
    baseEnv: process.env,
  });
  try {
    await startDaemonInstance({
      home,
      timeoutMs: 30_000,
      ...invocation,
      env: { ...invocation.env, PASEO_CLI: getBundledCliShimPath() },
      mode: "managed",
      desktopManaged: true,
      onAcquired: (instance) => {
        ownedLaunch = { home, instance };
      },
      onReady: (instance) => {
        if (ownedLaunch?.home === home && isSameDaemonInstance(ownedLaunch.instance, instance)) {
          ownedLaunch = { home, instance };
        }
      },
    });
  } catch (error) {
    if (!(error instanceof DaemonInstanceError && error.code === "DAEMON_NOT_READY")) throw error;
  }
  return resolveDesktopDaemonStatus();
}

export async function stopDesktopDaemon(
  reason: DesktopDaemonStopReason = DEFAULT_DESKTOP_DAEMON_STOP_REASON,
  confirmedInstance?: { pid: number; startedAt: string },
): Promise<DesktopDaemonStatus> {
  assertDaemonLifecycleAllowed(registeredDaemon);
  const home = getPaseoHome();
  const instance = await readDaemonInstance(home);
  const launchedThisSession = Boolean(
    instance &&
    ownedLaunch &&
    ownedLaunch.home === home &&
    isSameDaemonInstance(instance, ownedLaunch.instance),
  );
  const owned = launchedThisSession || (await replacesDesktopDaemon(reason, instance));
  const explicit =
    reason === "manual_ipc" &&
    confirmedInstance &&
    instance &&
    instance.pid === confirmedInstance.pid &&
    instance.startedAt === confirmedInstance.startedAt;
  if (confirmedInstance && !explicit)
    throw new Error(
      "Daemon changed since confirmation; inspect its current home and PID before stopping it.",
    );
  if (!instance || (!owned && !explicit)) return resolveDesktopDaemonStatus();
  const keepTerminals = keepsTerminalsOnStop(reason, process.platform);
  logDesktopDaemonLifecycle("stopping captured supervisor", {
    reason,
    pid: instance.pid,
    owned,
    keepTerminals,
  });
  await stopCapturedDaemon({ home, instance, reason, keepTerminals });
  if (launchedThisSession) ownedLaunch = null;
  return resolveDesktopDaemonStatus();
}

/** An app update or a version mismatch replaces the daemon with the one this Desktop bundles. */
function isReplacement(reason: DesktopDaemonStopReason): boolean {
  return reason === "app_update" || reason === "version_mismatch";
}

/**
 * While Desktop manages the built-in daemon, a replacement applies to every daemon Desktop
 * launched, which `paseo.pid` records as `desktopManaged`. That includes one an earlier Desktop
 * session left running. Other automatic stops apply only to a daemon this session launched.
 */
async function replacesDesktopDaemon(
  reason: DesktopDaemonStopReason,
  instance: DaemonInstance | null,
): Promise<boolean> {
  if (!isReplacement(reason) || instance?.desktopManaged !== true) return false;
  return (await getDesktopSettingsStore().get()).daemon.manageBuiltInDaemon;
}

export interface StopCapturedDaemonInput {
  home: string;
  instance: DaemonInstance;
  reason: DesktopDaemonStopReason;
  keepTerminals: boolean;
  stopInstance?: typeof stopDaemonInstance;
  runCliJson?: typeof runExternalCliJsonCommand;
  log?: typeof logDesktopDaemonLifecycle;
}

/** Stops the supervisor desktop captured, keeping its terminals when asked and supported. */
export async function stopCapturedDaemon(input: StopCapturedDaemonInput): Promise<void> {
  assertDaemonLifecycleAllowed(registeredDaemon);
  const stopInstance = input.stopInstance ?? stopDaemonInstance;
  const runCliJson = input.runCliJson ?? runExternalCliJsonCommand;
  const logLifecycle = input.log ?? logDesktopDaemonLifecycle;
  const stop = (keep: boolean) =>
    stopInstance(input.home, {
      instance: input.instance,
      timeoutMs: 15_000,
      keepTerminals: keep,
      requestShutdown: async (ready) => {
        await runCliJson([
          "daemon",
          "stop",
          "--host",
          ready.listen,
          ...(keep ? ["--keep-terminals"] : []),
          "--json",
        ]);
      },
    });
  try {
    await stop(input.keepTerminals);
  } catch (error) {
    // The CLI refuses a keep stop before sending anything when the daemon predates the feature;
    // that daemon closes terminals on every stop, as every upgrade did before.
    if (
      !input.keepTerminals ||
      !(error instanceof ExternalCliCommandError) ||
      error.code !== "TERMINALS_KEEP_UNSUPPORTED"
    ) {
      throw error;
    }
    const version = typeof error.error?.version === "string" ? error.error.version : "unknown";
    logLifecycle(`daemon v${version} cannot keep terminals; stopping it and closing them`, {
      reason: input.reason,
      pid: input.instance.pid,
    });
    await stop(false);
  }
}

/**
 * Whether a desktop stop keeps the daemon's terminals running for the daemon that replaces it.
 * Only when one comes straight back (an app update, a version-mismatch restart), and never on
 * Windows: a surviving terminal worker runs Paseo.exe and would lock the install folder the
 * update replaces. Quit, Settings, host removal and manual stops close terminals.
 */
export function keepsTerminalsOnStop(
  reason: DesktopDaemonStopReason,
  platform: NodeJS.Platform,
): boolean {
  if (platform === "win32") return false;
  return isReplacement(reason);
}

async function restartDaemon(): Promise<DesktopDaemonStatus> {
  assertDaemonLifecycleAllowed(registeredDaemon);
  await runExternalCliJsonCommand(["daemon", "restart", "--home", getPaseoHome(), "--json"]);
  return resolveDesktopDaemonStatus();
}

function getDaemonLogs(): DesktopDaemonLogs {
  const logPath = logFilePath();
  return {
    logPath,
    contents: tailFile(logPath, 100),
  };
}

async function getCliDaemonStatus(): Promise<string> {
  return await runExternalCliTextCommand(["daemon", "status", "--home", getPaseoHome()]);
}

async function getLocalDaemonVersion(): Promise<{ version: string | null; error: string | null }> {
  const status = await resolveDesktopDaemonStatus();
  if (status.status !== "running") {
    return { version: null, error: "Daemon is not running." };
  }
  return {
    version: status.version,
    error: status.version ? null : "Running daemon did not report a version.",
  };
}

async function resolveRequestedReleaseChannel(
  args: Record<string, unknown> | undefined,
): Promise<AppReleaseChannel> {
  const explicit = parseReleaseChannel(args);
  if (explicit) return explicit;
  try {
    return (await getDesktopSettingsStore().get()).releaseChannel;
  } catch (error) {
    console.warn(
      "[auto-updater] Failed to read release channel from desktop settings, defaulting to stable:",
      error,
    );
    return "stable";
  }
}

// ---------------------------------------------------------------------------
// IPC registration
// ---------------------------------------------------------------------------

export function createDaemonCommandHandlers(options?: {
  attachments?: DesktopAttachmentManager;
}): Record<string, DesktopCommandHandler> {
  const attachments = options?.attachments ?? createDesktopAttachmentManager();
  return {
    ...createDesktopSettingsCommandHandlers({ settingsStore: getDesktopSettingsStore() }),
    desktop_get_runtime_info: () => ({
      appVersion: resolveDesktopAppVersion(),
      runningUnderARM64Translation: isRunningUnderARM64Translation(),
    }),
    desktop_daemon_status: () => resolveDesktopDaemonStatus(),
    desktop_local_credential: async (args) =>
      typeof args?.listen === "string"
        ? await readDesktopManagedLocalCredential(args.listen)
        : null,
    start_desktop_daemon: () => startDaemon(),
    stop_desktop_daemon: (args) =>
      stopDesktopDaemon(
        parseDesktopDaemonStopReason(args),
        typeof args?.pid === "number" && typeof args.startedAt === "string"
          ? { pid: args.pid, startedAt: args.startedAt }
          : undefined,
      ),
    restart_desktop_daemon: () => restartDaemon(),
    desktop_daemon_logs: () => getDaemonLogs(),
    desktop_sandbox_diagnostics: () =>
      describeSandbox({
        disabled: app.commandLine.hasSwitch("no-sandbox"),
        launcherReason: process.env.PASEO_DESKTOP_SANDBOX_REASON,
      }),
    desktop_app_logs: () => getDesktopAppLogs(),
    desktop_update_diagnostics: () => getDesktopUpdaterDiagnostics(),
    desktop_get_system_idle_time: () => powerMonitor.getSystemIdleTime() * 1000,
    cli_daemon_status: () => getCliDaemonStatus(),
    write_attachment_base64: (args, context) =>
      attachments.writeAttachmentBase64(args ?? {}, context?.senderWebContentsId),
    write_attachment_bytes: (args, context) =>
      attachments.writeAttachmentBytes(args ?? {}, context?.senderWebContentsId),
    copy_attachment_file: (args, context) =>
      attachments.copyAttachmentFileToManagedStorage(args ?? {}, context?.senderWebContentsId),
    read_file_base64: (args, context) =>
      attachments.readManagedFileBase64(args ?? {}, context?.senderWebContentsId),
    find_attachment_file: (args, context) =>
      attachments.findManagedAttachmentFile(args ?? {}, context?.senderWebContentsId),
    delete_attachment_file: (args, context) =>
      attachments.deleteManagedAttachmentFile(args ?? {}, context?.senderWebContentsId),
    garbage_collect_attachment_files: (args, context) =>
      attachments.garbageCollectManagedAttachmentFiles(args ?? {}, context?.senderWebContentsId),
    open_local_daemon_transport: async (args) => await openLocalTransportSession(args),
    send_local_daemon_transport_message: async (args) => {
      await sendLocalTransportMessage(
        args as { sessionId: string; text?: string; binaryBase64?: string },
      );
    },
    close_local_daemon_transport: (args) => {
      const sessionId =
        typeof args === "object" && args !== null && "sessionId" in args
          ? (args as { sessionId: string }).sessionId
          : "";
      if (sessionId) closeLocalTransportSession(sessionId);
    },
    check_app_update: async (args) => {
      const currentVersion = resolveDesktopAppVersion();
      const releaseChannel = await resolveRequestedReleaseChannel(args);
      const intent = parseAppUpdateCheckIntent(args);
      return checkForAppUpdate({
        currentVersion,
        releaseChannel,
        intent,
      });
    },
    install_app_update: async (args) => {
      const currentVersion = resolveDesktopAppVersion();
      return downloadAndInstallUpdate(
        { currentVersion, releaseChannel: await resolveRequestedReleaseChannel(args) },
        async () => {
          await stopDesktopDaemon("app_update");
        },
      );
    },
    get_local_daemon_version: () => getLocalDaemonVersion(),
    install_cli: () => installCli(),
    uninstall_cli: () => uninstallCli(),
    get_cli_install_status: () => getCliInstallStatus(),
    read_legacy_skill_selection: () => readLegacySkillSelection(),
    delete_legacy_skill_selection: () => deleteLegacySkillSelection(),
  };
}

const attachmentIngressCommands = new Set([
  "write_attachment_base64",
  "write_attachment_bytes",
  "copy_attachment_file",
  "read_file_base64",
]);

export function registerDaemonManager(options?: {
  attachments?: DesktopAttachmentManager;
  isTrustedAttachmentFrame?: (event: Electron.IpcMainInvokeEvent) => boolean;
}): void {
  const handlers = createDaemonCommandHandlers(options);

  ipcMain.handle(
    "paseo:invoke",
    async (_event, command: string, args?: Record<string, unknown>) => {
      const handler = handlers[command];
      if (!handler) {
        throw new Error(`Unknown desktop command: ${command}`);
      }
      const senderId = _event.sender.id;
      const context = { senderWebContentsId: senderId };
      const ingress = attachmentIngressCommands.has(command);
      const attachment =
        ingress ||
        command === "delete_attachment_file" ||
        command === "garbage_collect_attachment_files";
      if (
        attachment &&
        options?.isTrustedAttachmentFrame &&
        !options.isTrustedAttachmentFrame(_event)
      )
        throw Error("Attachment commands require the Neko Agent application frame.");
      if (!ingress) return await handler(args, context);

      // A renderer timeout alone cannot establish whether the IPC request
      // reached this process. Correlate admission and completion without data.
      const startedAt = Date.now();
      log.info("[AttachmentPipeline] Desktop started", { command, senderId });
      try {
        const value = await handler(args, context);
        log.info("[AttachmentPipeline] Desktop completed", {
          command,
          senderId,
          elapsedMs: Date.now() - startedAt,
        });
        return value;
      } catch (error) {
        log.warn("[AttachmentPipeline] Desktop failed", {
          command,
          senderId,
          elapsedMs: Date.now() - startedAt,
        });
        throw error;
      }
    },
  );
}
