import { readPaseoConfig } from "../utils/paseo-config-file.js";
import { createHash, randomUUID } from "node:crypto";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { setTimeout as delay } from "node:timers/promises";
import {
  collectDescendants,
  createTerminalWorkerProcessInspector,
} from "../terminal/terminal-worker-processes.js";
import { constants } from "node:fs";
import { lstat, link, mkdir, open, readdir, realpath, rename, unlink } from "node:fs/promises";
import path from "node:path";
import { z } from "zod";
import type { TerminalManager } from "../terminal/terminal-manager.js";
import { getScriptConfigs, isServiceScript, type ServiceScriptConfig } from "../utils/worktree.js";
import { writtenDuringThisBoot } from "./pid-lock.js";
import type { ServiceProxySubsystem } from "./service-proxy.js";
import { adoptWorkspaceServicePort } from "./workspace-service-port-registry.js";
import type { WorkspaceScriptRuntimeStore } from "./workspace-script-runtime-store.js";

const hex64 = z.string().regex(/^[a-f0-9]{64}$/);
const receiptSchema = z
  .object({
    version: z.literal(1),
    workspaceId: z.string().min(1),
    projectId: z.string().min(1),
    cwd: z.string(),
    scriptName: z.string().min(1),
    configuration: hex64,
    projectSlug: z.string().min(1),
    branchName: z.string().nullable(),
    publicBaseUrl: z.string().nullable(),
    port: z.number().int().min(1).max(65535),
    terminalId: z.string().uuid(),
    terminalCreatedAt: z.string().datetime(),
    terminalProgram: z
      .object({ pid: z.number().int().positive(), startedAt: z.string().min(1) })
      .strict()
      .nullable(),
  })
  .strict();
export type RetainedWorkspaceService = z.infer<typeof receiptSchema>;

function hash(value: string) {
  return createHash("sha256").update(value).digest("hex");
}
export function retainedServiceConfiguration(config: ServiceScriptConfig) {
  return hash(JSON.stringify([config.command, config.port ?? null]));
}
const key = (workspaceId: string, scriptName: string) =>
  hash(JSON.stringify([workspaceId, scriptName]));

export function createRetainedWorkspaceServices(
  home: string,
  directoryName = "retained-workspace-services-v1",
) {
  const dir = path.join(home, directoryName);
  const uid = process.getuid?.();
  async function requireDirectory() {
    await mkdir(dir, { mode: 0o700 }).catch((error: NodeJS.ErrnoException) => {
      if (error.code !== "EEXIST") throw error;
    });
    const info = await lstat(dir);
    if (
      !info.isDirectory() ||
      info.isSymbolicLink() ||
      (uid !== undefined && (info.uid !== uid || (info.mode & 0o777) !== 0o700))
    ) {
      throw new Error("Untrusted retained workspace service directory");
    }
  }
  async function read(filename: string) {
    const file = await open(filename, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0));
    try {
      const info = await file.stat();
      if (
        !info.isFile() ||
        info.nlink !== 1 ||
        info.size > 8192 ||
        (uid !== undefined && (info.uid !== uid || (info.mode & 0o777) !== 0o600))
      ) {
        throw new Error("Untrusted retained workspace service receipt");
      }
      const receipt = receiptSchema.parse(JSON.parse(await file.readFile("utf8")));
      if (filename !== filenameFor(receipt.workspaceId, receipt.scriptName))
        throw new Error("Retained workspace service receipt scope mismatch");
      return receipt;
    } finally {
      await file.close();
    }
  }
  function filenameFor(workspaceId: string, scriptName: string) {
    return path.join(dir, `${key(workspaceId, scriptName)}.json`);
  }
  return {
    async lookup(workspaceId: string, scriptName: string) {
      await requireDirectory();
      return read(filenameFor(workspaceId, scriptName)).catch((error: NodeJS.ErrnoException) => {
        if (error.code === "ENOENT") return null;
        throw error;
      });
    },
    async assertAvailable(workspaceId: string, scriptName: string) {
      await requireDirectory();
      try {
        await lstat(filenameFor(workspaceId, scriptName));
        throw new Error(
          "A previous retained service still owns this workspace script; another service was not started",
        );
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
      }
    },
    async remember(entry: RetainedWorkspaceService) {
      await requireDirectory();
      const data = receiptSchema.parse(entry);
      const name = filenameFor(data.workspaceId, data.scriptName);
      const temporary = path.join(dir, `.${randomUUID()}.tmp`);
      const file = await open(temporary, "wx", 0o600);
      try {
        try {
          await file.writeFile(JSON.stringify(data));
          await file.sync();
        } finally {
          await file.close();
        }
        await link(temporary, name); // Atomic exclusive publish; never overwrite another launch.
      } finally {
        await unlink(temporary);
      }
      if (process.platform !== "win32") {
        const directory = await open(dir, "r");
        try {
          await directory.sync();
        } finally {
          await directory.close();
        }
      }
    },
    async forget(
      entry: Pick<
        RetainedWorkspaceService,
        "workspaceId" | "scriptName" | "terminalId" | "terminalCreatedAt"
      >,
      expected?: RetainedWorkspaceService,
    ) {
      await requireDirectory();
      const name = filenameFor(entry.workspaceId, entry.scriptName);
      const current = await read(name).catch((error: NodeJS.ErrnoException) => {
        if (error.code !== "ENOENT") throw error;
        return null;
      });
      if (
        current?.terminalId === entry.terminalId &&
        current.terminalCreatedAt === entry.terminalCreatedAt &&
        (!expected || JSON.stringify(current) === JSON.stringify(expected))
      ) {
        try {
          await unlink(name);
          return true;
        } catch (error) {
          if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
        }
      }
      return false;
    },
    async entries() {
      await requireDirectory();
      const names = (await readdir(dir)).filter((name) => /^[a-f0-9]{64}\.json$/.test(name));
      return Promise.allSettled(names.map((name) => read(path.join(dir, name))));
    },
  };
}
export type RetainedWorkspaceServices = ReturnType<typeof createRetainedWorkspaceServices>;

export function createRetainedWorkspaceServicesIfSupported(home: string) {
  return process.platform === "darwin" ? createRetainedWorkspaceServices(home) : undefined;
}

const run = promisify(execFile);

/** No service-specific probe or user command: sample OS TCP listener owners,
 * and accept only identities independently attached to the exact worker PTY.
 * This first backend is macOS-only. Unknown/multiply-owned TCP ports fail closed.
 */
export async function proveOwnedWorkspaceServiceListener(
  receipt: Pick<RetainedWorkspaceService, "port" | "terminalProgram">,
  signal: AbortSignal,
) {
  if (
    process.platform !== "darwin" ||
    !receipt.terminalProgram ||
    !Number.isInteger(receipt.port) ||
    receipt.port < 1 ||
    receipt.port > 65535
  )
    return false;
  const terminalProgram = receipt.terminalProgram;
  const inspector = createTerminalWorkerProcessInspector({
    commandRunner: {
      exec: async (_command, args) =>
        run("/bin/ps", args, {
          env: { LC_ALL: "C" },
          signal,
          maxBuffer: 8 * 1024 * 1024,
        }),
    },
  });
  const owners = async () => {
    const { stdout } = await run(
      "/usr/sbin/lsof",
      ["-nP", "-a", `-iTCP:${receipt.port}`, "-sTCP:LISTEN", "-Fp"],
      { env: { LC_ALL: "C" }, signal, maxBuffer: 64 * 1024 },
    );
    let pid: number | undefined;
    const listenerPids = new Set<number>();
    // Darwin lsof emits an implicit file field even with -Fp. Accept only
    // process and numeric listening file records, never human-formatted output.
    for (const line of stdout.trim().split("\n")) {
      if (/^p[1-9][0-9]*$/.test(line)) {
        const parsed = Number(line.slice(1));
        if (!Number.isSafeInteger(parsed)) return [];
        pid = parsed;
      } else if (pid !== undefined && /^f[0-9]+$/.test(line)) {
        listenerPids.add(pid);
      } else {
        return [];
      }
    }
    return [...listenerPids];
  };
  async function sample() {
    const pids = await owners();
    if (pids.length !== 1) return null;
    const table = await inspector.listProcesses();
    const root = table.find(
      (candidate) =>
        candidate.pid === terminalProgram.pid && candidate.startedAt === terminalProgram.startedAt,
    );
    if (!root) return null;
    const member = [root, ...collectDescendants(table, root.pid)].find(
      (candidate) => candidate.pid === pids[0] && candidate.startedAt.length > 0,
    );
    return member ? { pid: member.pid, ppid: member.ppid, startedAt: member.startedAt } : null;
  }
  const first = await sample();
  if (!first) return false;
  const second = await sample();
  return Boolean(
    second &&
    first.pid === second.pid &&
    first.ppid === second.ppid &&
    first.startedAt === second.startedAt &&
    !signal.aborted,
  );
}

async function verifyRetainedWorkspaceConfig(
  receipt: RetainedWorkspaceService,
  options: {
    resolveTrustedWorkspace(id: string): Promise<{ cwd: string; projectId: string } | null>;
    currentPublicBaseUrl: string | null;
  },
) {
  const workspace = await options.resolveTrustedWorkspace(receipt.workspaceId);
  if (
    !workspace ||
    workspace.projectId !== receipt.projectId ||
    !receipt.terminalProgram ||
    (await realpath(workspace.cwd)) !== receipt.cwd ||
    receipt.publicBaseUrl !== options.currentPublicBaseUrl
  )
    return false;
  const configResult = await readPaseoConfig(receipt.cwd);
  const script = configResult.ok && getScriptConfigs(configResult.config).get(receipt.scriptName);
  return Boolean(
    script &&
    isServiceScript(script) &&
    retainedServiceConfiguration(script) === receipt.configuration,
  );
}

const installedRestartSchema = z
  .object({
    schemaVersion: z.literal(1),
    candidateDigest: hex64,
    capability: z
      .object({
        schemaVersion: z.literal(1),
        token: z.string().regex(/^[a-f0-9]{32}$/),
        oldRevision: z.string().regex(/^[a-f0-9]{40}$/),
        nextRevision: z.string().regex(/^[a-f0-9]{40}$/),
        nextVersion: z.string().min(1),
        original: z
          .object({
            uid: z.number().int().nonnegative(),
            home: z.string(),
            serverId: z.string().min(1),
            pid: z.number().int().positive(),
            startedAt: z.string().min(1),
            listen: z.string(),
            version: z.string().min(1),
          })
          .strict(),
      })
      .strict(),
  })
  .strict();
export type InstalledServiceRestartBinding = z.infer<typeof installedRestartSchema>;

const restartCheckpointSchema = z
  .object({
    version: z.literal(1),
    supervisor: z
      .object({ pid: z.number().int().positive(), startedAt: z.string().min(1) })
      .strict(),
    installed: installedRestartSchema.optional(),
    capturedAt: z.number().int().positive(),
    services: z.array(receiptSchema).max(32),
  })
  .strict();

type ServiceRestartSupervisor = z.infer<typeof restartCheckpointSchema>["supervisor"];
const restartCheckpointAge = 120_000;

async function readRestartCheckpoint(
  filename: string,
  supervisor: ServiceRestartSupervisor,
  installed?: InstalledServiceRestartBinding,
) {
  const file = await open(filename, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0));
  try {
    const stat = await file.stat();
    if (
      !stat.isFile() ||
      stat.nlink !== 1 ||
      stat.size > 256 * 1024 ||
      stat.uid !== process.getuid?.() ||
      (stat.mode & 0o777) !== 0o600
    )
      return [];
    const value = restartCheckpointSchema.parse(JSON.parse(await file.readFile("utf8")));
    const after = await lstat(filename);
    if (
      stat.ino !== after.ino ||
      stat.dev !== after.dev ||
      stat.mtimeMs !== after.mtimeMs ||
      stat.ctimeMs !== after.ctimeMs ||
      stat.size !== after.size
    )
      return [];
    const age = Date.now() - value.capturedAt;
    if (age < 0 || age > (installed ? 5 * 60_000 : restartCheckpointAge)) return [];
    return matchesRestartSupervisor(value, supervisor, installed) ? value.services : [];
  } finally {
    await file.close();
  }
}
function matchesRestartSupervisor(
  value: z.infer<typeof restartCheckpointSchema>,
  supervisor: ServiceRestartSupervisor,
  installed?: InstalledServiceRestartBinding,
) {
  const sameSupervisor =
    value.supervisor.pid === supervisor.pid && value.supervisor.startedAt === supervisor.startedAt;
  return installed
    ? !sameSupervisor &&
        value.installed &&
        JSON.stringify(installedRestartSchema.parse(installed)) === JSON.stringify(value.installed)
    : sameSupervisor && !value.installed;
}

export function createWorkspaceServiceRestartCheckpoint(
  home: string,
  kind: "supervisor" | "installed" = "supervisor",
) {
  const filename = path.join(
    home,
    kind === "installed"
      ? "managed-services-installed-restart-v1.json"
      : "managed-services-restart-v1.json",
  );
  async function syncDirectory() {
    const dir = await open(home, "r");
    try {
      await dir.sync();
    } finally {
      await dir.close();
    }
  }
  return {
    async capture(options: {
      supervisor: ServiceRestartSupervisor;
      installed?: InstalledServiceRestartBinding;
      receipts: RetainedWorkspaceServices;
      terminalManager: Pick<TerminalManager, "getTerminal">;
      runtime: WorkspaceScriptRuntimeStore;
      verifyListener?: typeof proveOwnedWorkspaceServiceListener;
    }) {
      if (
        (kind === "installed") !== Boolean(options.installed) ||
        (options.installed &&
          (options.installed.capability.original.pid !== options.supervisor.pid ||
            options.installed.capability.original.startedAt !== options.supervisor.startedAt ||
            options.installed.capability.original.home !== home))
      )
        throw new Error("Invalid managed service restart authority");
      const candidates = (await options.receipts.entries())
        .flatMap((entry) => {
          if (entry.status !== "fulfilled") return [];
          const receipt = entry.value;
          const terminal = options.terminalManager.getTerminal(receipt.terminalId);
          const status = options.runtime.get(receipt);
          return status?.type === "service" &&
            status.lifecycle === "running" &&
            status.terminalId === receipt.terminalId &&
            terminal &&
            terminal.workspaceId === receipt.workspaceId &&
            terminal.createdAt === receipt.terminalCreatedAt &&
            receipt.terminalProgram &&
            terminal.programIdentity?.pid === receipt.terminalProgram.pid &&
            terminal.programIdentity.startedAt === receipt.terminalProgram.startedAt &&
            !terminal.getExitInfo()
            ? [receipt]
            : [];
        })
        .slice(0, 8);
      const deadline = AbortSignal.timeout(1500);
      const proof = options.verifyListener ?? proveOwnedWorkspaceServiceListener;
      const services = (
        await Promise.all(
          candidates.map(async (receipt) =>
            (await proof(receipt, deadline).catch(() => false)) &&
            !deadline.aborted &&
            options.runtime.get(receipt)?.lifecycle === "running" &&
            options.runtime.get(receipt)?.terminalId === receipt.terminalId &&
            options.terminalManager.getTerminal(receipt.terminalId) &&
            !options.terminalManager.getTerminal(receipt.terminalId)?.getExitInfo()
              ? receipt
              : null,
          ),
        )
      ).filter((entry): entry is RetainedWorkspaceService => entry !== null);
      const value = restartCheckpointSchema.parse({
        version: 1,
        supervisor: { pid: options.supervisor.pid, startedAt: options.supervisor.startedAt },
        installed: options.installed,
        capturedAt: Date.now(),
        services,
      });
      const temporary = path.join(home, `.service-restart-${randomUUID()}.tmp`);
      const file = await open(temporary, "wx", 0o600);
      try {
        try {
          await file.writeFile(JSON.stringify(value));
          await file.sync();
        } finally {
          await file.close();
        }
        await rename(temporary, filename);
        await syncDirectory();
      } finally {
        await unlink(temporary).catch(() => undefined);
      }
    },
    async hasPending() {
      return lstat(filename).then(
        (stat) => stat.isFile() && !stat.isSymbolicLink(),
        (error: NodeJS.ErrnoException) => {
          if (error.code !== "ENOENT") throw error;
          return false;
        },
      );
    },
    /** Read only: a readiness hint may not consume or authorize the launcher. */
    async peekInstalled(
      supervisor: ServiceRestartSupervisor,
      installed: InstalledServiceRestartBinding,
    ) {
      if (kind !== "installed") return [];
      return readRestartCheckpoint(filename, supervisor, installed);
    },
    async consume(
      supervisor: ServiceRestartSupervisor,
      installed?: InstalledServiceRestartBinding,
    ) {
      if ((kind === "installed") !== Boolean(installed))
        throw new Error("Invalid managed service restart authority");
      const claim = path.join(home, `.service-restart-${randomUUID()}.claimed`);
      try {
        await rename(filename, claim);
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code === "ENOENT") return [];
        throw error;
      }
      await syncDirectory(); // Crash after this point must never replay the checkpoint.
      try {
        return await readRestartCheckpoint(claim, supervisor, installed);
      } finally {
        await unlink(claim);
        await syncDirectory();
      }
    },
  };
}

export async function isRetainedWorkspaceServiceGone(
  receipt: RetainedWorkspaceService,
  signal: AbortSignal,
) {
  if (process.platform !== "darwin" || !receipt.terminalProgram || signal.aborted) return false;
  const prior = await createTerminalWorkerProcessInspector({
    commandRunner: {
      exec: async (_command, args) =>
        run("/bin/ps", args, { env: { LC_ALL: "C" }, signal, maxBuffer: 8 * 1024 * 1024 }),
    },
  }).inspect(receipt.terminalProgram.pid);
  // PID reuse, incomplete process tables and ambiguous native failures are not proof of absence.
  if (prior.status !== "not-found") return false;
  try {
    await run("/usr/sbin/lsof", ["-nP", "-a", `-iTCP:${receipt.port}`, "-sTCP:LISTEN", "-Fp"], {
      env: { LC_ALL: "C" },
      signal,
      maxBuffer: 64 * 1024,
    });
    return false;
  } catch (error) {
    const result = error as { code?: unknown; stdout?: string; stderr?: string };
    return !signal.aborted && result.code === 1 && result.stdout === "" && result.stderr === "";
  }
}

export async function filterPendingWorkspaceServiceRestores(
  services: readonly RetainedWorkspaceService[],
  options: Pick<
    Parameters<typeof restartCheckpointedWorkspaceServices>[0],
    "receipts" | "runtime" | "terminalManager" | "resolveTrustedWorkspace" | "currentPublicBaseUrl"
  >,
) {
  const entries = await options.receipts.entries();
  return (
    await Promise.all(
      services.map(async (service) => {
        if (
          options.runtime.isRunning(service) ||
          options.terminalManager.getTerminal(service.terminalId) ||
          !entries.some(
            (entry) =>
              entry.status === "fulfilled" &&
              JSON.stringify(entry.value) === JSON.stringify(service),
          )
        )
          return null;
        return (await verifyRetainedWorkspaceConfig(service, options).catch(() => false))
          ? service
          : null;
      }),
    )
  ).filter((service): service is RetainedWorkspaceService => service !== null);
}

export async function restartCheckpointedWorkspaceServices(options: {
  services: ReadonlyArray<RetainedWorkspaceService>;
  receipts: RetainedWorkspaceServices;
  terminalManager: Pick<TerminalManager, "getTerminal">;
  runtime: WorkspaceScriptRuntimeStore;
  resolveTrustedWorkspace(id: string): Promise<{ cwd: string; projectId: string } | null>;
  currentPublicBaseUrl: string | null;
  launch(receipt: RetainedWorkspaceService): Promise<unknown>;
  isStillEligible?(): boolean;
  onUnavailable(): void;
  proveGone?: typeof isRetainedWorkspaceServiceGone;
}) {
  for (const receipt of options.services.slice(0, 8)) {
    const signal = AbortSignal.timeout(1500);
    try {
      const notAdopted = () =>
        (options.isStillEligible?.() ?? true) &&
        !options.terminalManager.getTerminal(receipt.terminalId) &&
        !options.runtime.isRunning(receipt);
      if (
        !notAdopted() ||
        !(await verifyRetainedWorkspaceConfig(receipt, options)) ||
        !(await (options.proveGone ?? isRetainedWorkspaceServiceGone)(receipt, signal)) ||
        signal.aborted ||
        !notAdopted()
      )
        continue;
      if ((await options.receipts.forget(receipt, receipt)) && !signal.aborted && notAdopted())
        await options.launch(receipt);
    } catch {
      options.onUnavailable();
    }
  }
}

export async function restoreRetainedWorkspaceServices(options: {
  receipts: RetainedWorkspaceServices | undefined;
  terminalManager: Pick<TerminalManager, "getTerminal">;
  resolveTrustedWorkspace(id: string): Promise<{ cwd: string; projectId: string } | null>;
  currentPublicBaseUrl: string | null;
  serviceProxy?: Pick<ServiceProxySubsystem, "registerWorkspaceService" | "removeWorkspaceService">;
  runtime: WorkspaceScriptRuntimeStore;
  onUnavailable(reason?: string, scriptName?: string): void;
  onChange?(workspaceId: string): void;
  verifyListener?: typeof proveOwnedWorkspaceServiceListener;
}) {
  const receipts = options.receipts;
  if (!receipts) return;
  const verifyListener = options.verifyListener ?? proveOwnedWorkspaceServiceListener;
  const entries = await receipts.entries();
  const deadline = AbortSignal.timeout(3000);
  function reportFailure(error: unknown, script: string) {
    options.onUnavailable(error instanceof Error ? error.message : "restore failed", script);
  }
  async function adopt(result: (typeof entries)[number], retained: RetainedWorkspaceServices) {
    if (result.status !== "fulfilled") {
      options.onUnavailable();
      return;
    }
    const receipt = result.value;
    if (deadline.aborted) {
      options.onUnavailable();
      return;
    }
    try {
      const { workspaceId, scriptName, terminalId } = receipt;
      const terminal = options.terminalManager.getTerminal(terminalId);
      if (!terminal && !writtenDuringThisBoot({ startedAt: receipt.terminalCreatedAt })) {
        // No terminal can have survived a host reboot. Retire only our exact old receipt.
        await retained.forget(receipt);
        return;
      }
      let exited = false;
      const currentTerminal = () =>
        Boolean(
          !exited &&
          terminal &&
          options.terminalManager.getTerminal(terminalId) === terminal &&
          terminal.workspaceId === workspaceId &&
          terminal.createdAt === receipt.terminalCreatedAt &&
          (!receipt.terminalProgram ||
            (terminal.programIdentity?.pid === receipt.terminalProgram.pid &&
              terminal.programIdentity?.startedAt === receipt.terminalProgram.startedAt)) &&
          !terminal.getExitInfo(),
        );
      if (!terminal || !currentTerminal() || (await realpath(terminal.cwd)) !== receipt.cwd)
        throw new Error("Retained terminal no longer matches");
      let unsubscribe: (() => void) | undefined;
      // Even if we cannot restore the route, an exact live terminal exit remains
      // enough to retire the receipt. Never require an operator to delete a file.
      unsubscribe = terminal.onExit(({ exitCode }) => {
        exited = true;
        unsubscribe?.();
        const current = options.runtime.get({ workspaceId, scriptName });
        if (current?.terminalId === terminalId) {
          options.serviceProxy?.removeWorkspaceService({ workspaceId, scriptName });
          options.runtime.set({ ...current, lifecycle: "stopped", exitCode, port: null });
          options.onChange?.(workspaceId);
        }
        void retained
          .forget(receipt)
          .catch(() => options.onUnavailable("receipt removal failed", scriptName));
      });
      const canAdopt = async () =>
        !deadline.aborted &&
        currentTerminal() &&
        !options.runtime.isRunning({ workspaceId, scriptName }) &&
        (await verifyRetainedWorkspaceConfig(receipt, options)) &&
        currentTerminal() &&
        !deadline.aborted;
      const listenerIsOwned = () => verifyListener(receipt, deadline).catch(() => false);
      if (!(await canAdopt())) throw new Error("Retained service authorization changed");

      let listenerOwned = await listenerIsOwned();
      if (!listenerOwned && currentTerminal() && !deadline.aborted) {
        // A daemon can reattach while a dev server is still (re)binding its listener.
        // Re-probe once under the same startup budget; never launch or replace it.
        await delay(250, undefined, { signal: deadline });
        if (await canAdopt()) listenerOwned = await listenerIsOwned();
      }
      if (
        !listenerOwned ||
        !(await canAdopt()) ||
        !currentTerminal() ||
        options.runtime.isRunning({ workspaceId, scriptName })
      ) {
        throw new Error("Retained service no longer matches its managed listener");
      }
      const releasePort = adoptWorkspaceServicePort(workspaceId, scriptName, receipt.port);
      try {
        options.serviceProxy?.registerWorkspaceService({
          workspaceId,
          scriptName,
          port: receipt.port,
          projectSlug: receipt.projectSlug,
          branchName: receipt.branchName,
          publicBaseUrl: receipt.publicBaseUrl,
        });
      } catch (error) {
        releasePort();
        throw error;
      }
      options.runtime.set({
        workspaceId,
        scriptName,
        type: "service",
        lifecycle: "running",
        terminalId,
        exitCode: null,
        port: receipt.port,
      });
    } catch (error) {
      reportFailure(error, receipt.scriptName);
    }
  }
  // Bound helper concurrency and retain a shared startup budget.
  for (let offset = 0; offset < entries.length; offset += 4) {
    await Promise.all(entries.slice(offset, offset + 4).map((result) => adopt(result, receipts)));
  }
}

// The current daemon tracks services directly. Do not replay legacy proxy routes or tunnels.
export async function bindManagedServices(
  options: Pick<
    Parameters<typeof restoreRetainedWorkspaceServices>[0],
    | "terminalManager"
    | "resolveTrustedWorkspace"
    | "runtime"
    | "onUnavailable"
    | "verifyListener"
    | "onChange"
  > & { home: string },
) {
  const receipts = createRetainedWorkspaceServices(options.home, "managed-script-sessions-v1");
  const { runtime, onUnavailable } = options;
  runtime.retainService = async ({
    terminal,
    scriptName,
    workspaceId,
    config,
    port,
    branchName,
  }) => {
    if (!terminal.programIdentity || !terminal.createdAt) {
      onUnavailable("Missing worker process identity", scriptName);
      return () => {};
    }
    const receiptKey = {
      workspaceId,
      scriptName,
      terminalId: terminal.id,
      terminalCreatedAt: terminal.createdAt,
    };
    const forget = () =>
      void receipts
        .forget(receiptKey)
        .catch(() => onUnavailable("Failed to retire service record", scriptName));
    try {
      const workspace = await options.resolveTrustedWorkspace(workspaceId);
      if (!workspace || (await realpath(workspace.cwd)) !== (await realpath(terminal.cwd)))
        throw Error("Workspace unavailable");
      const previous = await receipts.lookup(workspaceId, scriptName);
      if (previous) {
        if (options.terminalManager.getTerminal(previous.terminalId))
          throw Error("Previous service terminal still present");
        await receipts.forget(previous, previous);
      }
      await receipts.remember({
        ...receiptKey,
        version: 1,
        projectId: workspace.projectId,
        cwd: await realpath(terminal.cwd),
        configuration: retainedServiceConfiguration(config),
        terminalProgram: terminal.programIdentity,
        projectSlug: workspace.projectId,
        branchName,
        publicBaseUrl: null,
        port,
      });

      return forget;
    } catch (error) {
      onUnavailable(error instanceof Error ? error.message : "Receipt unavailable", scriptName);
      return () => {};
    }
  };
  await restoreRetainedWorkspaceServices({ ...options, receipts, currentPublicBaseUrl: null });
}
