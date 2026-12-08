// Main-process only. Retirement is downstream of verified installed authority.
import { execFile } from "node:child_process";
import { createHash } from "node:crypto";
import * as fs from "node:fs/promises";
import { createRequire } from "node:module";
import path from "node:path";
import { setTimeout as pause } from "node:timers/promises";
import { isDeepStrictEqual as equal, promisify } from "node:util";
import { z } from "zod";
import {
  INSTALLED_MAINTENANCE_TRUST,
  InstalledUpdateFinalizationBusy,
  withInstalledVersionRetirementFence,
  resolveInstalledVersionArchive,
} from "@getpaseo/server/daemon-control";
import {
  installedMaintenancePlanSchema,
  maintenancePaths,
  maintenancePhases,
  maintenancePlanDigest,
  maintenanceReceiptSchema,
  approvedMaintenanceCandidateSchema,
  maintenancePrivateDirectory,
  maintenancePublish,
  maintenanceRecord,
  maintenanceSync,
  type MaintenanceBundle,
} from "./installed-maintenance.js";

import { proveTerminalAbortedApp } from "./aborted-app-retirement-proof.js";
import { readLegacyAppRetirementEdges, type LegacyAppEdge } from "./legacy-app-retirement-proof.js";

const physical = process.versions.electron
  ? (createRequire(__filename)("original-fs") as typeof import("node:fs")).promises
  : fs;
const exec = promisify(execFile);
const absent = (error: unknown) => (error as NodeJS.ErrnoException).code === "ENOENT";
const stat = (file: string) =>
  physical.lstat(file, { bigint: true }).catch((error: unknown) => {
    if (absent(error)) return null;
    throw error;
  });
const inode = (value: { dev: bigint; ino: bigint }) => ({
  dev: String(value.dev),
  ino: String(value.ino),
});
const physicalIdentity = z
  .object({ dev: z.string().regex(/^\d+$/), ino: z.string().regex(/^\d+$/) })
  .strict();
const claimSchema = z
  .object({
    schemaVersion: z.literal(1),
    purpose: z.enum([
      "retire-released-maintenance-backup",
      "retire-finalized-aborted-bundle",
      "retire-legacy-signed-app",
      "retire-released-direct-repair-candidate",
    ]),
    digest: z.string().regex(/^[a-f0-9]{64}$/),
    directory: physicalIdentity,
    bundle: physicalIdentity,
  })
  .strict();
type Input = Parameters<typeof withInstalledVersionRetirementFence>[0];
type Authority = Parameters<Parameters<typeof withInstalledVersionRetirementFence>[1]>[0];
type Successor = Authority["current"];
interface RetirementPorts {
  verifyBundle(file: string, team: string): Promise<MaintenanceBundle>;
  inUse(file: string): Promise<boolean>;
  removeBundle?(file: string): Promise<void>;
  readBuild?(file: string): Promise<string>;
}

async function verifiedDirectory(file: string, device?: bigint) {
  const info = await stat(file);
  if (
    info &&
    (!info.isDirectory() ||
      info.uid !== BigInt(process.getuid!()) ||
      (device !== undefined && info.dev !== device) ||
      (await physical.realpath(file)) !== file)
  )
    throw Error("Untrusted installed backup directory");
  return info;
}

async function proveReleased(userHome: string, id: Successor) {
  const p = maintenancePaths(userHome, id.token);
  if (!(await stat(p.control))) return null;
  await maintenancePrivateDirectory(path.dirname(p.control));
  await maintenancePrivateDirectory(p.control);
  const planRecord = await maintenanceRecord(path.join(p.control, "approved-plan.json"));
  const plan = installedMaintenancePlanSchema.parse(JSON.parse(planRecord.bytes));
  if (plan.appReplacement) return null; // Forward-only plans never create a retiring previous bundle.
  const c = plan.approval.capability;
  if (
    c.token !== id.token ||
    c.nextRevision !== id.nextRevision ||
    c.nextVersion !== id.nextVersion ||
    c.oldRevision !== plan.installed.revision ||
    c.original.version !== plan.installed.version ||
    plan.approval.candidateDigest !== id.candidateDigest ||
    plan.candidate.revision !== id.nextRevision ||
    plan.candidate.version !== id.nextVersion
  )
    throw Error("Maintenance backup does not belong to this finalized successor");
  const phases = await readReleasedPhases(p.control, plan);
  return phases ? { ...phases, plan, planRecord } : null;
}

async function readReleasedPhases(
  control: string,
  plan: ReturnType<typeof installedMaintenancePlanSchema.parse>,
) {
  const digest = maintenancePlanDigest(plan);
  const journal = path.join(control, "journal");
  await maintenancePrivateDirectory(journal);
  const phases = maintenancePhases.map((phase) =>
    plan.appReplacement === "atomic-exchange-v1" && phase === "backed-up"
      ? "exchange-prepared"
      : phase,
  );
  const names = phases.map((phase, index) => `${String(index).padStart(2, "0")}-${phase}.json`);
  if (!equal((await physical.readdir(journal)).sort(), names)) return null;
  const journalRecords = [];
  for (const [index, name] of names.entries()) {
    const record = await maintenanceRecord(path.join(journal, name));
    if (
      !equal(JSON.parse(record.bytes), {
        schemaVersion: 1,
        digest,
        phase: phases[index],
      })
    )
      throw Error("Released maintenance journal changed");
    journalRecords.push(record);
  }
  return { digest, journalRecords };
}

async function readClaim(file: string) {
  try {
    return claimSchema.parse(JSON.parse((await maintenanceRecord(file)).bytes));
  } catch (error) {
    if (absent(error)) return null;
    throw error;
  }
}

type Claim = z.infer<typeof claimSchema>;

interface RetirementContext {
  parent: string;
  backup: string;
  quarantine: string;
  bundle: string;
  device: bigint;
  live: z.infer<typeof physicalIdentity>;
  proof: {
    digest: string;
    bundle?: MaintenanceBundle;
    teamId: string;
    purpose: Claim["purpose"];
    expectedInode?: z.infer<typeof physicalIdentity>;
    verify?(file: string, signed: MaintenanceBundle): Promise<void>;
  };
  checkProof(): Promise<void>;
  ports: RetirementPorts;
}

async function requireDirectory(file: string, device?: bigint) {
  const value = await verifiedDirectory(file, device);
  if (!value) throw Error("Installed backup directory disappeared");
  return value;
}

async function verifyPrevious(context: RetirementContext) {
  const { backup, proof, ports } = context;
  const signed = await ports.verifyBundle(backup, proof.teamId);
  if ((proof.bundle && !equal(signed, proof.bundle)) || (!proof.bundle && !proof.verify))
    throw Error("Previous signed app does not match its maintenance backup");
  if (proof.verify) await proof.verify(backup, signed);
}

async function claimBackup(context: RetirementContext) {
  const { parent, backup, quarantine, device, live, proof, ports, checkProof } = context;
  const existing = await verifiedDirectory(quarantine, device);
  if (existing) return { directory: existing };
  const previous = await verifiedDirectory(backup, device);
  if (!previous) return { result: "absent" as const };
  if (
    equal(inode(previous), live) ||
    (proof.expectedInode && !equal(inode(previous), proof.expectedInode))
  )
    throw Error("Refusing to retire the live or a substituted app");
  await verifyPrevious(context);
  if (await ports.inUse(backup)) return { result: "in-use" as const };
  await checkProof();
  if (!equal(inode(await requireDirectory(backup, device)), inode(previous)))
    throw Error("Previous app changed before retirement claim");
  // Publish a fully constructed private directory by rename. An interruption
  // before publication cannot strand the actual backup behind an empty claim.
  const staged = await physical.mkdtemp(path.join(parent, `.Paseo-retirement-intent-`));
  const q = await requireDirectory(staged, device);
  await maintenancePrivateDirectory(staged);
  await maintenancePublish(
    path.join(staged, "claim.json"),
    JSON.stringify({
      schemaVersion: 1,
      purpose: proof.purpose,
      digest: proof.digest,
      directory: inode(q),
      bundle: inode(previous),
    }),
  );
  if (await stat(quarantine)) throw Error("Another installed backup claim appeared");
  await physical.rename(staged, quarantine);
  await maintenanceSync(parent);
  return { directory: q };
}

async function moveBackup(
  context: RetirementContext,
  claim: Claim,
  revalidate: () => Promise<void>,
) {
  const { parent, backup, quarantine, bundle, device, ports } = context;
  const existing = await verifiedDirectory(backup, device);
  if (!existing) return true;
  if (!equal(inode(existing), claim.bundle) || (await stat(bundle)))
    throw Error("Installed backup or retired copy changed");
  await verifyPrevious(context);
  if (await ports.inUse(backup)) return false;
  await revalidate();
  if (await ports.inUse(backup)) return false;
  if (!equal(inode(await requireDirectory(backup, device)), claim.bundle) || (await stat(bundle)))
    throw Error("Installed backup changed at rename");
  await physical.rename(backup, bundle);
  await maintenanceSync(parent);
  await maintenanceSync(quarantine);
  if (!equal(inode(await requireDirectory(bundle, device)), claim.bundle))
    throw Error("Quarantined installed backup identity changed at rename");
  return true;
}

async function assertOwnedRemovalTree(file: string, device: bigint) {
  let remaining = 65_536;
  async function walk(candidate: string) {
    if (--remaining < 0) throw Error("Installed backup removal inventory exceeds the bound");
    const item = await physical.lstat(candidate, { bigint: true });
    if (
      item.dev !== device ||
      item.uid !== BigInt(process.getuid!()) ||
      !(item.isDirectory() || item.isFile() || item.isSymbolicLink())
    )
      throw Error("Installed backup has a foreign or mounted entry");
    if (item.isDirectory())
      for (const name of await physical.readdir(candidate)) await walk(path.join(candidate, name));
  }
  await walk(file);
}

async function deleteBackup(
  context: RetirementContext,
  claim: Claim,
  revalidate: () => Promise<void>,
) {
  const { quarantine, backup, bundle, device, ports } = context;
  const held = await verifiedDirectory(bundle, device);
  if (held) {
    if (!equal(inode(held), claim.bundle)) throw Error("Quarantined backup identity changed");
    if (await ports.inUse(bundle)) return "in-use";
    await assertOwnedRemovalTree(bundle, device);
    await revalidate();
    if (await ports.inUse(bundle)) return "in-use";
    const exact = await requireDirectory(bundle, device);
    if (!equal(inode(exact), claim.bundle) || (await stat(backup)))
      throw Error("Quarantined exact backup changed");
    await (ports.removeBundle ?? ((file) => physical.rm(file, { recursive: true })))(bundle);
    await maintenanceSync(quarantine);
  }
  await revalidate();
  if ((await stat(bundle)) || (await stat(backup))) throw Error("Backup retirement incomplete");
  // Retain the compact immutable claim as audit, even after interrupted remove.
  return "retired";
}

/** Caller supplies an already fenced finalized successor. Never discovers a
 * retirement target by app filename or falls back to an unknown token. */
export async function retireReleasedMaintenanceBackup(
  userHome: string,
  id: Successor,
  assertCurrent: () => Promise<void>,
  ports: RetirementPorts,
): Promise<"absent" | "unverified" | "in-use" | "retired"> {
  const paths = maintenancePaths(userHome, id.token);
  const parent = path.dirname(paths.installed);
  const quarantine = path.join(parent, `.Paseo-retiring-previous-${id.token}`);
  const bundle = path.join(quarantine, "bundle.app");
  const claimPath = path.join(quarantine, "claim.json");
  if (!(await stat(paths.backup)) && !(await stat(bundle))) return "absent";
  const proof = await proveReleased(userHome, id);
  if (!proof) return "unverified";
  await assertCurrent();
  const parentInfo = await requireDirectory(parent);
  const device = parentInfo.dev;
  const live = inode(await requireDirectory(paths.installed, device));
  const checkProof = async () => {
    await assertCurrent();
    if (
      !equal(await proveReleased(userHome, id), proof) ||
      !equal(inode(await requireDirectory(parent)), inode(parentInfo)) ||
      !equal(inode(await requireDirectory(paths.installed, device)), live)
    )
      throw Error("Installed backup retirement authority changed");
  };
  const context: RetirementContext = {
    parent,
    backup: paths.backup,
    quarantine,
    bundle,
    live,
    device,
    proof: {
      digest: proof.digest,
      bundle: proof.plan.installed,
      teamId: proof.plan.approval.teamId,
      purpose: "retire-released-maintenance-backup",
    },
    checkProof,
    ports,
  };
  return runOwnedRetirement(context, claimPath);
}

type RepairCandidateAuthority = Pick<
  Authority,
  | "root"
  | "deploymentIdentity"
  | "current"
  | "currentZipSha512"
  | "assertCurrent"
  | "assertHistorical"
>;

async function proveReleasedRepairCandidate(userHome: string, target: Successor) {
  const p = maintenancePaths(userHome, target.token);
  if (!(await stat(p.control))) return null;
  await maintenancePrivateDirectory(path.dirname(p.control));
  await maintenancePrivateDirectory(p.control);
  const planRecord = await maintenanceRecord(path.join(p.control, "approved-plan.json"));
  const plan = installedMaintenancePlanSchema.parse(JSON.parse(planRecord.bytes));
  if (
    plan.appReplacement !== "atomic-exchange-v1" ||
    !plan.precommit ||
    plan.stranded ||
    plan.approval.capability.token !== target.token ||
    plan.approval.capability.nextRevision !== target.nextRevision ||
    plan.approval.capability.nextVersion !== target.nextVersion ||
    plan.approval.candidateDigest !== target.candidateDigest ||
    plan.candidate.revision !== target.nextRevision ||
    plan.candidate.version !== target.nextVersion
  )
    return null;
  const phases = await readReleasedPhases(p.control, plan);
  const duplicatePlan = await maintenanceRecord(path.join(p.control, "plan.json"));
  if (!phases || duplicatePlan.bytes !== planRecord.bytes) return null;
  const intent = await maintenanceRecord(path.join(p.control, "app-exchange-intent.json"));
  const commit = await maintenanceRecord(path.join(p.control, "app-exchange-committed.json"));
  const intentValue = z
    .object({
      schemaVersion: z.literal(1),
      purpose: z.literal("installed-app-exchange"),
      digest: z.literal(phases.digest),
      parent: physicalIdentity,
      original: physicalIdentity,
      candidate: physicalIdentity,
    })
    .strict()
    .parse(JSON.parse(intent.bytes));
  const committed = z
    .object({
      schemaVersion: z.literal(1),
      digest: z.literal(phases.digest),
      intentSha256: z.literal(createHash("sha256").update(intent.bytes).digest("hex")),
      repairSource: physicalIdentity,
    })
    .strict()
    .parse(JSON.parse(commit.bytes));
  if (
    equal(intentValue.original, intentValue.candidate) ||
    equal(committed.repairSource, intentValue.original) ||
    equal(committed.repairSource, intentValue.candidate) ||
    [intentValue.original, intentValue.candidate, committed.repairSource].some(
      (item) => item.dev !== intentValue.parent.dev,
    )
  )
    throw Error("Released direct repair source aliases an exchange inode");
  return {
    phases,
    plan,
    planRecord,
    duplicatePlan,
    intent,
    commit,
    repair: committed.repairSource,
  };
}

// The historical repair app is proved independently by the released exchange
// journal, its exact inode, and its own signature. Preserve and pin only the
// currently installed release's exact recovery ZIP. Both registered formats
// are authenticated by the official reader.
async function pinCurrentRepairArchive(authority: RepairCandidateAuthority) {
  const candidate = authority.current;
  const archive = await resolveInstalledVersionArchive({
    updaterRoot: authority.root,
    deploymentIdentity: authority.deploymentIdentity,
    expected: {
      token: candidate.token,
      version: candidate.nextVersion,
      revision: candidate.nextRevision,
      sha256: candidate.candidateDigest,
      sha512: authority.currentZipSha512,
    },
  });
  const zip = path.join(archive.directory, "candidate.zip");
  const paths =
    archive.storage === "versioned" ? [zip, path.join(archive.directory, "owner-v1.json")] : [zip];
  const observed = async () =>
    Promise.all(
      paths.map(async (file) => {
        const s = await physical.lstat(file, { bigint: true });
        return [s.dev, s.ino, s.size, s.mtimeNs, s.ctimeNs, s.mode, s.nlink];
      }),
    );
  const pins = await observed();
  const slot = inode(await requireDirectory(archive.directory));
  if (!equal(inode({ dev: pins[0]![0]!, ino: pins[0]![1]! }), archive.archiveIdentity))
    throw Error("Exact current repair ZIP changed");
  return async () => {
    if (archive.storage === "versioned") {
      await archive.assertReferenceUnchanged();
    } else if (
      await stat(path.join(authority.root, "version-references-v1", candidate.token + ".json"))
    ) {
      throw Error("Current repair ZIP reference appeared");
    }
    if (
      !equal(inode(await requireDirectory(archive.directory)), slot) ||
      !equal(await observed(), pins)
    )
      throw Error("Current repair ZIP or owner changed");
  };
}

async function assertRetiredRepairCandidate(input: {
  candidate: string;
  quarantine: string;
  bundle: string;
  device: bigint;
  claimPath: string;
  completedPath: string;
  proof: NonNullable<Awaited<ReturnType<typeof proveReleasedRepairCandidate>>>;
  assertAuthority(): Promise<void>;
  rereadProof(): ReturnType<typeof proveReleasedRepairCandidate>;
}) {
  const {
    candidate,
    quarantine,
    bundle,
    device,
    claimPath,
    completedPath,
    proof,
    assertAuthority,
    rereadProof,
  } = input;
  // Once stamped, later normal ZIP retirement must not turn this historic
  // success back into a cleanup failure. Reappearance is never accepted.
  await maintenancePrivateDirectory(quarantine);
  const directory = await requireDirectory(quarantine, device);
  const claim = await readClaim(claimPath);
  const complete = await maintenanceRecord(completedPath);
  await assertAuthority();
  if (
    !claim ||
    claim.digest !== proof.phases.digest ||
    claim.purpose !== "retire-released-direct-repair-candidate" ||
    !equal(claim.directory, inode(directory)) ||
    !equal(claim.bundle, proof.repair) ||
    !equal(JSON.parse(complete.bytes), { schemaVersion: 1, state: "retired", claim }) ||
    !equal(await physical.readdir(quarantine).then((names) => names.sort()), [
      "claim.json",
      "completed.json",
    ]) ||
    !equal(await readClaim(claimPath), claim) ||
    !equal(await maintenanceRecord(completedPath), complete) ||
    !equal(inode(await requireDirectory(quarantine, device)), inode(directory)) ||
    !equal(await rereadProof(), proof) ||
    (await stat(candidate)) ||
    (await stat(bundle))
  )
    throw Error("Direct retired repair source reappeared or its completion changed");
}

/** Retire only the authenticated terminal repair inode, never an active
 * maintenance executable and never the canonical ZIP or the current app. */
export async function retireReleasedDirectRepairCandidate(
  userHome: string,
  target: Successor,
  authority: RepairCandidateAuthority,
  ports: RetirementPorts,
): Promise<"absent" | "unverified" | "in-use" | "retired"> {
  const sameVersion = target.nextVersion === authority.current.nextVersion;
  if (
    target.token === authority.current.token ||
    (!sameVersion && !olderVersion(target.nextVersion, authority.current.nextVersion))
  )
    return "unverified";
  const p = maintenancePaths(userHome, target.token);
  if (authority.root !== p.root) throw Error("Wrong installed repair candidate root");
  const parent = path.dirname(p.candidate);
  const quarantine = path.join(parent, ".Paseo-retiring-repair");
  const bundle = path.join(quarantine, "bundle.app");
  if (!(await stat(p.candidate)) && !(await stat(quarantine))) return "absent";
  const assertAuthority = async () => {
    await authority.assertCurrent();
    await authority.assertHistorical(target);
  };
  await assertAuthority();
  const proof = await proveReleasedRepairCandidate(userHome, target);
  if (!proof) return "unverified";
  await maintenancePrivateDirectory(path.dirname(parent));
  await maintenancePrivateDirectory(parent);
  const parentInfo = await requireDirectory(parent);
  const device = parentInfo.dev;
  const live = inode(await requireDirectory(p.installed, device));
  const claimPath = path.join(quarantine, "claim.json");
  const completedPath = path.join(quarantine, "completed.json");
  if (await stat(completedPath)) {
    await assertRetiredRepairCandidate({
      candidate: p.candidate,
      quarantine,
      bundle,
      device,
      claimPath,
      completedPath,
      proof,
      assertAuthority,
      rereadProof: () => proveReleasedRepairCandidate(userHome, target),
    });
    return "absent";
  }

  const assertInstalled = await pinCurrentRepairArchive(authority);
  const assertOlderBuild = async (file: string) => {
    const readBuild = ports.readBuild ?? readNativeBundleBuild;
    if (!olderBuild(await readBuild(file), await readBuild(p.installed)))
      throw Error("Repair candidate does not have an older signed build");
  };
  const checkProof = async () => {
    await assertAuthority();
    await assertInstalled();
    if (sameVersion) {
      // Re-check a resumed quarantine too: an exact later rollback must not
      // allow an older current build to retire a now-newer repair copy.
      if (await stat(p.candidate)) await assertOlderBuild(p.candidate);
      else if (await stat(bundle)) await assertOlderBuild(bundle);
    }
    if (
      (await stat(p.staged)) ||
      (await stat(p.backup)) ||
      !equal(await proveReleasedRepairCandidate(userHome, target), proof) ||
      !equal(inode(await requireDirectory(parent, device)), inode(parentInfo)) ||
      !equal(inode(await requireDirectory(p.installed, device)), live)
    )
      throw Error("Terminal repair source retirement authority changed");
  };
  await checkProof();
  return runOwnedRetirement(
    {
      parent,
      backup: p.candidate,
      quarantine,
      bundle,
      device,
      live,
      checkProof,
      ports,
      proof: {
        digest: proof.phases.digest,
        bundle: proof.plan.candidate,
        teamId: proof.plan.approval.teamId,
        purpose: "retire-released-direct-repair-candidate",
        expectedInode: proof.repair,
        ...(sameVersion && { verify: assertOlderBuild }),
      },
    },
    claimPath,
  );
}

async function runOwnedRetirement(context: RetirementContext, claimPath: string) {
  const { quarantine, proof, device, checkProof } = context;
  const prepared = await claimBackup(context);
  if (prepared.result) return prepared.result;
  await maintenancePrivateDirectory(quarantine);
  const claim = await readClaim(claimPath);
  if (
    !claim ||
    claim.digest !== proof.digest ||
    claim.purpose !== proof.purpose ||
    (proof.expectedInode && !equal(proof.expectedInode, claim.bundle)) ||
    !equal(claim.directory, inode(prepared.directory))
  )
    throw Error("Unknown installed backup retirement claim");
  const assertClaim = async () => {
    await checkProof();
    const observed = await requireDirectory(quarantine, device);
    if (!equal(inode(observed), claim.directory) || !equal(await readClaim(claimPath), claim))
      throw Error("Installed backup retirement claim changed");
  };
  const names = (await physical.readdir(quarantine)).sort();
  const completionPath = path.join(quarantine, "completed.json");
  const canSeal = proof.purpose !== "retire-released-maintenance-backup";
  const completion = { schemaVersion: 1, state: "retired", claim };
  if (canSeal && equal(names, ["claim.json", "completed.json"])) {
    await assertClaim();
    if (
      (await stat(context.backup)) ||
      (await stat(context.bundle)) ||
      !equal(JSON.parse((await maintenanceRecord(completionPath)).bytes), completion)
    )
      throw Error("Retired app appeared again or its terminal receipt changed");
    return "absent";
  }
  if (!equal(names, ["claim.json"]) && !equal(names, ["bundle.app", "claim.json"]))
    throw Error("Unknown files in installed backup quarantine");
  if (!(await moveBackup(context, claim, assertClaim))) return "in-use";
  const result = await deleteBackup(context, claim, assertClaim);
  if (canSeal && result === "retired") {
    await assertClaim();
    await maintenancePublish(completionPath, JSON.stringify(completion));
    await maintenanceSync(quarantine);
  }
  return result;
}

async function readNativeBundleBuild(file: string) {
  const plist = path.join(file, "Contents", "Info.plist");
  const { stdout } = await exec("/usr/bin/plutil", ["-extract", "CFBundleVersion", "raw", plist], {
    timeout: 5000,
    maxBuffer: 4096,
  });
  return stdout.trim();
}

function olderBuild(candidate: string, current: string) {
  const format = /^\d{8}\.\d{1,6}\.\d{1,6}$/;
  if (!format.test(candidate) || !format.test(current)) return false;
  const incoming = current.split(".").map(Number);
  const old = candidate.split(".").map(Number);
  for (let i = 0; i < 3; i++) if (old[i] !== incoming[i]) return old[i]! < incoming[i]!;
  return false;
}

function olderVersion(candidate: string, current: string) {
  const parse = (v: string) =>
    /^\d{1,6}\.\d{1,6}\.\d{1,6}$/.test(v) ? v.split(".").map(Number) : null;
  const a = parse(candidate),
    b = parse(current);
  if (!a || !b) return false;
  for (let i = 0; i < 3; i++) if (a[i] !== b[i]) return a[i]! < b[i]!;
  return false;
}

/** Physical failed apps are needed for active rewind. Only exact immutable
 * terminal successor history can mint this distinct retirement claim. */
export async function retireReleasedAbortedApp(
  userHome: string,
  id: Successor,
  current: Successor,
  assertCurrent: () => Promise<void>,
  ports: RetirementPorts,
) {
  const released = await proveReleased(userHome, id);
  if (!released?.plan.stranded) return "unverified";
  const token = released.plan.stranded.interruptedToken;
  const p = maintenancePaths(userHome, id.token),
    parent = path.dirname(p.installed);
  const backup = path.join(parent, `.Paseo-aborted-${token}.app`);
  const quarantine = path.join(parent, `.Paseo-retiring-aborted-${token}`);
  const bundle = path.join(quarantine, "bundle.app");
  if (!(await stat(backup)) && !(await stat(quarantine))) return "absent";
  const proof = await proveTerminalAbortedApp(userHome, released.plan);
  if (
    !proof ||
    proof.token !== token ||
    proof.bundle.revision === current.nextRevision ||
    !olderVersion(proof.bundle.version, current.nextVersion)
  )
    return "unverified";
  await assertCurrent();
  const parentInfo = await requireDirectory(parent),
    device = parentInfo.dev;
  const live = inode(await requireDirectory(p.installed, device));
  const checkProof = async () => {
    await assertCurrent();
    if (
      !equal(await proveReleased(userHome, id), released) ||
      !equal(await proveTerminalAbortedApp(userHome, released.plan), proof) ||
      !equal(inode(await requireDirectory(parent)), inode(parentInfo)) ||
      !equal(inode(await requireDirectory(p.installed, device)), live)
    )
      throw Error("Terminal aborted-app retirement authority changed");
  };
  return runOwnedRetirement(
    {
      parent,
      backup,
      quarantine,
      bundle,
      device,
      live,
      checkProof,
      ports,
      proof: {
        digest: proof.digest,
        expectedInode: proof.inode,
        bundle: proof.bundle,
        teamId: proof.teamId,
        purpose: "retire-finalized-aborted-bundle",
        async verify(file) {
          const readBuild = ports.readBuild ?? readNativeBundleBuild;
          if (!olderBuild(await readBuild(file), await readBuild(p.installed)))
            throw Error("Aborted bundle does not have an older signed build");
        },
      },
    },
    path.join(quarantine, "claim.json"),
  );
}

/** A matching singular claim can be closed or active. Bind a closed claim to
 * the same archived edge and exact signed predecessor without assuming age. */
export async function readReleasedSingularLegacyClaim(root: string, edge: LegacyAppEdge) {
  const control = path.join(root, "maintenance-v1");
  if (!(await stat(control))) return null;
  await maintenancePrivateDirectory(control);
  const planRecord = await maintenanceRecord(path.join(control, "approved-plan.json"));
  const plan = installedMaintenancePlanSchema.parse(JSON.parse(planRecord.bytes));
  if (plan.approval.capability.token !== edge.token) return null;
  const phases = await readReleasedPhases(control, plan);
  if (!phases || plan.appReplacement || plan.stranded)
    throw Error("Original maintenance is not a completed legacy replacement");
  const archived = path.join(root, "completed-daemon-updates-v1", edge.token);
  const archivedOffer = await maintenanceRecord(path.join(archived, "approved-update.json"));
  const archivedReceipt = await maintenanceRecord(path.join(archived, "receipt.json"));
  const approval = approvedMaintenanceCandidateSchema.parse(JSON.parse(archivedOffer.bytes));
  const receipt = maintenanceReceiptSchema.parse(JSON.parse(archivedReceipt.bytes));
  const readyRecord = await maintenanceRecord(path.join(control, "ready.json"));
  const releaseRecord = await maintenanceRecord(path.join(control, "release-intent.json"));
  const ready = JSON.parse(readyRecord.bytes);
  const release = JSON.parse(releaseRecord.bytes);
  if (
    !equal(plan.approval, approval) ||
    approval.teamId !== INSTALLED_MAINTENANCE_TRUST.teamId ||
    plan.installed.version !== edge.original.version ||
    plan.installed.revision !== edge.oldRevision ||
    plan.candidate.version !== edge.instance.version ||
    plan.candidate.revision !== edge.nextRevision ||
    !equal(approval.capability.original, edge.original) ||
    !equal(receipt.instance, edge.instance) ||
    !equal(
      { token: receipt.token, revision: receipt.revision },
      { token: edge.token, revision: edge.nextRevision },
    )
  )
    throw Error("Original maintenance plan does not match the archived legacy handoff");
  if (
    ready.schemaVersion !== 1 ||
    ready.digest !== phases.digest ||
    !equal(ready.receipt, receipt) ||
    !equal(ready.candidate, plan.candidate) ||
    !equal(
      { schemaVersion: release.schemaVersion, digest: release.digest },
      { schemaVersion: 1, digest: phases.digest },
    )
  )
    throw Error("Original maintenance ready or release evidence changed");
  return {
    planRecord,
    phases,
    archivedOffer,
    archivedReceipt,
    readyRecord,
    releaseRecord,
    bundle: plan.installed,
  };
}

/** A signed previous app on the exact chain below the verified modern
 * genesis. Missing provenance is not permission to interpret a name. */
export async function retireLegacyPreviousApps(
  userHome: string,
  anchor: Successor,
  current: Successor,
  assertCurrent: () => Promise<void>,
  ports: RetirementPorts,
  onBlocked?: (error: unknown) => void,
) {
  const p = maintenancePaths(userHome, anchor.token),
    parent = path.dirname(p.installed);
  const edges = await readLegacyAppRetirementEdges(p.root, anchor, onBlocked);
  if (!edges.length) return [];
  await assertCurrent();
  const found = [];
  for (const edge of edges) {
    const exact = maintenancePaths(userHome, edge.token);
    const quarantine = path.join(parent, `.Paseo-retiring-legacy-${edge.token}`);
    const bundle = path.join(quarantine, "bundle.app");
    if (!(await stat(exact.backup)) && !(await stat(quarantine))) continue;
    if (
      edge.oldRevision === current.nextRevision ||
      (edge.original.version !== current.nextVersion &&
        !olderVersion(edge.original.version, current.nextVersion))
    )
      continue;
    const assertUnclaimed = async () => {
      if (
        (await stat(exact.control)) ||
        (await stat(exact.staged)) ||
        (await stat(path.join(p.root, "offline-rollbacks-v1", edge.token))) ||
        (await stat(path.join(parent, `.Paseo-retiring-previous-${edge.token}`)))
      )
        throw Error("Legacy app is claimed by another maintenance operation");
    };
    try {
      await assertUnclaimed();
      const singular = await readReleasedSingularLegacyClaim(p.root, edge);
      const parentInfo = await requireDirectory(parent),
        device = parentInfo.dev;
      const live = inode(await requireDirectory(p.installed, device));
      const digest = createHash("sha256")
        .update(
          JSON.stringify({
            anchor,
            chain: edges.slice(0, edges.indexOf(edge) + 1),
            purpose: "retire-legacy-signed-app",
            ...(singular ? { singular } : {}),
          }),
        )
        .digest("hex");
      const checkProof = async () => {
        await assertCurrent();
        await assertUnclaimed();
        if (
          !equal(await readReleasedSingularLegacyClaim(p.root, edge), singular) ||
          !equal(
            (await readLegacyAppRetirementEdges(p.root, anchor)).slice(0, edges.indexOf(edge) + 1),
            edges.slice(0, edges.indexOf(edge) + 1),
          ) ||
          !equal(inode(await requireDirectory(parent)), inode(parentInfo)) ||
          !equal(inode(await requireDirectory(p.installed, device)), live)
        )
          throw Error("Legacy signed app retirement authority changed");
      };
      const result = await runOwnedRetirement(
        {
          parent,
          backup: exact.backup,
          quarantine,
          bundle,
          device,
          live,
          checkProof,
          ports,
          proof: {
            digest,
            teamId: INSTALLED_MAINTENANCE_TRUST.teamId,
            purpose: "retire-legacy-signed-app",
            ...(singular ? { bundle: singular.bundle } : {}),
            async verify(file, signed) {
              const readBuild = ports.readBuild ?? readNativeBundleBuild;
              const build = await readBuild(file);
              const currentBuild = await readBuild(p.installed);
              if (
                signed.revision !== edge.oldRevision ||
                signed.version !== edge.original.version ||
                !(
                  olderBuild(build, currentBuild) ||
                  (build === signed.version && olderVersion(build, current.nextVersion))
                )
              )
                throw Error(
                  "Legacy signed revision, version or build differs from archived predecessor",
                );
            },
          },
        },
        path.join(quarantine, "claim.json"),
      );
      found.push({ token: edge.token, result });
    } catch (error) {
      found.push({ token: edge.token, result: "unverified", error });
    }
  }
  return found;
}

async function inventoryRemainingManagedApps(userHome: string) {
  const location = path.join(userHome, "Documents", "Paseo");
  await requireDirectory(location);
  const contents = await physical.opendir(location);
  const found = [];
  let examined = 0;
  for await (const file of contents) {
    if (++examined > 1024)
      throw Error("Installed app directory exceeds the retirement inventory bound");
    if (
      /^\.Paseo-(?:previous|aborted)-[a-f0-9]{32}\.app$/.test(file.name) ||
      (/^\.Paseo-retiring-(?:previous|legacy|aborted)-[a-f0-9]{32}$/.test(file.name) &&
        (await stat(path.join(location, file.name, "bundle.app"))))
    )
      found.push(file.name);
  }
  return found.sort();
}

async function macBundleInUse(file: string) {
  if (process.platform !== "darwin") return true;
  const env = { PATH: "/usr/bin:/bin:/usr/sbin:/sbin", LC_ALL: "C" };
  const ps = await exec("/bin/ps", ["-axo", "command="], {
    timeout: 5000,
    maxBuffer: 4 * 1024 * 1024,
    env,
  });
  if (ps.stderr || ps.stdout.includes(file)) return true;
  try {
    const result = await exec(
      "/usr/sbin/lsof",
      ["-nP", "-a", "-u", String(process.getuid!()), "-t", "+D", file],
      { timeout: 10000, maxBuffer: 1024 * 1024, env },
    );
    return Boolean(result.stderr || result.stdout.trim());
  } catch (error) {
    const result = error as { code?: number; stdout?: string; stderr?: string };
    if (result.code === 1 && !result.stdout && !result.stderr) return false;
    throw error;
  }
}

function retentionDiagnostic(message: string, cause: unknown) {
  // electron-log serializes Error.stack but not Error.cause.
  const detail = cause instanceof Error ? cause.message.slice(0, 512) : "No exact evidence";
  return Error(`${message}: ${detail}`, { cause });
}

export async function retireFinalizedInstalledBackups(
  input: Input,
  warn: (error: unknown) => void,
) {
  if (process.platform !== "darwin" || !process.versions.electron) return;
  const { verifySignedInstalledBundle } = await import("./signed-installed-bundle.js");
  let after: string | null = null;
  let inUse = false;
  let retryCount = 0;
  const recordInUse = (message: string) => {
    if (retryCount === 0) warn(Error(message));
    inUse = true;
  };
  for (let page = 0; page < 128; page++) {
    try {
      const cursor: { next: string | null } | null = await withInstalledVersionRetirementFence(
        input,
        async (authority) => {
          const targets =
            after === null ? [authority.current, ...authority.historical] : authority.historical;
          for (const target of targets) {
            const assertCurrent = async () => {
              await authority.assertCurrent();
              if (target.token !== authority.current.token)
                await authority.assertHistorical(target);
            };
            const ports = { verifyBundle: verifySignedInstalledBundle, inUse: macBundleInUse };
            try {
              if (
                (await retireReleasedMaintenanceBackup(
                  input.userHome,
                  target,
                  assertCurrent,
                  ports,
                )) === "in-use"
              )
                recordInUse(`Previous app ${target.token} is in use`);
            } catch (error) {
              if (retryCount === 0)
                warn(retentionDiagnostic(`Previous app ${target.token} did not verify`, error));
            }
            if (target.token !== authority.current.token) {
              try {
                if (
                  (await retireReleasedDirectRepairCandidate(
                    input.userHome,
                    target,
                    authority,
                    ports,
                  )) === "in-use"
                )
                  recordInUse(`Released direct repair candidate ${target.token} is in use`);
              } catch (error) {
                if (retryCount === 0)
                  warn(
                    retentionDiagnostic(
                      `Released direct repair candidate ${target.token} did not verify`,
                      error,
                    ),
                  );
              }
            }
            try {
              if (
                (await retireReleasedAbortedApp(
                  input.userHome,
                  target,
                  authority.current,
                  assertCurrent,
                  ports,
                )) === "in-use"
              )
                recordInUse(`Aborted artifact of successor ${target.token} is in use`);
            } catch (error) {
              if (retryCount === 0)
                warn(
                  retentionDiagnostic(
                    `Aborted app for successor ${target.token} did not verify`,
                    error,
                  ),
                );
            }
            try {
              for (const result of await retireLegacyPreviousApps(
                input.userHome,
                target,
                authority.current,
                assertCurrent,
                ports,
                (error) => {
                  if (retryCount === 0)
                    warn(
                      retentionDiagnostic(
                        `Legacy history below ${target.token} was incomplete`,
                        error,
                      ),
                    );
                },
              )) {
                if (result.result === "in-use")
                  recordInUse(`Legacy previous app ${result.token} is in use`);
                if (result.result === "unverified" && retryCount === 0)
                  warn(
                    retentionDiagnostic(
                      `Legacy previous app ${result.token} did not verify`,
                      result.error,
                    ),
                  );
              }
            } catch (error) {
              if (retryCount === 0)
                warn(
                  retentionDiagnostic(`Legacy ancestry at ${target.token} did not verify`, error),
                );
            }
          }
          return { next: authority.nextHistorical };
        },
        { after, limit: 4 },
      );
      if (!cursor?.next || after === cursor.next) {
        if (inUse && retryCount < 2) {
          retryCount++;
          inUse = false;
          after = null;
          await pause(15_000, undefined, { ref: false });
          continue;
        }
        const remaining = await inventoryRemainingManagedApps(input.userHome);
        if (remaining.length)
          warn(
            Error(
              "Managed installed app copies retained: exact terminal evidence or idle-use check did not allow removal: " +
                remaining.join(", "),
            ),
          );
        return;
      }
      after = cursor.next;
    } catch (error) {
      if (!(error instanceof InstalledUpdateFinalizationBusy)) throw error;
      if (page === 127) throw error;
      await pause(1000, undefined, { ref: false });
    }
    await pause(150, undefined, { ref: false });
  }
}
