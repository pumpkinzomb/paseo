import { isDeepStrictEqual as equal } from "node:util";
import { replaceStrandedActivation } from "./stranded-activation-transfer.js";
import { MaintenanceLiveChallenge } from "./maintenance-live-challenge.js";
import { lstat, mkdir, readdir, realpath, rename, rmdir, unlink } from "node:fs/promises";
import {
  createHash,
  createPrivateKey,
  createPublicKey,
  generateKeyPairSync,
  randomBytes,
  randomUUID,
  sign,
} from "node:crypto";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import path from "node:path";
import {
  INSTALLED_MAINTENANCE_TRUST,
  type InstalledMaintenanceMarker,
} from "@getpaseo/server/daemon-control";
import {
  maintenancePaths,
  maintenancePrivateDirectory,
  maintenancePublish,
  maintenanceRecord,
  maintenanceSync,
  type InstalledMaintenancePlan,
  type StrandedMaintenanceScope,
} from "./installed-maintenance.js";

import {
  withOwnedInstalledProvisionFence,
  type InstalledProvisionFence,
} from "./installed-registration-cas.js";
const exec = promisify(execFile);
/** Supplied only by the future separately signed recovery operator after its
 * independent reviewed rewind/process/reservation proofs, never by normal IPC.
 */
export interface StrandedMaintenanceClaimContext {
  scope: StrandedMaintenanceScope;
  previousActivation: Awaited<ReturnType<typeof maintenanceRecord>>;
  assertPrepared(): Promise<void>;
}
async function assertStrandedClaimContext(
  plan: InstalledMaintenancePlan,
  context?: StrandedMaintenanceClaimContext,
) {
  if (!equal(plan.stranded, context?.scope))
    throw Error("Maintenance ownership lacks exact stranded recovery context");
  await context?.assertPrepared();
}

interface ProcessOwner {
  pid: number;
  startedAt: string;
  executable: string;
}
export interface MaintenanceOwnerRuntime {
  pid: number;
  executable: string;
  inspect(pid: number): Promise<ProcessOwner | null>;
  checkpoint(name: string): Promise<void>;
  renameAcquisition(
    intentHash: string,
    operation: "owner" | "provision" | "handoff",
    from: string,
    to: string,
  ): Promise<void>;
}
const nativeOwnerRuntime = (): MaintenanceOwnerRuntime => ({
  pid: process.pid,
  executable: process.execPath,
  inspect: maintenanceProcessOwner,
  checkpoint: async () => {},
  renameAcquisition: runSignedMaintenanceRename,
});
export async function runSignedMaintenanceRename(
  intentHash: string,
  operation: "owner" | "provision" | "handoff" | "swap-apps",
) {
  if (process.platform !== "darwin") throw Error("Native exclusive acquisition unavailable");
  const helper = path.resolve(
    path.dirname(process.execPath),
    "../Helpers/paseo-maintenance-rename",
  );
  const before = await lstat(helper);
  if (
    !before.isFile() ||
    before.isSymbolicLink() ||
    before.nlink !== 1 ||
    before.uid !== process.getuid!() ||
    before.mode & 0o022 ||
    (await realpath(helper)) !== helper
  )
    throw Error("Untrusted exclusive rename helper");
  await exec(
    "/usr/bin/codesign",
    [
      "--verify",
      "--strict",
      "-R",
      `=anchor apple generic and certificate leaf[subject.OU] = "${INSTALLED_MAINTENANCE_TRUST.teamId}" and certificate leaf[subject.CN] = "${INSTALLED_MAINTENANCE_TRUST.authority}"`,
      helper,
    ],
    { timeout: 10000, maxBuffer: 16384 },
  );
  await exec(helper, [intentHash, operation], { timeout: 10000, maxBuffer: 16384 });
  const after = await lstat(helper);
  if (
    after.dev !== before.dev ||
    after.ino !== before.ino ||
    after.mtimeMs !== before.mtimeMs ||
    after.size !== before.size
  )
    throw Error("Exclusive rename helper changed");
}
interface LockIdentity {
  dev: number;
  ino: number;
}
interface OwnerRecord {
  marker: InstalledMaintenanceMarker;
  executor: ProcessOwner;
  provision: LockIdentity;
  handoff: LockIdentity;
  activation?: LockIdentity;
}
async function optional(file: string) {
  try {
    return await maintenanceRecord(file);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return null;
    throw error;
  }
}
export async function maintenanceProcessOwner(pid: number): Promise<ProcessOwner | null> {
  try {
    const line = (
      await exec("/bin/ps", ["-p", String(pid), "-o", "lstart=", "-o", "comm="], {
        timeout: 5000,
        maxBuffer: 16384,
      })
    ).stdout.trim();
    const match = /^(.*?)\s+(\/.*)$/.exec(line);
    if (!match) throw Error("Uncertain maintenance process identity");
    return { pid, startedAt: match[1].trim(), executable: match[2] };
  } catch (error) {
    if ((error as { code?: number }).code === 1) return null;
    throw error;
  }
}
async function lockIdentity(file: string) {
  await maintenancePrivateDirectory(file);
  const info = await lstat(file);
  return { dev: info.dev, ino: info.ino };
}
async function atomic(
  file: string,
  bytes: string,
  expected: { bytes: string; dev: number; ino: number },
) {
  const temporary = `${file}.${randomUUID()}.tmp`;
  await maintenancePublish(temporary, bytes);
  const actual = await maintenanceRecord(file);
  if (actual.bytes !== expected.bytes || actual.dev !== expected.dev || actual.ino !== expected.ino)
    throw Error("Maintenance owner CAS changed");
  await rename(temporary, file);
  await maintenanceSync(path.dirname(file));
}

async function assertRecoveryActivation(
  control: string,
  prior: OwnerRecord,
  marker: Awaited<ReturnType<typeof maintenanceRecord>> | null,
) {
  if (!marker) {
    if (prior.activation) throw Error("Maintenance activation disappeared");
    return;
  }
  if (prior.activation) {
    if (marker.dev !== prior.activation.dev || marker.ino !== prior.activation.ino)
      throw Error("Uncertain maintenance activation inode");
    return;
  }
  const intent = await maintenanceRecord(path.join(control, "activation-intent.json"));
  if (
    intent.bytes !==
    JSON.stringify({
      schemaVersion: 1,
      digest: prior.marker.planDigest,
      bytes: JSON.stringify(prior.marker),
    })
  )
    throw Error("Foreign activation creation intent");
}
interface ReleaseIntent {
  schemaVersion: 1;
  digest: string;
  marker: { bytes: string; dev: number; ino: number };
  provision: LockIdentity;
  handoff: LockIdentity;
}
function releaseIntent(prior: OwnerRecord): ReleaseIntent {
  if (!prior.activation) throw Error("Activation was never durably owned");
  return {
    schemaVersion: 1,
    digest: prior.marker.planDigest,
    marker: { bytes: JSON.stringify(prior.marker), ...prior.activation },
    provision: prior.provision,
    handoff: prior.handoff,
  };
}
async function readReleaseIntent(control: string, prior: OwnerRecord) {
  const value = await optional(path.join(control, "release-intent.json"));
  if (!value) return null;
  const intent = releaseIntent(prior);
  if (
    value.bytes !== JSON.stringify(intent) ||
    (await maintenanceRecord(path.join(control, "journal", "10-complete.json"))).bytes !==
      JSON.stringify({ schemaVersion: 1, digest: intent.digest, phase: "complete" })
  )
    throw Error("Unverified release intent");
  return intent;
}
async function remainingLock(file: string, expected: LockIdentity, allowAbsent: boolean) {
  try {
    const actual = await lockIdentity(file);
    if (actual.dev !== expected.dev || actual.ino !== expected.ino)
      throw Error("Foreign maintenance release lock");
    return true;
  } catch (error) {
    if (allowAbsent && (error as NodeJS.ErrnoException).code === "ENOENT") return false;
    throw error;
  }
}

async function recoveryMarker(control: string, prior: OwnerRecord) {
  const actual = await optional(path.join(prior.marker.home, ".home-activation-lease-v1"));
  const releasing = await readReleaseIntent(control, prior);
  if (!releasing) {
    await assertRecoveryActivation(control, prior, actual);
    if (!actual && (await optional(path.join(control, "journal", "01-fenced.json"))))
      throw Error("Durable maintenance marker disappeared");
  } else if (
    actual &&
    (actual.bytes !== releasing.marker.bytes ||
      actual.dev !== releasing.marker.dev ||
      actual.ino !== releasing.marker.ino)
  ) {
    throw Error("Release marker identity changed");
  }
  return {
    actual,
    releasing,
    marker: actual ??
      releasing?.marker ?? { bytes: JSON.stringify(prior.marker), dev: -1, ino: -1 },
  };
}

async function recoverStrandedMarker(
  control: string,
  prior: OwnerRecord,
  context?: StrandedMaintenanceClaimContext,
) {
  if (!context) return recoveryMarker(control, prior);
  const current = await optional(path.join(prior.marker.home, ".home-activation-lease-v1"));
  if (!equal(current, context.previousActivation)) return recoveryMarker(control, prior);
  if (
    prior.activation ||
    (await readReleaseIntent(control, prior)) ||
    (await optional(path.join(control, "journal", "01-fenced.json")))
  )
    throw Error("Stranded activation reverted after durable takeover");
  // Before the CAS, the *old* independently verified barrier remains in place.
  return {
    actual: null,
    releasing: null,
    marker: { bytes: JSON.stringify(prior.marker), dev: -1, ino: -1 },
  };
}

interface AcquisitionIntent {
  schemaVersion: 1;
  digest: string;
  nonce: string;
  executor: ProcessOwner;
  stage: LockIdentity;
  locks: Record<"owner" | "provision" | "handoff", LockIdentity>;
  ownerHash: string;
  keyHash: string;
}
async function acquisitionLocation(file: string) {
  try {
    return await lockIdentity(file);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return null;
    throw error;
  }
}
async function assertAcquisitionExecutor(
  intent: AcquisitionIntent,
  runtime: MaintenanceOwnerRuntime,
  recovering: boolean,
) {
  const live = await runtime.inspect(intent.executor.pid);
  if (recovering && live?.startedAt === intent.executor.startedAt)
    throw Error("Maintenance acquisition owner still alive");
  if (
    !recovering &&
    (!live || live.startedAt !== intent.executor.startedAt || live.pid !== runtime.pid)
  )
    throw Error("Maintenance acquisition owner changed");
}
async function completeAcquisition(
  userHome: string,
  plan: InstalledMaintenancePlan,
  digest: string,
  runtime: MaintenanceOwnerRuntime,
  recovering: boolean,
) {
  const p = maintenancePaths(userHome, plan.approval.capability.token);
  const raw = await maintenanceRecord(path.join(p.control, "acquisition-intent.json"));
  const intent = JSON.parse(raw.bytes) as AcquisitionIntent;
  if (
    intent.schemaVersion !== 1 ||
    intent.digest !== digest ||
    !/^[a-f0-9]{64}$/.test(intent.nonce) ||
    intent.executor.executable !== path.join(p.candidate, "Contents/MacOS/Neko Agent")
  )
    throw Error("Foreign maintenance acquisition intent");
  await assertAcquisitionExecutor(intent, runtime, recovering);
  const stage = path.join(p.control, `.acquire-${intent.nonce}`);
  if (JSON.stringify(await lockIdentity(stage)) !== JSON.stringify(intent.stage))
    throw Error("Foreign acquisition stage inode");
  if ((await readdir(stage)).some((name) => !["owner", "provision", "handoff"].includes(name)))
    throw Error("Unknown acquisition stage record");
  const destinations = {
    owner: path.join(p.control, "owner.lock"),
    provision: path.join(p.root, "provision.lock"),
    handoff: path.join(p.transaction, "handoff.lock"),
  };
  for (const parent of [p.control, p.root, p.transaction]) {
    await maintenancePrivateDirectory(parent);
    if ((await lstat(parent)).dev !== intent.stage.dev)
      throw Error("Acquisition requires one volume");
  }
  const ownerStage = path.join(stage, "owner"),
    ownerLocation = (await acquisitionLocation(ownerStage)) ? ownerStage : destinations.owner;
  const owner = await maintenanceRecord(path.join(ownerLocation, "owner.json")),
    key = await maintenanceRecord(path.join(ownerLocation, "key.pem"));
  if (
    createHash("sha256").update(owner.bytes).digest("hex") !== intent.ownerHash ||
    createHash("sha256").update(key.bytes).digest("hex") !== intent.keyHash
  )
    throw Error("Acquisition owner evidence changed");
  for (const name of ["owner", "provision", "handoff"] as const) {
    const from = path.join(stage, name),
      to = destinations[name],
      staged = await acquisitionLocation(from),
      installed = await acquisitionLocation(to),
      expected = intent.locks[name];
    if (
      Boolean(staged) === Boolean(installed) ||
      JSON.stringify(staged ?? installed) !== JSON.stringify(expected)
    )
      throw Error("Foreign or ambiguous acquisition lock");
    if (staged) {
      await runtime.renameAcquisition(
        createHash("sha256").update(raw.bytes).digest("hex"),
        name,
        from,
        to,
      );
      await runtime.checkpoint(`acquisition-${name}-renamed`);
      await maintenanceSync(path.dirname(to));
      await maintenanceSync(stage);
    }
  }
  await maintenancePublish(
    path.join(p.control, "acquisition-complete.json"),
    JSON.stringify({
      schemaVersion: 1,
      digest,
      intentHash: createHash("sha256").update(raw.bytes).digest("hex"),
    }),
  );
}

/** This owner can only be constructed after the signed Electron entry has the
 * SAME GUI singleton. Explicit recover preserves marker bytes and records every
 * superseded owner; dead PID/age alone never authorizes a transition. */
export class InstalledMaintenanceOwner {
  private readonly challenge = new MaintenanceLiveChallenge(async (payload) => {
    await this.assert();
    const p = maintenancePaths(this.userHome, this.plan.approval.capability.token);
    const phase = JSON.parse((await maintenanceRecord(path.join(p.control, "phase.json"))).bytes);
    if (
      phase.schemaVersion !== 1 ||
      phase.planDigest !== this.digest ||
      phase.generation !== payload.generation ||
      !["starting", "started", "registered", "ready"].includes(phase.phase) ||
      JSON.stringify(payload.executor) !== JSON.stringify(this.executor)
    )
      throw Error("Maintenance challenge authority changed");
    return phase.phase as string;
  });
  private constructor(
    readonly userHome: string,
    readonly plan: InstalledMaintenancePlan,
    readonly digest: string,
    readonly executor: ProcessOwner,
    private record: OwnerRecord,
    private key: ReturnType<typeof createPrivateKey>,
    private markerIdentity: { bytes: string; dev: number; ino: number },
    private runtime: MaintenanceOwnerRuntime,
    private stranded?: StrandedMaintenanceClaimContext,
  ) {}
  static async claim(
    userHome: string,
    plan: InstalledMaintenancePlan,
    digest: string,
    mode: "apply" | "recover",
    runtime: MaintenanceOwnerRuntime = nativeOwnerRuntime(),
    stranded?: StrandedMaintenanceClaimContext,
  ) {
    const p = maintenancePaths(userHome, plan.approval.capability.token);
    const executable = path.join(p.candidate, "Contents/MacOS/Neko Agent");
    const executor = await runtime.inspect(runtime.pid);
    if (
      !executor ||
      executor.executable !== executable ||
      (await realpath(executable)) !== executable ||
      runtime.executable !== executable
    )
      throw Error("Maintenance must execute the exact approved signed candidate");
    await assertStrandedClaimContext(plan, stranded);
    await maintenancePrivateDirectory(p.root);
    await maintenancePrivateDirectory(p.control);
    const markerFile = path.join(
      plan.approval.capability.original.home,
      ".home-activation-lease-v1",
    );
    // Never create/adopt a migration marker, including a dangling symlink.
    try {
      await lstat(path.join(plan.approval.capability.original.home, ".home-migration-pending"));
      throw Error("Pending home migration blocks maintenance");
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
    }
    const lock = path.join(p.control, "owner.lock"),
      ownerFile = path.join(lock, "owner.json");
    const acquisition = await optional(path.join(p.control, "acquisition-intent.json"));
    if (acquisition && !(await optional(path.join(p.control, "acquisition-complete.json")))) {
      if (mode !== "recover") throw Error("Interrupted acquisition requires explicit recovery");
      await completeAcquisition(userHome, plan, digest, runtime, true);
    }
    const existing = await optional(ownerFile);
    if (!existing && mode === "recover") throw Error("No recoverable maintenance owner");
    if (existing) {
      if (mode !== "recover")
        throw Error("Installed maintenance requires explicit inspect/recover");
      return this.recoverClaim(userHome, plan, digest, executor, existing, runtime, stranded);
    }
    // An unknown preexisting marker/lock is never adopted by a fresh apply.
    const currentActivation = await optional(markerFile);
    if (stranded) {
      if (!equal(currentActivation, stranded.previousActivation))
        throw Error("Existing activation requires exact scoped recovery");
    } else if (currentActivation) {
      throw Error("Existing activation requires explicit recovery");
    }
    const acquisitionNonce = randomBytes(32).toString("hex");
    const stage = path.join(p.control, `.acquire-${acquisitionNonce}`);
    await mkdir(stage, { mode: 0o700 });
    for (const name of ["owner", "provision", "handoff"])
      await mkdir(path.join(stage, name), { mode: 0o700 });
    await maintenanceSync(stage);
    await maintenanceSync(p.control);
    const pair = generateKeyPairSync("ed25519");
    const marker: InstalledMaintenanceMarker = {
      schemaVersion: 1,
      purpose: "installed-maintenance",
      planDigest: digest,
      nonce: randomBytes(32).toString("hex"),
      home: plan.approval.capability.original.home,
      serverId: plan.approval.capability.original.serverId,
      sourceRevision: plan.candidate.revision,
      teamId: plan.approval.teamId,
      candidateToken: plan.approval.capability.token,
      candidateAsarSha256: plan.candidate.asarSha256,
      owner: executor,
      publicKey: pair.publicKey.export({ type: "spki", format: "pem" }).toString(),
    };
    const record: OwnerRecord = {
      marker,
      executor,
      provision: await lockIdentity(path.join(stage, "provision")),
      handoff: await lockIdentity(path.join(stage, "handoff")),
    };
    await maintenancePublish(
      path.join(stage, "owner", "key.pem"),
      pair.privateKey.export({ type: "pkcs8", format: "pem" }).toString(),
    );
    // Marker creation belongs to the authoritative held-admission fence step,
    // not claim: no durable home barrier is written before work is settled.
    const owner = new InstalledMaintenanceOwner(
      userHome,
      plan,
      digest,
      executor,
      record,
      pair.privateKey,
      { bytes: JSON.stringify(marker), dev: -1, ino: -1 },
      runtime,
      stranded,
    );
    await maintenancePublish(path.join(stage, "owner", "owner.json"), JSON.stringify(record));
    const intent: AcquisitionIntent = {
      schemaVersion: 1,
      digest,
      nonce: acquisitionNonce,
      executor,
      stage: await lockIdentity(stage),
      locks: {
        owner: await lockIdentity(path.join(stage, "owner")),
        provision: record.provision,
        handoff: record.handoff,
      },
      ownerHash: createHash("sha256").update(JSON.stringify(record)).digest("hex"),
      keyHash: createHash("sha256")
        .update(pair.privateKey.export({ type: "pkcs8", format: "pem" }).toString())
        .digest("hex"),
    };
    await maintenancePublish(
      path.join(p.control, "acquisition-intent.json"),
      JSON.stringify(intent),
    );
    await runtime.checkpoint("acquisition-intent");
    await completeAcquisition(userHome, plan, digest, runtime, false);
    await runtime.checkpoint("owner-claimed");
    return owner;
  }
  private static async recoverClaim(
    userHome: string,
    plan: InstalledMaintenancePlan,
    digest: string,
    executor: ProcessOwner,
    existing: Awaited<ReturnType<typeof maintenanceRecord>>,
    runtime: MaintenanceOwnerRuntime,
    stranded?: StrandedMaintenanceClaimContext,
  ) {
    const p = maintenancePaths(userHome, plan.approval.capability.token);
    const lock = path.join(p.control, "owner.lock"),
      ownerFile = path.join(lock, "owner.json");
    await maintenancePrivateDirectory(lock);
    const prior = JSON.parse(existing.bytes) as OwnerRecord;
    const {
      actual: priorMarker,
      releasing,
      marker,
    } = await recoverStrandedMarker(p.control, prior, stranded);
    if (
      prior.marker.planDigest !== digest ||
      marker.bytes !== JSON.stringify(prior.marker) ||
      prior.marker.home !== plan.approval.capability.original.home ||
      prior.marker.candidateToken !== plan.approval.capability.token ||
      prior.marker.candidateAsarSha256 !== plan.candidate.asarSha256 ||
      prior.marker.sourceRevision !== plan.candidate.revision ||
      prior.marker.teamId !== plan.approval.teamId
    )
      throw Error("Foreign maintenance recovery");
    const live = await runtime.inspect(prior.executor.pid);
    if (live && (stranded || live.startedAt === prior.executor.startedAt))
      throw Error("Maintenance executor still alive");
    const privateKey = createPrivateKey(
      (await maintenanceRecord(path.join(lock, "key.pem"))).bytes,
    );
    if (
      createPublicKey(privateKey).export({ type: "spki", format: "pem" }) !== prior.marker.publicKey
    )
      throw Error("Maintenance recovery key changed");
    await remainingLock(path.join(p.root, "provision.lock"), prior.provision, Boolean(releasing));
    const owner = new InstalledMaintenanceOwner(
      userHome,
      plan,
      digest,
      executor,
      {
        ...prior,
        executor,
        ...(priorMarker ? { activation: { dev: priorMarker.dev, ino: priorMarker.ino } } : {}),
      },
      privateKey,
      marker,
      runtime,
      stranded,
    );
    const history = path.join(lock, "owners");
    try {
      await mkdir(history, { mode: 0o700 });
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
    }
    await maintenancePrivateDirectory(history);
    await maintenancePublish(
      path.join(history, `${createHash("sha256").update(existing.bytes).digest("hex")}.json`),
      existing.bytes,
    );
    await atomic(ownerFile, JSON.stringify(owner.record), existing);
    if (!releasing) {
      await owner.refreshHandoff();
      if (stranded && priorMarker) await owner.completeStrandedActivation();
    }
    return owner;
  }
  private async assertBeforeActivationTransfer() {
    await this.stranded!.assertPrepared();
    await this.assertServerIdentity();
    const p = maintenancePaths(this.userHome, this.plan.approval.capability.token);
    if (
      (await maintenanceRecord(path.join(p.control, "owner.lock", "owner.json"))).bytes !==
        JSON.stringify(this.record) ||
      !equal(await this.runtime.inspect(this.executor.pid), this.executor)
    )
      throw Error("Stranded maintenance native owner changed");
    await this.locateHandoff();
    await remainingLock(path.join(p.root, "provision.lock"), this.record.provision, false);
  }

  private async completeStrandedActivation() {
    const stranded = this.stranded!;
    const scope = stranded.scope;
    const p = maintenancePaths(this.userHome, this.plan.approval.capability.token);
    const transcript = path.join(p.root, "offline-rollbacks-v1", scope.interruptedToken);
    return replaceStrandedActivation({
      home: this.record.marker.home,
      control: transcript,
      reviewed: scope.reviewedRecovery,
      previous: stranded.previousActivation,
      nextMarkerBytes: JSON.stringify(this.record.marker),
      prior: { token: scope.interruptedToken, digest: scope.interruptedDigest },
      successor: { token: this.record.marker.candidateToken, digest: this.digest },
      assertOwned: () => this.assertBeforeActivationTransfer(),
      checkpoint: (step) => this.runtime.checkpoint(step),
    });
  }

  async fence() {
    const file = path.join(this.record.marker.home, ".home-activation-lease-v1");
    if (this.markerIdentity.ino === -1) {
      const p = maintenancePaths(this.userHome, this.plan.approval.capability.token);
      await maintenancePublish(
        path.join(p.control, "activation-intent.json"),
        JSON.stringify({ schemaVersion: 1, digest: this.digest, bytes: this.markerIdentity.bytes }),
      );
      await this.runtime.checkpoint("activation-intent");
      if (this.stranded) await this.completeStrandedActivation();
      else await maintenancePublish(file, this.markerIdentity.bytes);
      await this.runtime.checkpoint("activation-created");
      this.markerIdentity = await maintenanceRecord(file);
      const ownerFile = path.join(p.control, "owner.lock", "owner.json"),
        prior = await maintenanceRecord(ownerFile);
      this.record = {
        ...this.record,
        activation: { dev: this.markerIdentity.dev, ino: this.markerIdentity.ino },
      };
      await atomic(ownerFile, JSON.stringify(this.record), prior);
      await this.runtime.checkpoint("activation-recorded");
    }
    await this.assert();
  }
  private async assertServerIdentity() {
    if (
      (
        await maintenanceRecord(path.join(this.plan.approval.capability.original.home, "server-id"))
      ).bytes.trim() !== this.plan.approval.capability.original.serverId
    )
      throw Error("Maintenance home server identity changed");
  }
  async assert() {
    await this.assertServerIdentity();
    const p = maintenancePaths(this.userHome, this.plan.approval.capability.token);
    const marker = await maintenanceRecord(
      path.join(this.record.marker.home, ".home-activation-lease-v1"),
    );
    if (
      marker.bytes !== this.markerIdentity.bytes ||
      marker.dev !== this.markerIdentity.dev ||
      marker.ino !== this.markerIdentity.ino
    )
      throw Error("Maintenance activation identity changed");
    const actual = await maintenanceRecord(path.join(p.control, "owner.lock", "owner.json"));
    if (actual.bytes !== JSON.stringify(this.record)) throw Error("Maintenance owner changed");
    const processOwner = await this.runtime.inspect(this.executor.pid);
    if (JSON.stringify(processOwner) !== JSON.stringify(this.executor))
      throw Error("Maintenance external executor changed");
    await this.locateHandoff();
    const provision = await lockIdentity(path.join(p.root, "provision.lock"));
    if (JSON.stringify(provision) !== JSON.stringify(this.record.provision))
      throw Error("Maintenance provision fence changed");
    try {
      await lstat(path.join(this.record.marker.home, ".home-migration-pending"));
      throw Error("Pending migration during maintenance");
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
    }
  }
  private async locateHandoff() {
    const p = maintenancePaths(this.userHome, this.plan.approval.capability.token);
    const current = path.join(p.transaction, "handoff.lock");
    const archived = path.join(
      p.root,
      "completed-daemon-updates-v1",
      this.plan.previous.token,
      "handoff.lock",
    );
    let actual: LockIdentity;
    let file = current;
    try {
      actual = await lockIdentity(current);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
      actual = await lockIdentity(archived);
      file = archived;
    }
    if (actual.dev !== this.record.handoff.dev || actual.ino !== this.record.handoff.ino)
      throw Error("Foreign maintenance handoff inode");
    return file;
  }
  async refreshHandoff() {
    await this.locateHandoff();
  }
  async grant() {
    await this.assert();
    await this.refreshHandoff();
    const payload = {
      ...this.record.marker,
      scope: "start-installed-daemon" as const,
      executor: this.executor,
      generation: randomUUID(),
      challenge: await this.challenge.listen(),
    };
    const encoded = Buffer.from(
      JSON.stringify({
        payload,
        signature: sign(null, Buffer.from(JSON.stringify(payload)), this.key).toString("base64"),
      }),
    ).toString("base64");
    this.challenge.issue(encoded, payload);
    return { generation: payload.generation, encoded };
  }

  async withRegistrationCas<T>(operation: (scope: InstalledProvisionFence) => Promise<T>) {
    return withOwnedInstalledProvisionFence(
      this.userHome,
      this.record.provision,
      () => this.assert(),
      async (scope) => {
        const result = await operation(scope);
        await this.runtime.checkpoint("registration-renamed");
        return result;
      },
    );
  }
  private async assertReleaseOwner() {
    await this.assertServerIdentity();
    const p = maintenancePaths(this.userHome, this.plan.approval.capability.token);
    if (
      (await maintenanceRecord(path.join(p.control, "owner.lock", "owner.json"))).bytes !==
        JSON.stringify(this.record) ||
      JSON.stringify(await this.runtime.inspect(this.executor.pid)) !==
        JSON.stringify(this.executor)
    )
      throw Error("Maintenance release owner changed");
    const ready = JSON.parse((await maintenanceRecord(path.join(p.control, "ready.json"))).bytes);
    if (
      ready.digest !== this.digest ||
      ready.receipt?.token !== this.plan.approval.capability.token ||
      ready.receipt?.revision !== this.plan.candidate.revision
    )
      throw Error("Maintenance ready proof changed before release");
    const complete = await maintenanceRecord(path.join(p.control, "journal", "10-complete.json"));
    if (
      complete.bytes !==
      JSON.stringify({ schemaVersion: 1, digest: this.digest, phase: "complete" })
    )
      throw Error("Verified completion must precede barrier release");
  }
  async finish() {
    await this.challenge.close();
    await this.assertReleaseOwner();
    const p = maintenancePaths(this.userHome, this.plan.approval.capability.token),
      intent = releaseIntent(this.record);
    await maintenancePublish(path.join(p.control, "release-intent.json"), JSON.stringify(intent));
    await this.runtime.checkpoint("release-intent");
    for (const [file, expected, checkpoint] of [
      [path.join(p.transaction, "handoff.lock"), intent.handoff, "release-handoff"],
      [path.join(p.root, "provision.lock"), intent.provision, "release-provision"],
    ] as const) {
      if (await remainingLock(file, expected, true)) {
        await rmdir(file);
        await maintenanceSync(path.dirname(file));
      }
      await this.runtime.checkpoint(checkpoint);
    }
    const file = path.join(this.record.marker.home, ".home-activation-lease-v1"),
      marker = await optional(file);
    if (marker) {
      if (
        marker.bytes !== intent.marker.bytes ||
        marker.ino !== intent.marker.ino ||
        marker.dev !== intent.marker.dev
      )
        throw Error("Release activation changed");
      await unlink(file);
      await maintenanceSync(this.record.marker.home);
    }
    await this.runtime.checkpoint("release-activation");
    await this.assertReleaseOwner();
  }
}
