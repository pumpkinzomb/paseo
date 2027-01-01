import { assertRegisteredPortVacant } from "../profile/registered-port-vacancy.js";
import { setTimeout as delayWithAbort } from "node:timers/promises";
import { createLiveUpdateCoordinator } from "./live-update-coordinator.js";
import {
  PrecommitUpdateRejected,
  UpdateControlMismatch,
  UpdateRuntimeBusy,
  updateRuntimeReasons,
  type UpdateRuntimeReason,
} from "./precommit-rejected.js";
import { app, autoUpdater } from "electron";
import log from "electron-log/main";
import {
  retireFinalizedBareLegacyBatch,
  retireOlderInstalledBuildsByVersion,
  retireFinalizedInstalledVersionArchives,
} from "./installed-version-retirement.js";
import { retireFinalizedInstalledBackups } from "./installed-backup-retirement.js";
import { retireOwnedVerificationExtract } from "./installed-extract-retirement.js";
import { constants } from "node:fs";
import { lstat, open, realpath, readdir, readFile } from "node:fs/promises";
import { execFile } from "node:child_process";
import { isDeepStrictEqual, promisify } from "node:util";
import { randomUUID } from "node:crypto";
import os from "node:os";
import path from "node:path";
import {
  readDaemonInstance,
  assertNoInstalledMaintenanceTerminals,
  resolveStartupReleasedOfflineCompletion,
  finalizeCompletedInstalledUpdate,
  listInstalledRetentionCandidates,
  recordInstalledRetentionEligibility,
  resolveInstalledVersionArchive,
  assertInstalledVersionArchiveLease,
  InstalledVersionArchiveBusy,
  withInstalledVersionArchiveLease,
} from "@getpaseo/server/daemon-control";
import { z } from "zod";
import { createOfficialDaemonLifecycle } from "./official-daemon-lifecycle.js";
import {
  createHandoffStore,
  validateExactDaemonUpdate,
  type ExactDaemonUpdate,
} from "./installed-daemon-handoff.js";
import {
  prepareInstalledReplacement,
  resumeInstalledReplacement,
} from "./installed-handoff-split.js";
import {
  downloadNativeSquirrelUpdate,
  requestDownloadedSquirrelInstall,
  requestNativeSquirrelInstall,
} from "./squirrel-apply.js";
import type { LocalUpdateDriver, LocalUpdateFailure } from "./ipc.js";

const exec = promisify(execFile);
const uuid = /^[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}$/;
export const installedApprovalSchema = z
  .object({
    schemaVersion: z.literal(1),
    approved: z.literal(true),
    teamId: z.string().regex(/^[A-Z0-9]{10}$/),
    bundleId: z.literal("sh.paseo.local"),
    candidateDigest: z.string().regex(/^[a-f0-9]{64}$/),
    zipSha512: z.string().regex(/^[a-f0-9]{128}$/),
    capability: z.custom<ExactDaemonUpdate>(),
  })
  .strict();
const descriptorSchema = z
  .object({
    version: z.literal(1),
    generation: z.string().regex(uuid),
    daemonIdentity: z.string().min(1),
    serverId: z.string(),
    capabilities: z.object({ daemonCommit: z.literal(true) }).passthrough(),
    instance: z
      .object({ uid: z.number().int(), pid: z.number().int().positive(), startedAt: z.string() })
      .passthrough(),
  })
  .passthrough();
const ticketSchema = z
  .object({
    mode: z.literal("daemon"),
    token: z.string().regex(uuid),
    daemonIdentity: z.string(),
    candidateDigest: z.string(),
    epoch: z.number().int(),
    expiresAt: z.number(),
  })
  .strict();
async function directory(p: string) {
  const s = await lstat(p);
  if (
    !s.isDirectory() ||
    s.isSymbolicLink() ||
    s.uid !== process.getuid!() ||
    (s.mode & 0o777) !== 0o700 ||
    (await realpath(p)) !== p
  )
    throw Error("Untrusted coordinator directory");
}
async function json(p: string): Promise<unknown | null> {
  let f;
  try {
    f = await open(p, constants.O_RDONLY | constants.O_NOFOLLOW);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return null;
    throw error;
  }
  try {
    const s = await f.stat();
    if (
      !s.isFile() ||
      s.nlink !== 1 ||
      s.uid !== process.getuid!() ||
      (s.mode & 0o777) !== 0o600 ||
      s.size > 16384
    )
      throw Error("Untrusted coordinator record");
    return JSON.parse(await f.readFile("utf8"));
  } finally {
    await f.close();
  }
}
async function publish(p: string, value: unknown) {
  const existing = await json(p);
  if (existing !== null) {
    if (JSON.stringify(existing) !== JSON.stringify(value))
      throw Error("Conflicting coordinator record");
    return;
  }
  const f = await open(p, constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL, 0o600);
  try {
    await f.writeFile(JSON.stringify(value));
    await f.sync();
  } finally {
    await f.close();
  }
  const d = await open(path.dirname(p), constants.O_RDONLY);
  try {
    await d.sync();
  } finally {
    await d.close();
  }
}
const delay = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));

/** Main-only factory. No record => null; no caller-provided path/team/process command. */
export async function createInstalledUpdateCoordinator({
  maxQueueMs = 120_000,
  queueProbeMs = 10_000,
}: { maxQueueMs?: number; queueProbeMs?: number } = {}): Promise<{
  driver: LocalUpdateDriver;
  resumeIfPending(): Promise<void>;
  onServerConnected(): void;
} | null> {
  if (!app.isPackaged) return null;
  const home = os.homedir(),
    root = path.join(home, ".paseo-installed");
  try {
    await directory(root);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return null;
    throw error;
  }
  const file = path.join(root, "approved-update.json");
  const raw = await json(file);
  if (raw === null) return null;
  const approval = installedApprovalSchema.parse(raw);
  validateExactDaemonUpdate(approval.capability);
  const c = approval.capability;
  if (c.original.uid !== process.getuid!()) throw Error("Update owner mismatch");
  const appPath = app.getAppPath();
  const bundle = path.resolve(appPath, "../../..");
  if (!appPath.endsWith("/Contents/Resources/app.asar") || !bundle.endsWith(".app"))
    throw Error("Unexpected packaged app path");
  const pkg = JSON.parse(await readFile(path.join(appPath, "package.json"), "utf8"));
  const revision = pkg.paseoDistribution?.sourceRevision;
  if (
    ![c.oldRevision, c.nextRevision].includes(revision) ||
    pkg.paseoDistribution?.updatePolicy !== "local-only"
  )
    throw Error("Unapproved running revision");
  async function verifyRunningBundle(expectedRevision: string, version: string) {
    if (revision !== expectedRevision || app.getVersion() !== version)
      throw Error("Running bundle revision/version mismatch");
    const requirement = `=anchor apple generic and identifier "${approval.bundleId}" and certificate leaf[subject.OU] = "${approval.teamId}"`;
    await exec("/usr/bin/codesign", ["--verify", "--strict", "--deep", "-R", requirement, bundle], {
      timeout: 20000,
      maxBuffer: 16384,
    });
  }
  async function assertApprovalUnchanged() {
    if (JSON.stringify(await json(file)) !== JSON.stringify(raw))
      throw Error("Approved update changed");
  }
  async function verifyApproval() {
    await assertApprovalUnchanged();
    await verifyRunningBundle(
      revision,
      revision === c.nextRevision ? c.nextVersion : c.original.version,
    );
  }
  await verifyApproval();
  const store = await createHandoffStore(home, process.getuid!());
  const transactionDir = path.join(root, "daemon-update-v1");
  const control = path.join(root, "update-control");
  let descriptor: z.infer<typeof descriptorSchema> | undefined;
  let ticket: unknown;
  async function checkDescriptor() {
    await directory(control);
    const value = descriptorSchema.parse(await json(path.join(control, "descriptor.json")));
    if (
      !value ||
      value.version !== 1 ||
      !uuid.test(value.generation) ||
      value.capabilities?.daemonCommit !== true ||
      value.serverId !== c.original.serverId ||
      value.instance?.uid !== c.original.uid ||
      value.instance?.pid !== c.original.pid ||
      value.instance?.startedAt !== c.original.startedAt ||
      typeof value.daemonIdentity !== "string"
    )
      throw new UpdateControlMismatch();
    if (descriptor && JSON.stringify(value) !== JSON.stringify(descriptor))
      throw new UpdateControlMismatch();
    const generation = path.join(control, value.generation);
    for (const d of [
      generation,
      path.join(generation, "requests"),
      path.join(generation, "responses"),
    ])
      await directory(d);
    descriptor = value;
    return generation;
  }
  async function exchange(operation: "prepare" | "commit") {
    const generation = await checkDescriptor();
    const id = randomUUID();
    await publish(path.join(generation, "requests", `${id}.json`), {
      version: 1,
      id,
      operation,
      ...(operation === "prepare"
        ? {
            binding: {
              mode: "daemon",
              daemonIdentity: descriptor!.daemonIdentity,
              candidateDigest: approval.candidateDigest,
            },
          }
        : { ticket }),
    });
    const until = Date.now() + 12000;
    while (Date.now() < until) {
      const response = (await json(path.join(generation, "responses", `${id}.json`))) as Record<
        string,
        unknown
      > | null;
      if (response) {
        if (response.version !== 1 || response.id !== id)
          throw Error("Unexpected daemon update response");
        if (operation === "prepare" && response.ok === false) {
          const runtime = z
            .object({ code: z.literal("update_blocked"), reason: z.enum(updateRuntimeReasons) })
            .safeParse(response.error);
          if (runtime.success) throw new UpdateRuntimeBusy(runtime.data.reason);
        }
        if (response.ok !== true) throw Error("Daemon update request refused");
        return response.result;
      }
      await delay(40);
    }
    throw Error("Daemon update request outcome uncertain");
  }
  const lifecycle = createOfficialDaemonLifecycle(c, {
    verifyApprovedCapability: verifyApproval,
    verifyRunningBundle,
    assertCommittedAdmission: async () => {
      throw Error("Coordinator uses transport commit, never secondary stop");
    },
  });
  const host = {
    userHome: home,
    capability: c,
    runningRevision: revision as string,
    verifyApproval,
    readExactInstance: lifecycle.readExactInstance,
    startApprovedRevision: lifecycle.startApprovedRevision,
    verifyAdmission: async () => {
      await publish(path.join(transactionDir, "approval.json"), {
        schemaVersion: 1,
        candidateDigest: approval.candidateDigest,
        capability: c,
      });
      const prepared = ticketSchema.parse(await exchange("prepare"));
      if (
        prepared.daemonIdentity !== descriptor!.daemonIdentity ||
        prepared.candidateDigest !== approval.candidateDigest ||
        prepared.expiresAt <= Date.now()
      )
        throw Error("Update ticket binding mismatch");
      ticket = prepared;
    },
    stopAfterDurablePrepare: async (_expected: unknown, persist: () => Promise<void>) => {
      await persist();
      await exchange("commit");
      const until = Date.now() + 20000;
      while (Date.now() < until) {
        const current = await readDaemonInstance(c.original.home);
        if (!current) return;
        if (current.pid !== c.original.pid || current.startedAt !== c.original.startedAt)
          throw Error("Unexpected replacement daemon during shutdown");
        await delay(100);
      }
      throw Error("Official shutdown not completed");
    },
  };
  function finalizationInput(connectionOnly: boolean) {
    return {
      userHome: home,
      runningRevision: revision,
      runningVersion: app.getVersion(),
      requireCompletion: revision === c.nextRevision,
      connectionOnly,
      verifyCurrent: verifyApproval,
      readLive: lifecycle.readExactInstance,
      pendingApproval: {
        schemaVersion: 1,
        candidateDigest: approval.candidateDigest,
        capability: c,
      },
    };
  }
  // Publishing the current build already retires its own scratch. Walking
  // historical releases takes the same locks, so only do it on explicit launch.
  const cleanupHistory = app.commandLine.hasSwitch("paseo-cleanup-history");
  let retirementStarted = false;
  function scheduleRetirement(retry = true) {
    if (!cleanupHistory || retirementStarted || revision !== c.nextRevision) return;
    retirementStarted = true;
    const input = finalizationInput(false);
    // Retry a failed sweep once, without requiring another status call or relaunch.
    // Keep the gate held across the delay so unrelated calls cannot duplicate it.
    function retryOnce() {
      if (!retry) return;
      setTimeout(() => {
        retirementStarted = false;
        scheduleRetirement(false);
      }, 1000).unref();
    }
    // Retention is best-effort and must never turn a successful Apply into a failure.
    void (async () => {
      // A direct install finalizes the handoff before its exact ZIP is enrolled.
      // Historical cleanup needs the current archive and shares the operator's
      // locks; starting early both fails that check and starves enrollment.
      await waitForRetirementArchive();
      let retrySweep = false;
      log.info("Installed update retirement sweep started", { version: c.nextVersion });
      try {
        await retireFinalizedInstalledBackups(input, (error) =>
          log.warn("Released installed app backup retained", error),
        );
        log.info("Installed app backup retirement checks finished", { version: c.nextVersion });
      } catch (error) {
        retrySweep = true;
        log.warn("Released installed app backup retirement skipped", error);
      }
      try {
        const candidates = await listInstalledRetentionCandidates(input, (error) =>
          console.warn("Installed build retirement retained unverified history", error),
        );
        for (const eligibility of candidates) {
          try {
            // Cheap ownership check first; the actual retirement revalidates signed ZIPs and
            // installed authority before claiming an existing extract. Do not hash absent ones.
            const revalidate = () =>
              recordInstalledRetentionEligibility(input, eligibility.retired.token);
            await retireOwnedVerificationExtract({
              updaterRoot: root,
              eligibility,
              revalidate,
            });
          } catch (error: unknown) {
            // One incomplete or externally used extract must not starve other proved ones.
            console.warn("Installed update scratch extract retained", error);
          }
        }
      } catch (error) {
        retrySweep = true;
        log.warn("Installed update scratch retirement skipped", error);
      }
      try {
        await retireFinalizedInstalledVersionArchives(input, undefined, {
          legacyPredecessorOnly: true,
        });
      } catch (error: unknown) {
        console.warn("Direct legacy candidate retirement retained", error);
      }
      // The strictly older versioned sweep is independent of the legacy canary.
      try {
        await retireFinalizedInstalledVersionArchives(input);
      } catch (error: unknown) {
        console.warn("Installed version archive retirement retained", error);
      }
      try {
        let cursor: Parameters<typeof retireFinalizedBareLegacyBatch>[1] = null;
        const visited = new Set<string>();
        for (;;) {
          const batch = await retireFinalizedBareLegacyBatch(input, cursor);
          if (!batch?.more || !batch.cursor || visited.has(batch.cursor.afterToken)) break;
          cursor = batch.cursor;
          visited.add(cursor.afterToken);
          // No provision/reader lock survives the yield; every pass rechecks
          // the exact finalized current release, even if the app stayed open.
          await delayWithAbort(150);
        }
      } catch (error: unknown) {
        console.warn("Historical legacy ZIP archive retirement retained", error);
      }
      try {
        const result = await retireOlderInstalledBuildsByVersion(
          input,
          (kind, error) => log.warn("Older installed build artifact retained", { kind, error }),
          bundle,
        );
        if (result) log.info("Older installed build cleanup finished", result);
      } catch (error: unknown) {
        retrySweep = true;
        log.warn("Older installed build cleanup skipped", error);
      }
      if (retrySweep) retryOnce();
    })().catch((error: unknown) => {
      retryOnce();
      log.warn("Installed update scratch retirement skipped", error);
    });
  }
  async function finalizeCompleted(connectionOnly = false, startup = false) {
    const finalized = await finalizeCompletedInstalledUpdate({
      ...finalizationInput(connectionOnly),
      ...(startup ? { startupReceiptOnly: true as const } : {}),
    });
    if (finalized && !connectionOnly) scheduleRetirement();
    return finalized;
  }
  async function finalizeOnStartup() {
    const pending = z
      .object({ token: z.string(), revision: z.string(), instance: z.unknown() })
      .safeParse(await store.read("receipt"));
    if (
      pending.success &&
      pending.data.token === c.token &&
      revision === c.nextRevision &&
      pending.data.revision === revision
    ) {
      const live = await lifecycle.readExactInstance();
      // This is only routing. The strict finalizer reproves the complete receipt,
      // registration, and live instance before allowing a retention pass.
      if (live && isDeepStrictEqual(live, pending.data.instance)) {
        await finalizeCompleted(false, true);
        return;
      }
      if (!live && bundle === path.join(home, "Documents", "Paseo", "Neko Agent.app")) {
        const ports = {
          assertRecoverySafe: async () => {
            if (await readDaemonInstance(c.original.home))
              throw Error("Registered daemon started during offline recovery");
            await assertNoInstalledMaintenanceTerminals(c.original.home);
            await assertRegisteredPortVacant(c.original.listen);
          },
        };
        const offline = await resolveStartupReleasedOfflineCompletion(
          finalizationInput(false),
          c.token,
          ports,
        );
        if (offline) {
          await finalizeCompletedInstalledUpdate(offline, ports);
          // The ordinary cold-start path starts and verifies the daemon next.
          // Retirement is queued only after the renderer connects.
          return;
        }
      }
    }
    await finalizeCompleted(true, true);
  }
  function verifyArchive() {
    return resolveInstalledVersionArchive({
      updaterRoot: root,
      expected: {
        token: c.token,
        version: c.nextVersion,
        revision: c.nextRevision,
        sha256: approval.candidateDigest,
        sha512: approval.zipSha512,
      },
    });
  }
  async function waitForRetirementArchive() {
    const retryMs = 2000;
    const until = Date.now() + 15 * 60 * 1000;
    const candidates = [
      path.join(root, "version-references-v1", c.token + ".json"),
      path.join(root, "candidates", c.token, "candidate.zip"),
    ];
    let announced = false;
    for (;;) {
      await assertApprovalUnchanged();
      const present = await Promise.all(
        candidates.map((candidateFile) =>
          lstat(candidateFile).then(
            () => true,
            (error: NodeJS.ErrnoException) => {
              if (error.code === "ENOENT") return false;
              throw error;
            },
          ),
        ),
      );
      if (present.some(Boolean)) {
        await verifyApproval();
        await verifyArchive();
        return;
      }
      if (Date.now() >= until) throw Error("Installed archive is not registered for cleanup");
      if (!announced) {
        announced = true;
        log.info("Installed update cleanup waiting for the current archive", {
          version: c.nextVersion,
        });
      }
      // This wait never acquires a native, publication, or archive lock.
      await delayWithAbort(retryMs, undefined, { ref: false });
    }
  }
  async function assertArchiveUnchanged(expected: Awaited<ReturnType<typeof verifyArchive>>) {
    const observed = await verifyArchive();
    if (
      observed.directory !== expected.directory ||
      observed.storage !== expected.storage ||
      observed.archiveIdentity.dev !== expected.archiveIdentity.dev ||
      observed.archiveIdentity.ino !== expected.archiveIdentity.ino
    )
      throw Error("Approved archive storage changed");
  }
  let phase: "idle" | "applying" | "waiting" | "failed" = "idle";
  let failure: LocalUpdateFailure | undefined;
  let queued: AbortController | null = null;
  function cancelQueuedUpdate() {
    if (phase !== "waiting" || !queued) return false;
    queued.abort();
    return true;
  }
  async function originalIsStillRetryable() {
    await verifyApproval();
    const live = await host.readExactInstance();
    return Boolean(
      live &&
      Object.keys(c.original).every(
        (key) => live[key as keyof typeof live] === c.original[key as keyof typeof live],
      ) &&
      !(await store.read("hold")) &&
      !(await store.read("stopped")) &&
      !(await store.read("receipt")) &&
      !(await json(path.join(transactionDir, "native-commit.json"))),
    );
  }
  function waitForProbe(signal: AbortSignal, ms: number) {
    return delayWithAbort(ms, true, { signal }).catch((error: unknown) => {
      if (signal.aborted) return false;
      throw error;
    });
  }
  async function applyOnce() {
    const archive = await verifyArchive();
    try {
      const dependencies = require(path.join(process.resourcesPath, "neko-dependencies.cjs"));
      await dependencies.checkArchive(path.join(archive.directory, "candidate.zip"));
      log.info("Update dependencies ready", await dependencies.prepareHost());
      await assertArchiveUnchanged(archive);
    } catch (error) {
      log.error("Update dependency check failed before shutdown", error);
      throw new PrecommitUpdateRejected(error);
    }
    await finalizeCompleted();
    const assertStopped = async () => {
      await verifyApproval();
      if (!(await store.read("stopped")) || (await readDaemonInstance(c.original.home)))
        throw Error("Stopped handoff required");
    };
    const install = {
      updater: autoUpdater,
      archive: { ...archive, sha512: approval.zipSha512 },
      assertDurableHandoffReady: async () => {
        await assertStopped();
        await assertArchiveUnchanged(archive);
      },
      recordNativeCommit: () =>
        publish(path.join(transactionDir, "native-commit.json"), {
          schemaVersion: 1,
          token: c.token,
          revision: c.nextRevision,
        }),
    };
    if (archive.storage === "legacy") {
      await prepareInstalledReplacement(host);
      await requestNativeSquirrelInstall(install);
      return;
    }
    const rootStat = await lstat(root, { bigint: true });
    const operation = { kind: "read", token: c.token } as const;
    const deploymentIdentity = { dev: String(rootStat.dev), ino: String(rootStat.ino) };
    await prepareInstalledReplacement(host, (stop) =>
      withInstalledVersionArchiveLease(
        {
          deploymentRoot: root,
          deploymentIdentity,
          operation,
          assertCurrent: async () => {
            await verifyApproval();
            return true;
          },
        },
        async (lease) => {
          // Refusal to acquire/validate the archive cannot strand a stopped daemon.
          await assertArchiveUnchanged(archive);
          await stop();
          await downloadNativeSquirrelUpdate({
            ...install,
            onReaderOpened: (closed) => lease.trackReader(closed),
            assertDurableHandoffReady: async () => {
              await assertStopped();
              await assertInstalledVersionArchiveLease(lease, { deploymentRoot: root, operation });
              await assertArchiveUnchanged(archive);
            },
          });
        },
      ),
    ).catch((error: unknown) => {
      if (error instanceof InstalledVersionArchiveBusy) throw new PrecommitUpdateRejected(error);
      throw error;
    });
    // Native owns only its downloaded copy. No updater path or archive reader
    // crosses quitAndInstall. The official stopped transaction remains durable.
    await assertStopped();
    requestDownloadedSquirrelInstall(autoUpdater);
  }
  let waitingFor: UpdateRuntimeReason = "runtime_busy";
  async function classifyFailure(error: unknown) {
    phase = "failed";
    failure = { code: "recovery_required", retryable: false };
    if (!(error instanceof PrecommitUpdateRejected)) return false;
    try {
      if (!(await originalIsStillRetryable())) return false;
      await verifyArchive();
      failure = { code: "blocked", retryable: true };
      if (error.cause instanceof UpdateControlMismatch) failure.reason = "transport_mismatch";
      if (error.cause instanceof UpdateRuntimeBusy) failure.reason = error.cause.reason;
      return true;
    } catch {
      return false; // Changed approval, archive or instance never renews intent.
    }
  }
  const driver: LocalUpdateDriver = {
    readStatus: async () => {
      const common = { currentVersion: app.getVersion(), serverId: c.original.serverId };
      // Waiting is a view of the admitted operation, not another archive validation/probe.
      if (phase === "waiting") return { ...common, phase, waitingFor };
      if (phase === "applying") return { ...common, phase };
      let archiveReady = false;
      if (revision === c.nextRevision) {
        try {
          await finalizeCompleted();
        } catch {
          /* retained history is not live authority */
        }
      }
      if (revision === c.oldRevision) {
        try {
          await verifyApproval();
          await verifyArchive();
          const live = await lifecycle.readExactInstance();
          if (
            !live ||
            !Object.keys(c.original).every(
              (key) => live[key as keyof typeof live] === c.original[key as keyof typeof live],
            )
          )
            throw Error("Approved offer no longer binds current daemon");
          await finalizeCompleted();
          archiveReady = true;
        } catch {
          /* no unverified offer */
        }
      }
      return {
        ...common,
        phase,
        ...(failure ? { failure } : {}),
        ...(archiveReady && revision === c.oldRevision && !(await store.read("hold"))
          ? { candidate: { version: c.nextVersion, token: approval.candidateDigest } }
          : {}),
      };
    },
    cancelQueuedUpdate: async () => cancelQueuedUpdate(),
    requestUpdate: async (token) => {
      if (token !== approval.candidateDigest || revision !== c.oldRevision || phase !== "idle")
        throw Error("Unapproved update request");
      phase = "applying";
      failure = undefined;
      try {
        let deadline: number | undefined;
        for (;;) {
          try {
            await applyOnce();
            return;
          } catch (error) {
            const safeToRetry = await classifyFailure(error);
            if (!safeToRetry) throw error;
            const runtimeBusy =
              error instanceof PrecommitUpdateRejected && error.cause instanceof UpdateRuntimeBusy
                ? error.cause
                : null;
            if (!runtimeBusy) {
              phase = "idle";
              throw error;
            }
            deadline ??= Date.now() + maxQueueMs;
            const wait = Math.min(queueProbeMs, deadline - Date.now());
            if (wait <= 0) {
              phase = "idle";
              throw error;
            }
            queued ??= new AbortController();
            waitingFor = runtimeBusy.reason;
            phase = "waiting";
            if (!(await waitForProbe(queued.signal, wait))) {
              failure = undefined;
              phase = "idle";
              return { status: "canceled" };
            }
            if (Date.now() >= deadline) {
              phase = "idle";
              throw error;
            }
            // Approval or instance replacement drops the exact queued intent.
            const originalReady = await originalIsStillRetryable().catch(() => false);
            if (!originalReady || queued.signal.aborted) {
              failure = undefined;
              phase = "idle";
              return { status: queued.signal.aborted ? "canceled" : "superseded" };
            }
            if (Date.now() >= deadline) {
              phase = "idle";
              throw error;
            }
            // No lease is held between attempts; reacquire exact authority through normal Apply.
            phase = "applying";
            failure = undefined;
          }
        }
      } finally {
        queued = null;
      }
    },
  };
  return {
    driver,
    onServerConnected() {
      scheduleRetirement();
    },
    async resumeIfPending() {
      const hold = await store.read("hold"),
        stopped = await store.read("stopped"),
        receipt = await store.read("receipt");
      if (receipt || (!hold && !stopped)) {
        try {
          await finalizeOnStartup();
        } catch (error) {
          if (
            receipt ||
            hold ||
            stopped ||
            (error as NodeJS.ErrnoException | null)?.code !==
              "PASEO_ARCHIVED_UPDATE_DEVICE_CHANGED" ||
            (await readdir(transactionDir)).length !== 0
          )
            throw error;
          log.warn("Archived update verification deferred after filesystem remount");
          return;
        }
        return;
      }
      if ((hold || revision === c.nextRevision) && !stopped)
        throw Error("Incomplete update handoff requires recovery");
      if (stopped) {
        await resumeInstalledReplacement(host);
        if (revision === c.nextRevision) await finalizeOnStartup();
      }
    },
  };
}

/** Stable main-process driver: trusted approval discovery stays live without UI restart. */
export async function createLiveInstalledUpdateCoordinator() {
  if (!app.isPackaged) return null;
  const root = path.join(os.homedir(), ".paseo-installed");
  return createLiveUpdateCoordinator({
    currentVersion: app.getVersion(),
    createCoordinator: createInstalledUpdateCoordinator,
    readApprovalKey: async () => {
      try {
        await directory(root);
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code === "ENOENT") return null;
        throw error;
      }
      const raw = await json(path.join(root, "approved-update.json"));
      return raw === null ? null : JSON.stringify(raw);
    },
  });
}
