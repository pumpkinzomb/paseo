import { readFinalizedInstalledHandoff } from "@getpaseo/server/daemon-control";
import { createHash, createPrivateKey, createPublicKey } from "node:crypto";
import { lstat, mkdir, readdir, rename } from "node:fs/promises";
import path from "node:path";
import { isDeepStrictEqual as equal } from "node:util";
import { z } from "zod";
import {
  assertAbandonedAudit,
  installedMaintenancePlanSchema,
  maintenanceBundleSchema,
  maintenancePaths,
  maintenancePhases,
  maintenancePlanDigest,
  maintenancePrivateDirectory,
  maintenancePublish,
  maintenanceRecord,
  maintenanceSync,
  type InstalledMaintenancePlan,
  type MaintenanceBundle,
} from "./installed-maintenance.js";
import {
  finalized32StrandedRecovery,
  isFinalized32StrandedScope,
} from "./stranded-recovery-scope.js";

import {
  atomicInterrupted0193,
  isAtomicInterrupted0193Scope,
} from "./atomic-interrupted-recovery-scope.js";
import { reviewAtomicInterrupted0193 } from "./atomic-interrupted-recovery.js";

function isAtomic0193(plan: InstalledMaintenancePlan, digest: string) {
  return isAtomicInterrupted0193Scope({
    interruptedToken: plan.approval.capability.token,
    interruptedDigest: digest,
  });
}

const hex = z.string().regex(/^[0-9a-f]{64}$/);
const tokenSchema = z.string().regex(/^[0-9a-f]{32}$/);
const inode = z.object({ dev: z.number(), ino: z.number() }).strict();
const snapshot = inode.extend({ bytes: z.string().max(131072) }).strict();
const takeoverProof = z
  .object({
    original: snapshot,
    historyDirectory: inode,
    ownerLock: inode,
    stage: inode,
    acquisition: snapshot,
    completed: snapshot,
    activationIntent: snapshot,
  })
  .strict();
export const installedOfflineRollbackPlanSchema = z
  .object({
    schemaVersion: z.literal(1),
    purpose: z.literal("offline-rollback-precommit-06"),
    token: tokenSchema,
    interruptedDigest: hex,
    interrupted: installedMaintenancePlanSchema,
    recoveryBundle: maintenanceBundleSchema,
    installed: inode,
    backup: inode,
    transaction: inode,
    oldControl: inode,
    provision: inode,
    handoff: inode,
    activation: snapshot,
    owner: snapshot,
    takeover: takeoverProof.optional(),
    publishedOffer: snapshot,
    generationIntent: snapshot,
    priorGenerationIntents: z.record(z.string().uuid(), snapshot).optional(),
    generationDirectories: z.record(z.string().uuid(), inode).optional(),
    phase: snapshot,
    finalizedDigest: hex,
  })
  .strict();

export type InstalledOfflineRollbackPlan = z.infer<typeof installedOfflineRollbackPlanSchema>;
type FileSnapshot = z.infer<typeof snapshot>;
type Inode = z.infer<typeof inode>;
type Paths = ReturnType<typeof offlineRollbackPaths>;
export interface InstalledOfflineRollbackPorts {
  verifyBundle(file: string, teamId: string): Promise<MaintenanceBundle>;
  assertOffline(plan: InstalledMaintenancePlan, lastExecutorPid: number): Promise<void>;
  /** For Apply this also owns the normal app singleton and exact home PID reservation. */
  assertClaim?(plan: InstalledOfflineRollbackPlan): Promise<void>;
  readArchivedApplied?: typeof readFinalizedInstalledHandoff;
  checkpoint?(stage: string): Promise<void>;
}

const phases = [
  "captured",
  "quarantined-failed-app",
  "restored-signed-predecessor",
  "archived-failed-handoff",
  "restored-prior-offer",
  "archived-old-control",
  "archived-provision-fence",
  "rewound-held",
] as const;

function hash(bytes: string) {
  return createHash("sha256").update(bytes).digest("hex");
}

export function offlineRollbackDigest(plan: InstalledOfflineRollbackPlan) {
  return hash(JSON.stringify(plan));
}

export function offlineRollbackPaths(home: string, token: string) {
  tokenSchema.parse(token);
  const p = maintenancePaths(home, token);
  const catalog = path.join(p.root, "offline-rollbacks-v1");
  const control = path.join(catalog, token);
  const archived = path.join(control, "evidence");
  return {
    p,
    catalog,
    control,
    archived,
    failedApp: path.join(path.dirname(p.installed), `.Paseo-aborted-${token}.app`),
    failedHandoff: path.join(archived, "daemon-update-v1"),
    failedOffer: path.join(archived, "published-approval.json"),
    failedControl: path.join(archived, "maintenance-control"),
    failedProvision: path.join(archived, "provision.lock"),
    failedActivation: path.join(home, `.paseo-archived-activation-${token}.json`),
    recoveryCandidate: path.join(control, "Neko Agent.app"),
  };
}

async function optionalStat(file: string) {
  try {
    return await lstat(file);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
    return null;
  }
}

async function requireAbsent(...files: string[]) {
  for (const file of files)
    if (await optionalStat(file)) throw Error("Unexpected installed rollback path already exists");
}

async function directory(file: string, privateMode = true): Promise<Inode> {
  if (privateMode) await maintenancePrivateDirectory(file);
  const s = await lstat(file);
  if (
    !s.isDirectory() ||
    s.isSymbolicLink() ||
    s.uid !== process.getuid!() ||
    (s.mode & 0o022) !== 0
  )
    throw Error("Untrusted rollback bundle or directory inode");
  return { dev: s.dev, ino: s.ino };
}

function activationPaths(paths: Paths, plan: InstalledMaintenancePlan) {
  const home = plan.approval.capability.original.home;
  return {
    file: path.join(home, ".home-activation-lease-v1"),
    archived: path.join(home, path.basename(paths.failedActivation)),
    migration: path.join(home, ".home-migration-pending"),
  };
}

function officialPredecessor(plan: InstalledMaintenancePlan, interruptedDigest: string) {
  const finalized = plan.precommit?.finalized === true;
  const c = plan.approval.capability;
  const pinned = isFinalized32StrandedScope({ interruptedToken: c.token, interruptedDigest });
  const atomic = isAtomic0193(plan, interruptedDigest);
  const versionsMatch = (() => {
    if (atomic)
      return (
        finalized &&
        plan.precommit?.legacyFinalizedControl === true &&
        plan.precommit.previousApproval === null &&
        plan.appReplacement === "atomic-exchange-v1" &&
        plan.installed.revision === atomicInterrupted0193.predecessorRevision &&
        plan.candidate.revision === atomicInterrupted0193.failedRevision
      );
    if (finalized)
      return (
        pinned &&
        plan.installed.version === finalized32StrandedRecovery.predecessorVersion &&
        plan.candidate.version === finalized32StrandedRecovery.interruptedVersion &&
        plan.precommit?.previousApproval === null
      );
    return plan.installed.version === "0.16.12" && plan.candidate.version === "0.16.15";
  })();
  if (
    !plan.precommit ||
    (plan.appReplacement && !atomic) ||
    plan.stranded ||
    !versionsMatch ||
    plan.approval.capability.original.version !== plan.installed.version ||
    plan.approval.capability.oldRevision !== plan.installed.revision ||
    plan.approval.capability.nextVersion !== plan.candidate.version ||
    plan.approval.capability.nextRevision !== plan.candidate.revision ||
    plan.approval.capability.original.uid !== process.getuid!()
  )
    throw Error("Offline rollback does not match an authorized interrupted plan");
}

const ownerSchema = z
  .object({
    marker: z
      .object({
        schemaVersion: z.literal(1),
        purpose: z.literal("installed-maintenance"),
        candidateToken: tokenSchema,
        planDigest: hex,
        home: z.string(),
        serverId: z.string(),
        teamId: z.string(),
        sourceRevision: z.string(),
        candidateAsarSha256: hex,
        nonce: hex,
        publicKey: z.string().min(1).max(1024),
        owner: z
          .object({
            pid: z.number().int().positive(),
            startedAt: z.string(),
            executable: z.string(),
          })
          .strict(),
      })
      .strict(),
    executor: z
      .object({ pid: z.number().int().positive(), startedAt: z.string(), executable: z.string() })
      .strict(),
    provision: inode,
    handoff: inode,
    activation: inode,
  })
  .strict();
type OwnerSnapshot = z.infer<typeof ownerSchema>;
interface OwnershipEvidence {
  owner: FileSnapshot;
  activation: FileSnapshot;
  provision: Inode;
  handoff: Inode;
}
type TakeoverProof = z.infer<typeof takeoverProof>;

async function readInitialInterruptedOwner(
  history: string,
  owner: OwnerSnapshot,
  metadata: OwnershipEvidence,
) {
  const names = await readdir(history);
  if (names.length !== 1 || !/^[a-f0-9]{64}\.json$/.test(names[0]!))
    throw Error("Interrupted executor history must contain exactly its initial owner");
  const original = await maintenanceRecord(path.join(history, names[0]!));
  const initialSnapshot = JSON.parse(original.bytes) as OwnerSnapshot;
  const first = ownerSchema.parse(initialSnapshot);
  if (
    `${hash(original.bytes)}.json` !== names[0] ||
    !equal(first.marker, owner.marker) ||
    !equal(first.executor, owner.marker.owner) ||
    !equal(first.activation, owner.activation) ||
    !equal(first.provision, metadata.provision) ||
    !equal(first.handoff, metadata.handoff) ||
    first.executor.pid === owner.executor.pid ||
    first.executor.executable !== owner.executor.executable
  )
    throw Error("Interrupted executor takeover does not match the archived initial owner");
  return { names, original, first, initialSnapshot };
}

export async function readInterruptedOwnerTakeover(
  control: string,
  digest: string,
  metadata: OwnershipEvidence,
): Promise<TakeoverProof> {
  const owner = ownerSchema.parse(JSON.parse(metadata.owner.bytes));
  const lock = path.join(control, "owner.lock");
  const history = path.join(lock, "owners");
  const ownerLock = await directory(lock);
  const historyDirectory = await directory(history);
  if (
    !equal((await readdir(lock)).sort(), ["key.pem", "owner.json", "owners"]) ||
    !equal(await maintenanceRecord(path.join(lock, "owner.json")), metadata.owner)
  )
    throw Error("Interrupted owner lock contents changed");
  const { names, original, first, initialSnapshot } = await readInitialInterruptedOwner(
    history,
    owner,
    metadata,
  );
  const acquisition = await maintenanceRecord(path.join(control, "acquisition-intent.json"));
  const intent = z
    .object({
      schemaVersion: z.literal(1),
      digest: z.literal(digest),
      nonce: hex,
      executor: ownerSchema.shape.executor,
      stage: inode,
      locks: z.object({ owner: inode, provision: inode, handoff: inode }).strict(),
      ownerHash: hex,
      keyHash: hex,
    })
    .strict()
    .parse(JSON.parse(acquisition.bytes));
  const stagePath = path.join(control, `.acquire-${intent.nonce}`);
  const stage = await directory(stagePath);
  const { activation: _activation, ...initialOwner } = initialSnapshot;
  const key = await maintenanceRecord(path.join(lock, "key.pem"));
  const completed = await maintenanceRecord(path.join(control, "acquisition-complete.json"));
  const activationIntent = await maintenanceRecord(path.join(control, "activation-intent.json"));
  if (
    !equal(stage, intent.stage) ||
    (await readdir(stagePath)).length !== 0 ||
    !equal(intent.executor, first.executor) ||
    !equal(intent.locks, {
      owner: ownerLock,
      provision: metadata.provision,
      handoff: metadata.handoff,
    }) ||
    intent.ownerHash !== hash(JSON.stringify(initialOwner)) ||
    intent.keyHash !== hash(key.bytes) ||
    createPublicKey(createPrivateKey(key.bytes)).export({ type: "spki", format: "pem" }) !==
      first.marker.publicKey ||
    !equal(JSON.parse(completed.bytes), {
      schemaVersion: 1,
      digest,
      intentHash: hash(acquisition.bytes),
    }) ||
    !equal(JSON.parse(activationIntent.bytes), {
      schemaVersion: 1,
      digest,
      bytes: metadata.activation.bytes,
    }) ||
    !equal(await directory(lock), ownerLock) ||
    !equal(await directory(history), historyDirectory) ||
    !equal(await readdir(history), names)
  )
    throw Error("Interrupted executor acquisition or activation evidence changed");
  return { original, historyDirectory, ownerLock, stage, acquisition, completed, activationIntent };
}

function ownedInterruption(
  paths: Paths,
  plan: InstalledMaintenancePlan,
  digest: string,
  metadata: OwnershipEvidence,
) {
  const owner = ownerSchema.parse(JSON.parse(metadata.owner.bytes));
  const marker = owner.marker;
  const c = plan.approval.capability;
  if (
    !equal(JSON.parse(metadata.activation.bytes), marker) ||
    (plan.precommit?.finalized !== true && !equal(marker.owner, owner.executor)) ||
    owner.activation.ino !== metadata.activation.ino ||
    owner.activation.dev !== metadata.activation.dev ||
    !equal(owner.handoff, metadata.handoff) ||
    !equal(owner.provision, metadata.provision) ||
    owner.executor.executable !== path.join(paths.p.candidate, "Contents/MacOS/Neko Agent") ||
    marker.owner.executable !== owner.executor.executable ||
    marker.planDigest !== digest ||
    marker.candidateToken !== c.token ||
    marker.home !== c.original.home ||
    marker.serverId !== c.original.serverId ||
    marker.teamId !== plan.approval.teamId ||
    marker.sourceRevision !== plan.candidate.revision ||
    marker.candidateAsarSha256 !== plan.candidate.asarSha256
  )
    throw Error("Unowned or changed interrupted activation and fences");
  return [...new Set([owner.executor.pid, marker.owner.pid])];
}

async function verifyFinalized(
  userHome: string,
  plan: InstalledMaintenancePlan,
  ports: InstalledOfflineRollbackPorts,
) {
  const prior = await (ports.readArchivedApplied ?? readFinalizedInstalledHandoff)(userHome);
  const original = plan.approval.capability.original;
  const restartedOriginal =
    isAtomic0193(plan, maintenancePlanDigest(plan)) &&
    (["uid", "home", "serverId", "listen", "version"] as const).every(
      (key) => prior.receipt.instance[key] === original[key],
    );
  if (
    !prior.finalization ||
    prior.receipt.token !== plan.previous.token ||
    prior.receipt.revision !== plan.installed.revision ||
    (!equal(prior.receipt.instance, original) && !restartedOriginal) ||
    !equal(await directory(prior.directory), plan.precommit!.archived) ||
    hash(JSON.stringify(prior.finalization)) !== plan.precommit!.finalization ||
    Object.entries(plan.previous.files).some(
      ([name, bytes]) => prior.snapshots.get(name)?.bytes !== bytes,
    )
  )
    throw Error("Signed rollback predecessor finalization changed");
  return hash(JSON.stringify(prior.finalization));
}

async function verifyPublishedPrefix(paths: Paths, plan: InstalledMaintenancePlan, digest: string) {
  const parent = path.join(paths.p.control, "journal");
  await maintenancePrivateDirectory(parent);
  const atomic = isAtomic0193(plan, digest);
  const names = (await readdir(parent)).sort();
  if (names.length !== 7) throw Error("Rollback requires exactly the 00–06 published phases");
  for (const [i, name] of names.entries()) {
    const phase = atomic && i === 4 ? "exchange-prepared" : maintenancePhases[i];
    if (
      name !== `${String(i).padStart(2, "0")}-${phase}.json` ||
      !equal(JSON.parse((await maintenanceRecord(path.join(parent, name))).bytes), {
        schemaVersion: 1,
        digest,
        phase,
      })
    )
      throw Error("Interrupted maintenance journal changed");
  }
  const phase = await maintenanceRecord(path.join(paths.p.control, "phase.json"));
  const starting = z
    .object({
      schemaVersion: z.literal(1),
      phase: z.literal("starting"),
      planDigest: z.literal(digest),
      generation: z.string().uuid(),
    })
    .strict()
    .parse(JSON.parse(phase.bytes));
  const priorGenerations =
    plan.precommit?.finalized === true && !atomic
      ? [finalized32StrandedRecovery.priorGeneration]
      : [];
  if (
    plan.precommit?.finalized === true &&
    starting.generation !==
      (atomic ? atomicInterrupted0193.generation : finalized32StrandedRecovery.currentGeneration)
  )
    throw Error("Reviewed finalized interruption generation changed");
  const { generationIntent, priorGenerationIntents, generationDirectories } =
    await readUnacquiredRollbackGenerations(
      paths.p.control,
      starting.generation,
      priorGenerations,
      plan,
      digest,
    );
  await requireAbsent(
    ...["receipt.json", "ready.json", "acquired-instance.json", "release-intent.json"].map((name) =>
      path.join(paths.p.control, name),
    ),
  );
  return {
    phase,
    generationIntent,
    ...(priorGenerations.length && { priorGenerationIntents, generationDirectories }),
  };
}

export async function readUnacquiredRollbackGenerations(
  control: string,
  current: string,
  prior: readonly string[],
  plan: InstalledMaintenancePlan,
  digest: string,
) {
  const ids = [current, ...prior];
  const generations = path.join(control, "generations");
  await maintenancePrivateDirectory(generations);
  if (!equal((await readdir(generations)).sort(), [...ids].sort()))
    throw Error("Rollback cannot proceed after an unreviewed startup generation");
  const intents = new Map<string, FileSnapshot>();
  const directories = new Map<string, Inode>();
  for (const id of ids) {
    z.string().uuid().parse(id);
    const generation = path.join(generations, id);
    const before = await directory(generation);
    if (!equal(await readdir(generation), ["intent.json"]))
      throw Error("Rollback cannot proceed after an acquired startup generation");
    const intent = await maintenanceRecord(path.join(generation, "intent.json"));
    if (
      !equal(JSON.parse(intent.bytes), {
        schemaVersion: 1,
        digest,
        capability: plan.approval.capability,
        before: { acquired: null, receipt: null, ready: null },
        registration: plan.registration,
      })
    )
      throw Error("Interrupted startup intent changed or was already acquired");
    if (
      !equal(await directory(generation), before) ||
      !equal(await readdir(generation), ["intent.json"])
    )
      throw Error("Startup generation changed during rollback inventory");
    intents.set(id, intent);
    directories.set(id, before);
  }
  return {
    generationIntent: intents.get(current)!,
    priorGenerationIntents: Object.fromEntries(prior.map((id) => [id, intents.get(id)!])),
    generationDirectories: Object.fromEntries(directories),
  };
}

async function verifyArchivedRollbackGenerations(
  control: string,
  plan: InstalledOfflineRollbackPlan,
) {
  const current = z.string().uuid().parse(JSON.parse(plan.phase.bytes).generation);
  const finalized = plan.interrupted.precommit?.finalized === true;
  const atomic = isAtomic0193(plan.interrupted, plan.interruptedDigest);
  const prior = finalized && !atomic ? [finalized32StrandedRecovery.priorGeneration] : [];
  if (
    (finalized &&
      current !==
        (atomic
          ? atomicInterrupted0193.generation
          : finalized32StrandedRecovery.currentGeneration)) ||
    !equal(Object.keys(plan.priorGenerationIntents ?? {}), prior) ||
    Boolean(plan.generationDirectories) !== (finalized && !atomic)
  )
    throw Error("Reviewed startup generation snapshots changed");
  const observed = await readUnacquiredRollbackGenerations(
    control,
    current,
    prior,
    plan.interrupted,
    plan.interruptedDigest,
  );
  if (
    !equal(observed.generationIntent, plan.generationIntent) ||
    !equal(observed.priorGenerationIntents, plan.priorGenerationIntents ?? {}) ||
    (finalized && !atomic && !equal(observed.generationDirectories, plan.generationDirectories))
  )
    throw Error("Archived rollback generation evidence changed");
}

async function verifyPublishedHandoff(
  paths: Paths,
  plan: InstalledMaintenancePlan,
  directoryPath = paths.p.transaction,
) {
  const c = plan.approval.capability;
  const values = {
    "approval.json": {
      schemaVersion: 1,
      candidateDigest: plan.approval.candidateDigest,
      capability: c,
    },
    "hold.json": c,
    "native-commit.json": { schemaVersion: 1, token: c.token, revision: c.nextRevision },
    "stopped.json": { schemaVersion: 1, token: c.token, original: c.original },
  };
  const names = (await readdir(directoryPath)).sort();
  if (!equal(names, [...Object.keys(values), "handoff.lock"].sort()))
    throw Error("Interrupted handoff has a receipt or unknown records");
  for (const [name, value] of Object.entries(values)) {
    const file = await maintenanceRecord(path.join(directoryPath, name));
    if (!equal(JSON.parse(file.bytes), value)) throw Error("Interrupted installed handoff changed");
  }
}

async function verifyBundle(
  ports: InstalledOfflineRollbackPorts,
  bundlePath: string,
  expected: MaintenanceBundle,
  teamId: string,
) {
  if (!equal(await ports.verifyBundle(bundlePath, teamId), expected))
    throw Error("Exact signed rollback bundle changed");
}

export async function inspectInstalledOfflineRollback(
  userHome: string,
  token: string,
  interruptedDigest: string,
  ownBundle: string,
  ports: InstalledOfflineRollbackPorts,
): Promise<InstalledOfflineRollbackPlan> {
  hex.parse(interruptedDigest);
  const paths = offlineRollbackPaths(userHome, token);
  const p = paths.p;
  await maintenancePrivateDirectory(p.root);
  const oldControl = await directory(p.control);
  const plan = await maintenanceRecord(path.join(p.control, "plan.json"));
  if (
    plan.bytes !== (await maintenanceRecord(path.join(p.control, "approved-plan.json"))).bytes ||
    hash(plan.bytes) !== interruptedDigest
  )
    throw Error("Interrupted reviewed plan changed");
  const interrupted = installedMaintenancePlanSchema.parse(JSON.parse(plan.bytes));
  officialPredecessor(interrupted, interruptedDigest);
  const atomic = isAtomic0193(interrupted, interruptedDigest);
  if (atomic) await reviewAtomicInterrupted0193(userHome, token, interruptedDigest);
  const c = interrupted.approval.capability;
  if (c.token !== token || maintenancePlanDigest(interrupted) !== interruptedDigest)
    throw Error("Interrupted plan identity changed");
  await assertAbandonedAudit(interrupted, p, interruptedDigest);
  const activation = activationPaths(paths, interrupted);
  await requireAbsent(p.staged, paths.failedApp, activation.archived, activation.migration);
  await verifyPublishedHandoff(paths, interrupted);
  const before = {
    activation: await maintenanceRecord(activation.file),
    owner: await maintenanceRecord(path.join(p.control, "owner.lock", "owner.json")),
    provision: await directory(path.join(p.root, "provision.lock")),
    handoff: await directory(path.join(p.transaction, "handoff.lock")),
  };
  const executors = ownedInterruption(paths, interrupted, interruptedDigest, before);
  const takeover =
    interrupted.precommit?.finalized === true && !atomic
      ? await readInterruptedOwnerTakeover(p.control, interruptedDigest, before)
      : undefined;
  for (const pid of executors) await ports.assertOffline(interrupted, pid);
  const publishedOffer = await maintenanceRecord(path.join(p.root, "approved-update.json"));
  if (
    publishedOffer.bytes !== JSON.stringify(interrupted.approval) ||
    !equal(await maintenanceRecord(path.join(p.root, "daemon.json")), interrupted.registration)
  )
    throw Error("Published candidate or unchanged old registration evidence is missing");
  const evidence = await verifyPublishedPrefix(paths, interrupted, interruptedDigest);
  const finalizedDigest = await verifyFinalized(userHome, interrupted, ports);
  const [installed, backup, transaction, recoveryBundle] = await Promise.all([
    directory(p.installed, false),
    directory(p.backup, false),
    directory(p.transaction),
    ports.verifyBundle(ownBundle, interrupted.approval.teamId),
    verifyBundle(ports, p.installed, interrupted.candidate, interrupted.approval.teamId),
    verifyBundle(ports, p.backup, interrupted.installed, interrupted.approval.teamId),
    verifyBundle(ports, p.candidate, interrupted.candidate, interrupted.approval.teamId),
  ]);
  if (
    !equal(transaction, interrupted.precommit!.active) ||
    installed.dev !== backup.dev ||
    transaction.dev !== oldControl.dev ||
    recoveryBundle.revision === interrupted.installed.revision ||
    recoveryBundle.revision === interrupted.candidate.revision
  )
    throw Error(
      "Rollback requires a distinct signed operator and exact same-volume inode evidence",
    );
  for (const pid of executors) await ports.assertOffline(interrupted, pid);
  return installedOfflineRollbackPlanSchema.parse({
    schemaVersion: 1,
    purpose: "offline-rollback-precommit-06",
    token,
    interruptedDigest,
    interrupted,
    recoveryBundle,
    installed,
    backup,
    transaction,
    oldControl,
    ...before,
    ...(takeover && { takeover }),
    publishedOffer,
    ...evidence,
    finalizedDigest,
  });
}

/** Verify the immutable archived transcript. Active rewind still requires its
 * original physical failed app; this helper is not a recovery admission. */
export async function assertArchivedOfflineRollbackTranscript(
  userHome: string,
  plan: InstalledOfflineRollbackPlan,
  reviewed: string,
) {
  const paths = offlineRollbackPaths(userHome, plan.token);
  const original = plan.interrupted;
  const milestone = "rewound-held";
  const journal = path.join(paths.control, "journal", `07-${milestone}.json`);
  if (
    !equal(JSON.parse((await maintenanceRecord(journal)).bytes), {
      schemaVersion: 1,
      reviewed,
      phase: milestone,
    }) ||
    !equal(await directory(paths.failedControl), plan.oldControl) ||
    !equal(await directory(paths.failedHandoff), plan.transaction) ||
    !equal(await maintenanceRecord(paths.failedOffer), plan.publishedOffer) ||
    !equal(await directory(paths.failedProvision), plan.provision)
  )
    throw Error("Stranded rewind evidence is incomplete or changed");
  // This verifies historical immutable evidence, not today's live app/lease.
  await verifyPublishedHandoff(paths, original, paths.failedHandoff);
  if (
    !equal(
      await maintenanceRecord(path.join(paths.failedControl, "owner.lock", "owner.json")),
      plan.owner,
    ) ||
    !equal(await maintenanceRecord(path.join(paths.failedControl, "phase.json")), plan.phase)
  )
    throw Error("Stranded rewind owner transcript changed");
  await verifyArchivedRollbackGenerations(paths.failedControl, plan);
  await verifyArchivedTakeover(paths.failedControl, plan);
}

export async function assertRewoundOfflineRollback(
  userHome: string,
  plan: InstalledOfflineRollbackPlan,
  reviewed: string,
  ports: InstalledOfflineRollbackPorts,
  verifyPhysicalBundle = true,
) {
  await assertArchivedOfflineRollbackTranscript(userHome, plan, reviewed);
  const paths = offlineRollbackPaths(userHome, plan.token);
  const original = plan.interrupted;
  if (!equal(await directory(paths.failedApp, false), plan.installed))
    throw Error("Stranded rewind quarantined bundle changed");
  if (verifyPhysicalBundle)
    await verifyBundle(ports, paths.failedApp, original.candidate, original.approval.teamId);
}

async function verifyArchivedTakeover(control: string, plan: InstalledOfflineRollbackPlan) {
  if (
    Boolean(plan.takeover) !==
    (plan.interrupted.precommit?.finalized === true &&
      !isAtomic0193(plan.interrupted, plan.interruptedDigest))
  )
    throw Error("Interrupted executor takeover review changed");
  if (
    plan.takeover &&
    !equal(await readInterruptedOwnerTakeover(control, plan.interruptedDigest, plan), plan.takeover)
  )
    throw Error("Reviewed interrupted executor history changed");
}

async function moveExact(from: string, to: string, expected: Inode) {
  const source = await optionalStat(from);
  const target = await optionalStat(to);
  if (Boolean(source) === Boolean(target)) throw Error("Ambiguous rollback rename");
  const actual = source ?? target!;
  if (actual.dev !== expected.dev || actual.ino !== expected.ino || actual.isSymbolicLink())
    throw Error("Foreign rollback object occupies a reviewed path");
  if (!source) return;
  await rename(from, to);
  await maintenanceSync(path.dirname(from));
  if (path.dirname(from) !== path.dirname(to)) await maintenanceSync(path.dirname(to));
}
async function createPrivateDirectory(directoryPath: string) {
  try {
    await mkdir(directoryPath, { mode: 0o700 });
    await maintenanceSync(path.dirname(directoryPath));
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
  }
  await maintenancePrivateDirectory(directoryPath);
}

/** Exact approved offline operation only. Does not stop or start anything, rewrite a
 * daemon registration, synthesize a receipt, or destroy the original evidence.
 */
export async function runInstalledOfflineRollback(
  userHome: string,
  input: InstalledOfflineRollbackPlan,
  reviewed: string,
  ownBundle: string,
  ports: InstalledOfflineRollbackPorts,
) {
  const plan = installedOfflineRollbackPlanSchema.parse(input);
  const original = plan.interrupted;
  officialPredecessor(original, plan.interruptedDigest);
  if (
    offlineRollbackDigest(plan) !== reviewed ||
    maintenancePlanDigest(original) !== plan.interruptedDigest
  )
    throw Error("Offline rollback review digest changed");
  const paths = offlineRollbackPaths(userHome, plan.token),
    p = paths.p;
  const activation = activationPaths(paths, original);
  const teamId = original.approval.teamId;
  const executorPids = ownedInterruption(paths, original, plan.interruptedDigest, plan);
  await maintenancePrivateDirectory(paths.control);
  if (!ports.assertClaim) throw Error("Missing native offline rollback ownership");
  function assertClaim() {
    return ports.assertClaim!(plan);
  }
  await assertClaim();
  await verifyBundle(ports, ownBundle, plan.recoveryBundle, teamId);
  await createPrivateDirectory(paths.archived);
  const journal = path.join(paths.control, "journal");
  await createPrivateDirectory(journal);
  const records = (await readdir(journal)).sort();
  for (const [i, name] of records.entries()) {
    const phase = phases[i];
    if (
      !phase ||
      name !== `${String(i).padStart(2, "0")}-${phase}.json` ||
      !equal(JSON.parse((await maintenanceRecord(path.join(journal, name))).bytes), {
        schemaVersion: 1,
        reviewed,
        phase,
      })
    )
      throw Error("Foreign offline rollback journal");
  }
  const ensureActivation = async () => {
    const current = await maintenanceRecord(activation.file);
    if (!equal(current, plan.activation)) throw Error("Reviewed activation inode changed");
    await requireAbsent(activation.archived);
  };
  const assertBefore = async () => {
    await assertClaim();
    for (const pid of executorPids) await ports.assertOffline(original, pid);
    await requireAbsent(activation.migration, p.staged);
    await ensureActivation();
    const liveControl = await optionalStat(p.control);
    const archivedControl = await optionalStat(paths.failedControl);
    if (Boolean(liveControl) === Boolean(archivedControl))
      throw Error("Ambiguous control for the interrupted startup generations");
    const exactControl = liveControl ? p.control : paths.failedControl;
    await verifyArchivedRollbackGenerations(exactControl, plan);
    await verifyArchivedTakeover(exactControl, plan);
    await assertAbandonedAudit(original, p, plan.interruptedDigest);
    if (!equal(await maintenanceRecord(path.join(p.root, "daemon.json")), original.registration))
      throw Error("Rollback cannot change the old registration");
    if ((await verifyFinalized(userHome, original, ports)) !== plan.finalizedDigest)
      throw Error("Historical completed release changed");
  };
  // On a fresh invocation independently re-derive the exact reviewed snapshot.
  // A resume may find only the next phase's already moved inode, not a new plan.
  if (
    !records.length &&
    !equal(
      await inspectInstalledOfflineRollback(
        userHome,
        plan.token,
        plan.interruptedDigest,
        ownBundle,
        ports,
      ),
      plan,
    )
  )
    throw Error("Offline rollback evidence changed after review");
  const moves = {
    captured: async () => {},
    "quarantined-failed-app": async () => {
      const current = await optionalStat(p.installed);
      await verifyBundle(
        ports,
        current ? p.installed : paths.failedApp,
        original.candidate,
        teamId,
      );
      await moveExact(p.installed, paths.failedApp, plan.installed);
    },
    "restored-signed-predecessor": async () => {
      const backup = await optionalStat(p.backup);
      await verifyBundle(ports, backup ? p.backup : p.installed, original.installed, teamId);
      await moveExact(p.backup, p.installed, plan.backup);
      await verifyBundle(ports, p.installed, original.installed, teamId);
    },
    "archived-failed-handoff": async () => {
      const directoryPath = (await optionalStat(p.transaction))
        ? p.transaction
        : paths.failedHandoff;
      await verifyPublishedHandoff(paths, original, directoryPath);
      await moveExact(p.transaction, paths.failedHandoff, plan.transaction);
      if (!equal(await directory(path.join(paths.failedHandoff, "handoff.lock")), plan.handoff))
        throw Error("Archived interrupted handoff lock changed");
    },
    "restored-prior-offer": async () => {
      const current = path.join(p.root, "approved-update.json");
      const failed = await optionalStat(paths.failedOffer);
      if (!failed) {
        if (!equal(await maintenanceRecord(current), plan.publishedOffer))
          throw Error("Failed offer changed");
        await moveExact(current, paths.failedOffer, plan.publishedOffer);
      } else if (!equal(await maintenanceRecord(paths.failedOffer), plan.publishedOffer)) {
        throw Error("Archived failed offer changed");
      }
      await maintenancePublish(current, original.previousOffer.bytes);
      await createPrivateDirectory(p.transaction);
      if (original.precommit!.previousApproval)
        await maintenancePublish(
          path.join(p.transaction, "approval.json"),
          original.precommit!.previousApproval.bytes,
        );
      const expected = original.precommit!.previousApproval ? ["approval.json"] : [];
      if (!equal((await readdir(p.transaction)).sort(), expected))
        throw Error("Foreign active record during prior offer restore");
    },
    "archived-old-control": async () => {
      await moveExact(p.control, paths.failedControl, plan.oldControl);
      const owner = await maintenanceRecord(
        path.join(paths.failedControl, "owner.lock", "owner.json"),
      );
      if (!equal(owner, plan.owner)) throw Error("Archived interrupted owner changed");
    },
    "archived-provision-fence": () =>
      moveExact(path.join(p.root, "provision.lock"), paths.failedProvision, plan.provision),
    "rewound-held": async () => {
      await verifyBundle(ports, p.installed, original.installed, teamId);
      await verifyBundle(ports, paths.failedApp, original.candidate, teamId);
      await ensureActivation();
      await requireAbsent(path.join(p.root, "provision.lock"));
      await verifyPublishedHandoff(paths, original, paths.failedHandoff);
      if (
        !equal(await directory(paths.failedControl), plan.oldControl) ||
        !equal(await directory(paths.failedProvision), plan.provision)
      )
        throw Error("Archived ownership changed during offline rewind");
    },
  };
  // Old activation is deliberately never removed here. A separately verified
  // continuation must adopt new authority atomically, including across a crash.
  for (let index = records.length; index < phases.length; index++) {
    const phase = phases[index]!;
    await assertBefore();
    await moves[phase]();
    await ports.checkpoint?.(phase);
    await maintenancePublish(
      path.join(journal, `${String(index).padStart(2, "0")}-${phase}.json`),
      JSON.stringify({ schemaVersion: 1, reviewed, phase }),
    );
    records.push(phase);
  }
  return {
    state: "rewound-offline-activation-still-held" as const,
    revision: original.installed.revision,
  };
}
