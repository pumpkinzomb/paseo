// Internal destructive executor. Ports must bind the signed installer, control
// generation and shared reader/Apply exclusion; a catalog/folder name is not authority.
import { constants, type BigIntStats } from "node:fs";
import * as fs from "node:fs/promises";
import path from "node:path";
import { isDeepStrictEqual } from "node:util";
import type { InstalledVersionArtifact } from "./installed-version-archive-reader.js";
import type {
  VersionRetirementState,
  planForwardOnlyArchiveRetirement,
} from "./installed-version-retirement-plan.js";
import type {
  assertInstalledVersionArchiveLease,
  withInstalledVersionArchiveLease,
} from "./installed-version-archive-lease.js";

type Identity = VersionRetirementState["deploymentIdentity"];
type PlanItem = ReturnType<typeof planForwardOnlyArchiveRetirement>[number];
export interface VersionArchiveRetirementResult {
  token: string;
  outcome: "retained" | "retired" | "already-retired" | "uncertain";
}
interface Ports {
  readVerifiedState(): Promise<VersionRetirementState>;
  withIdleInstallerLease<T>(operation: () => Promise<T>): Promise<T>;
  archiveInUse(request: {
    artifact: InstalledVersionArtifact;
    original: string;
    current: string;
    originalSlot: string;
    currentSlot: string;
  }): Promise<boolean>;
  beforeUnlink?(): Promise<void>;
}
interface Owner {
  schemaVersion: number;
  kind: string;
  archiveRelativePath: string;
  deploymentIdentity: Identity;
  artifact: InstalledVersionArtifact;
  slotIdentity: Identity;
  archiveIdentity: Identity;
}
interface Dependencies {
  plan: typeof planForwardOnlyArchiveRetirement;
  assertLease: typeof assertInstalledVersionArchiveLease;
  withLease: typeof withInstalledVersionArchiveLease;
  verifyPayload(
    slotName: string,
    artifact: InstalledVersionArtifact,
    archiveIdentity: Identity,
  ): Promise<void>;
}

const identity = ({ dev, ino }: BigIntStats) => ({ dev: String(dev), ino: String(ino) });
const uid = () => BigInt(process.getuid!());
const missing = async (name: string) =>
  fs.lstat(name, { bigint: true }).catch((error) => {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
    return null;
  });
const identical = (stat: BigIntStats | null, expected: Identity) =>
  stat && isDeepStrictEqual(identity(stat), expected);
async function privateDirectory(name: string, expected?: Identity, dev?: bigint) {
  const info = await fs.lstat(name, { bigint: true });
  if (
    !info.isDirectory() ||
    info.uid !== uid() ||
    (info.mode & 0o777n) !== 0o700n ||
    (dev !== undefined && info.dev !== dev) ||
    (expected && !identical(info, expected)) ||
    (await fs.realpath(name)) !== name
  )
    throw Error("Version retirement directory identity changed");
  return info;
}
async function syncDir(dir: string) {
  const handle = await fs.open(
    dir,
    constants.O_RDONLY | constants.O_DIRECTORY | constants.O_NOFOLLOW,
  );
  try {
    await handle.sync();
  } finally {
    await handle.close();
  }
}
async function readOwner(name: string) {
  const handle = await fs.open(
    name,
    constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK,
  );
  try {
    const initial = await handle.stat({ bigint: true });
    if (
      !initial.isFile() ||
      initial.uid !== uid() ||
      initial.nlink !== 1n ||
      (initial.mode & 0o777n) !== 0o600n ||
      initial.size > 8192n
    )
      throw Error("Unsafe version owner evidence");
    const buffer = Buffer.alloc(Number(initial.size) + 1);
    const { bytesRead } = await handle.read(buffer, 0, buffer.length, 0);
    const after = await handle.stat({ bigint: true });
    if (
      BigInt(bytesRead) !== initial.size ||
      after.ctimeNs !== initial.ctimeNs ||
      !identical(await missing(name), identity(initial))
    )
      throw Error("Version owner evidence changed");
    return { bytes: buffer.subarray(0, bytesRead).toString("utf8"), info: identity(initial) };
  } finally {
    await handle.close();
  }
}
async function wasRetired({
  tombstone,
  claimPath,
  slot,
  item,
  deploymentIdentity,
}: {
  tombstone: string;
  claimPath: string;
  slot: string;
  item: PlanItem;
  deploymentIdentity: Identity;
}) {
  if (!(await missing(tombstone))) return false;
  const saved = JSON.parse((await readOwner(tombstone)).bytes);
  if (
    saved.schemaVersion !== 1 ||
    saved.kind !== "version-slot-retirement" ||
    !isDeepStrictEqual(saved.owner?.artifact, item.artifact) ||
    saved.owner?.archiveRelativePath !== item.archiveRelativePath ||
    !isDeepStrictEqual(saved.owner?.deploymentIdentity, deploymentIdentity) ||
    (await missing(claimPath)) ||
    (await missing(slot))
  )
    throw Error("Version retirement evidence requires review");
  return true;
}

async function retireOne(
  {
    deploymentRoot,
    deploymentIdentity,
    installed,
    item,
    ports,
  }: {
    deploymentRoot: string;
    deploymentIdentity: Identity;
    installed: InstalledVersionArtifact;
    item: PlanItem;
    ports: Ports;
  },
  deps: Dependencies,
): Promise<VersionArchiveRetirementResult["outcome"]> {
  const root = await privateDirectory(deploymentRoot, deploymentIdentity);
  const zip = path.join(deploymentRoot, item.archiveRelativePath);
  const slot = path.dirname(zip);
  const archiveParent = path.dirname(slot);
  const versions = path.dirname(archiveParent);
  const parentIdentity = identity(await privateDirectory(archiveParent, undefined, root.dev));
  const versionsIdentity = identity(await privateDirectory(versions, undefined, root.dev));
  const ownerPath = path.join(slot, "owner-v1.json");
  const control = path.join(deploymentRoot, ".retirement-v1");
  await fs.mkdir(control, { mode: 0o700 }).catch((error) => {
    if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
  });
  const controlIdentity = identity(await privateDirectory(control, undefined, root.dev));
  const claimPath = path.join(control, `${item.artifact.token}.lock`);
  const tombstone = path.join(control, `${item.artifact.token}.retired-v1.json`);
  if (await wasRetired({ tombstone, claimPath, slot, item, deploymentIdentity }))
    return "already-retired";
  const claim = await fs.open(claimPath, "wx", 0o600);
  const claimIdentity = identity(await claim.stat({ bigint: true }));
  let interrupted = false;
  try {
    const stamp = await readOwner(ownerPath);
    const owner = JSON.parse(stamp.bytes) as Owner;
    if (
      owner.schemaVersion !== 1 ||
      owner.kind !== "installed-version-archive" ||
      owner.archiveRelativePath !== item.archiveRelativePath ||
      !isDeepStrictEqual(owner.deploymentIdentity, deploymentIdentity) ||
      !isDeepStrictEqual(owner.artifact, item.artifact)
    )
      throw Error("Version owner does not match retirement plan");

    async function assertPlan() {
      const state = await ports.readVerifiedState();
      const now = deps.plan(state);
      if (
        !isDeepStrictEqual(state.deploymentIdentity, deploymentIdentity) ||
        !isDeepStrictEqual(state.signedInstalled, installed) ||
        !now.some((candidate) => isDeepStrictEqual(candidate, item))
      )
        throw Error("Finalized installed authority changed");
    }

    async function assertExactSlot(currentSlot: string) {
      const retainedOwner = path.join(currentSlot, "owner-v1.json");
      await privateDirectory(deploymentRoot, deploymentIdentity);
      await privateDirectory(versions, versionsIdentity, root.dev);
      await privateDirectory(archiveParent, parentIdentity, root.dev);
      await privateDirectory(currentSlot, owner.slotIdentity, root.dev);
      await privateDirectory(control, controlIdentity, root.dev);
      if (
        !identical(await missing(claimPath), claimIdentity) ||
        (currentSlot !== slot && (await missing(slot))) ||
        !isDeepStrictEqual(await readOwner(retainedOwner), stamp) ||
        !isDeepStrictEqual((await fs.readdir(currentSlot)).sort(), [
          "candidate.zip",
          "owner-v1.json",
        ])
      )
        throw Error("Unknown or changed version slot content");
    }

    async function revalidate(currentSlot: string) {
      const archive = path.join(currentSlot, "candidate.zip");
      await assertPlan();
      await assertExactSlot(currentSlot);
      await deps.verifyPayload(currentSlot, item.artifact, owner.archiveIdentity);
      if (
        (await ports.archiveInUse({
          artifact: item.artifact,
          original: zip,
          current: archive,
          originalSlot: slot,
          currentSlot,
        })) !== false
      )
        throw Error("Version archive usage unconfirmed");
      // Hash and usage checks can take time; repeat authority and exact members
      // near the destructive boundary instead of relying on that old observation.
      await assertPlan();
      await assertExactSlot(currentSlot);
    }

    await revalidate(slot);
    const quarantine = await fs.mkdtemp(path.join(control, ".pending-"));
    const quarantineIdentity = identity(await privateDirectory(quarantine, undefined, root.dev));
    const detachedSlot = path.join(quarantine, "owned-slot");
    const detachedArchive = path.join(detachedSlot, "candidate.zip");
    const detachedOwner = path.join(detachedSlot, "owner-v1.json");
    await claim.writeFile(
      JSON.stringify({
        schemaVersion: 1,
        kind: "version-slot-retirement",
        owner,
        quarantine,
        quarantineIdentity,
      }),
    );
    await claim.sync();
    await syncDir(quarantine);
    await syncDir(control);
    if (await missing(detachedSlot)) throw Error("Version quarantine was not empty");
    await assertPlan();
    await assertExactSlot(slot);
    interrupted = true; // Keep the durable fence and exact evidence on unknown completion.
    await fs.rename(slot, detachedSlot);
    await syncDir(archiveParent);
    await syncDir(quarantine);
    await revalidate(detachedSlot);
    if (ports.beforeUnlink) {
      await ports.beforeUnlink();
      await revalidate(detachedSlot);
    }
    await privateDirectory(quarantine, quarantineIdentity, root.dev);
    if (
      !identical(await missing(detachedArchive), owner.archiveIdentity) ||
      !identical(await missing(detachedOwner), stamp.info)
    )
      throw Error("Quarantined version slot changed");
    // Detach the whole build atomically. Never recursively delete an unknown
    // sidecar inserted after the scan, and never rmdir the semantic-version parent.
    await fs.unlink(detachedArchive);
    await fs.unlink(detachedOwner);
    await syncDir(detachedSlot);
    await fs.rmdir(detachedSlot);
    await syncDir(quarantine);
    await fs.rmdir(quarantine);
    await fs.link(claimPath, tombstone);
    await syncDir(control);
    interrupted = false;
    return "retired";
  } catch (error) {
    if (interrupted) return "uncertain";
    throw error;
  } finally {
    await claim.close();
    if (!interrupted && identical(await missing(claimPath), claimIdentity)) {
      await fs.unlink(claimPath);
      await syncDir(control);
    }
  }
}

export async function executeForwardOnlyVersionArchiveRetirement(
  { deploymentRoot, deploymentIdentity }: { deploymentRoot: string; deploymentIdentity: Identity },
  ports: Ports,
  deps: Dependencies,
): Promise<VersionArchiveRetirementResult[]> {
  for (const required of ["readVerifiedState", "withIdleInstallerLease", "archiveInUse"] as const)
    if (typeof ports?.[required] !== "function")
      throw Error("Version retirement authority port is missing");
  if (!/^\d+$/.test(deploymentIdentity?.dev ?? "") || !/^\d+$/.test(deploymentIdentity?.ino ?? ""))
    throw Error("Exact deployment identity is required");
  return ports.withIdleInstallerLease(async () => {
    await privateDirectory(deploymentRoot, deploymentIdentity);
    const state = await ports.readVerifiedState();
    if (!isDeepStrictEqual(state.deploymentIdentity, deploymentIdentity)) return [];
    const plan = deps.plan(state);
    if (!plan.length) return [];
    const installed = structuredClone(state.signedInstalled);
    const operation = {
      kind: "retire",
      currentToken: state.signedInstalled.token,
      installedRevision: state.signedInstalled.revision,
      approvalDigest: state.approvalDigest,
    } as const;
    const authority = {
      deploymentRoot,
      deploymentIdentity,
      operation,
      assertCurrent: async () => {
        const current = await ports.readVerifiedState();
        return (
          current.approvalDigest === operation.approvalDigest &&
          isDeepStrictEqual(current.deploymentIdentity, deploymentIdentity) &&
          isDeepStrictEqual(current.signedInstalled, installed) &&
          deps.plan(current).length > 0
        );
      },
    };
    return deps.withLease(authority, async (lease) => {
      const results: VersionArchiveRetirementResult[] = [];
      for (const item of plan) {
        try {
          await deps.assertLease(lease, { deploymentRoot, operation });
          const outcome = await retireOne(
            {
              deploymentRoot,
              deploymentIdentity,
              installed,
              item,
              ports: {
                ...ports,
                readVerifiedState: async () => {
                  await deps.assertLease(lease, { deploymentRoot, operation });
                  const current = await ports.readVerifiedState();
                  if (current.approvalDigest !== operation.approvalDigest)
                    throw Error("Exact retirement approval changed");
                  return current;
                },
              },
            },
            deps,
          );
          results.push({ token: item.artifact.token, outcome });
        } catch {
          results.push({ token: item.artifact.token, outcome: "retained" });
        }
      }
      return results;
    });
  });
}
