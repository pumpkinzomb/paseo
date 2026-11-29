export { retireHistoricalLegacyZipOnly } from "./installed-historical-legacy-archive.js";
export {
  hasEnrolledLegacyPredecessor,
  retireArchivedLegacyPredecessor,
  retireLegacyDirectPredecessor,
} from "./installed-legacy-predecessor.js";
export {
  assertInstalledVersionArchiveLease,
  InstalledVersionArchiveBusy,
  withInstalledVersionArchiveLease,
} from "./installed-version-archive-lease.js";

export { resolveInstalledVersionArchive } from "./installed-version-archive-reader.js";
export { retireForwardOnlyVersionArchives } from "./installed-version-retirement-native.js";

export {
  assertInstalledMaintenanceDestination,
  finalizeCompletedInstalledUpdate,
  resolveStartupReleasedOfflineCompletion,
  InstalledUpdateFinalizationBusy,
  readFinalizedInstalledHandoff,
  readInstalledMaintenancePredecessor,
  readReleasedDirectMaintenanceArchiveAuthority,
  readClosedDirectApprovalForSupersession,
  listInstalledRetentionCandidates,
  inspectFinalizedHistoricalLegacyZips,
  withInstalledVersionRetirementFence,
  recoverInterruptedArchiveRetirement,
  recordInstalledRetentionEligibility,
} from "./installed-update-finalization.js";
import { assertNoPendingHomeMigration } from "./migration-startup-barrier.js";
import { spawn } from "node:child_process";
import { lstat, readdir, readFile, realpath } from "node:fs/promises";
import path from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import {
  getPidLockInfo,
  isPidLockOwnerRunning,
  isSamePidLock,
  releasePidLock,
  type PidLockInfo,
} from "./pid-lock.js";
import { daemonLaunchEnvironment } from "./config-environment.js";
import { readPersistedConfig } from "./persisted-config.js";
import { reapTerminalWorkers } from "../terminal/terminal-worker-reaper.js";
import {
  listTerminalWorkerRecords,
  terminalWorkerDirectory,
} from "../terminal/terminal-worker-record.js";

/** Read-only fail-closed gate for the explicitly offline installed maintenance path. */
export async function assertNoInstalledMaintenanceTerminals(home: string) {
  const directory = terminalWorkerDirectory(home);
  const owner = process.getuid!();
  const state = await lstat(directory).catch((error: NodeJS.ErrnoException) => {
    if (error.code !== "ENOENT") throw error;
    return null;
  });
  if (!state) return;
  if (
    !state.isDirectory() ||
    state.isSymbolicLink() ||
    state.uid !== owner ||
    (state.mode & 0o077) !== 0 ||
    (await realpath(directory)) !== directory
  )
    throw new Error("Untrusted terminal-worker directory during maintenance");
  for (const name of await readdir(directory)) {
    if (!name.endsWith(".json")) continue;
    const record = await lstat(path.join(directory, name));
    if (
      !/^(?:[0-9]+|closing-[A-Za-z0-9-]+)\.json$/.test(name) ||
      !record.isFile() ||
      record.isSymbolicLink() ||
      record.uid !== owner ||
      record.nlink !== 1 ||
      (record.mode & 0o777) !== 0o600
    )
      throw new Error("Untrusted terminal-worker record during maintenance");
  }
  for (const entry of await listTerminalWorkerRecords(home)) {
    if ("error" in entry || entry.record.closing || entry.record.terminals.length > 0)
      throw new Error("Installed maintenance requires no live or unresolved terminal programs");
  }
}

import treeKill from "tree-kill";
const killTree = (pid: number, signal: string): Promise<void> =>
  new Promise((resolve, reject) =>
    treeKill(pid, signal, (error) => {
      if (error) {
        reject(error);
        return;
      }
      resolve();
    }),
  );

// Process ownership only: desktop and CLI load this entry in their own processes.
// Keep daemon bootstrap and WebSocket schemas out of its dependency tree.
// Trusted installed-maintenance executor reserves the same official PID fence;
// these primitives are not registered on renderer IPC or session RPC.
export {
  acquirePidLock,
  getPidLockInfo,
  releasePidLock,
  startPidLockHeartbeat,
} from "./pid-lock.js";
export type { InstalledMaintenanceMarker } from "./installed-maintenance-continuation.js";
export {
  INSTALLED_MAINTENANCE_TRUST,
  verifyInstalledMaintenanceContinuation,
} from "./installed-maintenance-continuation.js";
export { resolvePaseoHome } from "./paseo-home.js";
export { ensurePrivateDirectory } from "./private-files.js";
export { daemonLaunchEnvironment } from "./config-environment.js";
export { readLocalCredentialForTarget } from "./local-credential.js";
export {
  TerminalCleanupNotConfirmedError,
  retryUnconfirmedTerminalCleanup,
} from "../terminal/terminal-worker-reaper.js";
export {
  isSamePidLock as isSameDaemonInstance,
  type PidLockInfo as DaemonInstance,
} from "./pid-lock.js";

export class DaemonInstanceError extends Error {
  constructor(
    public readonly code: string,
    message: string,
  ) {
    super(message);
  }
}

export async function readDaemonInstance(home: string): Promise<PidLockInfo | null> {
  const lock = await getPidLockInfo(home);
  return lock && isPidLockOwnerRunning(lock) ? lock : null;
}

export function daemonLogPath(home: string): string {
  try {
    return path.resolve(home, readPersistedConfig(home).log?.file?.path ?? "daemon.log");
  } catch {
    return path.join(home, "daemon.log");
  }
}

export async function waitForDaemonReady(
  home: string,
  options: {
    timeoutMs?: number;
    instance?: PidLockInfo;
    signal?: AbortSignal;
  } = {},
): Promise<PidLockInfo & { listen: string }> {
  const deadline = Date.now() + (options.timeoutMs ?? 600_000);
  while (true) {
    options.signal?.throwIfAborted();
    const instance = await readDaemonInstance(home);
    if (!instance)
      throw new DaemonInstanceError(
        "DAEMON_NOT_RUNNING",
        `Daemon is not running for ${home}. Start with: paseo daemon start --home ${JSON.stringify(home)}`,
      );
    if (options.instance && !isSamePidLock(instance, options.instance)) {
      throw new DaemonInstanceError(
        "DAEMON_REPLACED",
        `Supervisor changed for ${home}; refusing to follow PID ${instance.pid}.`,
      );
    }
    if (instance.listen) return { ...instance, listen: instance.listen };
    if (Date.now() >= deadline) throw notReady(home, instance);
    await delay(100, undefined, { signal: options.signal });
  }
}

function notReady(home: string, instance: PidLockInfo): DaemonInstanceError {
  return new DaemonInstanceError(
    "DAEMON_NOT_READY",
    `Daemon PID ${instance.pid} remains running but is not ready for ${home}.\nLogs: ${daemonLogPath(home)}\nStatus: paseo daemon status --home ${JSON.stringify(home)}\nStop: paseo daemon stop --home ${JSON.stringify(home)}`,
  );
}

async function requestInstanceStop(
  home: string,
  instance: PidLockInfo,
  options: {
    force?: boolean;
    keepTerminals?: boolean;
    requestShutdown?: (instance: PidLockInfo & { listen: string }) => Promise<void>;
  },
) {
  let forced = false;
  let usedLifecycleRpc = false;
  if (options.keepTerminals) {
    // SIGTERM means "stop and close terminals"; keeping them always goes over the RPC.
    if (!instance.listen || !options.requestShutdown) {
      throw new DaemonInstanceError(
        "STOP_NO_GRACEFUL_CHANNEL",
        `PID ${instance.pid} for ${home} has no listen address, so it cannot be asked to keep its terminals.`,
      );
    }
    await options.requestShutdown({ ...instance, listen: instance.listen });
    return { forced, usedLifecycleRpc: true };
  }
  if (process.platform === "win32") {
    if (instance.listen && options.requestShutdown) {
      try {
        await options.requestShutdown({ ...instance, listen: instance.listen });
        usedLifecycleRpc = true;
      } catch (error) {
        if (!options.force) throw error;
        const current = await getPidLockInfo(home);
        if (current && !isSamePidLock(instance, current))
          throw new DaemonInstanceError(
            "DAEMON_REPLACED",
            `Supervisor changed for ${home}; refusing forced cleanup.`,
          );
        await killTree(instance.pid, "SIGKILL");
        forced = true;
      }
    } else if (!options.force) {
      throw new DaemonInstanceError(
        "STOP_NO_GRACEFUL_CHANNEL",
        `PID ${instance.pid} for ${home} has no graceful shutdown channel. Use --force explicitly to terminate it.`,
      );
    } else {
      await killTree(instance.pid, "SIGKILL");
      forced = true;
    }
  } else {
    try {
      process.kill(instance.pid, "SIGTERM");
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ESRCH") throw error;
    }
  }
  return { forced, usedLifecycleRpc };
}

export async function stopDaemonInstance(
  home: string,
  options: {
    instance?: PidLockInfo;
    force?: boolean;
    // Leave the terminal worker running so the next daemon adopts it. Not valid with force.
    keepTerminals?: boolean;
    timeoutMs?: number;
    killTimeoutMs?: number;
    requestShutdown?: (instance: PidLockInfo & { listen: string }) => Promise<void>;
  } = {},
): Promise<{
  action: "stopped" | "not_running";
  pid: number | null;
  forced: boolean;
  usedLifecycleRpc: boolean;
}> {
  const { timeoutMs = 15_000, killTimeoutMs = 3_000 } = options;
  assertStopOptions(options);
  const deadline = Date.now() + timeoutMs;
  const instance = await getPidLockInfo(home);
  if (options.instance && instance && !isSamePidLock(instance, options.instance)) {
    throw new DaemonInstanceError(
      "DAEMON_REPLACED",
      `Supervisor changed for ${home}; refusing to stop PID ${instance.pid}.`,
    );
  }
  if (!instance || !isPidLockOwnerRunning(instance)) {
    if (instance)
      await releasePidLock(home, { ownerPid: instance.pid, startedAt: instance.startedAt });
    // Terminals a `stop --keep-terminals` left behind belong to no daemon now; a plain stop
    // closes them.
    await closeLeftoverTerminals(home, { keepTerminals: options.keepTerminals, forced: false });
    return {
      action: "not_running",
      pid: instance?.pid ?? null,
      forced: false,
      usedLifecycleRpc: false,
    };
  }
  if (instance.pid <= 1 || instance.pid === process.pid)
    throw new Error("Refusing to stop invalid supervisor PID");
  let { forced, usedLifecycleRpc } = await requestInstanceStop(home, instance, options);
  const waitForExit = async (waitMs: number) => {
    const exitDeadline = Date.now() + waitMs;
    while (isPidLockOwnerRunning(instance)) {
      const current = await getPidLockInfo(home);
      if (current && !isSamePidLock(instance, current))
        throw new DaemonInstanceError(
          "DAEMON_REPLACED",
          `Supervisor changed for ${home}; stop of PID ${instance.pid} was not confirmed.`,
        );
      if (Date.now() >= exitDeadline) return false;
      await delay(100);
    }
    return true;
  };
  let stopped = await waitForExit(forced ? killTimeoutMs : Math.max(0, deadline - Date.now()));
  if (!stopped && options.force && !forced) {
    await killTree(instance.pid, "SIGKILL");
    forced = true;
    stopped = await waitForExit(killTimeoutMs);
  }
  if (!stopped)
    throw new DaemonInstanceError(
      "STOP_NOT_CONFIRMED",
      `Timed out waiting for supervisor PID ${instance.pid} in ${home} to exit${options.force ? "" : "; use --force to permit forced cleanup"}.`,
    );
  await releasePidLock(home, { ownerPid: instance.pid, startedAt: instance.startedAt });
  // The supervisor already closed the terminals unless it was killed; this confirms it, and
  // after --force (no graceful shutdown happened) does it at once.
  await closeLeftoverTerminals(home, { keepTerminals: options.keepTerminals, forced });
  return { action: "stopped", pid: instance.pid, forced, usedLifecycleRpc };
}

function assertStopOptions(options: { force?: boolean; keepTerminals?: boolean }): void {
  if (options.force && options.keepTerminals) {
    throw new DaemonInstanceError(
      "INVALID_STOP_OPTIONS",
      "--force kills terminals; it cannot be combined with --keep-terminals.",
    );
  }
}

async function closeLeftoverTerminals(
  home: string,
  options: { keepTerminals?: boolean; forced: boolean },
): Promise<void> {
  if (options.keepTerminals) return;
  await reapTerminalWorkers({ paseoHome: home, gracefulMs: options.forced ? 0 : undefined });
}

export async function startDaemonInstance(input: {
  home: string;
  command: string;
  args: string[];
  env: NodeJS.ProcessEnv;
  mode: "managed" | "deployment";
  desktopManaged?: boolean;
  foreground?: boolean;
  timeoutMs?: number;
  signal?: AbortSignal;
  onAcquired?: (instance: PidLockInfo) => void;
  onReady?: (instance: PidLockInfo & { listen: string }) => void;
}): Promise<{ instance: PidLockInfo; spawned: boolean; exitCode?: number }> {
  input.signal?.throwIfAborted();
  await assertNoPendingHomeMigration(input.home);
  const existing = await readDaemonInstance(input.home);
  if (existing) return { instance: existing, spawned: false };
  const {
    foreground = false,
    timeoutMs = 600_000,
    signal,
    onAcquired = () => {},
    onReady = () => {},
  } = input;
  const child = spawn(input.command, input.args, {
    env: daemonLaunchEnvironment(input),
    detached: !foreground,
    stdio: foreground ? "inherit" : "ignore",
    windowsHide: true,
  });
  let exit: { code: number; error?: Error } | undefined;
  const exited = new Promise<number>((resolve) => {
    child.once("error", (error) => {
      exit = { code: 1, error };
      resolve(1);
    });
    child.once("exit", (code) => {
      exit = { code: code ?? 1 };
      resolve(code ?? 1);
    });
  });
  const cancel = () => {
    if (child.pid && !exit) {
      child.ref();
      child.kill("SIGTERM");
    }
  };
  signal?.addEventListener("abort", cancel, { once: true });
  if (!foreground) child.unref();
  const deadline = foreground ? Infinity : Date.now() + timeoutMs;
  let acquired: PidLockInfo | undefined;
  async function waitUntilReady() {
    while (true) {
      signal?.throwIfAborted();
      const instance = await readDaemonInstance(input.home);
      if (instance && instance.pid !== child.pid) return { instance, spawned: false };
      if (instance && !acquired) {
        acquired = instance;
        onAcquired(instance);
      }
      if (exit) {
        const logPath = daemonLogPath(input.home);
        const log = await readFile(logPath, "utf8").catch(() => "");
        throw new DaemonInstanceError(
          "DAEMON_START_FAILED",
          `Daemon failed to start (${exit.error?.message ?? `exit ${exit.code}`}). Logs: ${logPath}\n${log.split("\n").slice(-30).join("\n")}`,
        );
      }
      if (instance?.listen) {
        const ready = { ...instance, listen: instance.listen };
        onReady(ready);
        return {
          instance: ready,
          spawned: true,
          ...(foreground ? { exitCode: await exited } : {}),
        };
      }
      if (Date.now() >= deadline) {
        if (acquired) throw notReady(input.home, acquired);
        throw new DaemonInstanceError(
          "DAEMON_NOT_READY",
          `Supervisor PID ${child.pid} remains running but has not published its lock for ${input.home}. Logs: ${daemonLogPath(input.home)}. Check paseo daemon status --home ${JSON.stringify(input.home)}. Stop with paseo daemon stop --home ${JSON.stringify(input.home)} once its lock is published, or signal this PID.`,
        );
      }
      await delay(100, undefined, { signal });
    }
  }
  try {
    return await waitUntilReady();
  } catch (error) {
    if (!(error instanceof DaemonInstanceError && error.code === "DAEMON_NOT_READY")) {
      cancel();
      const stopped = await Promise.race([
        exited.then(() => true),
        delay(15_000, false, { ref: false }),
      ]);
      if (!stopped && child.pid) {
        await killTree(child.pid, "SIGKILL");
        await exited;
      }
    }
    throw error;
  } finally {
    signal?.removeEventListener("abort", cancel);
  }
}
