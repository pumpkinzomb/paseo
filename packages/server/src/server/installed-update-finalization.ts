import { resolveInstalledVersionArchive } from "./installed-version-archive-reader.js";
import type { InstalledServiceRestartBinding } from "./retained-workspace-services.js";
import { constants } from "node:fs";
import {
  lstat,
  mkdir,
  open,
  readdir,
  realpath,
  rename,
  rmdir,
  unlink,
  link,
} from "node:fs/promises";
import path from "node:path";
import { createHash, randomUUID } from "node:crypto";
import { isDeepStrictEqual as equal } from "node:util";
import { lt, lte, valid } from "semver";
import {
  inspectHistoricalLegacyZipOnly,
  type HistoricalLegacyInspection,
  type HistoricalLegacyUse,
} from "./installed-historical-legacy-archive.js";
import { z } from "zod";
import {
  createSystemManagedProcessTable,
  type ManagedProcessTable,
  type ManagedProcessInspection,
} from "./managed-processes/managed-processes.js";
import { execCommand } from "../utils/spawn.js";
import { mapArchivedDevice, readInstalledArchiveVolume } from "./installed-archive-volume.js";

export class InstalledUpdateFinalizationBusy extends Error {
  constructor() {
    super("Installed provisioning or finalization is active");
  }
}

const identity = z
  .object({
    uid: z.number().int().nonnegative(),
    home: z
      .string()
      .min(1)
      .refine((value) => path.isAbsolute(value) && path.resolve(value) === value),
    serverId: z.string().min(1),
    pid: z.number().int().positive(),
    startedAt: z.string().min(1),
    listen: z.string().regex(/^(127\.0\.0\.1|\[::1\]):[0-9]+$/),
    version: z.string().min(1),
  })
  .strict();
const token = z.string().regex(/^[a-f0-9]{32}$/),
  revision = z.string().regex(/^[a-f0-9]{40}$/);
const capability = z
  .object({
    schemaVersion: z.literal(1),
    token,
    oldRevision: revision,
    nextRevision: revision,
    nextVersion: z.string().min(1),
    original: identity,
  })
  .strict();
const receiptSchema = z
  .object({ schemaVersion: z.literal(1), token, revision, instance: identity })
  .strict();
export type CompletedInstalledIdentity = z.infer<typeof identity>;
const names = [
  "approval.json",
  "hold.json",
  "native-commit.json",
  "receipt.json",
  "registration-preimage.json",
  "stopped.json",
] as const;
const registered = ({ uid: _uid, ...fields }: CompletedInstalledIdentity) => ({
  schemaVersion: 1,
  approved: true,
  ...fields,
});
async function directory(file: string) {
  const s = await lstat(file);
  if (
    !s.isDirectory() ||
    s.isSymbolicLink() ||
    s.uid !== process.getuid!() ||
    (s.mode & 0o777) !== 0o700 ||
    (await realpath(file)) !== file
  )
    throw Error("Untrusted completed update directory");
  return s;
}
// The fixed installed app is a signed bundle, not a private update-record
// directory. Match the bundle verifier's root policy without relaxing any
// permissions for the receipt, journal, registry, or lease directories.
async function installedBundleDirectory(file: string) {
  const s = await lstat(file);
  if (
    !s.isDirectory() ||
    s.isSymbolicLink() ||
    s.uid !== process.getuid!() ||
    (s.mode & 0o022) !== 0 ||
    (await realpath(file)) !== file
  )
    throw Error("Untrusted installed app bundle directory");
  return s;
}
async function read(file: string) {
  const f = await open(file, constants.O_RDONLY | constants.O_NOFOLLOW);
  try {
    const s = await f.stat();
    if (
      !s.isFile() ||
      s.nlink !== 1 ||
      s.uid !== process.getuid!() ||
      (s.mode & 0o777) !== 0o600 ||
      s.size > 131072
    )
      throw Error("Untrusted completed update record");
    return { bytes: await f.readFile("utf8"), dev: s.dev, ino: s.ino };
  } finally {
    await f.close();
  }
}
async function absent(file: string) {
  try {
    await lstat(file);
    return false;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return true;
    throw error;
  }
}
async function sync(file: string) {
  const f = await open(file, constants.O_RDONLY);
  try {
    await f.sync();
  } finally {
    await f.close();
  }
}

/** The complete immutable stop/commit/CAS chain, never a hold or staged approval alone. */
async function completed(
  directoryPath: string,
  ownedLock = false,
  purpose: "strict" | "signed-maintenance" = "strict",
) {
  await directory(directoryPath);
  const finalizationFile = path.join(directoryPath, "finalization-v1.json");
  const finalization = (await absent(finalizationFile)) ? null : await read(finalizationFile);
  if (
    !equal(
      (await readdir(directoryPath)).sort(),
      [
        ...names,
        ...(ownedLock ? ["handoff.lock"] : []),
        ...(finalization
          ? ["finalization-v1.json", "release-handoff-v1.json", "release-provision-v1.json"]
          : []),
      ].sort(),
    )
  )
    throw Error("Installed update is active, incomplete or contains unknown records");
  const snapshots = new Map<string, Awaited<ReturnType<typeof read>>>();
  for (const name of names) snapshots.set(name, await read(path.join(directoryPath, name)));
  const value = (name: string) => JSON.parse(snapshots.get(name)!.bytes);
  const hold = capability.parse(value("hold.json")),
    receipt = receiptSchema.parse(value("receipt.json"));
  const approval = z
    .object({
      schemaVersion: z.literal(1),
      candidateDigest: z.string().regex(/^[a-f0-9]{64}$/),
      capability,
    })
    .strict()
    .parse(value("approval.json"));
  const originalStillRunning = () =>
    receipt.instance.pid === hold.original.pid &&
    receipt.instance.startedAt === hold.original.startedAt;
  if (
    hold.original.uid !== process.getuid!() ||
    hold.oldRevision === hold.nextRevision ||
    receipt.token !== hold.token ||
    receipt.revision !== hold.nextRevision ||
    receipt.instance.version !== hold.nextVersion ||
    originalStillRunning() ||
    !(["uid", "home", "serverId", "listen"] as const).every(
      (k) => receipt.instance[k] === hold.original[k],
    ) ||
    !equal(approval.capability, hold) ||
    !equal(value("stopped.json"), {
      schemaVersion: 1,
      token: hold.token,
      original: hold.original,
    }) ||
    !equal(value("native-commit.json"), {
      schemaVersion: 1,
      token: hold.token,
      revision: hold.nextRevision,
    }) ||
    !equal(value("registration-preimage.json"), registered(hold.original))
  )
    throw Error("Completed update proof does not match");
  if (finalization)
    await verifyCommittedIntent(finalization, directoryPath, receipt, snapshots, purpose);
  return { hold, receipt, snapshots, finalization };
}

async function verifyCommittedIntent(
  finalization: Awaited<ReturnType<typeof read>>,
  directoryPath: string,
  receipt: z.infer<typeof receiptSchema>,
  snapshots: Map<string, Awaited<ReturnType<typeof read>>>,
  purpose: "strict" | "signed-maintenance",
) {
  const intent = intentSchema.parse(JSON.parse(finalization.bytes));
  const parent = path.dirname(directoryPath),
    root = path.dirname(parent);
  const archiveParent = inode(await directory(parent));
  const unchanged = <T>(value: T) => value;
  let expected: <T extends { dev: number; ino: number }>(value: T) => T = unchanged;
  if (!equal(archiveParent, intent.archiveParent)) {
    if (archiveParent.ino !== intent.archiveParent.ino)
      throw Error("Finalization directory identity changed");
    const archivedIdentities = [
      intent.root,
      intent.active,
      ...Object.values(intent.records),
      ...Object.values(intent.release),
      ...fenceRoles.map((role) => intent[role]),
    ];
    if (
      purpose === "signed-maintenance" &&
      !intent.volumeUuid &&
      archivedIdentities.some(({ dev }) => dev !== intent.archiveParent.dev)
    )
      throw Error("Legacy archive device records disagree");
    const mapped = await (async () => {
      if (intent.volumeUuid)
        return mapArchivedDevice(
          intent.archiveParent,
          archiveParent,
          intent.volumeUuid,
          await readInstalledArchiveVolume(root, archiveParent.dev),
        );
      if (purpose !== "signed-maintenance") return null;
      return <T extends { dev: number; ino: number }>(value: T): T =>
        value.dev === intent.archiveParent.dev ? { ...value, dev: archiveParent.dev } : value;
    })();
    if (!mapped)
      throw Object.assign(Error("Archived update proof uses a different device number"), {
        code: "PASEO_ARCHIVED_UPDATE_DEVICE_CHANGED",
      });
    expected = mapped;
  }
  await assertInode(root, expected(intent.root));
  if (
    !equal(intent.receipt, receipt) ||
    !equal(inode(await directory(directoryPath)), expected(intent.active))
  )
    throw Error("Completed finalization scope changed");
  for (const name of names)
    if (!equal(snapshots.get(name), expected(intent.records[name])))
      throw Error("Completed finalization record changed");
  for (const role of fenceRoles) {
    await assertSnapshot(
      path.join(directoryPath, `release-${role}-v1.json`),
      expected(intent.release[role]),
    );
    if (await sameInode(fencePath(root, intent, role), expected(intent[role])))
      throw Error("Completed finalization still owns an unreleased fence");
  }
}

/** Retains applied-release authority after the active transaction slot is vacated. */
export async function readFinalizedInstalledHandoff(userHome: string) {
  const root = path.join(userHome, ".paseo-installed");
  await directory(root);
  await assertNoPendingFinalization(root);
  return retained(userHome);
}

/**
 * Read-only predecessor chain for signed maintenance. The caller independently
 * verifies the installed and candidate bundles, registration and current runtime.
 * Legacy records have no volume UUID: compare every inode, byte and released
 * fence after translating only the old device number. Never use this as cleanup
 * or rollback authority, and never modify the archived records.
 */
export async function readInstalledMaintenancePredecessor(userHome: string) {
  const root = path.join(userHome, ".paseo-installed");
  await directory(root);
  await assertNoPendingFinalization(root);
  return retained(userHome, "signed-maintenance");
}

const intentName = "installed-finalization-v1.json";
const claimName = "installed-finalization-resume.lock";
const inodeSchema = z.object({ dev: z.number(), ino: z.number() }).strict();
const snapshotSchema = inodeSchema.extend({ bytes: z.string().max(65536) }).strict();
const ownerSchema = z
  .object({
    pid: z.number().int().positive(),
    startedAt: z.string().min(1),
    commandLine: z.string().min(1),
  })
  .strict();
const intentSchema = z
  .object({
    version: z.literal(1),
    nonce: z.string().uuid(),
    owner: ownerSchema,
    receipt: receiptSchema,
    registration: snapshotSchema,
    records: z.record(z.enum(names), snapshotSchema),
    root: inodeSchema,
    volumeUuid: z
      .string()
      .regex(/^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/)
      .optional(),
    archiveParent: inodeSchema,
    active: inodeSchema,
    replacement: inodeSchema,
    stage: inodeSchema,
    provision: snapshotSchema,
    handoff: snapshotSchema,
    release: z.object({ handoff: snapshotSchema, provision: snapshotSchema }).strict(),
    pointer: snapshotSchema,
    priorPointer: snapshotSchema.nullable(),
  })
  .strict();
type FinalizationIntent = z.infer<typeof intentSchema>;
type FileSnapshot = z.infer<typeof snapshotSchema>;
type Owner = z.infer<typeof ownerSchema>;
interface FinalizationInput {
  userHome: string;
  runningRevision: string;
  runningVersion: string;
  verifyCurrent(): Promise<void>;
  readLive(): Promise<CompletedInstalledIdentity | null>;
  pendingApproval?: unknown;
  requireCompletion?: boolean;
  /** Connection validation never grants applied authority or changes history. */
  connectionOnly?: boolean;
  /** Foreground startup validates only the active or retained receipt, not old release owners. */
  startupReceiptOnly?: true;
  /** Explicit post-release recovery; never grants connection-only readers write access. */
  releasedOfflineRecovery?: { token: string; planDigest: string };
  /** Explicit recovery is bound to the immutable intent bytes reviewed by the host. */
  resumeDigest?: string;
}
export interface InstalledFinalizationPorts {
  processes?: Pick<ManagedProcessTable, "inspect">;
  /** Hold the existing exclusive host executor/admission claim for this intent
   * until the call settles; each assertion rechecks owner/scope and no consumers. */
  assertRecoverySafe?(): Promise<void>;
  checkpoint?(phase: string): Promise<void>;
}
const running = new Set<string>();
const systemProcesses = createSystemManagedProcessTable({
  commandRunner: {
    exec: (command, args) =>
      execCommand(command, args, {
        envMode: "internal",
        envOverlay: { LC_ALL: "C" },
        timeout: 5000,
      }).then(({ stdout, stderr }) => ({ stdout: String(stdout), stderr: String(stderr) })),
  },
});
const hash = (bytes: string) => createHash("sha256").update(bytes).digest("hex");
const inode = ({ dev, ino }: { dev: number; ino: number }) => ({ dev, ino });
async function assertInode(file: string, expected: { dev: number; ino: number }) {
  if (!equal(inode(await directory(file)), expected))
    throw Error("Finalization directory identity changed");
}
async function assertInstalledBundleInode(file: string, expected: { dev: number; ino: number }) {
  if (!equal(inode(await installedBundleDirectory(file)), expected))
    throw Error("Installed app bundle identity changed");
}
async function assertSnapshot(file: string, expected: FileSnapshot) {
  if (!equal(await read(file), expected)) throw Error("Finalization record identity changed");
}
async function publish(
  file: string,
  bytes: string,
  ports?: InstalledFinalizationPorts,
  phase?: string,
) {
  if (Buffer.byteLength(bytes) > 131072) throw Error("Finalization record too large");
  const handle = await open(file, constants.O_CREAT | constants.O_EXCL | constants.O_WRONLY, 0o600);
  try {
    if (phase) await ports?.checkpoint?.(`${phase}-opened`);
    await handle.writeFile(bytes);
    if (phase) await ports?.checkpoint?.(`${phase}-written`);
    await handle.sync();
    if (phase) await ports?.checkpoint?.(`${phase}-synced`);
  } finally {
    await handle.close();
  }
  await sync(path.dirname(file));
}
const fenceRoles = ["handoff", "provision"] as const;
type FenceRole = (typeof fenceRoles)[number];
const stagePath = (root: string, intent: Pick<FinalizationIntent, "nonce">) =>
  path.join(root, `.finalization-${intent.nonce}`);
const archivePath = (root: string, intent: FinalizationIntent) =>
  path.join(root, "completed-daemon-updates-v1", intent.receipt.token);
function fencePath(root: string, intent: FinalizationIntent, role: FenceRole) {
  return role === "provision"
    ? path.join(root, "provision.lock")
    : path.join(archivePath(root, intent), "handoff.lock");
}
async function sameInode(file: string, expected: { dev: number; ino: number }) {
  if (await absent(file)) return false;
  const actual = await lstat(file);
  return (
    actual.isFile() &&
    !actual.isSymbolicLink() &&
    actual.dev === expected.dev &&
    actual.ino === expected.ino
  );
}
/** Only a deliberate staged/published private metadata pair may have two links.
 * User records, receipts and arbitrary hardlinks still use strict read(). */
async function ownedRecord(file: string, aliases: string[]) {
  const handle = await open(file, constants.O_RDONLY | constants.O_NOFOLLOW);
  try {
    const info = await handle.stat();
    if (
      !info.isFile() ||
      info.uid !== process.getuid!() ||
      (info.mode & 0o777) !== 0o600 ||
      info.nlink < 1 ||
      info.nlink > 2 ||
      info.size > 131072
    )
      throw Error("Untrusted paired finalization record");
    let known = 0;
    for (const alias of new Set(aliases)) if (await sameInode(alias, info)) known++;
    if (known !== info.nlink) throw Error("Unknown finalization hardlink");
    return { dev: info.dev, ino: info.ino, bytes: await handle.readFile("utf8") };
  } finally {
    await handle.close();
  }
}
async function assertOwnedRecord(file: string, expected: FileSnapshot, aliases: string[]) {
  if (!equal(await ownedRecord(file, aliases), expected))
    throw Error("Finalization paired record identity changed");
}
async function loadIntent(root: string, file: string) {
  // Parse the private regular record only to derive its finite paired paths;
  // no mutation is authorized until inode/link count and schema checks pass.
  const handle = await open(file, constants.O_RDONLY | constants.O_NOFOLLOW);
  let bytes: string;
  try {
    const info = await handle.stat();
    if (
      !info.isFile() ||
      info.uid !== process.getuid!() ||
      (info.mode & 0o777) !== 0o600 ||
      info.size > 131072 ||
      info.nlink > 2
    )
      throw Error("Untrusted finalization intent");
    bytes = await handle.readFile("utf8");
  } finally {
    await handle.close();
  }
  const intent = intentSchema.parse(JSON.parse(bytes));
  const aliases = [
    path.join(root, intentName),
    path.join(stagePath(root, intent), "intent"),
    path.join(archivePath(root, intent), "finalization-v1.json"),
  ];
  const snapshot = await ownedRecord(file, aliases);
  if (snapshot.bytes !== bytes) throw Error("Finalization intent changed during read");
  return { intent, snapshot, aliases };
}
async function assertIntentSnapshot(root: string, snapshot: FileSnapshot) {
  if (!equal((await loadIntent(root, path.join(root, intentName))).snapshot, snapshot))
    throw Error("Finalization intent identity changed");
}
async function currentOwner(ports: InstalledFinalizationPorts): Promise<Owner> {
  const result = await (ports.processes ?? systemProcesses).inspect(process.pid);
  if (result.status !== "alive") throw Error("Finalization process identity unavailable");
  const owner = ownerSchema.parse(result.snapshot);
  if (owner.pid !== process.pid) throw Error("Finalization process identity changed");
  return owner;
}
async function assertFormerOwner(owner: Owner, ports: InstalledFinalizationPorts) {
  const result = await (ports.processes ?? systemProcesses).inspect(owner.pid);
  if (result.status === "alive") {
    if (!equal(result.snapshot, owner)) throw Error("Finalization owner PID was reused");
    // The per-root invocation fence proves a prior call in this process has settled.
    if (owner.pid === process.pid) return;
    throw new InstalledUpdateFinalizationBusy();
  }
  if (result.status !== "not-found") throw Error("Finalization owner absence is uncertain");
  try {
    process.kill(owner.pid, 0);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ESRCH") return;
    throw error;
  }
  throw Error("Finalization owner is still present");
}
async function assertNoPendingFinalization(root: string) {
  for (const name of [intentName, claimName, `${claimName}.takeover`]) {
    if (!(await absent(path.join(root, name))))
      throw Error("Installed finalization requires explicit resumeDigest recovery");
  }
}
async function retained(userHome: string, purpose: "strict" | "signed-maintenance" = "strict") {
  const root = path.join(userHome, ".paseo-installed");
  const pointer = receiptSchema.parse(
    JSON.parse((await read(path.join(root, "applied-handoff-v1.json"))).bytes),
  );
  const parent = path.join(root, "completed-daemon-updates-v1");
  await directory(parent);
  const saved = await completed(path.join(parent, pointer.token), false, purpose);
  if (!equal(saved.receipt, pointer)) throw Error("Finalized applied handoff changed");
  return { directory: path.join(parent, pointer.token), ...saved };
}
function sameHost(actual: CompletedInstalledIdentity, expected: CompletedInstalledIdentity) {
  return (["uid", "home", "serverId", "listen", "version"] as const).every(
    (key) => actual[key] === expected[key],
  );
}
async function verifyAuthority(
  input: FinalizationInput,
  receipt: z.infer<typeof receiptSchema>,
  registeredRestart = false,
  ports: InstalledFinalizationPorts = {},
) {
  if (
    receipt.revision !== input.runningRevision ||
    receipt.instance.version !== input.runningVersion
  )
    throw Error("Completed update does not describe running app");
  await input.verifyCurrent();
  const root = path.join(input.userHome, ".paseo-installed");
  const record = identity
    .omit({ uid: true })
    .extend({ schemaVersion: z.literal(1), approved: z.literal(true) })
    .strict()
    .parse(JSON.parse((await read(path.join(root, "daemon.json"))).bytes));
  const { schemaVersion: _schema, approved: _approved, ...fields } = record;
  const registeredIdentity = identity.parse({ ...fields, uid: process.getuid!() });
  const live = await input.readLive();
  if (input.connectionOnly) {
    const verifyConnection = () => {
      if (
        !sameHost(registeredIdentity, receipt.instance) ||
        (live && !sameHost(live, receipt.instance))
      )
        throw Error("Historical completion belongs to another installed host");
    };
    verifyConnection();
    return;
  }
  if (input.releasedOfflineRecovery) {
    if (
      !ports.assertRecoverySafe ||
      input.releasedOfflineRecovery.token !== receipt.token ||
      live !== null ||
      !equal(record, registered(receipt.instance)) ||
      (await (ports.processes ?? systemProcesses).inspect(receipt.instance.pid)).status !==
        "not-found"
    )
      throw Error("Released offline recovery requires the exact stopped registered daemon");
    await ports.assertRecoverySafe();
    return;
  }
  if (
    registeredRestart &&
    live &&
    sameHost(registeredIdentity, receipt.instance) &&
    equal(live, registeredIdentity)
  )
    return;
  if (!equal(record, registered(receipt.instance)) || !equal(live, receipt.instance))
    throw Error("Retained proof no longer owns live registration");
}
const maintenancePhaseNames = [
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
const exchangePreparedJournalName = "04-exchange-prepared.json";
const maintenanceJournalNames = maintenancePhaseNames.map(
  (phase, index) => `${String(index).padStart(2, "0")}-${phase}.json`,
);
async function privateControlFiles(dir: string, allowed: readonly string[]) {
  await directory(dir);
  for (const name of await readdir(dir)) {
    if (!allowed.includes(name)) throw Error("Unknown maintenance control data");
    await read(path.join(dir, name));
  }
}
async function assertMaintenanceControlEntries(control: string) {
  await directory(control);
  const files = new Set([
    "approved-plan.json",
    "plan.json",
    "ready.json",
    "release-intent.json",
    "phase.json",
    "acquired-instance.json",
    "acquisition-complete.json",
    "acquisition-intent.json",
    "activation-intent.json",
    "app-exchange-intent.json",
    "app-exchange-committed.json",
  ]);
  for (const name of await readdir(control)) {
    const file = path.join(control, name);
    if (files.has(name)) await read(file);
    else if (name === "owner.lock") await privateOwnerEntries(file);
    else if (name === "journal")
      await privateControlFiles(file, [...maintenanceJournalNames, exchangePreparedJournalName]);
    else if (name === "generations") await assertMaintenanceGenerationEntries(file);
    else if (/^\.acquire-[a-f0-9]{64}$/.test(name)) {
      await directory(file);
      if ((await readdir(file)).length) throw Error("Completed acquisition stage is not empty");
    } else throw Error("Unknown maintenance control data");
  }
}
async function privateOwnerEntries(dir: string) {
  await directory(dir);
  for (const name of await readdir(dir)) {
    if (["owner.json", "key.pem"].includes(name)) await read(path.join(dir, name));
    else if (name === "owners") {
      await directory(path.join(dir, name));
      const owners = await readdir(path.join(dir, name));
      if (owners.length > 1024) throw Error("Maintenance owner history requires narrower review");
      for (const old of owners) {
        if (
          !/^[a-f0-9]{64}\.json$/.test(old) ||
          hash((await read(path.join(dir, name, old))).bytes) + ".json" !== old
        )
          throw Error("Unknown maintenance owner history");
      }
    } else throw Error("Unknown maintenance owner data");
  }
}
async function assertMaintenanceGenerationEntries(dir: string) {
  await directory(dir);
  const generations = await readdir(dir);
  if (generations.length > 1024) throw Error("Maintenance history requires narrower review");
  for (const name of generations) {
    if (!/^[a-f0-9-]{36}$/.test(name)) throw Error("Unknown maintenance generation");
    await privateControlFiles(path.join(dir, name), [
      "intent.json",
      "acquired-after.json",
      "receipt-after.json",
      "ready-after.json",
      "registration-preimage.json",
      "registered.json",
    ]);
  }
}
async function initialMaintenanceOwnerHash(
  control: string,
  current: FileSnapshot,
  acquired: { ownerHash: string; executor: unknown },
) {
  const records = [current],
    history = path.join(control, "owner.lock/owners");
  if (!(await absent(history)))
    for (const name of await readdir(history)) records.push(await read(path.join(history, name)));
  const latest = JSON.parse(current.bytes);
  for (const record of records) {
    const value = JSON.parse(record.bytes),
      { activation: _activation, ...initial } = value;
    if (
      !equal(
        [value.marker, value.provision, value.handoff],
        [latest.marker, latest.provision, latest.handoff],
      )
    )
      throw Error("Retained maintenance owner binding changed");
    if (
      hash(JSON.stringify(initial)) === acquired.ownerHash &&
      equal(value.executor, acquired.executor)
    )
      return acquired.ownerHash;
  }
  throw Error("Original maintenance acquisition owner is missing");
}
async function assertCompletedMaintenanceOwnership(
  control: string,
  digest: string,
  ownerRecord: FileSnapshot,
  owner: {
    marker: unknown;
    executor: unknown;
    activation: unknown;
    provision: unknown;
    handoff: unknown;
  },
  purpose: "strict" | "signed-maintenance",
) {
  const acquiredRecord = await read(path.join(control, "acquisition-intent.json")),
    acquired = JSON.parse(acquiredRecord.bytes);
  const acquisitionComplete = JSON.parse(
    (await read(path.join(control, "acquisition-complete.json"))).bytes,
  );
  const activation = JSON.parse((await read(path.join(control, "activation-intent.json"))).bytes);
  const released = JSON.parse((await read(path.join(control, "release-intent.json"))).bytes);
  if (!/^[a-f0-9]{64}$/.test(acquired.nonce)) throw Error("Invalid retained acquisition nonce");
  const stage = inode(await directory(path.join(control, `.acquire-${acquired.nonce}`)));
  const ownerIdentity = inode(await directory(path.join(control, "owner.lock")));
  const recordedStage = inodeSchema.parse(acquired.stage);
  const recordedOwner = inodeSchema.parse(acquired.locks?.owner);
  // Archived ownership is evidence of a completed transfer, not an active lock.
  // Translation is intentionally limited to these two physical directories.
  const renumbered =
    purpose === "signed-maintenance" &&
    stage.dev !== recordedStage.dev &&
    stage.dev === ownerIdentity.dev &&
    recordedStage.dev === recordedOwner.dev &&
    stage.ino === recordedStage.ino &&
    ownerIdentity.ino === recordedOwner.ino;
  if (!equal(stage, recordedStage) && !renumbered)
    throw Error("Finalization directory identity changed");
  if (
    !equal(
      [
        acquired.schemaVersion,
        acquired.digest,
        acquired.ownerHash,
        acquired.keyHash,
        acquired.executor,
        acquired.locks,
        acquisitionComplete,
        activation,
        released,
      ],
      [
        1,
        digest,
        await initialMaintenanceOwnerHash(control, ownerRecord, acquired),
        hash((await read(path.join(control, "owner.lock/key.pem"))).bytes),
        acquired.executor,
        {
          owner: renumbered ? recordedOwner : ownerIdentity,
          provision: owner.provision,
          handoff: owner.handoff,
        },
        { schemaVersion: 1, digest, intentHash: hash(acquiredRecord.bytes) },
        { schemaVersion: 1, digest, bytes: JSON.stringify(owner.marker) },
        {
          schemaVersion: 1,
          digest,
          marker: {
            bytes: JSON.stringify(owner.marker),
            ...(owner.activation as { dev: number; ino: number }),
          },
          provision: owner.provision,
          handoff: owner.handoff,
        },
      ],
    )
  )
    throw Error("Completed maintenance ownership/release proof changed");
}
// Only after a verified release journal and exact owner proof: a PID which
// macOS later assigned to another executable is not the historical executor.
export function isReassignedReleasedMaintenancePid(
  executor: { pid: number; startedAt: string; executable: string },
  inspected: ManagedProcessInspection,
): boolean {
  if (inspected.status !== "alive" || inspected.snapshot.pid !== executor.pid) return false;
  const { startedAt, commandLine } = inspected.snapshot;
  const posixTime =
    /^(?:Mon|Tue|Wed|Thu|Fri|Sat|Sun) (?:Jan|Feb|Mar|Apr|May|Jun|Jul|Aug|Sep|Oct|Nov|Dec) +\d{1,2} \d{2}:\d{2}:\d{2} \d{4}$/;
  if (!startedAt || !posixTime.test(startedAt) || !posixTime.test(executor.startedAt)) return false;
  if (!(Date.parse(startedAt) > Date.parse(executor.startedAt))) return false;
  if (!path.isAbsolute(executor.executable) || !commandLine) return false;
  // Never interpret a truncated name or the recorded app path (which may
  // contain spaces) as a different executable.
  const firstWord = commandLine.match(/^\/[^\s]+/)?.[0];
  const executableName = path.basename(executor.executable);
  if (
    !firstWord ||
    commandLine.endsWith("/" + executableName) ||
    commandLine.includes("/" + executableName + " ") ||
    executableName.startsWith(path.basename(firstWord) + " ") ||
    commandLine === executor.executable ||
    commandLine.startsWith(executor.executable + " ") ||
    executor.executable.startsWith(firstWord + " ")
  )
    return false;
  return (
    firstWord !== executor.executable &&
    path.basename(firstWord) !== path.basename(executor.executable)
  );
}

async function assertReleasedMaintenanceOwner(
  control: string,
  selectedToken: string,
  digest: string,
  purpose: "strict" | "signed-maintenance",
  requireOwnerExit = true,
) {
  const ownerRecord = await read(path.join(control, "owner.lock/owner.json"));
  const owner = JSON.parse(ownerRecord.bytes);
  await assertCompletedMaintenanceOwnership(control, digest, ownerRecord, owner, purpose);
  const executor = z
    .object({
      pid: z.number().int().positive(),
      startedAt: z.string().min(1),
      executable: z.string().min(1),
    })
    .strict()
    .parse(owner.executor);
  if (owner.marker?.candidateToken !== selectedToken || owner.marker?.planDigest !== digest)
    throw Error("Maintenance owner binding changed");
  // An unrelated historical transaction must prove that it released its
  // fences, but a reused PID is not an active owner of today's handoff.
  if (!requireOwnerExit) return;
  const processState = await systemProcesses.inspect(executor.pid);
  if (process.platform === "darwin" && isReassignedReleasedMaintenancePid(executor, processState))
    return;
  if (processState.status !== "not-found")
    throw Error("Historical maintenance owner is present or uncertain");
  try {
    process.kill(executor.pid, 0);
    throw Error("Historical maintenance owner is still present");
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ESRCH") throw error;
  }
}
async function assertReleasedPrecommitAudit(
  control: string,
  plan: Record<string, unknown>,
  selectedToken: string,
  digest: string,
) {
  if (plan.precommit === undefined) return;
  const parent = path.dirname(control);
  if (path.basename(parent) !== "maintenance-transactions-v1")
    throw Error("Precommit maintenance must belong to its exact catalog");
  const previousOffer = snapshotSchema.parse(plan.previousOffer);
  const previous = z.object({ token }).passthrough().parse(plan.previous);
  const precommit = z
    .object({
      finalized: z.literal(true).optional(),
      legacyFinalizedControl: z.literal(true).optional(),
      previousApproval: snapshotSchema.nullable(),
    })
    .passthrough()
    .parse(plan.precommit);
  const former = z
    .object({ capability: z.object({ token }).passthrough() })
    .passthrough()
    .parse(JSON.parse(previousOffer.bytes));
  const stranded = z
    .object({
      interruptedToken: token,
      interruptedDigest: z.string().regex(/^[a-f0-9]{64}$/),
      reviewedRecovery: z.string().regex(/^[a-f0-9]{64}$/),
    })
    .strict()
    .optional()
    .parse(plan.stranded);
  if (precommit.finalized && precommit.previousApproval !== null)
    throw Error("A finalized predecessor cannot retain a staged approval");
  const archive = path.join(
    path.dirname(parent),
    precommit.finalized ? "finalized-maintenance-successors-v1" : "abandoned-daemon-updates-v1",
  );
  await directory(archive);
  const auditBasename =
    precommit.finalized || stranded
      ? `${former.capability.token}-${selectedToken}`
      : former.capability.token;
  const actual = JSON.parse((await read(path.join(archive, `${auditBasename}.json`))).bytes);
  if (
    !equal(actual, {
      schemaVersion: 1,
      reason: precommit.finalized ? "successor-of-finalized-install" : "superseded-before-commit",
      digest,
      successorToken: selectedToken,
      offer: previousOffer,
      stagedApproval: precommit.previousApproval,
      archivedAppliedToken: previous.token,
      ...(precommit.legacyFinalizedControl ? { legacyFinalizedControl: true } : {}),
      ...(stranded ? { stranded } : {}),
    })
  )
    throw Error("Released maintenance predecessor offer evidence changed");
}

async function assertAppExchangeWitness(control: string, replacement: unknown, digest: string) {
  const intentPath = path.join(control, "app-exchange-intent.json");
  const commitPath = path.join(control, "app-exchange-committed.json");
  if (replacement === undefined) {
    if (!(await absent(intentPath)) || !(await absent(commitPath)))
      throw Error("Legacy maintenance contains foreign atomic exchange proof");
    return false;
  }
  if (replacement !== "atomic-exchange-v1") throw Error("Unknown installed app replacement mode");
  const physicalIdentity = z
    .object({ dev: z.string().regex(/^\d+$/), ino: z.string().regex(/^\d+$/) })
    .strict();
  const intentRecord = await read(intentPath);
  const intent = z
    .object({
      schemaVersion: z.literal(1),
      purpose: z.literal("installed-app-exchange"),
      digest: z.literal(digest),
      parent: physicalIdentity,
      original: physicalIdentity,
      candidate: physicalIdentity,
    })
    .strict()
    .parse(JSON.parse(intentRecord.bytes));
  const commit = z
    .object({
      schemaVersion: z.literal(1),
      digest: z.literal(digest),
      intentSha256: z.literal(hash(intentRecord.bytes)),
      repairSource: physicalIdentity,
    })
    .strict()
    .parse(JSON.parse((await read(commitPath)).bytes));
  if (
    intent.original.dev !== intent.parent.dev ||
    intent.candidate.dev !== intent.parent.dev ||
    equal(intent.original, intent.candidate) ||
    equal(commit.repairSource, intent.original) ||
    equal(commit.repairSource, intent.candidate)
  )
    throw Error("Released installed app exchange proof changed");
  return true;
}

async function releasedMaintenanceControl(
  control: string,
  expectedToken?: string,
  purpose: "strict" | "signed-maintenance" = "strict",
  requireOwnerExitForToken?: string | null,
) {
  await assertMaintenanceControlEntries(control);
  const planRecord = await read(path.join(control, "approved-plan.json"));
  const plan = JSON.parse(planRecord.bytes);
  if ((await read(path.join(control, "plan.json"))).bytes !== planRecord.bytes)
    throw Error("Maintenance plan changed");
  const receipt = receiptSchema.parse(
    JSON.parse((await read(path.join(control, "ready.json"))).bytes).receipt,
  );
  const ready = JSON.parse((await read(path.join(control, "ready.json"))).bytes);
  const digest = hash(JSON.stringify(plan));
  const selectedToken = token.parse(plan.approval?.capability?.token);
  if (
    (expectedToken && selectedToken !== expectedToken) ||
    receipt.token !== selectedToken ||
    receipt.revision !== plan.candidate?.revision ||
    !equal(ready.candidate, plan.candidate) ||
    ready.schemaVersion !== 1 ||
    ready.digest !== digest
  )
    throw Error("Maintenance completion identity changed");
  const exchanged = await assertAppExchangeWitness(control, plan.appReplacement, digest);
  const journal = path.join(control, "journal");
  const resolvedPhases = maintenancePhaseNames.map((phase) =>
    exchanged && phase === "backed-up" ? "exchange-prepared" : phase,
  );
  const resolvedNames = resolvedPhases.map(
    (phase, index) => `${String(index).padStart(2, "0")}-${phase}.json`,
  );
  if (!equal((await readdir(journal)).sort(), resolvedNames))
    throw Error("Incomplete maintenance journal");
  for (const [index, phase] of resolvedPhases.entries())
    if (
      !equal(JSON.parse((await read(path.join(journal, resolvedNames[index]!))).bytes), {
        schemaVersion: 1,
        digest,
        phase,
      })
    )
      throw Error("Installed maintenance has not verifiably completed");
  const release = JSON.parse((await read(path.join(control, "release-intent.json"))).bytes);
  if (release.schemaVersion !== 1 || release.digest !== digest)
    throw Error("Maintenance release intent changed");
  await assertReleasedPrecommitAudit(control, plan, selectedToken, digest);
  await assertReleasedMaintenanceOwner(
    control,
    selectedToken,
    digest,
    purpose,
    requireOwnerExitForToken === undefined || requireOwnerExitForToken === selectedToken,
  );
  return { token: selectedToken, receipt, plan, digest, planRecord };
}
async function maintenanceControls(root: string) {
  const legacy = path.join(root, "maintenance-v1"),
    catalog = path.join(root, "maintenance-transactions-v1");
  const controls: Array<{ control: string; token?: string }> = [];
  if (!(await absent(legacy))) controls.push({ control: legacy });
  if (!(await absent(catalog))) {
    await directory(catalog);
    const entries = await readdir(catalog);
    if (entries.length > 1024)
      throw Error("Maintenance history requires a narrower reviewed scope");
    for (const name of entries) {
      token.parse(name);
      controls.push({ control: path.join(catalog, name), token: name });
    }
  }
  return controls;
}
/** Read-only next-transaction admission. Never creates, adopts, archives or releases control state. */
export async function assertInstalledMaintenanceDestination(
  userHome: string,
  nextToken: string,
  previousReceipt: unknown,
  stranded?: {
    interruptedToken: string;
    interruptedDigest: string;
    marker: z.infer<typeof snapshotSchema>;
  },
) {
  token.parse(nextToken);
  const receipt = receiptSchema.parse(previousReceipt),
    root = path.join(userHome, ".paseo-installed");
  await directory(root);
  if (receipt.token === nextToken)
    throw Error("Maintenance token already belongs to the previous transaction");
  const target = path.join(root, "maintenance-transactions-v1", nextToken);
  if (!(await absent(target)))
    throw Error("Maintenance token destination already exists; use exact recovery or replay");
  const seen = new Set<string>();
  for (const entry of await maintenanceControls(root)) {
    const proof = await releasedMaintenanceControl(
      entry.control,
      entry.token,
      "signed-maintenance",
      receipt.token,
    );
    if (seen.has(proof.token)) throw Error("Duplicate maintenance token controls");
    seen.add(proof.token);
    if (proof.token === nextToken) throw Error("Maintenance token conflicts with retained history");
    if (proof.token === receipt.token && !equal(proof.receipt, receipt))
      throw Error("Previous maintenance receipt changed");
  }
  const activation = path.join(receipt.instance.home, ".home-activation-lease-v1");
  const additional = stranded ? [] : [activation];
  if (stranded) {
    const known = snapshotSchema.parse(stranded.marker);
    const marker = z
      .object({
        purpose: z.literal("installed-maintenance"),
        home: z.literal(receipt.instance.home),
        serverId: z.literal(receipt.instance.serverId),
        candidateToken: z.literal(token.parse(stranded.interruptedToken)),
        planDigest: z.literal(stranded.interruptedDigest),
      })
      .passthrough()
      .parse(JSON.parse(known.bytes));
    if (
      marker.candidateToken === nextToken ||
      marker.candidateToken === receipt.token ||
      !/^[a-f0-9]{64}$/.test(marker.planDigest) ||
      !equal(await read(activation), known)
    )
      throw Error("Maintenance destination has foreign or changed stranded activation");
  }
  for (const file of [
    path.join(root, "provision.lock"),
    path.join(root, "daemon-update-v1/handoff.lock"),
    path.join(receipt.instance.home, ".home-migration-pending"),
    ...additional,
  ])
    if (!(await absent(file))) throw Error("Maintenance destination has active transition fences");
}
async function startupMaintenanceControls(root: string, currentToken: string) {
  const catalog = path.join(root, "maintenance-transactions-v1");
  const exact = path.join(catalog, token.parse(currentToken));
  const controls: Array<{ control: string; token: string }> = [];
  if (!(await absent(catalog))) {
    await directory(catalog);
    if (!(await absent(exact))) controls.push({ control: exact, token: currentToken });
  }
  const legacy = path.join(root, "maintenance-v1");
  if (!(await absent(legacy))) {
    await directory(legacy);
    const planFile = path.join(legacy, "approved-plan.json");
    if (!(await absent(planFile))) {
      const plan = JSON.parse((await read(planFile)).bytes);
      if (plan.approval?.capability?.token === currentToken)
        controls.push({ control: legacy, token: currentToken });
    }
  }
  return controls;
}

async function verifyReleasedMaintenance(
  root: string,
  receipt: z.infer<typeof receiptSchema>,
  purpose: "strict" | "signed-maintenance" | "publication" = "strict",
  requiredDigest?: string,
  startupReceiptOnly = false,
  receiptAlreadyFinalized = false,
) {
  for (const name of [".home-activation-lease-v1", ".home-migration-pending"])
    if (!(await absent(path.join(receipt.instance.home, name))))
      throw Error("Installed home transition is pending");
  const seen = new Set<string>();
  let matchingDigest: string | undefined;
  const controls = startupReceiptOnly
    ? await startupMaintenanceControls(root, receipt.token)
    : await maintenanceControls(root);
  for (const entry of controls) {
    // Released predecessors can retain a pre-reboot mount number. The
    // current receipt, its control, and all live fences still match exactly.
    const publishedPurpose = entry.token === receipt.token ? "strict" : "signed-maintenance";
    const controlPurpose = purpose === "publication" ? publishedPurpose : purpose;
    const proof = await releasedMaintenanceControl(
      entry.control,
      entry.token,
      controlPurpose,
      receiptAlreadyFinalized ? null : receipt.token,
    );
    if (purpose === "publication" && !entry.token && proof.token === receipt.token)
      await releasedMaintenanceControl(entry.control, receipt.token, "strict");
    if (seen.has(proof.token)) throw Error("Duplicate maintenance token controls");
    seen.add(proof.token);
    if (proof.token === receipt.token) {
      if (!equal(proof.receipt, receipt)) throw Error("Installed maintenance receipt changed");
      matchingDigest = proof.digest;
    }
  }
  if (
    requiredDigest !== undefined &&
    (!/^[a-f0-9]{64}$/.test(requiredDigest) || matchingDigest !== requiredDigest)
  )
    throw Error("Exact released offline maintenance plan is not present");
}

const directArchiveExpectation = z
  .object({
    token,
    revision,
    version: z.string().min(1),
    sha256: z.string().regex(/^[a-f0-9]{64}$/),
    sha512: z.string().regex(/^[a-f0-9]{128}$/),
  })
  .strict();
const directArchiveCandidate = z
  .object({
    revision,
    version: z.string().min(1),
    digest: z.string().regex(/^[a-f0-9]{64}$/),
    asarSha256: z.string().regex(/^[a-f0-9]{64}$/),
  })
  .strict();
const directArchiveApproval = z
  .object({
    schemaVersion: z.literal(1),
    approved: z.literal(true),
    teamId: z.string().regex(/^[A-Z0-9]{10}$/),
    bundleId: z.literal("sh.paseo.local"),
    candidateDigest: directArchiveExpectation.shape.sha256,
    zipSha512: directArchiveExpectation.shape.sha512,
    capability,
  })
  .strict();
const directArchiveRecordPin = (record: FileSnapshot) => ({
  dev: String(record.dev),
  ino: String(record.ino),
  sha256: hash(record.bytes),
});

function isDirectArchivePlan(plan: Record<string, unknown>) {
  return (
    plan.purpose === "installed-maintenance" &&
    plan.appReplacement === "atomic-exchange-v1" &&
    plan.precommit !== undefined &&
    plan.stranded === undefined
  );
}

/**
 * Read-only identity of an exact native direct maintenance release now running
 * at the official install path. It is not a publisher receipt or a write grant.
 * The operator still verifies the signing identity, original signed producer
 * evidence, ZIP bytes, bundle parity and its own archive writer lease.
 */
export async function readReleasedDirectMaintenanceArchiveAuthority(
  userHome: string,
  expected: z.input<typeof directArchiveExpectation>,
  readLive: () => Promise<CompletedInstalledIdentity | null>,
) {
  const want = directArchiveExpectation.parse(expected);
  const root = path.join(userHome, ".paseo-installed");
  const active = path.join(root, "daemon-update-v1");
  const control = path.join(root, "maintenance-transactions-v1", want.token);
  const appPath = path.join(userHome, "Documents", "Paseo", "Neko Agent.app");
  const approvalPath = path.join(root, "approved-update.json");
  const registrationPath = path.join(root, "daemon.json");
  const pointerPath = path.join(root, "applied-handoff-v1.json");
  const approvedPlanPath = path.join(control, "approved-plan.json");
  const exchangePath = path.join(control, "app-exchange-intent.json");
  const initialRoot = await directory(root);
  const assertIdle = async () => {
    await assertNoPendingFinalization(root);
    await directory(active);
    if ((await readdir(active)).length || !(await absent(path.join(root, "provision.lock"))))
      throw new InstalledUpdateFinalizationBusy();
    await assertInode(root, inode(initialRoot));
  };
  await assertIdle();
  const approved = await read(approvalPath);
  const registration = await read(registrationPath);
  const pointer = await read(pointerPath);
  const liveApproval = directArchiveApproval.parse(JSON.parse(approved.bytes));
  const saved = await retained(userHome);
  const released = await releasedMaintenanceControl(control, want.token);
  const candidate = directArchiveCandidate.parse(released.plan.candidate);
  const exchange = await read(exchangePath);
  const installedApp = await installedBundleDirectory(appPath);
  const installedAppIdentity = { dev: String(installedApp.dev), ino: String(installedApp.ino) };

  if (
    !saved.finalization ||
    !equal(receiptSchema.parse(JSON.parse(pointer.bytes)), saved.receipt) ||
    !equal(released.receipt, saved.receipt) ||
    !isDirectArchivePlan(released.plan) ||
    !equal(released.plan.approval, liveApproval) ||
    !equal(liveApproval.capability, saved.hold) ||
    candidate.revision !== want.revision ||
    candidate.version !== want.version ||
    saved.receipt.token !== want.token ||
    saved.receipt.revision !== want.revision ||
    saved.receipt.instance.version !== want.version ||
    liveApproval.candidateDigest !== want.sha256 ||
    liveApproval.zipSha512 !== want.sha512 ||
    retentionIdentity(saved).candidateDigest !== want.sha256 ||
    !equal(JSON.parse(registration.bytes), registered(saved.receipt.instance)) ||
    !equal(JSON.parse(exchange.bytes).candidate, installedAppIdentity)
  )
    throw Error("Exact released direct maintenance archive authority does not match");

  await verifyReleasedMaintenance(root, saved.receipt, "publication");
  if (!equal(await readLive(), saved.receipt.instance))
    throw Error("Released direct maintenance does not own this live daemon");
  for (const [file, snapshot] of [
    [approvalPath, approved],
    [registrationPath, registration],
    [pointerPath, pointer],
    [approvedPlanPath, released.planRecord],
    [exchangePath, exchange],
  ] as const)
    if (!equal(await read(file), snapshot))
      throw Error("Released direct maintenance authority changed");
  await assertIdle();
  await assertInstalledBundleInode(appPath, inode(installedApp));
  return {
    receipt: saved.receipt,
    candidate,
    planSha256: released.digest,
    deploymentIdentity: { dev: String(initialRoot.dev), ino: String(initialRoot.ino) },
    installedAppIdentity,
    approvalIdentity: directArchiveRecordPin(approved),
    registrationIdentity: directArchiveRecordPin(registration),
    appliedIdentity: directArchiveRecordPin(pointer),
  };
}

/** Read-only authority for ordinary pending replacement over a released
 * native predecessor. The fixed operator must pin the pending publication
 * journal and supply its own liveness/fence assertion before and after reading.
 * Native Apply writes the canonical approval with JSON.stringify(plan.approval)
 * in installed-maintenance.ts; this never reconstructs a loose logical offer. */
export async function readClosedDirectApprovalForSupersession(
  userHome: string,
  expected: z.input<typeof receiptSchema>,
  priorApprovalSha256: string,
  assertOperator: () => Promise<void>,
) {
  const receipt = receiptSchema.parse(expected);
  if (!/^[a-f0-9]{64}$/.test(priorApprovalSha256))
    throw Error("Invalid sealed direct predecessor approval digest");
  const root = path.join(userHome, ".paseo-installed");
  const active = path.join(root, "daemon-update-v1");
  const control = path.join(root, "maintenance-transactions-v1", receipt.token);
  const installedPath = path.join(userHome, "Documents", "Paseo", "Neko Agent.app");
  const assertIdle = async () => {
    await assertNoPendingFinalization(root);
    await directory(active);
    if ((await readdir(active)).length) throw new InstalledUpdateFinalizationBusy();
    await assertOperator();
  };
  await assertIdle();
  const rootPin = inode(await directory(root));
  const appPin = inode(await installedBundleDirectory(installedPath));
  const pointerPath = path.join(root, "applied-handoff-v1.json");
  const pointer = await read(pointerPath);
  const saved = await retained(userHome);
  const released = await releasedMaintenanceControl(control, receipt.token);
  const approval = directArchiveApproval.parse(released.plan.approval);
  const candidate = directArchiveCandidate.parse(released.plan.candidate);
  const exchangePath = path.join(control, "app-exchange-intent.json");
  const exchange = await read(exchangePath);
  const registrationPath = path.join(root, "daemon.json");
  const registration = await read(registrationPath);
  if (
    !saved.finalization ||
    !equal(JSON.parse(pointer.bytes), receipt) ||
    !equal(saved.receipt, receipt) ||
    candidate.revision !== receipt.revision ||
    candidate.version !== receipt.instance.version ||
    !equal(released.receipt, receipt) ||
    !isDirectArchivePlan(released.plan) ||
    hash(JSON.stringify(released.plan.approval)) !== priorApprovalSha256 ||
    !equal(approval.capability, saved.hold) ||
    retentionIdentity(saved).candidateDigest !== approval.candidateDigest ||
    !equal(JSON.parse(registration.bytes), registered(receipt.instance)) ||
    !equal(JSON.parse(exchange.bytes).candidate, {
      dev: String(appPin.dev),
      ino: String(appPin.ino),
    })
  )
    throw Error("Exact sealed direct predecessor approval no longer matches");
  await verifyReleasedMaintenance(root, receipt, "publication");
  await assertIdle();
  await assertInode(root, rootPin);
  await assertInstalledBundleInode(installedPath, appPin);
  if (
    !equal(await read(pointerPath), pointer) ||
    !equal((await retained(userHome)).receipt, receipt) ||
    !equal(await read(registrationPath), registration) ||
    !equal(await read(exchangePath), exchange) ||
    !equal(await read(path.join(control, "approved-plan.json")), released.planRecord)
  )
    throw Error("Released native predecessor changed during replacement review");
  return approval;
}

async function verifyRetained(input: FinalizationInput, root: string, entries: string[]) {
  if (entries.some((name) => name !== "approval.json"))
    throw Error("Orphaned installed update evidence");
  if (
    entries.includes("approval.json") &&
    !equal(
      JSON.parse((await read(path.join(root, "daemon-update-v1/approval.json"))).bytes),
      input.pendingApproval,
    )
  )
    throw Error("A different update approval is still pending");
  const pointer = path.join(root, "applied-handoff-v1.json");
  if (await absent(pointer)) {
    if (input.requireCompletion)
      throw Error("Incomplete installed update has no retained completion proof");
    return false;
  }
  const saved = await retained(input.userHome);
  await verifyAuthority(input, saved.receipt);
  // The retained archive proves this release already crossed the executor-exit
  // boundary. A later PID reuse cannot invalidate a connection-only startup.
  await verifyReleasedMaintenance(
    root,
    saved.receipt,
    "signed-maintenance",
    undefined,
    input.startupReceiptOnly,
    input.startupReceiptOnly === true && input.connectionOnly === true,
  );
  return false;
}

type CompletedArchive = Awaited<ReturnType<typeof completed>>;

function retentionIdentity(saved: CompletedArchive) {
  return {
    token: saved.receipt.token,
    candidateDigest: (
      JSON.parse(saved.snapshots.get("approval.json")!.bytes) as {
        candidateDigest: string;
      }
    ).candidateDigest,
    nextRevision: saved.receipt.revision,
    nextVersion: saved.receipt.instance.version,
  };
}

async function previousCompletedArchive(root: string, current: CompletedArchive) {
  if (!current.finalization) return null;
  const pointer = intentSchema.parse(JSON.parse(current.finalization.bytes)).priorPointer;
  if (!pointer) return null;
  const receipt = receiptSchema.parse(JSON.parse(pointer.bytes));
  if (
    receipt.token === current.receipt.token ||
    receipt.revision !== current.hold.oldRevision ||
    !sameHost(current.hold.original, receipt.instance)
  )
    throw Error("Retention predecessor does not bind to installed lineage");
  const previous = await completed(
    path.join(root, "completed-daemon-updates-v1", receipt.token),
    false,
    "signed-maintenance",
  );
  if (!equal(previous.receipt, receipt) || !previous.finalization)
    throw Error("Retention predecessor has no verified archived finalization");
  return previous;
}

async function verifyRetainedCandidate(root: string, saved: CompletedArchive) {
  const id = retentionIdentity(saved);
  await resolveInstalledVersionArchive({
    updaterRoot: root,
    expected: {
      token: id.token,
      version: id.nextVersion,
      revision: id.nextRevision,
      sha256: id.candidateDigest,
    },
  });
}

/** Readiness projection only. Never launch from a merely active completed slot. */
export async function readActiveInstalledServiceRestartForReadiness(
  userHome: string,
  current: z.infer<typeof identity>,
): Promise<InstalledServiceRestartBinding> {
  const root = path.join(userHome, ".paseo-installed");
  const active = path.join(root, "daemon-update-v1");
  const registration = await read(path.join(root, "daemon.json"));
  const lock = path.join(active, "handoff.lock");
  const hasLock = !(await absent(lock));
  if (hasLock) await directory(lock);
  const saved = await completed(active, hasLock);
  if (
    !equal(saved.receipt.instance, current) ||
    !equal(JSON.parse(registration.bytes), registered(current)) ||
    !equal(await read(path.join(root, "daemon.json")), registration)
  ) {
    throw Error("Installed service readiness does not own this replacement");
  }
  return {
    schemaVersion: 1,
    candidateDigest: retentionIdentity(saved).candidateDigest,
    capability: saved.hold,
  };
}

/** The ordinary signed update was finalized and released for this exact running
 * replacement. This is deliberately read-only and cannot grant update authority. */
export async function readFinalizedInstalledServiceRestart(
  userHome: string,
  current: z.infer<typeof identity>,
): Promise<InstalledServiceRestartBinding> {
  const root = path.join(userHome, ".paseo-installed");
  const active = path.join(root, "daemon-update-v1");
  const verifyIdle = async () => {
    await directory(active);
    if (!(await absent(path.join(root, "provision.lock"))) || (await readdir(active)).length)
      throw new InstalledUpdateFinalizationBusy();
  };
  await verifyIdle();
  const saved = await readFinalizedInstalledHandoff(userHome);
  if (!saved.finalization || !equal(saved.receipt.instance, current))
    throw Error("Finalized update does not own this running replacement");
  await verifyReleasedMaintenance(root, saved.receipt);
  await verifyRetainedCandidate(root, saved);
  await verifyIdle();
  const after = await readFinalizedInstalledHandoff(userHome);
  if (!equal(after.receipt, saved.receipt) || !equal(after.hold, saved.hold))
    throw Error("Finalized installed service restart authority changed");
  return {
    schemaVersion: 1,
    candidateDigest: retentionIdentity(saved).candidateDigest,
    capability: saved.hold,
  };
}

async function installedRetentionAuthority(input: FinalizationInput, registeredRestart = false) {
  if (input.connectionOnly || input.resumeDigest || !input.requireCompletion) return null;
  const root = path.join(input.userHome, ".paseo-installed");
  const saved = registeredRestart
    ? await readInstalledMaintenancePredecessor(input.userHome)
    : await readFinalizedInstalledHandoff(input.userHome);
  const current = retentionIdentity(saved);
  if (
    !equal(input.pendingApproval, {
      schemaVersion: 1,
      candidateDigest: current.candidateDigest,
      capability: saved.hold,
    })
  )
    throw Error("Retention approval is not the currently installed offer");

  async function verifyIdle() {
    await assertNoPendingFinalization(root);
    const transaction = path.join(root, "daemon-update-v1");
    await directory(transaction);
    if (!(await absent(path.join(root, "provision.lock"))) || (await readdir(transaction)).length)
      throw new InstalledUpdateFinalizationBusy();
    const active = await retained(
      input.userHome,
      registeredRestart ? "signed-maintenance" : "strict",
    );
    if (!equal(active.receipt, saved.receipt)) throw Error("Retention pointer changed");
    await verifyAuthority(input, active.receipt, registeredRestart);
    await verifyReleasedMaintenance(root, active.receipt, "signed-maintenance");
  }

  await verifyIdle();
  return { root, saved, current, verifyIdle };
}

type RetentionIdentity = ReturnType<typeof retentionIdentity>;

function canRetireVersion(current: RetentionIdentity, prior: RetentionIdentity) {
  return Boolean(
    current.token !== prior.token &&
    current.candidateDigest !== prior.candidateDigest &&
    current.nextRevision !== prior.nextRevision &&
    valid(current.nextVersion) &&
    valid(prior.nextVersion) &&
    lte(prior.nextVersion, current.nextVersion),
  );
}

async function* retentionLineage(root: string, current: CompletedArchive) {
  const seen = new Set([current.receipt.token]);
  let cursor = current;
  while (seen.size <= 512) {
    const previous = await previousCompletedArchive(root, cursor);
    if (!previous) return;
    if (seen.has(previous.receipt.token))
      throw Error("Installed retention lineage contains a cycle");
    seen.add(previous.receipt.token);
    yield previous;
    cursor = previous;
  }
  throw Error("Installed retention lineage exceeded its proof budget");
}

/** List only historically applied lower/equal versions on the exact installed lineage. */
export async function listInstalledRetentionCandidates(
  input: FinalizationInput,
  onUncertainLineage?: (error: unknown) => void,
) {
  const auth = await installedRetentionAuthority(input);
  if (!auth) return [];
  const candidates = [];
  try {
    for await (const archive of retentionLineage(auth.root, auth.saved)) {
      const archived = retentionIdentity(archive);
      if (canRetireVersion(auth.current, archived))
        candidates.push({ schemaVersion: 1 as const, current: auth.current, retired: archived });
    }
  } catch (error: unknown) {
    // A missing/broken link cannot authorize anything beyond it; valid nearer
    // items still get their own full proof and must not be stranded indefinitely.
    onUncertainLineage?.(error);
  }
  await auth.verifyIdle();
  return candidates;
}

function sameCompletedArchive(actual: CompletedArchive, expected: CompletedArchive) {
  return (
    equal(actual.receipt, expected.receipt) &&
    equal(actual.hold, expected.hold) &&
    equal(actual.finalization, expected.finalization) &&
    equal(actual.snapshots, expected.snapshots)
  );
}

interface ArchiveHistoryPage {
  after: string | null;
  limit: number;
  strictOlder?: boolean;
  registeredRestart?: boolean;
}
function validateArchiveHistoryPage(page?: ArchiveHistoryPage) {
  if (!page) return;
  if (
    !Number.isSafeInteger(page.limit) ||
    page.limit < 1 ||
    page.limit > 32 ||
    (page.after !== null && !token.safeParse(page.after).success)
  )
    throw Error("Invalid installed archive retirement page");
}

async function readArchiveHistoryPage(
  root: string,
  saved: CompletedArchive,
  current: RetentionIdentity,
  page?: ArchiveHistoryPage,
) {
  let directPredecessor: RetentionIdentity | null = null;
  const historical: RetentionIdentity[] = [];
  const historicalProofs = new Map<string, CompletedArchive>();
  let first = true;
  let previous = saved;
  const archivedEdges = new Map<string, CompletedArchive>();
  let afterMatched = !page?.after;
  let nextHistorical: string | null = null;
  try {
    for await (const ancestor of retentionLineage(root, saved)) {
      const successor = previous;
      previous = ancestor;
      const former = retentionIdentity(ancestor);
      const eligible = canRetireVersion(current, former);
      if (first && eligible && !page?.after) {
        directPredecessor = Object.freeze(former);
        historicalProofs.set(former.token, ancestor);
      }
      first = false;
      if (!eligible || (page?.strictOlder && !lt(former.nextVersion, current.nextVersion)))
        continue;
      if (!afterMatched) {
        afterMatched = former.token === page?.after;
        continue;
      }
      if (page && historical.length === page.limit) {
        nextHistorical = historical.at(-1)!.token;
        break;
      }
      historical.push(Object.freeze(former));
      historicalProofs.set(former.token, ancestor);
      if (successor !== saved) archivedEdges.set(former.token, successor);
    }
  } catch {
    // Invalid deep lineage can only terminate this verified prefix.
  }
  return { directPredecessor, historical, historicalProofs, archivedEdges, nextHistorical };
}

/**
 * Read-only plan for already finalized legacy payloads, never a deletion grant.
 * Require the signed confirmed versioned head and archive authority first.
 * Historical approvals carry SHA256 only; no forged/derived SHA512 authorization.
 */
export async function inspectFinalizedHistoricalLegacyZips(
  input: FinalizationInput,
  observeUse: HistoricalLegacyUse,
  onUncertain?: (error: unknown) => void,
): Promise<HistoricalLegacyInspection[]> {
  const auth = await installedRetentionAuthority(input);
  if (!auth || !valid(auth.current.nextVersion)) return [];
  const { root, current, saved } = auth;
  const approvalFile = path.join(root, "approved-update.json");
  const approval = await read(approvalFile);
  const offer = JSON.parse(approval.bytes);
  if (
    offer?.schemaVersion !== 1 ||
    offer.approved !== true ||
    offer.bundleId !== "sh.paseo.local" ||
    offer.candidateDigest !== current.candidateDigest ||
    !/^[a-f0-9]{128}$/.test(offer.zipSha512 ?? "") ||
    !equal(offer.capability, saved.hold)
  )
    throw Error("Historical ZIP inventory requires the exact installed approval");
  const currentArchive = await resolveInstalledVersionArchive({
    updaterRoot: root,
    expected: {
      token: current.token,
      version: current.nextVersion,
      revision: current.nextRevision,
      sha256: current.candidateDigest,
      sha512: offer.zipSha512,
    },
  });
  if (currentArchive.storage !== "versioned") return [];
  const observed = [];
  try {
    for await (const archive of retentionLineage(root, saved)) {
      const old = retentionIdentity(archive);
      if (!canRetireVersion(current, old) || !lt(old.nextVersion, current.nextVersion)) continue;
      try {
        const item = await inspectHistoricalLegacyZipOnly(
          root,
          {
            token: old.token,
            version: old.nextVersion,
            revision: old.nextRevision,
            sha256: old.candidateDigest,
          },
          observeUse,
        );
        if (item) observed.push(item);
      } catch (error) {
        onUncertain?.(error);
      }
    }
  } catch (error) {
    // Unknown predecessor cannot authorize anything beyond that link.
    onUncertain?.(error);
  }
  await auth.verifyIdle();
  await currentArchive.assertReferenceUnchanged();
  await assertSnapshot(approvalFile, approval);
  return observed;
}

const retirementFenceSchema = z
  .object({
    purpose: z.literal("installed-archive-retirement-v1"),
    nonce: z.string().uuid(),
    role: z.enum(["provision", "handoff"]),
    owner: ownerSchema,
    token,
    approvalDigest: z.string().regex(/^[a-f0-9]{64}$/),
  })
  .strict();

function retirementFenceStage(root: string, nonce: string, role: string) {
  return path.join(root, `.retirement-fence-${nonce}-${role}.json`);
}

/** Recover only our two atomically published lock records. Empty legacy locks,
 * active handoffs and any uncertain owner remain outside startup recovery. */
export async function recoverInterruptedArchiveRetirement(userHome: string) {
  const root = path.join(userHome, ".paseo-installed");
  if (await absent(root)) return;
  await directory(root);
  const active = path.join(root, "daemon-update-v1");
  const provision = path.join(root, "provision.lock");
  const handoff = path.join(active, "handoff.lock");
  const provisionInfo = await lstat(provision).catch((error: NodeJS.ErrnoException) => {
    if (error.code === "ENOENT") return null;
    throw error;
  });
  if (!provisionInfo?.isFile()) return;
  async function load(file: string) {
    const fd = await open(file, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
    try {
      const st = await fd.stat();
      if (
        !st.isFile() ||
        st.uid !== process.getuid!() ||
        (st.mode & 0o777) !== 0o600 ||
        st.size > 4096 ||
        st.nlink > 2
      )
        return null;
      const bytes = await fd.readFile("utf8");
      let value: unknown;
      try {
        value = JSON.parse(bytes);
      } catch {
        return null;
      }
      const parsed = retirementFenceSchema.safeParse(value);
      if (!parsed.success) return null;
      const record = parsed.data;
      const stage = retirementFenceStage(root, record.nonce, record.role);
      const aliases = [file, stage];
      const snapshot = await ownedRecord(file, aliases);
      if (snapshot.bytes !== bytes || !equal(inode(st), inode(snapshot)))
        throw Error("Archive retirement fence changed");
      return { record, stage, aliases, snapshot, file };
    } finally {
      await fd.close();
    }
  }
  const first = await load(provision);
  if (!first || first.record.role !== "provision") return;
  await assertNoPendingFinalization(root);
  await directory(active);
  const entries = await readdir(active);
  if (entries.some((name) => name !== "handoff.lock")) return;
  const second = entries.length ? await load(handoff) : null;
  if (entries.length && (!second || !equal(second.record, { ...first.record, role: "handoff" })))
    return;
  const ownerIsGone = async () => {
    const result = await systemProcesses.inspect(first.record.owner.pid);
    const executable = /^(.*?\/Contents\/MacOS\/Neko Agent)(?: |$)/.exec(
      first.record.owner.commandLine,
    )?.[1];
    if (result.status === "alive") {
      if (
        process.platform !== "darwin" ||
        !executable ||
        !isReassignedReleasedMaintenancePid(
          {
            ...first.record.owner,
            executable,
          },
          result,
        )
      )
        return;
    } else if (result.status === "not-found") {
      try {
        process.kill(first.record.owner.pid, 0);
        return;
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== "ESRCH") return;
      }
    } else return;
    return true;
  };
  if (!(await ownerIsGone())) return;
  const saved = await retained(userHome, "signed-maintenance");
  if (
    !saved.finalization ||
    saved.receipt.token !== first.record.token ||
    hash((await read(path.join(root, "approved-update.json"))).bytes) !==
      first.record.approvalDigest
  )
    return;
  await verifyReleasedMaintenance(root, saved.receipt, "signed-maintenance");
  await assertNoPendingFinalization(root);
  // Only reclaim a retirement (never a publisher or native reader) lease
  // bound to this exact now-dead owner and installed receipt.
  if (second) {
    const releaseVerifiedLease = async () => {
      const lease = path.join(root, ".version-archive-exclusive-v1.lock");
      const info = await lstat(lease).catch((error: NodeJS.ErrnoException) => {
        if (error.code === "ENOENT") return null;
        throw error;
      });
      if (
        info?.isFile() &&
        !info.isSymbolicLink() &&
        info.uid === process.getuid!() &&
        (info.mode & 0o777) === 0o600 &&
        info.size <= 4096 &&
        info.nlink <= 2
      ) {
        const fd = await open(
          lease,
          constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK,
        );
        try {
          const st = await fd.stat();
          if (!st.isFile() || !equal(inode(info), inode(st)))
            throw Error("Retirement lease changed");
          let value: unknown;
          const bytes = await fd.readFile("utf8");
          try {
            value = JSON.parse(bytes);
          } catch {
            value = null;
          }
          const proof = z
            .object({
              schemaVersion: z.literal(1),
              nonce: z.string().uuid(),
              ownerPid: z.literal(first.record.owner.pid),
              deploymentIdentity: z.object({ dev: z.string(), ino: z.string() }).strict(),
              operation: z
                .object({
                  kind: z.literal("retire"),
                  currentToken: z.literal(saved.receipt.token),
                  installedRevision: z.literal(saved.receipt.revision),
                  approvalDigest: z.literal(first.record.approvalDigest),
                })
                .strict(),
            })
            .strict()
            .safeParse(value);
          const rootIdentity = await lstat(root, { bigint: true });
          if (
            proof.success &&
            equal(proof.data.deploymentIdentity, {
              dev: String(rootIdentity.dev),
              ino: String(rootIdentity.ino),
            })
          ) {
            const stage = path.join(root, `.retirement-lease-${proof.data.nonce}.json`);
            const aliases = [lease, stage];
            const snap = { ...inode(st), bytes };
            await assertOwnedRecord(lease, snap, aliases);
            if (await sameInode(stage, snap)) await unlink(stage);
            await assertOwnedRecord(lease, snap, aliases);
            await unlink(lease);
            await sync(root);
          }
        } finally {
          await fd.close();
        }
      }
    };
    await releaseVerifiedLease();
  }
  // Provision remains held until the handoff fence has been safely released.
  for (const item of [second, first]) {
    if (!item) continue;
    await assertOwnedRecord(item.file, item.snapshot, item.aliases);
    if (await sameInode(item.stage, item.snapshot)) await unlink(item.stage);
    await assertOwnedRecord(item.file, item.snapshot, item.aliases);
    await unlink(item.file);
    await sync(path.dirname(item.file));
  }
}

/** Main-owned, post-Apply authority. The consumer must obtain the archive
 * lease inside this callback, never before these official fences. This is not
 * an unattended cleanup trigger or an authorization to remove files. */
export async function withInstalledVersionRetirementFence<T>(
  input: FinalizationInput,
  runOperation: (authority: {
    root: string;
    deploymentIdentity: { dev: string; ino: string };
    approvalDigest: string;
    currentZipSha512: string;
    current: RetentionIdentity;
    directPredecessor: RetentionIdentity | null;
    olderLegacyHistory: readonly RetentionIdentity[];
    historical: readonly RetentionIdentity[];
    nextHistorical: string | null;
    assertCurrent(): Promise<void>;
    assertHistorical(identity: RetentionIdentity): Promise<void>;
    readDirectMaintenancePredecessor(identity: RetentionIdentity): Promise<{
      planSha256: string;
      approval: z.infer<typeof directArchiveApproval>;
      candidate: z.infer<typeof directArchiveCandidate>;
    }>;
    archivedSuccessor(identity: RetentionIdentity): string | null;
    assertArchivedEdge(identity: RetentionIdentity, successorToken: string): Promise<void>;
  }) => Promise<T>,
  page?: ArchiveHistoryPage,
): Promise<T | null> {
  validateArchiveHistoryPage(page);
  const registeredRestart = page?.strictOlder === true && page?.registeredRestart === true;
  const auth = await installedRetentionAuthority(input, registeredRestart);
  if (!auth || !auth.saved.finalization) return null;
  const { root, current, saved } = auth;
  const rootIdentity = inode(await directory(root));
  const rootExact = await lstat(root, { bigint: true });
  const deploymentIdentity = { dev: String(rootExact.dev), ino: String(rootExact.ino) };
  const active = path.join(root, "daemon-update-v1");
  const activeIdentity = inode(await directory(active));
  const approval = path.join(root, "approved-update.json");
  const approved = await read(approval);
  const localOffer = z
    .object({
      schemaVersion: z.literal(1),
      approved: z.literal(true),
      teamId: z.string().regex(/^[A-Z0-9]{10}$/),
      bundleId: z.literal("sh.paseo.local"),
      candidateDigest: z.string().regex(/^[a-f0-9]{64}$/),
      zipSha512: z.string().regex(/^[a-f0-9]{128}$/),
      capability,
    })
    .strict()
    .parse(JSON.parse(approved.bytes));
  if (
    !equal(localOffer.capability, saved.hold) ||
    localOffer.candidateDigest !== current.candidateDigest
  )
    throw Error("Installed archive retirement offer changed");
  const provision = path.join(root, "provision.lock");
  const handoff = path.join(active, "handoff.lock");
  const fences: Array<{ name: string; snapshot: FileSnapshot; aliases: string[] }> = [];
  const nonce = randomUUID();
  const owner = await currentOwner({});
  const approvalDigest = hash(approved.bytes);
  let activeScope = false;
  async function acquire(name: string, role: "provision" | "handoff") {
    const stage = retirementFenceStage(root, nonce, role);
    const record = retirementFenceSchema.parse({
      purpose: "installed-archive-retirement-v1",
      nonce,
      role,
      owner,
      token: current.token,
      approvalDigest,
    });
    await publish(stage, JSON.stringify(record));
    const snapshot = await read(stage);
    const aliases = [name, stage];
    try {
      await link(stage, name).catch((error: NodeJS.ErrnoException) => {
        if (error.code === "EEXIST") throw new InstalledUpdateFinalizationBusy();
        throw error;
      });
      fences.push({ name, snapshot, aliases });
      await sync(path.dirname(name));
    } finally {
      await assertOwnedRecord(stage, snapshot, aliases);
      await unlink(stage);
      await sync(root);
    }
  }
  async function assertFences() {
    if (!activeScope || fences.length !== 2)
      throw Error("Installed archive retirement fence is not held");
    await assertInode(root, rootIdentity);
    await assertInode(active, activeIdentity);
    await assertNoPendingFinalization(root);
    for (const fence of fences) await assertOwnedRecord(fence.name, fence.snapshot, fence.aliases);
    if (!equal(await readdir(active), ["handoff.lock"]))
      throw new InstalledUpdateFinalizationBusy();
    await assertSnapshot(approval, approved);
  }
  async function assertCurrent() {
    await assertFences();
    const observed = await retained(
      input.userHome,
      registeredRestart ? "signed-maintenance" : "strict",
    );
    if (
      !equal(observed.receipt, saved.receipt) ||
      !equal(observed.hold, saved.hold) ||
      !equal(observed.finalization, saved.finalization)
    )
      throw Error("Installed archive retirement finalization changed");
    await verifyAuthority(input, observed.receipt, registeredRestart);
    await verifyReleasedMaintenance(root, observed.receipt, "signed-maintenance");
    await assertFences();
  }
  try {
    // Both names are shared with the real provisioner, finalizer and native GUI
    // Apply; nothing is acquired if the signed/live finalized authority failed.
    await acquire(provision, "provision");
    await acquire(handoff, "handoff");
    activeScope = true;
    await assertCurrent();
    const { directPredecessor, historical, historicalProofs, archivedEdges, nextHistorical } =
      await readArchiveHistoryPage(root, saved, current, page);
    await assertCurrent();
    async function assertHistorical(target: RetentionIdentity) {
      await assertFences();
      const old = historicalProofs.get(target.token);
      if (!old || !equal(retentionIdentity(old), target))
        throw Error("Historical archive is outside the proved retirement lineage");
      // Verify the entire selected path again, stopping at the selected token;
      // no trusting a same-named directory or jumping over changed controls.
      for await (const ancestor of retentionLineage(
        root,
        await retained(input.userHome, registeredRestart ? "signed-maintenance" : "strict"),
      )) {
        if (ancestor.receipt.token !== target.token) continue;
        if (sameCompletedArchive(ancestor, old)) return;
        break;
      }
      throw Error("Historical retirement archive changed");
    }
    return await runOperation({
      root,
      deploymentIdentity: Object.freeze(deploymentIdentity),
      approvalDigest: hash(approved.bytes),
      currentZipSha512: localOffer.zipSha512,
      current: Object.freeze(current),
      directPredecessor,
      olderLegacyHistory: Object.freeze(
        historical.filter((old) => lt(old.nextVersion, current.nextVersion)),
      ),
      historical: Object.freeze(historical),
      nextHistorical,
      assertCurrent,
      archivedSuccessor(target) {
        const prior = historicalProofs.get(target.token);
        const successor = archivedEdges.get(target.token);
        return prior && successor && equal(retentionIdentity(prior), target)
          ? successor.receipt.token
          : null;
      },
      async assertArchivedEdge(target, successorToken) {
        await assertFences();
        const predecessor = historicalProofs.get(target.token);
        const successor = archivedEdges.get(target.token);
        if (
          !predecessor ||
          !successor ||
          successor.receipt.token !== successorToken ||
          !equal(retentionIdentity(predecessor), target)
        )
          throw Error("Historical legacy retirement is outside the enrolled finalized edge");
        let previous: CompletedArchive = await retained(
          input.userHome,
          registeredRestart ? "signed-maintenance" : "strict",
        );
        for await (const item of retentionLineage(root, previous)) {
          if (item.receipt.token === target.token) {
            if (
              sameCompletedArchive(item, predecessor) &&
              sameCompletedArchive(previous, successor)
            )
              return;
            break;
          }
          previous = item;
        }
        throw Error("Archived legacy successor edge changed");
      },
      assertHistorical,
      async readDirectMaintenancePredecessor(target) {
        // Only the exact immediately preceding native release can supply
        // historical producer custody. Never infer from a workspace pathname.
        if (
          !directPredecessor ||
          !equal(directPredecessor, target) ||
          !lt(target.nextVersion, current.nextVersion)
        )
          throw Error("Historical direct producer does not precede this finalized successor");
        await assertCurrent();
        await assertHistorical(target);
        const old = historicalProofs.get(target.token)!;
        const control = path.join(root, "maintenance-transactions-v1", target.token);
        const released = await releasedMaintenanceControl(control, target.token);
        const historicApproval = directArchiveApproval.parse(released.plan.approval);
        const candidate = directArchiveCandidate.parse(released.plan.candidate);
        if (
          !isDirectArchivePlan(released.plan) ||
          !equal(released.receipt, old.receipt) ||
          !equal(historicApproval.capability, old.hold) ||
          historicApproval.candidateDigest !== target.candidateDigest ||
          candidate.revision !== target.nextRevision ||
          candidate.version !== target.nextVersion
        )
          throw Error("Historical direct producer approval changed");
        await assertCurrent();
        await assertHistorical(target);
        if (!equal(await read(path.join(control, "approved-plan.json")), released.planRecord))
          throw Error("Historical direct producer plan changed");
        return { planSha256: released.digest, approval: historicApproval, candidate };
      },
    });
  } finally {
    activeScope = false;
    // Never remove a substituted/unknown fence. On unconfirmed ownership keep
    // the remaining official fences instead of letting an ambiguous writer in.
    for (let i = fences.length - 1; i >= 0; i -= 1) {
      const fence = fences[i]!;
      await assertOwnedRecord(fence.name, fence.snapshot, fence.aliases);
      await unlink(fence.name);
      await sync(path.dirname(fence.name));
    }
  }
}

/** Emits identities only; ZIPs and rollback/handoff records are never retired. */
export async function recordInstalledRetentionEligibility(
  input: FinalizationInput,
  retiredToken?: string,
) {
  const auth = await installedRetentionAuthority(input);
  if (!auth) return null;
  const { root, saved, current, verifyIdle } = auth;
  let previous: CompletedArchive | null = null;
  if (retiredToken) {
    for await (const candidate of retentionLineage(root, saved)) {
      if (candidate.receipt.token === retiredToken) {
        previous = candidate;
        break;
      }
    }
  } else {
    previous = await previousCompletedArchive(root, saved);
  }
  if (!previous) return null;
  const receipt = {
    schemaVersion: 1,
    current,
    retired: retentionIdentity(previous),
  };
  if (!canRetireVersion(receipt.current, receipt.retired)) return null;

  // Confirm replacement and former build before emitting producer-scratch eligibility.
  // This proof does not mutate either installed candidate or its handoff data.
  await verifyRetainedCandidate(root, saved);
  await verifyRetainedCandidate(root, previous);
  await verifyIdle();

  const catalog = path.join(root, "retention-eligibility-v1");
  await mkdir(catalog, { mode: 0o700 }).catch((error) => {
    if (error.code !== "EEXIST") throw error;
  });
  await directory(catalog);
  await sync(root);
  const key = retiredToken ? `${current.token}--${receipt.retired.token}` : current.token;
  const file = path.join(catalog, `${key}.json`);
  const bytes = JSON.stringify(receipt);
  if (await absent(file)) {
    const stage = path.join(catalog, `.receipt-${randomUUID()}`);
    await publish(stage, bytes);
    try {
      await verifyIdle();
      await link(stage, file).catch((error) => {
        if (error.code !== "EEXIST") throw error;
      });
    } finally {
      await unlink(stage);
      await sync(catalog);
    }
  }
  if ((await read(file)).bytes !== bytes) throw Error("Conflicting retention eligibility");
  return receipt;
}

/** Read-only eligibility for a released native handoff whose daemon exited before GUI finalization. */
export async function inspectReleasedOfflineCompletion(
  input: FinalizationInput & { releasedOfflineRecovery: { token: string; planDigest: string } },
  ports: InstalledFinalizationPorts,
) {
  const root = path.join(input.userHome, ".paseo-installed");
  await directory(root);
  await assertNoPendingFinalization(root);
  if (
    input.connectionOnly ||
    input.resumeDigest ||
    !(await absent(path.join(root, "provision.lock")))
  )
    throw Error("Released offline inspection requires an idle finalization boundary");
  const before = await completed(path.join(root, "daemon-update-v1"));
  await verifyAuthority(input, before.receipt, false, ports);
  await verifyReleasedMaintenance(
    root,
    before.receipt,
    "signed-maintenance",
    input.releasedOfflineRecovery.planDigest,
    input.startupReceiptOnly,
  );
  return before.receipt;
}

/** A missing native control belongs to the ordinary signed update path, not offline recovery. */
export async function resolveStartupReleasedOfflineCompletion(
  input: FinalizationInput,
  expectedToken: string,
  ports: InstalledFinalizationPorts,
) {
  const root = path.join(input.userHome, ".paseo-installed");
  await directory(root);
  const controls = await startupMaintenanceControls(root, expectedToken);
  if (controls.length === 0) return null;
  if (controls.length !== 1) throw Error("Duplicate startup maintenance token controls");
  const plan = await read(path.join(controls[0]!.control, "approved-plan.json"));
  const offline = {
    ...input,
    startupReceiptOnly: true as const,
    releasedOfflineRecovery: { token: expectedToken, planDigest: hash(plan.bytes) },
  };
  await inspectReleasedOfflineCompletion(offline, ports);
  return offline;
}

/** Existing main-only completion path. An interrupted intent is resumed only by
 * its reviewed digest and an exclusive host idle/consumer proof. */
export async function finalizeCompletedInstalledUpdate(
  input: FinalizationInput,
  ports: InstalledFinalizationPorts = {},
) {
  const root = path.join(input.userHome, ".paseo-installed");
  await directory(root);
  if (running.has(root)) throw new InstalledUpdateFinalizationBusy();
  running.add(root);
  try {
    return await finalizeOwned(input, ports, root);
  } finally {
    running.delete(root);
  }
}
async function finalizeOwned(
  input: FinalizationInput,
  ports: InstalledFinalizationPorts,
  root: string,
) {
  const intentFile = path.join(root, intentName);
  if (!(await absent(intentFile))) {
    if (input.connectionOnly || !input.resumeDigest)
      throw Error(
        "Installed finalization interrupted; review intent and explicitly supply resumeDigest",
      );
    const { snapshot, intent } = await loadIntent(root, intentFile);
    if (hash(snapshot.bytes) !== input.resumeDigest)
      throw Error("Finalization resume digest changed");
    await assertFormerOwner(intent.owner, ports);
    return recover(input, ports, root, intent, snapshot);
  }
  if (input.resumeDigest) return recoverCompleted(input, ports, root);
  await assertNoPendingFinalization(root);
  if (!(await absent(path.join(root, "provision.lock"))))
    throw new InstalledUpdateFinalizationBusy();
  const active = path.join(root, "daemon-update-v1");
  await directory(active);
  const entries = await readdir(active);
  if (!entries.includes("hold.json")) return verifyRetained(input, root, entries);
  const before = await completed(active);
  await verifyAuthority(input, before.receipt, false, ports);
  await verifyReleasedMaintenance(
    root,
    before.receipt,
    "signed-maintenance",
    input.releasedOfflineRecovery?.planDigest,
    input.startupReceiptOnly,
  );
  if (input.connectionOnly) return false;
  return begin(input, ports, root, before);
}

async function begin(
  input: FinalizationInput,
  ports: InstalledFinalizationPorts,
  root: string,
  before: Awaited<ReturnType<typeof completed>>,
) {
  const nonce = randomUUID(),
    owner = await currentOwner(ports);
  const stage = stagePath(root, { nonce });
  let published = false;
  try {
    await mkdir(stage, { mode: 0o700 });
    await sync(root);
    await ports.checkpoint?.("stage-created");
    const stageIdentity = inode(await directory(stage));
    await mkdir(path.join(stage, "active"), { mode: 0o700 });
    await sync(stage);
    await ports.checkpoint?.("stage-active-created");
    for (const role of fenceRoles) {
      await publish(
        path.join(stage, role),
        JSON.stringify({ version: 1, purpose: "installed-finalization", nonce, role, owner }),
        ports,
        `stage-${role}`,
      );
    }
    await publish(
      path.join(stage, "pointer"),
      JSON.stringify(before.receipt),
      ports,
      "stage-pointer",
    );
    const fences = {
      handoff: await read(path.join(stage, "handoff")),
      provision: await read(path.join(stage, "provision")),
    };
    for (const role of fenceRoles)
      await publish(
        path.join(stage, `release-${role}`),
        JSON.stringify({
          version: 1,
          purpose: "installed-finalization-release",
          nonce,
          role,
          fence: fences[role],
        }),
        ports,
        `stage-release-${role}`,
      );
    const parent = path.join(root, "completed-daemon-updates-v1");
    await mkdir(parent, { mode: 0o700 }).catch((error) => {
      if (error.code !== "EEXIST") throw error;
    });
    await directory(parent);
    await sync(root);
    if (!(await absent(path.join(parent, before.receipt.token))))
      throw Error("Completed update archive already exists");
    const pointer = path.join(root, "applied-handoff-v1.json");
    const priorPointer = (await absent(pointer)) ? null : await read(pointer);
    const verifyPriorPointer = async () => {
      if (priorPointer) {
        try {
          await retained(input.userHome);
        } catch (error) {
          if (
            (error as NodeJS.ErrnoException | null)?.code !== "PASEO_ARCHIVED_UPDATE_DEVICE_CHANGED"
          )
            throw error;
          const prior = await retained(input.userHome, "signed-maintenance");
          if (
            prior.receipt.revision !== before.hold.oldRevision ||
            !sameHost(prior.receipt.instance, before.hold.original) ||
            !equal(await read(pointer), priorPointer)
          )
            throw Error("Historical predecessor does not bind to the verified successor", {
              cause: error,
            });
        }
      }
    };
    await verifyPriorPointer();
    const check = await completed(path.join(root, "daemon-update-v1"));
    for (const name of names)
      if (!equal(check.snapshots.get(name), before.snapshots.get(name)))
        throw Error("Completed update changed during staging");
    const rootIdentity = inode(await directory(root));
    const volumeUuid = await readInstalledArchiveVolume(root, rootIdentity.dev);
    if ((await directory(root)).dev !== rootIdentity.dev)
      throw Error("Installed volume changed during finalization");
    const intent: FinalizationIntent = {
      version: 1,
      nonce,
      owner,
      receipt: before.receipt,
      registration: await read(path.join(root, "daemon.json")),
      records: Object.fromEntries(before.snapshots) as FinalizationIntent["records"],
      root: rootIdentity,
      ...(volumeUuid ? { volumeUuid } : {}),
      archiveParent: inode(await directory(parent)),
      active: inode(await directory(path.join(root, "daemon-update-v1"))),
      replacement: inode(await directory(path.join(stage, "active"))),
      stage: stageIdentity,
      ...fences,
      release: {
        handoff: await read(path.join(stage, "release-handoff")),
        provision: await read(path.join(stage, "release-provision")),
      },
      pointer: await read(path.join(stage, "pointer")),
      priorPointer,
    };
    await publish(path.join(stage, "intent"), JSON.stringify(intent), ports, "stage-intent");
    await read(path.join(stage, "intent"));
    await ports.checkpoint?.("before-intent-publication");
    await link(path.join(stage, "intent"), path.join(root, intentName));
    published = true;
    await ports.checkpoint?.("intent-linked");
    await sync(root);
    await ports.checkpoint?.("intent");
    await applyIntent(
      input,
      ports,
      root,
      intent,
      (await loadIntent(root, path.join(root, intentName))).snapshot,
    );
    return true;
  } catch (error) {
    if (!published)
      throw Error(
        `Finalization private staging retained at ${stage}; no shared authority lock was installed`,
        { cause: error },
      );
    throw error;
  }
}

const claimSchema = z
  .object({
    digest: z.string().regex(/^[a-f0-9]{64}$/),
    token: z.string().uuid(),
    owner: ownerSchema,
  })
  .strict();
const takeoverSchema = claimSchema.extend({ previous: snapshotSchema }).strict();
function claimStage(root: string, record: { token: string }, takeover = false) {
  return path.join(root, `.finalization-${takeover ? "takeover" : "claim"}-${record.token}`);
}
async function readClaim(root: string, file: string, takeover = false) {
  const handle = await open(file, constants.O_RDONLY | constants.O_NOFOLLOW);
  let bytes: string;
  try {
    const info = await handle.stat();
    if (
      !info.isFile() ||
      info.uid !== process.getuid!() ||
      (info.mode & 0o777) !== 0o600 ||
      info.size > 131072 ||
      info.nlink > 2
    )
      throw Error("Untrusted finalization owner record");
    bytes = await handle.readFile("utf8");
  } finally {
    await handle.close();
  }
  const record = takeover
    ? takeoverSchema.parse(JSON.parse(bytes))
    : claimSchema.parse(JSON.parse(bytes));
  const staged = claimStage(root, record, takeover),
    snapshot = await ownedRecord(file, [file, staged]);
  if (snapshot.bytes !== bytes) throw Error("Finalization owner record changed");
  return { record, snapshot, staged };
}
async function publishClaim(
  root: string,
  file: string,
  record: z.infer<typeof claimSchema> | z.infer<typeof takeoverSchema>,
  ports: InstalledFinalizationPorts,
  takeover = false,
) {
  const staged = claimStage(root, record, takeover);
  await publish(staged, JSON.stringify(record), ports, takeover ? "takeover-stage" : "claim-stage");
  await read(staged);
  await link(staged, file);
  await ports.checkpoint?.(takeover ? "takeover-linked" : "owner-claim-linked");
  await sync(root);
  return (await readClaim(root, file, takeover)).snapshot;
}
async function removeClaim(root: string, file: string, snapshot: FileSnapshot, takeover = false) {
  const current = await readClaim(root, file, takeover);
  if (!equal(current.snapshot, snapshot)) throw Error("Finalization owner inode/token changed");
  if (!(await absent(current.staged))) {
    await assertOwnedRecord(current.staged, snapshot, [file, current.staged]);
    await unlink(current.staged);
    await sync(root);
  }
  await assertSnapshot(file, snapshot);
  await unlink(file);
  await sync(root);
}
async function reconcileTakeover(root: string, digest: string, ports: InstalledFinalizationPorts) {
  const file = path.join(root, claimName),
    guard = `${file}.takeover`;
  if (await absent(guard)) return;
  const { record, snapshot } = await readClaim(root, guard, true);
  const takeover = takeoverSchema.parse(record),
    previous = claimSchema.parse(JSON.parse(takeover.previous.bytes));
  if (takeover.digest !== digest || previous.digest !== digest)
    throw Error("Foreign finalization takeover");
  await assertFormerOwner(takeover.owner, ports);
  await assertFormerOwner(previous.owner, ports);
  if (!(await absent(file))) {
    const current = await readClaim(root, file),
      expected = { digest: takeover.digest, token: takeover.token, owner: takeover.owner };
    if (!equal(current.snapshot, takeover.previous) && !equal(current.record, expected))
      throw Error("Finalization takeover claim changed");
    await assertFormerOwner(current.record.owner, ports);
  }
  await ports.assertRecoverySafe!();
  await removeClaim(root, guard, snapshot, true);
}
async function acquireRecoveryClaim(
  root: string,
  digest: string,
  ports: InstalledFinalizationPorts,
) {
  if (!ports.assertRecoverySafe)
    throw Error("Explicit recovery requires host idle/consumer authority");
  await ports.assertRecoverySafe();
  const file = path.join(root, claimName),
    guard = `${file}.takeover`;
  await reconcileTakeover(root, digest, ports);
  const owner = { digest, token: randomUUID(), owner: await currentOwner(ports) };
  if (!(await absent(file))) {
    const { record: claim, snapshot: previous } = await readClaim(root, file);
    if (claim.digest !== digest) throw Error("Foreign finalization recovery claim");
    await assertFormerOwner(claim.owner, ports);
    await ports.checkpoint?.("before-takeover-claim");
    const guardSnapshot = await publishClaim(root, guard, { ...owner, previous }, ports, true);
    await ports.checkpoint?.("takeover-claimed");
    await ports.assertRecoverySafe();
    await assertFormerOwner(claim.owner, ports);
    await removeClaim(root, file, previous);
    await publishClaim(root, file, owner, ports);
    await ports.checkpoint?.("before-takeover-release");
    await removeClaim(root, guard, guardSnapshot, true);
    await ports.checkpoint?.("takeover-released");
  } else await publishClaim(root, file, owner, ports);
  const snapshot = (await readClaim(root, file)).snapshot;
  return async () => {
    await ports.checkpoint?.("before-owner-release");
    await removeClaim(root, file, snapshot);
    await ports.checkpoint?.("owner-released");
  };
}
async function recover(
  input: FinalizationInput,
  ports: InstalledFinalizationPorts,
  root: string,
  intent: FinalizationIntent,
  snapshot: FileSnapshot,
) {
  if (await isCommitted(root, intent, snapshot)) await committedRecords(root, intent, snapshot);
  else await verifyIntentAuthority(input, root, intent, ports);
  await ports.checkpoint?.("before-owner-claim");
  const release = await acquireRecoveryClaim(root, hash(snapshot.bytes), ports);
  try {
    await ports.checkpoint?.("owner-claimed");
    await applyIntent(input, ports, root, intent, snapshot);
    return true;
  } finally {
    await release();
  }
}
async function recoverCompleted(
  input: FinalizationInput,
  ports: InstalledFinalizationPorts,
  root: string,
) {
  const parent = path.join(root, "completed-daemon-updates-v1");
  await directory(parent);
  const entries = await readdir(parent);
  if (entries.length > 1024)
    throw Error("Completed finalization lookup requires a narrower reviewed scope");
  for (const savedToken of entries.filter((name) => /^[a-f0-9]{32}$/.test(name))) {
    const dir = path.join(parent, savedToken);
    await directory(dir);
    const file = path.join(dir, "finalization-v1.json");
    if (await absent(file)) continue;
    const saved = await read(file);
    if (hash(saved.bytes) !== input.resumeDigest) continue;
    const proof = await completed(dir);
    if (!proof.finalization || proof.finalization.bytes !== saved.bytes)
      throw Error("Completed finalization changed");
    if (
      !(await absent(path.join(root, claimName))) ||
      !(await absent(path.join(root, `${claimName}.takeover`)))
    ) {
      const release = await acquireRecoveryClaim(root, input.resumeDigest, ports);
      await release();
    }
    return false;
  }
  throw Error("No matching completed finalization intent for resumeDigest");
}
async function verifyIntentAuthority(
  input: FinalizationInput,
  root: string,
  intent: FinalizationIntent,
  ports: InstalledFinalizationPorts,
) {
  await assertInode(root, intent.root);
  await assertInode(path.join(root, "completed-daemon-updates-v1"), intent.archiveParent);
  await assertInode(stagePath(root, intent), intent.stage);
  const archived = archivePath(root, intent);
  if (await absent(archived)) await assertInode(path.join(root, "daemon-update-v1"), intent.active);
  else await assertInode(archived, intent.active);
  await verifyAuthority({ ...input, connectionOnly: false }, intent.receipt, false, ports);
  await assertSnapshot(path.join(root, "daemon.json"), intent.registration);
  await verifyReleasedMaintenance(
    root,
    intent.receipt,
    "signed-maintenance",
    input.releasedOfflineRecovery?.planDigest,
    input.startupReceiptOnly,
  );
}
async function assertRecords(directoryPath: string, intent: FinalizationIntent, withLock: boolean) {
  const saved = await completed(directoryPath, withLock);
  if (!equal(saved.receipt, intent.receipt)) throw Error("Finalization receipt changed");
  for (const name of names)
    await assertSnapshot(path.join(directoryPath, name), intent.records[name]);
}
function fenceAliases(root: string, intent: FinalizationIntent, role: FenceRole) {
  return [
    path.join(stagePath(root, intent), role),
    role === "provision"
      ? path.join(root, "provision.lock")
      : path.join(root, "daemon-update-v1/handoff.lock"),
    fencePath(root, intent, role),
  ];
}
async function assertFence(
  root: string,
  intent: FinalizationIntent,
  role: FenceRole,
  file: string,
) {
  await assertOwnedRecord(file, intent[role], fenceAliases(root, intent, role));
}
async function isCommitted(root: string, intent: FinalizationIntent, snapshot: FileSnapshot) {
  const file = path.join(archivePath(root, intent), "finalization-v1.json");
  if (await absent(file)) return false;
  await assertOwnedRecord(file, snapshot, [path.join(root, intentName), file]);
  return true;
}
async function applyIntent(
  input: FinalizationInput,
  ports: InstalledFinalizationPorts,
  root: string,
  intent: FinalizationIntent,
  snapshot: FileSnapshot,
) {
  if (await isCommitted(root, intent, snapshot))
    return finishCommitted(input, ports, root, intent, snapshot);
  const stage = stagePath(root, intent),
    active = path.join(root, "daemon-update-v1"),
    archived = archivePath(root, intent),
    pointer = path.join(root, "applied-handoff-v1.json");
  async function check() {
    await assertIntentSnapshot(root, snapshot);
    await verifyIntentAuthority(input, root, intent, ports);
    await ports.assertRecoverySafe?.();
  }
  await check();
  const stagedIntent = path.join(stage, "intent");
  if (!(await absent(stagedIntent))) {
    await assertOwnedRecord(stagedIntent, snapshot, [stagedIntent, path.join(root, intentName)]);
    await unlink(stagedIntent);
    await sync(stage);
  }
  await ports.checkpoint?.("intent-source-released");
  await installFence("provision", path.join(root, "provision.lock"));
  if (await absent(archived)) await installFence("handoff", path.join(active, "handoff.lock"));
  else await assertFence(root, intent, "handoff", path.join(archived, "handoff.lock"));
  await publishPointer();
  await moveArchive();
  await publishActive();
  await check();
  await assertFence(root, intent, "provision", path.join(root, "provision.lock"));
  await assertFence(root, intent, "handoff", path.join(archived, "handoff.lock"));
  await assertRecords(archived, intent, true);
  await assertSnapshot(pointer, intent.pointer);
  await assertInode(active, intent.replacement);
  if ((await readdir(active)).length) throw Error("Replacement active slot changed before commit");
  await ports.checkpoint?.("before-commit");
  await link(path.join(root, intentName), path.join(archived, "finalization-v1.json"));
  await ports.checkpoint?.("commit-linked");
  await sync(archived);
  await ports.checkpoint?.("committed");
  return finishCommitted(input, ports, root, intent, snapshot);
  async function installFence(role: FenceRole, target: string) {
    await ports.checkpoint?.(`before-${role}`);
    await check();
    if (await absent(target)) {
      const from = path.join(stage, role);
      await assertFence(root, intent, role, from);
      await link(from, target);
      await ports.checkpoint?.(`${role}-linked`);
      await sync(path.dirname(target));
    }
    await assertFence(root, intent, role, target);
    await ports.checkpoint?.(role);
  }
  async function publishPointer() {
    await ports.checkpoint?.("before-pointer");
    if (!(await absent(pointer)) && equal(await read(pointer), intent.pointer)) return;
    await assertFence(root, intent, "provision", path.join(root, "provision.lock"));
    await assertInode(active, intent.active);
    await assertRecords(active, intent, true);
    await assertFence(root, intent, "handoff", path.join(active, "handoff.lock"));
    if (intent.priorPointer) await assertSnapshot(pointer, intent.priorPointer);
    else if (!(await absent(pointer))) throw Error("Applied pointer changed");
    await assertSnapshot(path.join(stage, "pointer"), intent.pointer);
    await check();
    await rename(path.join(stage, "pointer"), pointer);
    await sync(root);
    await ports.checkpoint?.("pointer");
  }
  async function moveArchive() {
    await ports.checkpoint?.("before-move");
    if (!(await absent(archived))) {
      await assertInode(archived, intent.active);
      return;
    }
    await assertFence(root, intent, "provision", path.join(root, "provision.lock"));
    await assertFence(root, intent, "handoff", path.join(active, "handoff.lock"));
    await assertInode(active, intent.active);
    await assertRecords(active, intent, true);
    await check();
    await rename(active, archived);
    await sync(path.dirname(archived));
    await sync(root);
    await ports.checkpoint?.("moved");
  }
  async function publishActive() {
    await ports.checkpoint?.("before-active");
    if (!(await absent(active))) {
      await assertInode(active, intent.replacement);
      if ((await readdir(active)).length || !(await absent(path.join(stage, "active"))))
        throw Error("Replacement active slot changed");
      return;
    }
    await assertInode(archived, intent.active);
    await assertRecords(archived, intent, true);
    await assertFence(root, intent, "handoff", path.join(archived, "handoff.lock"));
    await assertFence(root, intent, "provision", path.join(root, "provision.lock"));
    await assertInode(path.join(stage, "active"), intent.replacement);
    if ((await readdir(path.join(stage, "active"))).length)
      throw Error("Staged active slot changed");
    await check();
    await rename(path.join(stage, "active"), active);
    await sync(root);
    await ports.checkpoint?.("active");
  }
}
async function committedRecords(root: string, intent: FinalizationIntent, snapshot: FileSnapshot) {
  const archived = archivePath(root, intent);
  await assertInode(root, intent.root);
  await assertInode(path.dirname(archived), intent.archiveParent);
  await assertInode(archived, intent.active);
  if (!(await isCommitted(root, intent, snapshot)))
    throw Error("Missing durable finalization commit");
  const allowed = [
    ...names,
    "finalization-v1.json",
    "handoff.lock",
    "release-handoff-v1.json",
    "release-provision-v1.json",
  ];
  if ((await readdir(archived)).some((name) => !allowed.includes(name as (typeof allowed)[number])))
    throw Error("Unknown committed finalization data");
  for (const name of names) await assertSnapshot(path.join(archived, name), intent.records[name]);
}
async function finishCommitted(
  _input: FinalizationInput,
  ports: InstalledFinalizationPorts,
  root: string,
  intent: FinalizationIntent,
  snapshot: FileSnapshot,
) {
  await committedRecords(root, intent, snapshot);
  await sync(archivePath(root, intent));
  for (const role of fenceRoles) await releaseFence(role);
  // Shared provision ownership has ended. New work may legitimately change its
  // path, active slot, approval and registration. Only our private leftovers remain.
  await cleanupStage();
  await ports.checkpoint?.("before-intent-release");
  await assertIntentSnapshot(root, snapshot);
  await unlink(path.join(root, intentName));
  await sync(root);
  await ports.checkpoint?.("finished");
  return true;
  async function releaseFence(role: FenceRole) {
    const stage = path.join(stagePath(root, intent), `release-${role}`),
      journal = path.join(archivePath(root, intent), `release-${role}-v1.json`),
      target = fencePath(root, intent, role);
    if (await absent(journal)) {
      await committedRecords(root, intent, snapshot);
      await assertFence(root, intent, "provision", path.join(root, "provision.lock"));
      await assertFence(root, intent, role, target);
      await ports.assertRecoverySafe?.();
      await assertOwnedRecord(stage, intent.release[role], [stage, journal]);
      await ports.checkpoint?.(`before-${role}-release-intent`);
      await link(stage, journal);
      await sync(path.dirname(journal));
      await ports.checkpoint?.(`${role}-release-intent`);
    }
    await assertOwnedRecord(journal, intent.release[role], [stage, journal]);
    await ports.checkpoint?.(`before-${role}-release`);
    if (await sameInode(target, intent[role])) {
      await assertFence(root, intent, role, target);
      await unlink(target);
      await sync(path.dirname(target));
    } else if (role === "handoff" && !(await absent(target)))
      throw Error("Archived handoff fence was substituted");
    await ports.checkpoint?.(`${role}-released`);
  }
  async function cleanupStage() {
    const stage = stagePath(root, intent);
    if (await absent(stage)) return;
    await assertInode(stage, intent.stage);
    const files = [...fenceRoles, ...fenceRoles.map((role) => `release-${role}`)];
    if ((await readdir(stage)).some((name) => !files.includes(name as (typeof files)[number])))
      throw Error("Unknown finalization staging data");
    for (const role of fenceRoles) {
      const fence = path.join(stage, role);
      if (!(await absent(fence))) {
        await assertFence(root, intent, role, fence);
        await unlink(fence);
        await sync(stage);
      }
      await ports.checkpoint?.(`stage-${role}-released`);
      const release = path.join(stage, `release-${role}`),
        journal = path.join(archivePath(root, intent), `release-${role}-v1.json`);
      if (!(await absent(release))) {
        await assertOwnedRecord(release, intent.release[role], [release, journal]);
        await unlink(release);
        await sync(stage);
      }
      await ports.checkpoint?.(`stage-release-${role}-released`);
    }
    await rmdir(stage);
    await sync(root);
    await ports.checkpoint?.("stage-released");
  }
}
