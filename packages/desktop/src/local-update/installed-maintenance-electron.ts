import { startFromInstalledApp } from "./installed-daemon-launch.js";
import { app } from "electron";
import { promises as physicalFs } from "original-fs";
import { lstat, mkdtemp, readdir, realpath, rename, rmdir } from "node:fs/promises";
import path from "node:path";
import os from "node:os";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { setTimeout as pause } from "node:timers/promises";
import { createHash } from "node:crypto";
import { z } from "zod";
import { isDeepStrictEqual as equal } from "node:util";
import { createHostClient } from "@getpaseo/client/node";
import {
  INSTALLED_MAINTENANCE_TRUST,
  assertNoInstalledMaintenanceTerminals,
  acquirePidLock,
  getPidLockInfo,
  readDaemonInstance,
  releasePidLock,
  startPidLockHeartbeat,
  waitForDaemonReady,
} from "@getpaseo/server/daemon-control";
import { runExternalCliJsonCommand } from "../daemon/cli/external.js";
import {
  refreshInstalledRegistration,
  refreshInstalledRegistrationGeneration,
  validateInstalledHandoffReceipt,
} from "./installed-registration-cas.js";
import { type HandoffReceipt } from "./installed-daemon-handoff.js";
import {
  InstalledMaintenanceOwner,
  maintenanceProcessOwner,
  runSignedMaintenanceRename,
  type StrandedMaintenanceClaimContext,
} from "./maintenance-owner.js";
import { hashPhysicalBundleFile, verifySignedInstalledBundle } from "./signed-installed-bundle.js";
import {
  approvedMaintenanceCandidateSchema,
  assertAbandonedAudit,
  inspectInstalledMaintenance,
  installedMaintenancePlanSchema,
  maintenancePaths,
  maintenanceBundleSchema,
  maintenancePlanDigest,
  maintenanceReceiptSchema,
  maintenancePrivateDirectory,
  maintenancePublish,
  maintenanceRecord,
  maintenanceSync,
  runInstalledMaintenance,
  type InstalledMaintenancePlan,
  type InstalledMaintenancePorts,
  type MaintenancePhase,
} from "./installed-maintenance.js";
import type {
  InstalledStrandedMode,
  StandardInstalledMaintenanceMode,
} from "./maintenance-mode.js";
import {
  assertRewoundOfflineRollback,
  inspectInstalledOfflineRollback,
  installedOfflineRollbackPlanSchema,
  offlineRollbackDigest,
  offlineRollbackPaths,
  runInstalledOfflineRollback,
  type InstalledOfflineRollbackPorts,
} from "./installed-offline-rollback.js";

import { beginMaintenanceGeneration, openMaintenanceGeneration } from "./maintenance-generation.js";
import {
  maintenanceChromiumChildren,
  stableTextInventory,
  type MaintenanceChromiumProcess,
} from "./maintenance-process-inventory.js";
import { finalized32StrandedRecovery } from "./stranded-recovery-scope.js";
import { isAtomicInterrupted0193Scope } from "./atomic-interrupted-recovery-scope.js";
import { readReviewedStrandedFile, assertReviewedStrandedFile } from "./stranded-review-file.js";
import { inspectRecordedOfflineWorker } from "./precommit-mailbox.js";
const exec = promisify(execFile);
class WaitingForNormalShutdown extends Error {}
async function absent(file: string) {
  try {
    await lstat(file);
    return false;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return true;
    throw error;
  }
}
async function inputJson(): Promise<unknown> {
  let bytes = "";
  for await (const chunk of process.stdin) {
    bytes += chunk.toString();
    if (bytes.length > 131072) throw Error("Maintenance input too large");
  }
  return JSON.parse(bytes);
}
async function assertOriginal(
  planOriginal: InstalledMaintenancePlan["approval"]["capability"]["original"],
) {
  const original = planOriginal,
    instance = await readDaemonInstance(original.home);
  const status = (await runExternalCliJsonCommand([
    "daemon",
    "status",
    "--home",
    original.home,
    "--no-providers",
    "--json",
  ])) as Record<string, unknown>;
  const second = await readDaemonInstance(original.home);
  if (
    !instance ||
    !second ||
    instance.pid !== original.pid ||
    second.pid !== original.pid ||
    instance.startedAt !== original.startedAt ||
    second.startedAt !== original.startedAt ||
    second.uid !== original.uid ||
    second.serverId !== original.serverId ||
    second.listen !== original.listen ||
    status.localDaemon !== "running" ||
    status.pid !== original.pid ||
    status.startedAt !== original.startedAt ||
    status.serverId !== original.serverId ||
    status.listen !== original.listen ||
    status.daemonVersion !== original.version
  )
    throw Error("Inspected original daemon changed");
  if (!Number.isSafeInteger(status.workerPid) || (status.workerPid as number) <= 0)
    throw Error("Daemon worker identity unavailable");
  return { workerPid: status.workerPid as number, ownerEndpoint: second.ownerEndpoint };
}
/** Do not try to restart the old binary merely to prove that it is stopped. */
async function inspectOfflineOrLiveOriginal(
  root: string,
  original: InstalledMaintenancePlan["approval"]["capability"]["original"],
): Promise<{ workerPid: number; offline?: true }> {
  if (await readDaemonInstance(original.home)) return assertOriginal(original);
  const workerPid = await inspectRecordedOfflineWorker(root, original, {
    directory: maintenancePrivateDirectory,
    record: maintenanceRecord,
  });
  await assertColdOriginalAbsent(original, workerPid);
  return { workerPid, offline: true };
}

async function assertColdOriginalAbsent(
  original: InstalledMaintenancePlan["approval"]["capability"]["original"],
  workerPid: number,
) {
  if (
    workerPid === original.pid ||
    (await readDaemonInstance(original.home)) ||
    (await maintenanceProcessOwner(original.pid)) ||
    (await maintenanceProcessOwner(workerPid))
  )
    throw Error("The recorded offline daemon or worker is present");
  await assertNoInstalledMaintenanceTerminals(original.home);
  await assertStrandedListenerAbsent(original.listen);
  if (await readDaemonInstance(original.home))
    throw Error("The daemon started during offline inspection");
}
let chromiumHelper: { file: string; hash: string } | undefined;
async function witnessMaintenanceChromium(ownBundle: string) {
  const file = path.join(
    ownBundle,
    "Contents/Frameworks/Neko Agent Helper.app/Contents/MacOS/Neko Agent Helper",
  );
  const info = await physicalFs.lstat(file);
  const hash = (await hashPhysicalBundleFile(file, info)).content;
  chromiumHelper = { file, hash };
}
async function chromiumSnapshot() {
  const owner = await maintenanceProcessOwner(process.pid);
  if (!owner || owner.executable !== process.execPath || !chromiumHelper)
    throw Error("Maintenance Chromium owner unavailable");
  const metrics = app.getAppMetrics();
  const processes: MaintenanceChromiumProcess[] = [];
  for (const metric of metrics.filter(
    (entry) => entry.type === "GPU" || entry.type === "Utility",
  )) {
    const identity = await maintenanceProcessOwner(metric.pid);
    if (!identity) continue;
    const { stdout } = await exec(
      "/bin/ps",
      ["-ww", "-p", String(metric.pid), "-o", "ppid=", "-o", "args="],
      { timeout: 5000, maxBuffer: 32768 },
    );
    const match = /^\s*(\d+)\s+(.+)$/.exec(stdout.trim());
    if (!match) throw Error("Uncertain Chromium parent identity");
    processes.push({ ...identity, parentPid: Number(match[1]), command: match[2] });
  }
  const before = await physicalFs.lstat(chromiumHelper.file);
  if (
    !before.isFile() ||
    before.isSymbolicLink() ||
    before.nlink !== 1 ||
    (await physicalFs.realpath(chromiumHelper.file)) !== chromiumHelper.file
  )
    throw Error("Maintenance Chromium executable changed");
  if ((await hashPhysicalBundleFile(chromiumHelper.file, before)).content !== chromiumHelper.hash)
    throw Error("Maintenance Chromium hash changed");
  await exec(
    "/usr/bin/codesign",
    [
      "--verify",
      "--strict",
      "-R",
      `=anchor apple generic and certificate leaf[subject.OU] = "${INSTALLED_MAINTENANCE_TRUST.teamId}" and certificate leaf[subject.CN] = "${INSTALLED_MAINTENANCE_TRUST.authority}"`,
      chromiumHelper.file,
    ],
    { timeout: 20000, maxBuffer: 16384 },
  );
  const second = await maintenanceProcessOwner(process.pid);
  if (!equal(owner, second)) throw Error("Maintenance Chromium owner changed");
  const allowed = maintenanceChromiumChildren(
    metrics,
    processes,
    owner,
    chromiumHelper.file,
    app.getPath("userData"),
  );
  return {
    owner,
    metrics: metrics
      .map(({ pid, type, creationTime, serviceName, sandboxed }) => ({
        pid,
        type,
        creationTime,
        serviceName,
        sandboxed,
      }))
      .sort((a, b) => a.pid - b.pid),
    processes: processes.sort((a, b) => a.pid - b.pid),
    allowed,
  };
}
async function inspectChromiumCompatibility(candidateOrigin: string) {
  // Probe this build's actual Chromium arguments while the installed app is still running.
  await witnessMaintenanceChromium(candidateOrigin);
  const snapshot = await chromiumSnapshot();
  for (const child of snapshot.processes) {
    if (child.parentPid === process.pid && !snapshot.allowed.includes(child.pid)) {
      throw Error(
        "Candidate Chromium helper incompatible with maintenance inventory. Keep the installed app running.",
      );
    }
  }
}
async function assertNoBundleConsumers(plan: InstalledMaintenancePlan) {
  const p = maintenancePaths(os.homedir(), plan.approval.capability.token);
  const owned = await chromiumSnapshot();
  const { stdout } = await exec("/bin/ps", ["-axo", "pid=,command="], {
    timeout: 5000,
    maxBuffer: 4 * 1024 * 1024,
  });
  const consumers = await stableTextInventory(
    async () =>
      (
        await exec(
          "/usr/sbin/lsof",
          ["-nP", "-a", "-u", String(process.getuid!()), "-d", "txt", "-Fpn"],
          { timeout: 10000, maxBuffer: 8 * 1024 * 1024 },
        )
      ).stdout,
    { pid: process.pid, executable: process.execPath },
    [p.installed, p.backup, p.staged, p.candidate],
  );
  if (!equal(owned, await chromiumSnapshot()))
    throw new WaitingForNormalShutdown("Maintenance Chromium inventory changed");
  const foreign = consumers.filter((pid) => !owned.allowed.includes(pid));
  if (foreign.length)
    throw new WaitingForNormalShutdown(
      `Maintenance waits for mapped app/runtime consumers ${foreign.join(",")}`,
    );
  for (const line of stdout.split("\n")) {
    const match = /^\s*(\d+)\s+(.*)$/.exec(line);
    if (!match) continue;
    const pid = Number(match[1]);
    if (pid === process.pid || owned.allowed.includes(pid)) continue;
    if ([p.installed, p.backup, p.staged, p.candidate].some((bundle) => match[2].includes(bundle)))
      throw new WaitingForNormalShutdown(`Maintenance waits for app/runtime consumer ${pid}`);
  }
}
async function assertOriginalWorkerAbsent(plan: InstalledMaintenancePlan) {
  try {
    const output = await exec("/bin/ps", ["-p", String(plan.originalWorkerPid), "-o", "pid="], {
      timeout: 5000,
      maxBuffer: 1024,
    });
    if (output.stdout.trim())
      throw new WaitingForNormalShutdown(
        `Maintenance waits for original worker ${plan.originalWorkerPid}`,
      );
  } catch (error) {
    if ((error as { code?: number }).code !== 1) throw error;
  }
}
type Reservation = NonNullable<Awaited<ReturnType<typeof getPidLockInfo>>>;
function isOwnReservation(current: Reservation | null, expected?: Reservation) {
  return Boolean(
    current &&
    expected &&
    current.pid === process.pid &&
    expected.pid === current.pid &&
    expected.startedAt === current.startedAt &&
    current.listen === null,
  );
}
async function assertNoConsumers(plan: InstalledMaintenancePlan, reserved?: Reservation) {
  await assertNoBundleConsumers(plan);
  await assertOriginalWorkerAbsent(plan);
  const original = plan.approval.capability.original;
  const current = await readDaemonInstance(original.home);
  if (isOwnReservation(current, reserved)) {
    if (plan.originalOffline) await assertStrandedListenerAbsent(original.listen);
    return;
  }
  if (plan.originalOffline) {
    await assertColdOriginalAbsent(original, plan.originalWorkerPid);
    return;
  }
  if (current && (current.pid !== original.pid || current.startedAt !== original.startedAt))
    throw Error("Inspected original daemon identity changed; inspect a new plan");
  if (current) throw new WaitingForNormalShutdown("Maintenance waits for normal daemon stop");
}
async function stageBundle(plan: InstalledMaintenancePlan) {
  const p = maintenancePaths(os.homedir(), plan.approval.capability.token);
  if (!(await absent(p.staged))) {
    if (!equal(await verifySignedInstalledBundle(p.staged, plan.approval.teamId), plan.candidate))
      throw Error("Foreign maintenance staging bundle");
    return;
  }
  const parent = path.dirname(p.installed);
  if ((await realpath(parent)) !== parent) throw Error("Aliased installed application parent");
  const scratch = await mkdtemp(
    path.join(parent, `.Paseo-stage-${plan.approval.capability.token}-`),
  );
  const temporary = path.join(scratch, "Neko Agent.app");
  await exec("/usr/bin/ditto", ["--noqtn", p.candidate, temporary], {
    timeout: 120000,
    maxBuffer: 16384,
  });
  if (!equal(await verifySignedInstalledBundle(temporary, plan.approval.teamId), plan.candidate))
    throw Error("Staged signed bundle changed");
  if (!(await absent(p.staged))) throw Error("Staging target appeared");
  await rename(temporary, p.staged);
  await maintenanceSync(parent);
  // Only this now-empty, newly-created directory is removed. Interrupted staging
  // remains for inspection; no recursive cleanup or unsigned repair is attempted.
  await rmdir(scratch);
}
async function publishPhase(control: string, phase: string, digest: string, generation: string) {
  const file = path.join(control, "phase.json"),
    temporary = path.join(control, `.phase-${process.pid}.tmp`);
  await maintenancePublish(
    temporary,
    JSON.stringify({ schemaVersion: 1, planDigest: digest, phase, generation }),
  );
  await rename(temporary, file);
  await maintenanceSync(control);
}

async function assertReadinessStillSame(
  root: string,
  receipt: HandoffReceipt,
  workerPid: number,
  registrationBefore: Awaited<ReturnType<typeof maintenanceRecord>>,
) {
  const after = await assertOriginal(receipt.instance);
  if (
    after.workerPid !== workerPid ||
    !equal(await maintenanceRecord(path.join(root, "daemon.json")), registrationBefore)
  )
    throw Error("Maintenance identity changed during readiness verification");
}

async function assertMaintenanceReady(
  home: string,
  plan: InstalledMaintenancePlan,
  digest: string,
) {
  const p = maintenancePaths(home, plan.approval.capability.token),
    original = plan.approval.capability.original;
  const receipt = maintenanceReceiptSchema.parse(
    JSON.parse((await maintenanceRecord(path.join(p.transaction, "receipt.json"))).bytes),
  );
  if (
    receipt.token !== plan.approval.capability.token ||
    receipt.revision !== plan.candidate.revision ||
    receipt.instance.uid !== original.uid ||
    receipt.instance.home !== original.home ||
    receipt.instance.serverId !== original.serverId ||
    receipt.instance.listen !== original.listen ||
    receipt.instance.version !== plan.candidate.version ||
    (receipt.instance.pid === original.pid && receipt.instance.startedAt === original.startedAt)
  )
    throw Error("Maintenance ready receipt invalid");
  const runtime = await assertOriginal(receipt.instance);
  const { uid: _uid, ...fields } = receipt.instance;
  const registrationBefore = await maintenanceRecord(path.join(p.root, "daemon.json"));
  if (
    !equal(JSON.parse(registrationBefore.bytes), {
      schemaVersion: 1,
      approved: true,
      ...fields,
    })
  )
    throw Error("Maintenance ready registration changed");
  if (!runtime.ownerEndpoint) throw Error("Maintenance owner IPC unavailable");
  const client = createHostClient(runtime.ownerEndpoint, {
    clientId: "installed-maintenance",
    clientType: "cli",

    reconnect: { enabled: false },
    connectTimeoutMs: 10000,
  });
  try {
    await client.connect();
    await client.ping();
  } finally {
    client.close();
  }
  if (!equal(await verifySignedInstalledBundle(p.installed, plan.approval.teamId), plan.candidate))
    throw Error("Installed signed source changed after startup");
  await assertReadinessStillSame(p.root, receipt, runtime.workerPid, registrationBefore);
  return {
    schemaVersion: 1,
    digest,
    receipt,
    candidate: plan.candidate,
    workerPid: runtime.workerPid,
  };
}

function sameInstance(
  a: { pid: number; startedAt: string } | null | undefined,
  b: { pid: number; startedAt: string } | null | undefined,
) {
  return Boolean(a && b && a.pid === b.pid && a.startedAt === b.startedAt);
}
function receiptForInstance(
  plan: InstalledMaintenancePlan,
  instance: {
    uid: number;
    pid: number;
    startedAt: string;
    serverId?: string | null;
    listen: string | null;
  },
) {
  return maintenanceReceiptSchema.parse({
    schemaVersion: 1,
    token: plan.approval.capability.token,
    revision: plan.candidate.revision,
    instance: {
      uid: instance.uid,
      home: plan.approval.capability.original.home,
      serverId: instance.serverId,
      pid: instance.pid,
      startedAt: instance.startedAt,
      listen: instance.listen,
      version: plan.candidate.version,
    },
  });
}

async function waitForNormalMaintenanceShutdown(
  plan: InstalledMaintenancePlan,
  mode: StandardInstalledMaintenanceMode,
) {
  // Read-only waiting. The user must finish/save work, normally Quit and invoke
  // the supported normal daemon-stop operation. An inventory/TTL is not a stop grant.
  if (mode.operation === "apply") {
    while (true) {
      try {
        await assertNoConsumers(plan);
        break;
      } catch (error) {
        if (!(error instanceof WaitingForNormalShutdown)) throw error;
        process.stdout.write(
          `${JSON.stringify({ operation: "waiting-for-user-normal-shutdown", reason: String(error) })}\n`,
        );
        await pause(1000);
      }
    }
  }
  if (plan.precommit && mode.operation === "apply")
    await assertNoInstalledMaintenanceTerminals(plan.approval.capability.original.home);
}

/** No native stop operation exists here. Bootstrap shutdown is user-owned. This
 * executor only observes actual absence, then reserves official cold-start fences.
 * It never imports GUI main, creates a BrowserWindow, signals or force-kills.
 */
interface StrandedNativeContext {
  claim: StrandedMaintenanceClaimContext;
  reservation?: Reservation;
  stopHeartbeat?: () => void;
}
function assertPlanInvocation(
  plan: InstalledMaintenancePlan,
  mode: StandardInstalledMaintenanceMode,
  stranded?: StrandedNativeContext,
) {
  if (
    Boolean(plan.precommit && !plan.precommit.finalized) !== (mode.precommit === true) ||
    !equal(plan.stranded, stranded?.claim.scope)
  )
    throw Error("Maintenance mode does not authorize this plan");
}
async function claimGuiOrWaitForShutdown(
  plan: InstalledMaintenancePlan,
  mode: StandardInstalledMaintenanceMode,
  stranded?: StrandedNativeContext,
) {
  if (stranded) return; // Same native owner already holds the installed GUI singleton.
  await waitForNormalMaintenanceShutdown(plan, mode);
  await app.whenReady();
  if (!app.requestSingleInstanceLock()) throw Error("Another GUI or maintenance owner is active");
  app.on("second-instance", () => {});
}
function isPackagedMac() {
  return app.isPackaged && process.platform === "darwin";
}

export async function runInstalledMaintenanceElectron(
  mode: StandardInstalledMaintenanceMode,
  stranded?: StrandedNativeContext,
) {
  if (!isPackagedMac()) throw Error("Signed macOS packaged maintenance helper required");
  const home = os.homedir(),
    root = path.join(home, ".paseo-installed");
  await maintenancePrivateDirectory(root);
  if (mode.operation === "inspect") {
    const candidateOrigin = path.resolve(app.getAppPath(), "../../..");
    const installed = path.join(home, "Documents", "Paseo", "Neko Agent.app");
    const current = await physicalFs.lstat(installed).then(
      () => installed,
      (error: NodeJS.ErrnoException) => {
        if (error.code !== "ENOENT") throw error;
        return path.join(path.dirname(installed), "Paseo.app");
      },
    );
    const result = await inspectInstalledMaintenance(
      home,
      await inputJson(),
      {
        // Inspect the signed helper's own sealed candidate before any publication
        // into the installed home. Apply later requires the exact same tree at the
        // fixed private candidate path, never this caller-selected source location.
        verifyBundle: (bundle, team) =>
          verifySignedInstalledBundle(bundle === installed ? current : candidateOrigin, team),
        assertOriginal:
          mode.precommit || mode.legacyFinalizedControl
            ? assertOriginal
            : (original) => inspectOfflineOrLiveOriginal(root, original),
        legacyFinalizedControl: mode.legacyFinalizedControl,
        useAtomicAppExchange: true,
      },
      mode.precommit === true,
    );
    await inspectChromiumCompatibility(candidateOrigin);
    process.stdout.write(
      `${JSON.stringify({ operation: "inspect", candidateOrigin, ...result })}\n`,
    );
    return;
  }
  const ownCandidate = path.resolve(app.getAppPath(), "../../..");
  if ((await realpath(ownCandidate)) !== ownCandidate) throw Error("Aliased maintenance candidate");
  const candidateParent = path.dirname(ownCandidate),
    candidateToken = path.basename(candidateParent);
  if (
    !/^[a-f0-9]{32}$/.test(candidateToken) ||
    ownCandidate !== maintenancePaths(home, candidateToken).candidate
  )
    throw Error("Maintenance must run from its exact private token candidate");
  const control = maintenancePaths(home, candidateToken).control;
  await maintenancePrivateDirectory(path.dirname(control));
  await maintenancePrivateDirectory(control);
  const plan = installedMaintenancePlanSchema.parse(
    JSON.parse((await maintenanceRecord(path.join(control, "approved-plan.json"))).bytes),
  );
  assertPlanInvocation(plan, mode, stranded);
  if (plan.approval.capability.token !== candidateToken)
    throw Error("Candidate token differs from approved plan");
  const p = maintenancePaths(home, plan.approval.capability.token);
  const ownBundle = path.resolve(app.getAppPath(), "../../..");
  if (
    ownBundle !== p.candidate ||
    !equal(await verifySignedInstalledBundle(ownBundle, plan.approval.teamId), plan.candidate)
  )
    throw Error("Maintenance helper is not the approved signed candidate");
  if (maintenancePlanDigest(plan) !== mode.digest) throw Error("Maintenance preview changed");
  await witnessMaintenanceChromium(ownBundle);

  if (!(await absent(path.join(control, "journal", "11-released.json")))) {
    await assertAbandonedAudit(plan, p, mode.digest);
    const completed = JSON.parse(
      (await maintenanceRecord(path.join(control, "journal", "11-released.json"))).bytes,
    );
    if (
      !equal(completed, { schemaVersion: 1, digest: mode.digest, phase: "released" }) ||
      !equal(
        JSON.parse((await maintenanceRecord(path.join(control, "ready.json"))).bytes),
        await assertMaintenanceReady(home, plan, mode.digest),
      )
    )
      throw Error("Completed maintenance changed");
    process.stdout.write(
      `${JSON.stringify({ operation: mode.operation, state: "complete", digest: mode.digest, revision: plan.candidate.revision })}\n`,
    );
    return;
  }
  await claimGuiOrWaitForShutdown(plan, mode, stranded);
  let owner: InstalledMaintenanceOwner | undefined;
  let reservation: Awaited<ReturnType<typeof getPidLockInfo>> = stranded?.reservation ?? null;
  let stopHeartbeat = stranded?.stopHeartbeat;
  let receipt: HandoffReceipt | undefined;
  let generation: string | undefined;
  let generationState: Awaited<ReturnType<typeof openMaintenanceGeneration>> | undefined;
  const original = plan.approval.capability.original;
  const assertNoExtraTerminals = () =>
    plan.precommit ? assertNoInstalledMaintenanceTerminals(original.home) : Promise.resolve();
  async function restoreKnownStartup() {
    const saved = path.join(p.transaction, "receipt.json"),
      acquired = path.join(control, "acquired-instance.json");
    let priorReceipt: HandoffReceipt | undefined;
    if (!(await absent(saved)))
      priorReceipt = maintenanceReceiptSchema.parse(
        JSON.parse((await maintenanceRecord(saved)).bytes),
      );
    if (priorReceipt) {
      validateInstalledHandoffReceipt(plan.approval.capability, priorReceipt);
      if (priorReceipt.revision !== plan.candidate.revision)
        throw Error("Foreign recovery receipt revision");
    }
    let captured = (await absent(acquired))
      ? null
      : JSON.parse((await maintenanceRecord(acquired)).bytes);
    if (!(await absent(path.join(control, "phase.json")))) {
      const phase = JSON.parse((await maintenanceRecord(path.join(control, "phase.json"))).bytes);
      generationState = await openMaintenanceGeneration(home, plan, phase.generation);
      captured = (await generationState.captured()) ?? captured;
    }
    const observed = await readDaemonInstance(original.home);
    const live = sameInstance(observed, reservation) ? null : observed;
    if (live) {
      const expected = priorReceipt?.instance;
      if (sameInstance(live, expected)) {
        receipt = priorReceipt;
        return { restored: true, priorReceipt, captured };
      }
      if (
        !captured ||
        live.pid !== captured.pid ||
        live.startedAt !== captured.startedAt ||
        !generationState
      )
        throw Error("Maintenance refuses foreign startup instance");
      const ready = await waitForDaemonReady(original.home, {
        instance: captured,
        timeoutMs: 60000,
      });
      receipt = receiptForInstance(plan, ready);
      await generationState.replace("receipt", JSON.stringify(receipt), () => owner!.assert());
      return { restored: true, priorReceipt, captured };
    }
    return { restored: false, priorReceipt, captured };
  }
  const ports: InstalledMaintenancePorts = {
    claim: async () => {
      owner = await InstalledMaintenanceOwner.claim(
        home,
        plan,
        mode.digest,
        mode.operation,
        undefined,
        stranded?.claim,
      );
      let intact = false;
      if (mode.operation === "recover") {
        try {
          await owner.assert();
          intact = true;
        } catch (error) {
          if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
        }
      }
      if (
        mode.operation === "recover" &&
        !(await absent(path.join(control, "journal", "02-stopped.json"))) &&
        !reservation &&
        !(await readDaemonInstance(original.home)) &&
        intact
      ) {
        await owner.assert();
        await acquirePidLock(original.home, null, { ownerPid: process.pid });
        reservation = await getPidLockInfo(original.home);
        stopHeartbeat = startPidLockHeartbeat(original.home, {
          ownerPid: process.pid,
          onError: () => {
            reservation = null;
          },
        });
      }
      if (
        mode.operation === "recover" &&
        !(await absent(path.join(control, "journal", "06-published.json"))) &&
        intact
      ) {
        await ports.start(plan);
        await ports.register(plan);
        await ports.ready(plan);
      }
    },
    fence: async () => {
      await assertNoConsumers(plan, reservation ?? undefined);
      await assertNoExtraTerminals();
      await owner!.fence();
    },
    stop: async () => {
      await owner!.assert();
      await assertNoConsumers(plan, reservation ?? undefined);
      await assertNoExtraTerminals();
      if (!reservation) {
        await acquirePidLock(original.home, null, { ownerPid: process.pid });
        reservation = await getPidLockInfo(original.home);
      } else if (!isOwnReservation(await getPidLockInfo(original.home), reservation)) {
        throw Error("Preowned cold-start reservation changed");
      }
      if (!reservation || reservation.pid !== process.pid || reservation.listen !== null)
        throw Error("Maintenance PID reservation failed");
      stopHeartbeat ??= startPidLockHeartbeat(original.home, {
        ownerPid: process.pid,
        onError: () => {
          reservation = null;
        },
      });
      await stageBundle(plan);
    },
    assertOffline: async () => {
      await owner!.assert();
      await assertNoBundleConsumers(plan);
      await assertOriginalWorkerAbsent(plan);
      await assertNoExtraTerminals();
      const current = await getPidLockInfo(original.home);
      if (
        !reservation ||
        !current ||
        current.pid !== process.pid ||
        current.startedAt !== reservation.startedAt ||
        current.listen !== null
      )
        throw Error("Maintenance cold-start reservation changed");
      // PID reservation is itself visible to readDaemonInstance, so exclude only
      // that exact owner; all app/code consumers remain disallowed.
      const self = await maintenanceProcessOwner(process.pid);
      if (!self || self.executable !== process.execPath)
        throw Error("Maintenance owner disappeared");
      if (plan.originalOffline || plan.precommit?.legacyFinalizedControl)
        await assertStrandedListenerAbsent(original.listen);
    },
    verifyBundle: verifySignedInstalledBundle,
    swapInstalledApps: async (intentHash) => {
      await owner!.assert();
      await runSignedMaintenanceRename(intentHash, "swap-apps");
    },
    start: async () => {
      await owner!.assert();
      await owner!.refreshHandoff();
      const { restored, priorReceipt, captured } = await restoreKnownStartup();
      if (restored) return;
      if ((priorReceipt || captured) && mode.operation !== "recover")
        throw Error("Known dead startup requires explicit recovery");
      const assertAbsent = async () => {
        await ports.assertOffline(plan);
        for (const pid of new Set(
          [priorReceipt?.instance.pid, captured?.pid].filter(
            (value): value is number => typeof value === "number",
          ),
        ))
          if (await maintenanceProcessOwner(pid))
            throw Error("Previous startup process absence not proven");
      };
      await assertAbsent();
      const grant = await owner!.grant();
      generation = grant.generation;
      generationState = await beginMaintenanceGeneration(home, plan, generation, assertAbsent);
      await publishPhase(control, "installed", mode.digest, generation);
      if (
        !equal(await verifySignedInstalledBundle(p.installed, plan.approval.teamId), plan.candidate)
      )
        throw Error("Installed launcher changed before startup");
      process.env.PASEO_INSTALLED_MAINTENANCE_GRANT = grant.encoded;
      if (reservation) {
        stopHeartbeat?.();
        stopHeartbeat = undefined;
        await releasePidLock(original.home, {
          ownerPid: process.pid,
          startedAt: reservation.startedAt,
        });
        reservation = null;
      }
      await publishPhase(control, "starting", mode.digest, generation);
      const instance = await startFromInstalledApp(
        p.installed,
        original.home,
        grant.encoded,
        (lock) => generationState!.replace("acquired", JSON.stringify(lock), () => owner!.assert()),
      );
      if (instance.serverId !== original.serverId || instance.listen !== original.listen)
        throw Error("Maintenance refuses unexpected daemon adoption");
      receipt = receiptForInstance(plan, instance);
      await generationState.replace("receipt", JSON.stringify(receipt), () => owner!.assert());
      await publishPhase(control, "started", mode.digest, generation);
    },
    register: async () => {
      receipt ??= JSON.parse(
        (await maintenanceRecord(path.join(p.transaction, "receipt.json"))).bytes,
      ) as HandoffReceipt;
      const current = JSON.parse((await maintenanceRecord(path.join(root, "daemon.json"))).bytes);
      if (current.pid === receipt.instance.pid && current.startedAt === receipt.instance.startedAt)
        return;

      await owner!.withRegistrationCas((scope) =>
        generationState
          ? refreshInstalledRegistrationGeneration(
              home,
              plan.approval.capability,
              receipt!,
              generationState!.id,
              scope,
            )
          : refreshInstalledRegistration(home, plan.approval.capability, receipt!, scope),
      );
    },
    ready: async () => {
      const bytes = JSON.stringify(await assertMaintenanceReady(home, plan, mode.digest));
      if (generationState) await generationState.replace("ready", bytes, () => owner!.assert());
      else await maintenancePublish(path.join(control, "ready.json"), bytes);
    },
    finish: async () => {
      await ports.ready(plan);
      await owner!.finish();
    },
    assertPhase: async (phase: MaintenancePhase) => {
      if (phase === "archived") await owner!.refreshHandoff();
      if (phase === "complete") {
        const ready = JSON.parse((await maintenanceRecord(path.join(control, "ready.json"))).bytes);
        if (ready.digest !== mode.digest) throw Error("Maintenance ready receipt changed");
      }
    },
  };
  try {
    const result = await runInstalledMaintenance(
      home,
      plan,
      mode.digest,
      mode.operation,
      ports,
      mode.precommit === true,
      stranded?.claim.scope,
    );
    process.stdout.write(`${JSON.stringify({ operation: mode.operation, ...result })}\n`);
  } finally {
    stopHeartbeat?.();
    // On uncertainty, durable activation/provision/handoff evidence remains.
    // No child, lock, app bundle or user data is force-cleaned on exit.
  }
}

const strandedReviewSchema = z
  .object({
    schemaVersion: z.literal(1),
    purpose: z.enum([
      "review-stranded-corrected-0.16.15",
      "review-stranded-corrected-0.16.33",
      "review-stranded-corrected-0.19.3",
    ]),
    rewind: installedOfflineRollbackPlanSchema,
    corrected: approvedMaintenanceCandidateSchema,
    continuedBundle: maintenanceBundleSchema.optional(),
  })
  .strict();
type StrandedReview = z.infer<typeof strandedReviewSchema>;

function reviewBundle(review: StrandedReview) {
  return review.continuedBundle ?? review.rewind.recoveryBundle;
}
function makeStrandedReview(
  rewind: StrandedReview["rewind"],
  input: unknown,
  continuedBundle?: StrandedReview["continuedBundle"],
): StrandedReview {
  const corrected = approvedMaintenanceCandidateSchema.parse(input);
  const c = corrected.capability;
  const old = rewind.interrupted.approval.capability;
  const finalized = rewind.interrupted.precommit?.finalized === true;
  const atomic = isAtomicInterrupted0193Scope({
    interruptedToken: rewind.token,
    interruptedDigest: rewind.interruptedDigest,
  });
  const previousVersion = finalized ? finalized32StrandedRecovery.correctedVersion : "0.16.15";
  const correctedVersion = atomic ? "0.19.3" : previousVersion;
  const previousPurpose = finalized
    ? "review-stranded-corrected-0.16.33"
    : "review-stranded-corrected-0.16.15";
  const target = continuedBundle ?? rewind.recoveryBundle;
  if (continuedBundle && (!atomic || continuedBundle.revision === rewind.recoveryBundle.revision))
    throw Error("Resumed installation requires a distinct exact atomic correction");
  if (
    corrected.teamId !== rewind.interrupted.approval.teamId ||
    c.token === old.token ||
    c.token === rewind.interrupted.previous.token ||
    c.oldRevision !== rewind.interrupted.installed.revision ||
    c.nextRevision !== target.revision ||
    c.nextRevision === rewind.interrupted.candidate.revision ||
    c.nextVersion !== correctedVersion ||
    target.version !== c.nextVersion ||
    !equal(c.original, old.original)
  )
    throw Error(
      "Reviewed corrected candidate does not descend from the exact stopped installation",
    );
  return strandedReviewSchema.parse({
    schemaVersion: 1,
    purpose: atomic ? "review-stranded-corrected-0.19.3" : previousPurpose,
    rewind,
    corrected,
    ...(continuedBundle && { continuedBundle }),
  });
}
function strandedReviewDigest(review: StrandedReview) {
  return createHash("sha256").update(JSON.stringify(review)).digest("hex");
}

/** Native offline proof, not a signal or a stop operation. A failed lsof scan
 * is silence only when it specifically reports no matches and no diagnostics.
 */
async function assertStrandedListenerAbsent(endpoint: string) {
  const port = new URL(`http://${endpoint}`).port;
  if (!/^\d{1,5}$/.test(port)) throw Error("Stranded original endpoint changed");
  try {
    await exec("/usr/sbin/lsof", ["-nP", "-a", `-iTCP:${port}`, "-sTCP:LISTEN", "-Fp"], {
      timeout: 5000,
      maxBuffer: 65536,
    });
  } catch (error) {
    const result = error as { code?: number; stdout?: string; stderr?: string };
    if (result.code === 1 && result.stdout === "" && result.stderr === "") return;
    throw error;
  }
  throw Error("A listener is still present on the exact installed daemon port");
}

async function assertStrandedOriginalAbsent(
  plan: InstalledMaintenancePlan,
  oldOwnerPid: number,
  reservation?: Reservation,
) {
  await assertNoConsumers(plan, reservation);
  if (await maintenanceProcessOwner(oldOwnerPid))
    throw Error("The previous signed maintenance executor is still present");
  if (await maintenanceProcessOwner(plan.approval.capability.original.pid))
    throw Error("The old installed supervisor is still present");
  await assertNoInstalledMaintenanceTerminals(plan.approval.capability.original.home);
  await assertStrandedListenerAbsent(plan.approval.capability.original.listen);
}

async function publishStrandedSuccessorPlan(
  home: string,
  review: StrandedReview,
  scope: StrandedMaintenanceClaimContext["scope"],
  ownBundle: string,
  ports: InstalledOfflineRollbackPorts,
  verifyReservation: () => Promise<void>,
) {
  const p = maintenancePaths(home, review.corrected.capability.token);
  const rewindPath = offlineRollbackPaths(home, review.rewind.token);
  const saved = path.join(rewindPath.control, "successor-plan.json");
  const approved = path.join(p.control, "approved-plan.json");
  if (!(await absent(approved))) {
    const immutable = await maintenanceRecord(saved);
    const authorized = await maintenanceRecord(approved);
    if (immutable.bytes !== authorized.bytes) throw Error("Stranded successor plan changed");
    return installedMaintenancePlanSchema.parse(JSON.parse(authorized.bytes));
  }
  if (!(await absent(p.control))) throw Error("Unsigned or incomplete successor control directory");
  await verifyReservation();
  let successor: InstalledMaintenancePlan;
  if (await absent(saved)) {
    const inspected = await inspectInstalledMaintenance(
      home,
      review.corrected,
      {
        verifyBundle: verifySignedInstalledBundle,
        legacyFinalizedControl: isAtomicInterrupted0193Scope(scope) ? true : undefined,
        assertOriginal: async (original) => {
          await verifyReservation();
          if (!equal(original, review.rewind.interrupted.approval.capability.original))
            throw Error("Stopped original changed in successor preparation");
          return { workerPid: review.rewind.interrupted.originalWorkerPid };
        },
      },
      review.rewind.interrupted.precommit?.finalized !== true,
      { scope, previousActivation: review.rewind.activation },
    );
    successor = inspected.plan;
    await maintenancePublish(saved, JSON.stringify(successor));
  } else {
    successor = installedMaintenancePlanSchema.parse(
      JSON.parse((await maintenanceRecord(saved)).bytes),
    );
  }
  if (
    !equal(successor.stranded, scope) ||
    !equal(successor.approval, review.corrected) ||
    !equal(successor.candidate, reviewBundle(review)) ||
    !equal(successor.installed, review.rewind.interrupted.installed)
  )
    throw Error("Prepared successor differs from the user-reviewed corrected package");
  await assertRewoundOfflineRollback(
    home,
    review.rewind,
    offlineRollbackDigest(review.rewind),
    ports,
  );
  await verifyReservation();
  // Stage outside the recognized transaction catalog; a crash can leave an
  // untrusted stage, but never a partially published authoritative control.
  const staging = await mkdtemp(path.join(rewindPath.control, ".successor-"));
  await maintenancePublish(path.join(staging, "approved-plan.json"), JSON.stringify(successor));
  await maintenancePrivateDirectory(path.dirname(p.control));
  if (!(await absent(p.control))) throw Error("Foreign successor appeared");
  await verifyReservation();
  if (ownBundle !== p.candidate) throw Error("Canonical signed successor executable changed");
  await rename(staging, p.control);
  await maintenanceSync(path.dirname(p.control));
  await maintenanceSync(rewindPath.control);
  return successor;
}

async function reviewStrandedMaintenance(
  home: string,
  ownBundle: string,
  mode: Extract<InstalledStrandedMode, { operation: "review-stranded" }>,
) {
  const scope = {
    interruptedToken: mode.interruptedToken,
    interruptedDigest: mode.interruptedDigest,
  };
  const rewindPath = offlineRollbackPaths(home, mode.interruptedToken);
  if (
    isAtomicInterrupted0193Scope(scope) &&
    !(await absent(path.join(rewindPath.control, "journal", "07-rewound-held.json")))
  ) {
    const record = await maintenanceRecord(path.join(rewindPath.control, "approved-plan.json"));
    const previous = strandedReviewSchema.parse(JSON.parse(record.bytes));
    const rewind = previous.rewind;
    if (
      previous.continuedBundle ||
      rewind.token !== mode.interruptedToken ||
      rewind.interruptedDigest !== mode.interruptedDigest ||
      !(await absent(path.join(rewindPath.control, "successor-plan.json"))) ||
      !(await absent(path.join(rewindPath.control, "activation-switch-intent.json")))
    )
      throw Error("Atomic recovery has already begun successor ownership");
    const evidence = {
      verifyBundle: verifySignedInstalledBundle,
      assertOffline: assertStrandedOriginalAbsent,
    };
    await assertRewoundOfflineRollback(home, rewind, offlineRollbackDigest(rewind), evidence);
    const original = rewind.interrupted.approval.capability.original;
    if (
      !equal(
        await maintenanceRecord(path.join(original.home, ".home-activation-lease-v1")),
        rewind.activation,
      ) ||
      !equal(
        await maintenanceRecord(path.join(rewindPath.p.root, "daemon.json")),
        rewind.interrupted.registration,
      ) ||
      (await readdir(rewindPath.p.transaction)).length ||
      (await maintenanceRecord(path.join(rewindPath.p.root, "approved-update.json"))).bytes !==
        rewind.interrupted.previousOffer.bytes
    )
      throw Error("Atomic rewind predecessor evidence changed");
    const archivedOwner = JSON.parse(rewind.owner.bytes);
    for (const pid of new Set<number>([archivedOwner.executor.pid, archivedOwner.marker.owner.pid]))
      await assertStrandedOriginalAbsent(rewind.interrupted, pid);
    const corrected = await inputJson();
    const review = makeStrandedReview(
      rewind,
      corrected,
      await verifySignedInstalledBundle(ownBundle, rewind.interrupted.approval.teamId),
    );
    process.stdout.write(
      `${JSON.stringify({ operation: mode.operation, review, digest: strandedReviewDigest(review) })}\n`,
    );
    return;
  }
  const rewind = await inspectInstalledOfflineRollback(
    home,
    mode.interruptedToken,
    mode.interruptedDigest,
    ownBundle,
    {
      verifyBundle: verifySignedInstalledBundle,
      assertOffline: assertStrandedOriginalAbsent,
    },
  );
  const review = makeStrandedReview(rewind, await inputJson());
  process.stdout.write(
    `${JSON.stringify({ operation: mode.operation, review, digest: strandedReviewDigest(review) })}\n`,
  );
}

async function readAuthorizedStrandedReview(
  home: string,
  ownBundle: string,
  mode: Extract<InstalledStrandedMode, { operation: "execute-stranded" }>,
) {
  const { scope } = mode.execution;
  const rewindPath = offlineRollbackPaths(home, scope.interruptedToken);
  await maintenancePrivateDirectory(rewindPath.catalog);
  await maintenancePrivateDirectory(rewindPath.control);
  const { file: authorizedReviewPath, snapshot: raw } = await readReviewedStrandedFile(
    rewindPath.control,
    isAtomicInterrupted0193Scope(scope),
  );
  const approvedReview = strandedReviewSchema.parse(JSON.parse(raw.bytes));
  const review = makeStrandedReview(
    approvedReview.rewind,
    approvedReview.corrected,
    approvedReview.continuedBundle,
  );
  if (
    scope.reviewedRecovery !== strandedReviewDigest(review) ||
    raw.bytes !== JSON.stringify(review) ||
    review.rewind.token !== scope.interruptedToken ||
    review.rewind.interruptedDigest !== scope.interruptedDigest
  )
    throw Error("Exact stranded recovery review changed");
  const nextPath = maintenancePaths(home, review.corrected.capability.token);
  if (
    ownBundle !== nextPath.candidate ||
    !equal(
      await verifySignedInstalledBundle(ownBundle, review.corrected.teamId),
      reviewBundle(review),
    )
  )
    throw Error("The executor is not the reviewed corrected candidate");
  return { scope, rewindPath, raw, review, nextPath, authorizedReviewPath };
}
async function shouldRewindStrandedState(
  markerPath: string,
  review: StrandedReview,
  selected: string,
  operation: "apply" | "recover",
) {
  const current = await maintenanceRecord(markerPath).catch((error: NodeJS.ErrnoException) => {
    if (error.code !== "ENOENT") throw error;
    return null;
  });
  if (equal(current, review.rewind.activation)) return true;
  if (operation !== "recover" || (await absent(selected)))
    throw Error("Stranded activation has already changed; exact explicit recovery required");
  if (!current && (await absent(path.join(path.dirname(selected), "journal", "11-released.json"))))
    throw Error("Incomplete stranded activation disappeared");
  return false;
}

/** Explicit safe-mode operator. The predecessor never runs during rewind; only
 * the corrected signed candidate can authenticate the new maintenance challenge.
 */
export async function runStrandedMaintenanceElectron(mode: InstalledStrandedMode) {
  if (!isPackagedMac()) throw Error("Signed packaged Mac stranded-update helper required");
  const home = os.homedir();
  const ownBundle = path.resolve(app.getAppPath(), "../../..");
  if ((await realpath(ownBundle)) !== ownBundle) throw Error("Aliased stranded operator bundle");
  await verifySignedInstalledBundle(ownBundle, INSTALLED_MAINTENANCE_TRUST.teamId);
  await witnessMaintenanceChromium(ownBundle);
  if (mode.operation === "review-stranded") return reviewStrandedMaintenance(home, ownBundle, mode);
  const { scope, raw, review, nextPath, authorizedReviewPath } = await readAuthorizedStrandedReview(
    home,
    ownBundle,
    mode,
  );
  if (!app.requestSingleInstanceLock()) throw Error("Another GUI or recovery owner is active");
  app.on("second-instance", () => {});

  const prior = review.rewind.interrupted;
  const originalHome = prior.approval.capability.original.home;
  const activationFile = path.join(originalHome, ".home-activation-lease-v1");
  const archivedOwner = z
    .object({
      executor: z.object({ pid: z.number().int().positive() }),
      marker: z.object({ owner: z.object({ pid: z.number().int().positive() }) }),
    })
    .parse(JSON.parse(review.rewind.owner.bytes));
  const priorExecutors = new Set([archivedOwner.executor.pid, archivedOwner.marker.owner.pid]);
  let reservation: Reservation | undefined;
  let stopHeartbeat: (() => void) | undefined;
  let reservationFailed = false;
  const evidence: InstalledOfflineRollbackPorts = {
    verifyBundle: verifySignedInstalledBundle,
    assertOffline: (plan, ownerPid) => assertStrandedOriginalAbsent(plan, ownerPid, reservation),
    assertClaim: async () => {
      if (reservationFailed || !isOwnReservation(await getPidLockInfo(originalHome), reservation))
        throw Error("Stranded GUI/PID reservation changed");
    },
  };
  const verifyReservation = async () => {
    await evidence.assertClaim!(review.rewind);
    for (const pid of priorExecutors) await evidence.assertOffline(prior, pid);
  };
  try {
    const selected = path.join(nextPath.control, "approved-plan.json");
    const stillOld = await shouldRewindStrandedState(
      activationFile,
      review,
      selected,
      mode.execution.operation,
    );
    if (stillOld) {
      for (const pid of priorExecutors) await assertStrandedOriginalAbsent(prior, pid);
      await acquirePidLock(originalHome, null, { ownerPid: process.pid });
      reservation = (await getPidLockInfo(originalHome)) ?? undefined;
      stopHeartbeat = startPidLockHeartbeat(originalHome, {
        ownerPid: process.pid,
        onError: () => {
          reservationFailed = true;
        },
      });
      await verifyReservation();
      if (!review.continuedBundle)
        await runInstalledOfflineRollback(
          home,
          review.rewind,
          offlineRollbackDigest(review.rewind),
          ownBundle,
          evidence,
        );
    }
    await assertRewoundOfflineRollback(
      home,
      review.rewind,
      offlineRollbackDigest(review.rewind),
      evidence,
    );
    const successor = await publishStrandedSuccessorPlan(
      home,
      review,
      scope,
      ownBundle,
      evidence,
      verifyReservation,
    );
    if (
      !equal(successor.stranded, scope) ||
      !equal(successor.approval, review.corrected) ||
      !equal(successor.candidate, reviewBundle(review)) ||
      !equal(successor.installed, prior.installed) ||
      !equal(successor.registration, prior.registration)
    )
      throw Error("Changed stranded successor plan");
    const digest = maintenancePlanDigest(successor);
    const alreadyOwned = !(await absent(path.join(nextPath.control, "owner.lock", "owner.json")));
    if (alreadyOwned && mode.execution.operation !== "recover")
      throw Error("An interrupted successor requires exact recover-stranded");
    const claim: StrandedMaintenanceClaimContext = {
      scope,
      previousActivation: review.rewind.activation,
      assertPrepared: async () => {
        await assertReviewedStrandedFile(authorizedReviewPath, raw);
        await assertRewoundOfflineRollback(
          home,
          review.rewind,
          offlineRollbackDigest(review.rewind),
          evidence,
          false,
        );
        const current = await maintenanceRecord(activationFile);
        if (equal(current, review.rewind.activation)) await verifyReservation();
        else {
          const next = z
            .object({
              purpose: z.literal("installed-maintenance"),
              planDigest: z.literal(digest),
              candidateToken: z.literal(successor.approval.capability.token),
              sourceRevision: z.literal(successor.candidate.revision),
            })
            .passthrough()
            .safeParse(JSON.parse(current.bytes));
          if (!next.success) throw Error("Foreign stranded successor marker");
        }
      },
    };
    await runInstalledMaintenanceElectron(
      {
        operation: alreadyOwned ? "recover" : "apply",
        digest,
        ...(prior.precommit?.finalized !== true && { precommit: true as const }),
      },
      { claim, reservation, stopHeartbeat },
    );
  } finally {
    // The durable activation never disappears on this path. The ordinary
    // verified successor handles its own final barrier release.
    stopHeartbeat?.();
  }
}
