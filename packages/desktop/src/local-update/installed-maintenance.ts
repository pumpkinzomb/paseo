import {
  assertInstalledMaintenanceDestination,
  readInstalledMaintenancePredecessor,
} from "@getpaseo/server/daemon-control";
import { createInstalledAppExchange } from "./installed-app-exchange.js";
import { constants } from "node:fs";
import { lstat, mkdir, mkdtemp, open, readdir, realpath, rename, rmdir } from "node:fs/promises";
import path from "node:path";
import { createHash } from "node:crypto";
import { isDeepStrictEqual as equal } from "node:util";
import {
  inspectQuietInstalledMailbox as inspectPrecommitMailbox,
  inspectRetiredEmptyInstalledMailbox,
} from "./precommit-mailbox.js";
import { z } from "zod";

import {
  finalized32StrandedRecovery,
  isFinalized32StrandedScope,
} from "./stranded-recovery-scope.js";
const sha256Digest = z.string().regex(/^[a-f0-9]{64}$/);
const revision = z.string().regex(/^[a-f0-9]{40}$/);
const identity = z
  .object({
    uid: z.number().int().nonnegative(),
    home: z.string(),
    serverId: z.string().min(1),
    pid: z.number().int().positive(),
    startedAt: z.string().min(1),
    listen: z.string(),
    version: z.string().min(1),
  })
  .strict();
const capability = z
  .object({
    schemaVersion: z.literal(1),
    token: z.string().regex(/^[a-f0-9]{32}$/),
    oldRevision: revision,
    nextRevision: revision,
    nextVersion: z.string().min(1),
    original: identity,
  })
  .strict();
export const approvedMaintenanceCandidateSchema = z
  .object({
    schemaVersion: z.literal(1),
    approved: z.literal(true),
    teamId: z.string().regex(/^[A-Z0-9]{10}$/),
    bundleId: z.literal("sh.paseo.local"),
    candidateDigest: sha256Digest,
    zipSha512: z.string().regex(/^[a-f0-9]{128}$/),
    capability,
  })
  .strict();
export const maintenanceReceiptSchema = z
  .object({
    schemaVersion: z.literal(1),
    token: z.string().regex(/^[a-f0-9]{32}$/),
    revision,
    instance: identity,
  })
  .strict();
export const maintenanceBundleSchema = z
  .object({ revision, version: z.string().min(1), digest: sha256Digest, asarSha256: sha256Digest })
  .strict();
const priorNames = [
  "approval.json",
  "hold.json",
  "stopped.json",
  "native-commit.json",
  "receipt.json",
  "registration-preimage.json",
] as const;
const inodeSchema = z.object({ dev: z.number(), ino: z.number() }).strict();
const snapshotSchema = inodeSchema.extend({ bytes: z.string().max(8192) }).strict();
const abandonedPrecommitSchema = z
  .object({
    finalized: z.literal(true).optional(),
    legacyFinalizedControl: z.literal(true).optional(),
    active: inodeSchema,
    archived: inodeSchema,
    finalization: sha256Digest,
    previousApproval: snapshotSchema.nullable(),
    control: snapshotSchema,
  })
  .strict();
export const strandedMaintenanceScopeSchema = z
  .object({
    interruptedToken: z.string().regex(/^[a-f0-9]{32}$/),
    interruptedDigest: sha256Digest,
    reviewedRecovery: sha256Digest,
  })
  .strict();
export type StrandedMaintenanceScope = z.infer<typeof strandedMaintenanceScopeSchema>;

export const installedMaintenancePlanSchema = z
  .object({
    schemaVersion: z.literal(1),
    purpose: z.literal("installed-maintenance"),
    appReplacement: z.literal("atomic-exchange-v1").optional(),
    previous: z
      .object({
        token: z.string().regex(/^[a-f0-9]{32}$/),
        files: z.record(z.string(), z.string()),
      })
      .strict(),
    registration: z.object({ bytes: z.string(), dev: z.number(), ino: z.number() }).strict(),
    previousOffer: z.object({ bytes: z.string(), dev: z.number(), ino: z.number() }).strict(),
    precommit: abandonedPrecommitSchema.optional(),
    stranded: strandedMaintenanceScopeSchema.optional(),
    originalWorkerPid: z.number().int().positive(),
    originalOffline: z.literal(true).optional(),
    installed: maintenanceBundleSchema,
    candidate: maintenanceBundleSchema,
    approval: approvedMaintenanceCandidateSchema,
  })
  .strict();
const approval = approvedMaintenanceCandidateSchema;
export type InstalledMaintenancePlan = z.infer<typeof installedMaintenancePlanSchema>;
export type MaintenanceBundle = z.infer<typeof maintenanceBundleSchema>;
export const maintenancePhases = [
  "prepared",
  "fenced",
  "stopped",
  "archived",
  "backed-up",
  "installed",
  "published",
  "started",
  "registered",
  "ready",
  "complete",
  "released",
] as const;
export type MaintenancePhase = (typeof maintenancePhases)[number];
function maintenanceJournalPhase(phase: MaintenancePhase, plan: InstalledMaintenancePlan) {
  return plan.appReplacement && phase === "backed-up" ? "exchange-prepared" : phase;
}
export interface InstalledMaintenancePorts {
  checkpoint?(name: string): Promise<void>;
  readArchivedApplied?: typeof readInstalledMaintenancePredecessor;
  /** Claim exact external executor ownership and GUI singleton. Recovery must prove
   * the previous owner exited, then exclusively claim the same immutable plan. */
  claim(plan: InstalledMaintenancePlan, mode: "apply" | "recover"): Promise<void>;
  /** Idempotently establish and validate the durable activation sentinel. */
  fence(plan: InstalledMaintenancePlan): Promise<void>;
  /** Authoritative no-running-work gate, supported graceful stop, actual original
   * supervisor/worker absence and official helper-owned PID reservation. */
  stop(plan: InstalledMaintenancePlan): Promise<void>;
  /** Revalidate GUI/lifecycle/provision/handoff ownership and absence before IO. */
  assertOffline(plan: InstalledMaintenancePlan): Promise<void>;
  verifyBundle(bundle: string, teamId: string): Promise<MaintenanceBundle>;
  swapInstalledApps?(intentHash: string): Promise<void>;
  /** Official signed spawn with authenticated maintenance continuation only.
   * Must persist exact acquired identity before readiness and reject adoption. */
  start(plan: InstalledMaintenancePlan): Promise<void>;
  register(plan: InstalledMaintenancePlan): Promise<void>;
  ready(plan: InstalledMaintenancePlan): Promise<void>;
  finish(plan: InstalledMaintenancePlan): Promise<void>;
  /** Validate durable physical effects, including a phase whose journal append
   * was interrupted. Never infer effects solely from a journal phase. */
  assertPhase(phase: MaintenancePhase, plan: InstalledMaintenancePlan): Promise<void>;
}
export async function maintenancePrivateDirectory(directory: string) {
  const info = await lstat(directory);
  if (
    !info.isDirectory() ||
    info.isSymbolicLink() ||
    info.uid !== process.getuid!() ||
    (info.mode & 0o777) !== 0o700 ||
    (await realpath(directory)) !== directory
  )
    throw Error("Untrusted maintenance directory");
}
export async function maintenanceRecord(file: string) {
  const handle = await open(file, constants.O_RDONLY | constants.O_NOFOLLOW);
  try {
    const info = await handle.stat();
    if (
      !info.isFile() ||
      info.nlink !== 1 ||
      info.uid !== process.getuid!() ||
      (info.mode & 0o777) !== 0o600 ||
      info.size > 131072
    )
      throw Error("Untrusted maintenance record");
    return { bytes: await handle.readFile("utf8"), dev: info.dev, ino: info.ino };
  } finally {
    await handle.close();
  }
}
export async function maintenanceSync(directory: string) {
  const handle = await open(directory, constants.O_RDONLY);
  try {
    await handle.sync();
  } finally {
    await handle.close();
  }
}
export async function maintenancePublish(file: string, bytes: string) {
  try {
    const prior = await maintenanceRecord(file);
    if (prior.bytes !== bytes) throw Error("Conflicting immutable maintenance record");
    return;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
  }
  const handle = await open(
    file,
    constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | constants.O_NOFOLLOW,
    0o600,
  );
  try {
    await handle.writeFile(bytes);
    await handle.sync();
  } finally {
    await handle.close();
  }
  await maintenanceSync(path.dirname(file));
}
async function exists(file: string) {
  try {
    return await lstat(file);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return null;
    throw error;
  }
}
export function maintenancePlanDigest(plan: InstalledMaintenancePlan) {
  return createHash("sha256").update(JSON.stringify(plan)).digest("hex");
}
function assertCompletedMaintenanceBinding(
  plan: InstalledMaintenancePlan,
  c: z.infer<typeof capability>,
  hold: z.infer<typeof capability>,
  receipt: { token: string; revision: string; instance: z.infer<typeof identity> },
) {
  // The archived installation receipt is immutable. A later app-open can
  // start a new server process; finalized live maintenance still requires an
  // exact registered original and live worker challenge, not the old PID.
  const registeredRestart =
    plan.precommit?.finalized === true &&
    !plan.originalOffline &&
    (!plan.stranded || isAtomicInterrupted0193Scope(plan.stranded)) &&
    (["uid", "home", "serverId", "listen", "version"] as const).every(
      (key) => receipt.instance[key] === c.original[key],
    );
  const invalidOriginal =
    plan.originalWorkerPid === c.original.pid ||
    c.original.uid !== process.getuid!() ||
    !path.isAbsolute(c.original.home) ||
    path.resolve(c.original.home) !== c.original.home;
  const verifyCompletedBinding = () => {
    if (
      invalidOriginal ||
      c.oldRevision === c.nextRevision ||
      c.token === hold.token ||
      hold.oldRevision === hold.nextRevision ||
      c.oldRevision !== plan.installed.revision ||
      c.nextRevision !== plan.candidate.revision ||
      c.nextVersion !== plan.candidate.version ||
      c.original.version !== plan.installed.version ||
      plan.previous.token !== hold.token ||
      receipt.token !== hold.token ||
      receipt.revision !== hold.nextRevision ||
      hold.nextRevision !== c.oldRevision ||
      hold.nextVersion !== c.original.version ||
      (!equal(receipt.instance, c.original) && !registeredRestart) ||
      !equal(JSON.parse(plan.previous.files["stopped.json"]), {
        schemaVersion: 1,
        token: hold.token,
        original: hold.original,
      }) ||
      !equal(JSON.parse(plan.previous.files["native-commit.json"]), {
        schemaVersion: 1,
        token: hold.token,
        revision: hold.nextRevision,
      })
    )
      throw Error("Maintenance plan is not bound to a completed exact handoff");
  };
  verifyCompletedBinding();
}
function assertMaintenanceEndpoint(listen: string) {
  const endpoint = new URL(`http://${listen}`);
  if (
    !["127.0.0.1", "[::1]"].includes(endpoint.hostname) ||
    !endpoint.port ||
    endpoint.host !== listen ||
    endpoint.pathname !== "/" ||
    endpoint.username ||
    endpoint.password ||
    endpoint.search ||
    endpoint.hash
  )
    throw Error("Maintenance endpoint invalid");
}
import { isAtomicInterrupted0193Scope } from "./atomic-interrupted-recovery-scope.js";

const legacyMissingControl = {
  revision: "212754dfedb49d7b933aa7c63618a04fad96360d",
  version: "0.19.1",
  asarSha256: "6de6511857d283abaed563321a5b1e20cd59451455ef959b69700a262836bebb",
} as const;

function assertLegacyFinalizedControl(plan: InstalledMaintenancePlan) {
  if (!plan.precommit?.legacyFinalizedControl) return;
  if (
    !plan.precommit.finalized ||
    plan.originalOffline ||
    (plan.stranded && !isAtomicInterrupted0193Scope(plan.stranded)) ||
    plan.approval.capability.oldRevision !== legacyMissingControl.revision ||
    plan.installed.revision !== legacyMissingControl.revision ||
    plan.installed.version !== legacyMissingControl.version ||
    plan.installed.asarSha256 !== legacyMissingControl.asarSha256 ||
    plan.candidate.version !== "0.19.3" ||
    plan.precommit.previousApproval !== null
  )
    throw Error("Legacy finalized control repair is not bound to the reviewed signed predecessor");
}

function assertStrandedPlanBinding(plan: InstalledMaintenancePlan) {
  if (!plan.stranded) return;
  const finalizedMatch = isAtomicInterrupted0193Scope(plan.stranded)
    ? plan.precommit?.legacyFinalizedControl === true &&
      plan.installed.revision === legacyMissingControl.revision &&
      plan.installed.version === "0.19.1" &&
      plan.candidate.version === "0.19.3"
    : isFinalized32StrandedScope(plan.stranded) &&
      plan.installed.version === finalized32StrandedRecovery.predecessorVersion &&
      plan.candidate.version === finalized32StrandedRecovery.correctedVersion;
  const versionsMatch = plan.precommit?.finalized
    ? finalizedMatch
    : plan.installed.version === "0.16.12" && plan.candidate.version === "0.16.15";
  if (
    !plan.precommit ||
    !versionsMatch ||
    plan.stranded.interruptedToken === plan.previous.token ||
    plan.stranded.interruptedToken === plan.approval.capability.token
  )
    throw Error("Stranded maintenance requires a distinct reviewed corrected plan");
}

function assertPreviousOfferBinding(
  plan: InstalledMaintenancePlan,
  c: z.infer<typeof capability>,
  hold: z.infer<typeof capability>,
) {
  const previousOffer = approval.parse(JSON.parse(plan.previousOffer.bytes));
  if (previousOffer.teamId !== plan.approval.teamId)
    throw Error("Previous signed offer team changed");
  if (plan.precommit?.finalized) {
    if (!equal(previousOffer.capability, hold) || plan.precommit.previousApproval)
      throw Error("Finalized predecessor offer or empty transaction changed");
  } else if (plan.precommit) {
    const pending = previousOffer.capability;
    if (
      pending.token === c.token ||
      pending.token === hold.token ||
      pending.oldRevision !== c.oldRevision ||
      pending.nextRevision === c.nextRevision ||
      pending.nextRevision === pending.oldRevision ||
      !equal(pending.original, c.original)
    )
      throw Error("Abandoned offer is not an exact staged successor of the archived release");
    if (
      plan.precommit.previousApproval &&
      !equal(JSON.parse(plan.precommit.previousApproval.bytes), pendingApproval(previousOffer))
    )
      throw Error("Staged approval differs from the abandoned offer");
  } else if (!equal(previousOffer.capability, hold)) {
    throw Error("Previous signed offer changed");
  }
}

function validatePlan(input: InstalledMaintenancePlan) {
  const plan = installedMaintenancePlanSchema.parse(input),
    c = plan.approval.capability;
  if (plan.originalOffline && (!plan.precommit?.finalized || plan.stranded))
    throw Error("Offline upgrade requires a finalized predecessor");
  assertStrandedPlanBinding(plan);
  assertLegacyFinalizedControl(plan);
  if (!equal(Object.keys(plan.previous.files).sort(), [...priorNames].sort()))
    throw Error("Unknown previous handoff records");
  const hold = capability.parse(JSON.parse(plan.previous.files["hold.json"]));
  const receipt = z
    .object({ schemaVersion: z.literal(1), token: z.string(), revision, instance: identity })
    .strict()
    .parse(JSON.parse(plan.previous.files["receipt.json"]));
  assertCompletedMaintenanceBinding(plan, c, hold, receipt);
  assertPreviousOfferBinding(plan, c, hold);
  const previousApproval = z
    .object({ schemaVersion: z.literal(1), candidateDigest: sha256Digest, capability })
    .strict()
    .parse(JSON.parse(plan.previous.files["approval.json"]));
  const registration = ({ uid: _uid, ...fields }: z.infer<typeof identity>) => ({
    schemaVersion: 1,
    approved: true,
    ...fields,
  });
  if (
    !equal(previousApproval.capability, hold) ||
    !equal(JSON.parse(plan.registration.bytes), registration(c.original)) ||
    !equal(
      JSON.parse(plan.previous.files["registration-preimage.json"]),
      registration(hold.original),
    ) ||
    ["uid", "home", "serverId", "listen"].some(
      (key) =>
        hold.original[key as keyof typeof hold.original] !==
        c.original[key as keyof typeof c.original],
    ) ||
    (hold.original.pid === c.original.pid && hold.original.startedAt === c.original.startedAt)
  )
    throw Error("Maintenance completed registration/preimage mismatch");
  assertMaintenanceEndpoint(c.original.listen);
  return plan;
}
export function maintenancePaths(userHome: string, token: string) {
  if (!/^[a-f0-9]{32}$/.test(token)) throw Error("Invalid maintenance token");
  const root = path.join(userHome, ".paseo-installed");
  const parent = path.join(userHome, "Documents", "Paseo");
  return {
    root,
    control: path.join(root, "maintenance-transactions-v1", token),
    transaction: path.join(root, "daemon-update-v1"),
    installed: path.join(parent, "Neko Agent.app"),
    staged: path.join(parent, `.Paseo-next-${token}.app`),
    backup: path.join(parent, `.Paseo-previous-${token}.app`),
    candidate: path.join(root, "candidates", token, "Neko Agent.app"),
  };
}

function inspectQuietInstalledMailbox(
  root: string,
  original: z.infer<typeof identity>,
  workerPid: number,
) {
  return inspectPrecommitMailbox(root, original, workerPid, {
    directory: maintenancePrivateDirectory,
    record: maintenanceRecord,
  });
}

function pendingApproval(value: z.infer<typeof approval>) {
  return { schemaVersion: 1, candidateDigest: value.candidateDigest, capability: value.capability };
}

type ArchivedPredecessor = Awaited<ReturnType<typeof readInstalledMaintenancePredecessor>>;
type MaintenancePaths = ReturnType<typeof maintenancePaths>;
type PrecommitEvidence = z.infer<typeof abandonedPrecommitSchema>;

async function directoryInode(directory: string) {
  await maintenancePrivateDirectory(directory);
  const { dev, ino } = await lstat(directory);
  return { dev, ino };
}
function finalizationDigest(prior: ArchivedPredecessor) {
  if (!prior.finalization) throw Error("Archived predecessor has no committed finalization");
  return createHash("sha256").update(JSON.stringify(prior.finalization)).digest("hex");
}
function abandonedOfferPath(
  p: MaintenancePaths,
  offer: z.infer<typeof approval>,
  successorToken?: string,
) {
  const basename = successorToken
    ? `${offer.capability.token}-${successorToken}`
    : offer.capability.token;
  return path.join(p.root, "abandoned-daemon-updates-v1", `${basename}.json`);
}
function successorAuditPath(
  p: MaintenancePaths,
  offer: z.infer<typeof approval>,
  successorToken: string,
  finalized = false,
  stranded = false,
) {
  return finalized
    ? path.join(
        p.root,
        "finalized-maintenance-successors-v1",
        `${offer.capability.token}-${successorToken}.json`,
      )
    : abandonedOfferPath(p, offer, stranded ? successorToken : undefined);
}

async function assertFirstStrandedAudit(
  p: MaintenancePaths,
  offerSnapshot: Awaited<ReturnType<typeof maintenanceRecord>>,
  staged: Awaited<ReturnType<typeof readOptionalRecord>>,
  previousAppliedToken: string,
  scope?: StrandedMaintenanceScope,
  finalized = false,
) {
  if (!scope) return;
  const offer = approval.parse(JSON.parse(offerSnapshot.bytes));
  const file = successorAuditPath(p, offer, scope.interruptedToken, finalized);
  await maintenancePrivateDirectory(path.dirname(file));
  const old = z
    .object({
      schemaVersion: z.literal(1),
      reason: z.literal(finalized ? "successor-of-finalized-install" : "superseded-before-commit"),
      successorToken: z.literal(scope.interruptedToken),
      digest: z.literal(scope.interruptedDigest),
      offer: snapshotSchema,
      stagedApproval: snapshotSchema.nullable(),
      archivedAppliedToken: z.literal(previousAppliedToken),
      legacyFinalizedControl: z.literal(true).optional(),
    })
    .strict()
    .parse(JSON.parse((await maintenanceRecord(file)).bytes));
  // The offline rewind legally creates new inodes for these two files;
  // the original raw bytes remain the authority and are not overwritten.
  if (
    (old.legacyFinalizedControl === true) !== isAtomicInterrupted0193Scope(scope) ||
    old.offer.bytes !== offerSnapshot.bytes ||
    old.stagedApproval?.bytes !== staged?.bytes ||
    (finalized && (old.stagedApproval !== null || staged !== null))
  )
    throw Error("Restored precommit offer differs from the archived interrupted review");
}

async function readOptionalRecord(file: string) {
  try {
    return await maintenanceRecord(file);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
    return null;
  }
}

async function inspectPrecommit(
  p: MaintenancePaths,
  prior: ArchivedPredecessor,
  previousOffer: Awaited<ReturnType<typeof maintenanceRecord>>,
  workerPid: number,
  currentOriginal: z.infer<typeof identity>,
  newScope?: StrandedMaintenanceScope,
  successorToken?: string,
  finalized = false,
  legacyFinalizedControl = false,
): Promise<PrecommitEvidence> {
  const active = await directoryInode(p.transaction);
  const names = await readdir(p.transaction);
  if (names.some((name) => name !== "approval.json"))
    throw Error("Active installed offer is not strictly precommit");
  const staged = await readOptionalRecord(path.join(p.transaction, "approval.json"));
  const offer = approval.parse(JSON.parse(previousOffer.bytes));
  const verifyPrecommitOffer = () => {
    if (
      legacyFinalizedControl &&
      (!finalized ||
        (newScope && !isAtomicInterrupted0193Scope(newScope)) ||
        staged ||
        currentOriginal.version !== legacyMissingControl.version ||
        offer.capability.nextRevision !== legacyMissingControl.revision)
    )
      throw Error(
        "Legacy finalized control requires the exact completed offer and empty transaction",
      );
    if (finalized && (names.length || !equal(offer.capability, prior.hold)))
      throw Error(
        "Finalized predecessor requires an empty transaction and its exact applied offer",
      );
    if (staged && !equal(JSON.parse(staged.bytes), pendingApproval(offer)))
      throw Error("Active staged approval does not match its signed offer");
  };
  verifyPrecommitOffer();
  await assertFirstStrandedAudit(
    p,
    previousOffer,
    staged,
    prior.receipt.token,
    newScope,
    finalized,
  );
  if (await exists(successorAuditPath(p, offer, successorToken!, finalized, Boolean(newScope))))
    throw Error("Abandoned offer archive already exists; use exact recovery");
  if (
    !equal(await maintenanceRecord(path.join(p.root, "approved-update.json")), previousOffer) ||
    !equal(await directoryInode(p.transaction), active)
  )
    throw Error("Installed precommit authority changed");
  return {
    ...(finalized ? { finalized: true as const } : {}),
    ...(legacyFinalizedControl ? { legacyFinalizedControl: true as const } : {}),
    active,
    archived: await directoryInode(prior.directory),
    finalization: finalizationDigest(prior),
    previousApproval: staged,
    control: legacyFinalizedControl
      ? await inspectRetiredEmptyInstalledMailbox(
          p.root,
          offer.capability.original,
          currentOriginal,
          workerPid,
          {
            directory: maintenancePrivateDirectory,
            record: maintenanceRecord,
          },
        )
      : await inspectQuietInstalledMailbox(
          p.root,
          finalized ? currentOriginal : offer.capability.original,
          workerPid,
        ),
  };
}

/** File replacement is durable, while a torn pre-publication temp confers no authority. All
 * production callers already own the GUI, provision, handoff and activation fences.
 */
async function publishPrecommitAtomically(
  destination: string,
  bytes: string,
  check: () => Promise<void>,
  stagingParent = path.dirname(destination),
) {
  const parent = path.dirname(destination);
  await maintenancePrivateDirectory(parent);
  await maintenancePrivateDirectory(stagingParent);
  const staging = await mkdtemp(path.join(stagingParent, ".precommit-"));
  const payload = path.join(staging, "record");
  await maintenancePublish(payload, bytes);
  await check();
  await rename(payload, destination);
  await maintenanceSync(parent);
  await rmdir(staging);
  await maintenanceSync(stagingParent);
}

function precommitAuditEntry(plan: InstalledMaintenancePlan, p: MaintenancePaths, digest: string) {
  const previous = approval.parse(JSON.parse(plan.previousOffer.bytes));
  return {
    path: successorAuditPath(
      p,
      previous,
      plan.approval.capability.token,
      plan.precommit?.finalized === true,
      Boolean(plan.stranded),
    ),
    bytes: JSON.stringify({
      schemaVersion: 1,
      reason: plan.precommit?.finalized
        ? "successor-of-finalized-install"
        : "superseded-before-commit",
      digest,
      successorToken: plan.approval.capability.token,
      offer: plan.previousOffer,
      stagedApproval: plan.precommit!.previousApproval,
      archivedAppliedToken: plan.previous.token,
      ...(plan.stranded ? { stranded: plan.stranded } : {}),
      ...(plan.precommit?.legacyFinalizedControl ? { legacyFinalizedControl: true } : {}),
    }),
  };
}

export async function assertAbandonedAudit(
  plan: InstalledMaintenancePlan,
  p: MaintenancePaths,
  digest: string,
) {
  if (!plan.precommit) return;
  const audit = precommitAuditEntry(plan, p, digest);
  await maintenancePrivateDirectory(path.dirname(audit.path));
  if ((await maintenanceRecord(audit.path)).bytes !== audit.bytes)
    throw Error("Abandoned precommit evidence changed");
}

async function assertUnclaimedPrecommit(
  userHome: string,
  plan: InstalledMaintenancePlan,
  p: MaintenancePaths,
  mode: "apply" | "recover",
  ports: InstalledMaintenancePorts,
) {
  if (!plan.precommit || mode !== "apply") return;
  const prior = await (ports.readArchivedApplied ?? readInstalledMaintenancePredecessor)(userHome);
  if (
    !equal(
      await inspectPrecommit(
        p,
        prior,
        plan.previousOffer,
        plan.originalWorkerPid,
        plan.approval.capability.original,
        plan.stranded,
        plan.approval.capability.token,
        plan.precommit.finalized === true,
        plan.precommit.legacyFinalizedControl === true,
      ),
      plan.precommit,
    ) ||
    !equal(await maintenanceRecord(path.join(p.root, "daemon.json")), plan.registration)
  )
    throw Error("Precommit inspection no longer matches");
}

function precommitSuccessorRecords(plan: InstalledMaintenancePlan) {
  const c = plan.approval.capability;
  return {
    "approval.json": JSON.stringify(pendingApproval(plan.approval)),
    "hold.json": JSON.stringify(c),
    "stopped.json": JSON.stringify({ schemaVersion: 1, token: c.token, original: c.original }),
    "native-commit.json": JSON.stringify({
      schemaVersion: 1,
      token: c.token,
      revision: c.nextRevision,
    }),
  };
}

async function assertOfflinePrecommitSuccessor(
  plan: InstalledMaintenancePlan,
  p: MaintenancePaths,
  digest: string,
) {
  if (!plan.precommit) return;
  await assertAbandonedAudit(plan, p, digest);
  if (!equal(await directoryInode(p.transaction), plan.precommit.active))
    throw Error("Reviewed active precommit directory changed");
  const records = precommitSuccessorRecords(plan);
  if (
    !equal((await readdir(p.transaction)).sort(), [...Object.keys(records), "handoff.lock"].sort())
  )
    throw Error("Unexpected offline precommit successor records");
  for (const [name, bytes] of Object.entries(records)) {
    if ((await maintenanceRecord(path.join(p.transaction, name))).bytes !== bytes)
      throw Error("Offline precommit successor evidence changed");
  }
}

async function promoteReviewedPrecommit(
  userHome: string,
  plan: InstalledMaintenancePlan,
  p: MaintenancePaths,
  digest: string,
  ports: InstalledMaintenancePorts,
) {
  const evidence = plan.precommit!;
  const prior = await (ports.readArchivedApplied ?? readInstalledMaintenancePredecessor)(userHome);
  if (
    !equal(await directoryInode(prior.directory), evidence.archived) ||
    finalizationDigest(prior) !== evidence.finalization ||
    prior.receipt.token !== plan.previous.token ||
    priorNames.some((name) => prior.snapshots.get(name)?.bytes !== plan.previous.files[name])
  )
    throw Error("Archived applied predecessor changed after inspection");
  await assertFirstStrandedAudit(
    p,
    plan.previousOffer,
    evidence.previousApproval,
    plan.previous.token,
    plan.stranded,
    evidence.finalized === true,
  );
  const { path: audit, bytes: auditBytes } = precommitAuditEntry(plan, p, digest);
  const auditDir = path.dirname(audit);
  try {
    await mkdir(auditDir, { mode: 0o700 });
    await maintenanceSync(p.root);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
  }
  await maintenancePrivateDirectory(auditDir);
  const c = plan.approval.capability;
  const records = precommitSuccessorRecords(plan) as Record<string, string>;
  async function assertScope() {
    await ports.assertOffline(plan);
    if (
      !equal(await directoryInode(p.transaction), evidence.active) ||
      !equal(
        await maintenanceRecord(path.join(p.root, "approved-update.json")),
        plan.previousOffer,
      ) ||
      !equal(await maintenanceRecord(path.join(p.root, "daemon.json")), plan.registration)
    )
      throw Error("Installed precommit transaction or offer changed");
    const currentControl = evidence.legacyFinalizedControl
      ? await inspectRetiredEmptyInstalledMailbox(
          p.root,
          prior.hold.original,
          c.original,
          plan.originalWorkerPid,
          { directory: maintenancePrivateDirectory, record: maintenanceRecord },
        )
      : await inspectQuietInstalledMailbox(p.root, c.original, plan.originalWorkerPid);
    if (!equal(currentControl, evidence.control))
      throw Error("Installed control generation changed after review");
  }
  async function assertRecoverablePrefix(archived: boolean) {
    await assertScope();
    const names = await readdir(p.transaction);
    if (
      !names.includes("handoff.lock") ||
      names.some(
        (name) =>
          name !== "handoff.lock" &&
          name !== "approval.json" &&
          (!archived || !Object.hasOwn(records, name)),
      )
    )
      throw Error("Active handoff contains committed, partial or unknown work");
    const staged = await readOptionalRecord(path.join(p.transaction, "approval.json"));
    const promoted = archived && staged?.bytes === records["approval.json"];
    if (!promoted && !equal(staged, evidence.previousApproval))
      throw Error("Active approval changed before precommit repair");
    const remaining = Object.keys(records).slice(1);
    let missing = false;
    for (const name of remaining) {
      const candidate = await readOptionalRecord(path.join(p.transaction, name));
      if (!candidate) missing = true;
      else if (!promoted || missing || candidate.bytes !== records[name])
        throw Error("Unknown successor publication prefix");
    }
  }
  const existingAudit = await readOptionalRecord(audit);
  if (existingAudit && existingAudit.bytes !== auditBytes)
    throw Error("Foreign abandoned offer archive");
  await assertRecoverablePrefix(Boolean(existingAudit));
  if (!existingAudit) {
    await publishPrecommitAtomically(audit, auditBytes, async () => {
      await assertRecoverablePrefix(false);
      if (await exists(audit)) throw Error("Abandoned offer archive appeared");
    });
    await ports.checkpoint?.("precommit-abandoned-archived");
  }
  for (const [name, bytes] of Object.entries(records)) {
    await assertRecoverablePrefix(true);
    const destination = path.join(p.transaction, name);
    const current = await readOptionalRecord(destination);
    if (current?.bytes === bytes) continue;
    await publishPrecommitAtomically(
      destination,
      bytes,
      async () => {
        await assertRecoverablePrefix(true);
        if (!equal(await readOptionalRecord(destination), current))
          throw Error("Newly inspected precommit record changed");
      },
      auditDir,
    );
    await ports.checkpoint?.(`precommit-${name}-published`);
  }
  await assertRecoverablePrefix(true);
}

async function inspectMaintenancePredecessor(
  userHome: string,
  p: MaintenancePaths,
  readArchived: typeof readInstalledMaintenancePredecessor,
  precommit: boolean,
) {
  const activeNames = (await readdir(p.transaction)).sort();
  const finalized = !precommit && activeNames.length === 0;
  const archived = precommit || finalized ? await readArchived(userHome) : undefined;
  if (!precommit && !finalized && !equal(activeNames, [...priorNames].sort()))
    throw Error("Unfinished or unknown installed handoff");
  const files: Record<string, string> = {};
  for (const name of priorNames) {
    const archivedRecord = archived?.snapshots.get(name);
    files[name] =
      archivedRecord?.bytes ?? (await maintenanceRecord(path.join(p.transaction, name))).bytes;
  }
  return { finalized, archived, files };
}

/** Read-only preview; no locks, stop, marker or live publication occurs. The host
 * verifies both signed bundles (including nested code) and actual live identity. */
export async function inspectInstalledMaintenance(
  userHome: string,
  input: unknown,
  ports: Pick<InstalledMaintenancePorts, "verifyBundle" | "readArchivedApplied"> & {
    useAtomicAppExchange?: true;
    legacyFinalizedControl?: true;
    assertOriginal(
      original: z.infer<typeof identity>,
    ): Promise<{ workerPid: number; offline?: true }>;
  },
  precommit = false,
  stranded?: {
    scope: StrandedMaintenanceScope;
    previousActivation: Awaited<ReturnType<typeof maintenanceRecord>>;
  },
) {
  const next = approval.parse(input),
    p = maintenancePaths(userHome, next.capability.token);
  await maintenancePrivateDirectory(p.root);
  await maintenancePrivateDirectory(p.transaction);
  const readArchived = ports.readArchivedApplied ?? readInstalledMaintenancePredecessor;
  const { finalized, archived, files } = await inspectMaintenancePredecessor(
    userHome,
    p,
    readArchived,
    precommit,
  );
  const previousOffer = await maintenanceRecord(path.join(p.root, "approved-update.json"));
  const current = await maintenanceRecord(path.join(p.root, "daemon.json"));
  const before = await ports.assertOriginal(next.capability.original);
  const verifyPredecessorMode = () => {
    if (
      ports.legacyFinalizedControl &&
      (before.offline ||
        !archived ||
        !finalized ||
        precommit ||
        (stranded && !isAtomicInterrupted0193Scope(stranded.scope)))
    )
      throw Error("Legacy finalized control requires a live reviewed predecessor");
    if (before.offline && (!finalized || precommit || stranded))
      throw Error("Offline upgrade requires an empty transaction and a finalized predecessor");
  };
  verifyPredecessorMode();
  const abandoned = archived
    ? await inspectPrecommit(
        p,
        archived,
        previousOffer,
        before.workerPid,
        next.capability.original,
        stranded?.scope,
        next.capability.token,
        finalized,
        ports.legacyFinalizedControl === true,
      )
    : undefined;
  const plan = validatePlan({
    schemaVersion: 1,
    purpose: "installed-maintenance",
    ...(ports.useAtomicAppExchange ? { appReplacement: "atomic-exchange-v1" as const } : {}),
    previous: { token: JSON.parse(files["hold.json"]).token, files },
    registration: current,
    originalWorkerPid: before.workerPid,
    ...(before.offline ? { originalOffline: true as const } : {}),
    previousOffer,
    ...(abandoned ? { precommit: abandoned } : {}),
    ...(stranded ? { stranded: stranded.scope } : {}),
    installed: await ports.verifyBundle(p.installed, next.teamId),
    candidate: await ports.verifyBundle(p.candidate, next.teamId),
    approval: next,
  });
  await assertInstalledMaintenanceDestination(
    userHome,
    next.capability.token,
    JSON.parse(plan.previous.files["receipt.json"]),
    stranded
      ? {
          interruptedToken: stranded.scope.interruptedToken,
          interruptedDigest: stranded.scope.interruptedDigest,
          marker: stranded.previousActivation,
        }
      : undefined,
  );
  const after = await ports.assertOriginal(next.capability.original);
  if (before.workerPid !== after.workerPid) throw Error("Inspected worker identity changed");
  if (
    abandoned &&
    !equal(
      await inspectPrecommit(
        p,
        await readArchived(userHome),
        previousOffer,
        before.workerPid,
        next.capability.original,
        stranded?.scope,
        next.capability.token,
        finalized,
        ports.legacyFinalizedControl === true,
      ),
      abandoned,
    )
  )
    throw Error("Precommit evidence changed during inspection");
  return { plan, digest: maintenancePlanDigest(plan) };
}

async function verifyExactBundle(
  file: string,
  expected: MaintenanceBundle,
  team: string,
  ports: InstalledMaintenancePorts,
) {
  const info = await lstat(file);
  if (
    !info.isDirectory() ||
    info.isSymbolicLink() ||
    (await realpath(file)) !== file ||
    !equal(await ports.verifyBundle(file, team), expected)
  )
    throw Error("Maintenance signed bundle changed");
}
/** Recoverable fixed-path transaction. Every effect adapter is idempotent and
 * independently proves its physical result before the immutable phase receipt.
 * No age-based lock recovery, arbitrary cleanup, user-data rollback or force stop.
 */
export async function runInstalledMaintenance(
  userHome: string,
  input: InstalledMaintenancePlan,
  reviewedDigest: string,
  mode: "apply" | "recover",
  ports: InstalledMaintenancePorts,
  precommit = false,
  strandedScope?: StrandedMaintenanceScope,
) {
  const plan = validatePlan(input),
    p = maintenancePaths(userHome, plan.approval.capability.token);
  if (Boolean(plan.precommit && !plan.precommit.finalized) !== precommit)
    throw Error("Maintenance mode does not authorize this plan");
  if (!equal(plan.stranded, strandedScope))
    throw Error("Maintenance mode lacks exact stranded recovery authority");
  if (maintenancePlanDigest(plan) !== reviewedDigest) throw Error("Maintenance preview changed");
  await maintenancePrivateDirectory(p.root);
  await maintenancePrivateDirectory(p.control);
  await assertUnclaimedPrecommit(userHome, plan, p, mode, ports);
  await ports.claim(plan, mode);
  await maintenancePublish(path.join(p.control, "plan.json"), JSON.stringify(plan));
  const journal = path.join(p.control, "journal");
  if (!(await exists(journal))) {
    await mkdir(journal, { mode: 0o700 });
    await maintenanceSync(p.control);
  }
  await maintenancePrivateDirectory(journal);
  const entries = (await readdir(journal)).sort();
  for (let i = 0; i < entries.length; i++) {
    if (i >= maintenancePhases.length) throw Error("Unknown maintenance journal");
    const phase = maintenanceJournalPhase(maintenancePhases[i]!, plan);
    const name = `${String(i).padStart(2, "0")}-${phase}.json`;
    if (entries[i] !== name) throw Error("Unknown maintenance journal");
    const receipt = JSON.parse((await maintenanceRecord(path.join(journal, name))).bytes);
    if (!equal(receipt, { schemaVersion: 1, digest: reviewedDigest, phase }))
      throw Error("Maintenance journal changed");
  }
  if (entries.length > maintenancePhases.indexOf("archived"))
    await assertAbandonedAudit(plan, p, reviewedDigest);
  const archive = path.join(p.root, "completed-daemon-updates-v1", plan.previous.token);
  const exchange =
    plan.appReplacement &&
    createInstalledAppExchange(p, reviewedDigest, {
      record: maintenanceRecord,
      publish: maintenancePublish,
      assertOffline: () => ports.assertOffline(plan),
      verifyOriginal: (file) =>
        verifyExactBundle(file, plan.installed, plan.approval.teamId, ports),
      verifyCandidate: (file) =>
        verifyExactBundle(file, plan.candidate, plan.approval.teamId, ports),
      swap: (digest) => {
        if (!ports.swapInstalledApps) throw Error("Signed native app exchange is unavailable");
        return ports.swapInstalledApps(digest);
      },
      checkpoint: ports.checkpoint,
    });
  const actions: Record<MaintenancePhase, () => Promise<void>> = {
    prepared: async () => {},
    fenced: () => ports.fence(plan),
    stopped: () => ports.stop(plan),
    archived: async () => {
      await ports.assertOffline(plan);
      if (plan.precommit) {
        await promoteReviewedPrecommit(userHome, plan, p, reviewedDigest, ports);
        await assertAbandonedAudit(plan, p, reviewedDigest);
        return;
      }
      const parent = path.dirname(archive);
      if (!(await exists(parent))) await mkdir(parent, { mode: 0o700 });
      await maintenancePrivateDirectory(parent);
      if (!(await exists(archive))) {
        await maintenancePrivateDirectory(p.transaction);
        if (!equal((await readdir(p.transaction)).sort(), [...priorNames, "handoff.lock"].sort()))
          throw Error("Unknown handoff before archive");
        for (const name of priorNames)
          if (
            (await maintenanceRecord(path.join(p.transaction, name))).bytes !==
            plan.previous.files[name]
          )
            throw Error("Prior handoff changed");
        await rename(p.transaction, archive);
        await maintenanceSync(p.root);
        await ports.checkpoint?.("handoff-archived");
        await maintenanceSync(parent);
      }
      await maintenancePrivateDirectory(archive);
      await maintenancePublish(
        path.join(archive, "approved-update.json"),
        plan.previousOffer.bytes,
      );
      for (const name of priorNames)
        if ((await maintenanceRecord(path.join(archive, name))).bytes !== plan.previous.files[name])
          throw Error("Archived evidence changed");
      if (!(await exists(p.transaction))) await mkdir(p.transaction, { mode: 0o700 });
      await maintenancePrivateDirectory(p.transaction);
      await ports.checkpoint?.("handoff-new-directory");
      // No external process can enter here: durable activation, GUI, provision and
      // owned PID reservation remain held throughout this directory transition.
      const c = plan.approval.capability;
      for (const [name, value] of Object.entries({
        "hold.json": c,
        "stopped.json": { schemaVersion: 1, token: c.token, original: c.original },
        "approval.json": {
          schemaVersion: 1,
          candidateDigest: plan.approval.candidateDigest,
          capability: c,
        },
        "native-commit.json": { schemaVersion: 1, token: c.token, revision: c.nextRevision },
      }))
        await maintenancePublish(path.join(p.transaction, name), JSON.stringify(value));
      const currentLock = path.join(p.transaction, "handoff.lock"),
        priorLock = path.join(archive, "handoff.lock");
      if (!(await exists(currentLock))) {
        await ports.assertOffline(plan);
        await maintenancePrivateDirectory(priorLock);
        await rename(priorLock, currentLock);
        await maintenanceSync(p.transaction);
        await maintenanceSync(archive);
      }
      await ports.checkpoint?.("handoff-transferred");
      await maintenanceSync(p.root);
    },
    "backed-up": async () => {
      await ports.assertOffline(plan);
      await assertOfflinePrecommitSuccessor(plan, p, reviewedDigest);
      if (exchange) return exchange.prepare();
      if (!(await exists(p.backup))) {
        await verifyExactBundle(p.installed, plan.installed, plan.approval.teamId, ports);
        await verifyExactBundle(p.staged, plan.candidate, plan.approval.teamId, ports);
        const old = await lstat(p.installed),
          staged = await lstat(p.staged);
        if (old.dev !== staged.dev)
          throw Error("Maintenance replacement requires same-volume rename");
        await rename(p.installed, p.backup);
        await maintenanceSync(path.dirname(p.installed));
      }
      await verifyExactBundle(p.backup, plan.installed, plan.approval.teamId, ports);
    },
    installed: async () => {
      await ports.assertOffline(plan);
      await assertOfflinePrecommitSuccessor(plan, p, reviewedDigest);
      if (exchange) return exchange.commit();
      await verifyExactBundle(p.backup, plan.installed, plan.approval.teamId, ports);
      if (!(await exists(p.installed))) {
        await verifyExactBundle(p.staged, plan.candidate, plan.approval.teamId, ports);
        await rename(p.staged, p.installed);
        await maintenanceSync(path.dirname(p.installed));
      }
      await verifyExactBundle(p.installed, plan.candidate, plan.approval.teamId, ports);
    },
    published: async () => {
      await ports.assertOffline(plan);
      await assertOfflinePrecommitSuccessor(plan, p, reviewedDigest);
      const file = path.join(p.root, "approved-update.json");
      const current = await maintenanceRecord(file),
        bytes = JSON.stringify(plan.approval);
      if (current.bytes === bytes) return;
      if (!equal(current, plan.previousOffer))
        throw Error("Approved offer changed before publication");
      const temporary = path.join(p.root, `.approved-update-${plan.approval.capability.token}.tmp`);
      await maintenancePublish(temporary, bytes);
      const recheck = await maintenanceRecord(file);
      if (!equal(recheck, current)) throw Error("Approved offer changed during publication");
      await rename(temporary, file);
      await maintenanceSync(p.root);
    },
    started: () => ports.start(plan),
    registered: () => ports.register(plan),
    ready: () => ports.ready(plan),
    complete: async () => {},
    released: () => ports.finish(plan),
  };
  for (let i = 0; i < maintenancePhases.length; i++) {
    const phase = maintenancePhases[i];
    if (i >= entries.length) {
      await actions[phase]();
      await ports.assertPhase(phase, plan);
      const journalPhase = maintenanceJournalPhase(phase, plan);
      await maintenancePublish(
        path.join(journal, `${String(i).padStart(2, "0")}-${journalPhase}.json`),
        JSON.stringify({ schemaVersion: 1, digest: reviewedDigest, phase: journalPhase }),
      );
    }
  }
  await ports.assertPhase("complete", plan);
  return { state: "complete" as const, digest: reviewedDigest, revision: plan.candidate.revision };
}
