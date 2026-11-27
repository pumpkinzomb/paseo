// Shared by future versioned readers and retirement. This does not acquire or
// replace the installed updater's official provision/handoff authority.
// Callers holding both must acquire official authority first, then this lease.
import { randomUUID } from "node:crypto";
import { constants, type BigIntStats } from "node:fs";
import * as fs from "node:fs/promises";
import path from "node:path";

const filename = ".version-archive-exclusive-v1.lock";
const token = /^[a-f0-9]{32}$/;
const digest = /^[a-f0-9]{64}$/;
const revision = /^[a-f0-9]{40}$/;
interface Identity {
  dev: string;
  ino: string;
}
type Operation =
  | { kind: "read"; token: string }
  | { kind: "publish"; token: string }
  | { kind: "retire"; currentToken: string; installedRevision: string; approvalDigest: string };
type AssertAuthority = (operation: Operation) => boolean | Promise<boolean>;
export interface InstalledVersionArchiveLease {
  trackReader(closed: PromiseLike<unknown>): void;
  retainForNativeHandoff(): void;
}
const scopes = new WeakMap<
  InstalledVersionArchiveLease,
  {
    root: string;
    operationBytes: string;
    assertNamed(): Promise<void>;
    assertCurrent: AssertAuthority;
  }
>();

export class InstalledVersionArchiveBusy extends Error {
  constructor() {
    super("Version archive lease is busy or its prior lifecycle is unconfirmed");
  }
}

function isIdentity(stat: BigIntStats, id: Identity) {
  return String(stat.dev) === id?.dev && String(stat.ino) === id?.ino;
}
async function rootStat(root: string, identity: Identity) {
  const info = await fs.lstat(root, { bigint: true });
  if (
    !identity ||
    !info.isDirectory() ||
    !isIdentity(info, identity) ||
    info.uid !== BigInt(process.getuid!()) ||
    (info.mode & 0o777n) !== 0o700n ||
    (await fs.realpath(root)) !== root
  )
    throw Error("Unsafe or replaced version archive lease root");
  return info;
}
async function syncRoot(root: string) {
  const fd = await fs.open(root, constants.O_RDONLY | constants.O_DIRECTORY | constants.O_NOFOLLOW);
  try {
    await fd.sync();
  } finally {
    await fd.close();
  }
}
function exactOperation(operation: Operation): Operation {
  if (
    (operation?.kind === "read" || operation?.kind === "publish") &&
    token.test(operation.token ?? "")
  )
    return { kind: operation.kind, token: operation.token };
  if (
    operation?.kind === "retire" &&
    token.test(operation.currentToken ?? "") &&
    revision.test(operation.installedRevision ?? "") &&
    digest.test(operation.approvalDigest ?? "")
  )
    return {
      kind: "retire",
      currentToken: operation.currentToken,
      installedRevision: operation.installedRevision,
      approvalDigest: operation.approvalDigest,
    };
  throw Error("Version archive lease requires exact operation scope");
}

/** Check an unforgeable in-process capability before opening or unlinking an archive. */
export async function assertInstalledVersionArchiveLease(
  lease: InstalledVersionArchiveLease,
  { deploymentRoot, operation }: { deploymentRoot: string; operation: Operation },
) {
  const current = scopes.get(lease);
  const expected = exactOperation(operation);
  if (
    !current ||
    current.root !== deploymentRoot ||
    current.operationBytes !== JSON.stringify(expected)
  )
    throw Error("Version archive operation is outside its held lease");
  await current.assertNamed();
  if ((await current.assertCurrent(expected)) !== true)
    throw Error("Version archive operation authority changed");
  await current.assertNamed();
}

/** Exclusive on purpose: Squirrel's later HTTP file reads are not a read-only lookup.
 * Await callback and every guarded consumer's real closure. A crash or ambiguous
 * native ownership transition leaves a private fence; never steal based on age/PID.
 */
export async function withInstalledVersionArchiveLease<T>(
  {
    deploymentRoot,
    deploymentIdentity,
    operation,
    assertCurrent,
  }: {
    deploymentRoot: string;
    deploymentIdentity: Identity;
    operation: Operation;
    assertCurrent: AssertAuthority;
  },
  runOperation: (lease: InstalledVersionArchiveLease) => T | Promise<T>,
) {
  const expected = exactOperation(operation);
  if (typeof assertCurrent !== "function" || typeof runOperation !== "function")
    throw Error("Version archive lease requires fresh authority and a scoped callback");
  await rootStat(deploymentRoot, deploymentIdentity);
  if ((await assertCurrent(expected)) !== true)
    throw Error("Version archive operation authority is unconfirmed");
  const lockPath = path.join(deploymentRoot, filename);
  const nonce = randomUUID();
  const record = JSON.stringify({
    schemaVersion: 1,
    nonce,
    ownerPid: process.pid,
    deploymentIdentity,
    operation: expected,
  });
  // A retirement-only lease has no native reader that can outlive its owner.
  // Publish its full owner identity atomically so startup can recover it
  // alongside that owner's verified retirement fences.
  const stage = expected.kind === "retire" ?
    path.join(deploymentRoot, `.retirement-lease-${nonce}.json`) : null;
  const fd = await fs.open(stage ?? lockPath, "wx", 0o600).catch((error) => {
    if ((error as NodeJS.ErrnoException).code === "EEXIST") throw new InstalledVersionArchiveBusy();
    throw error;
  });
  let stageExists = Boolean(stage);
  const lock = await fd.stat({ bigint: true });
  let mayRelease = false;
  let preserve = false;
  let accepting = true;
  const consumers: Promise<boolean>[] = [];
  async function assertNamed() {
    const named = await fs.lstat(lockPath, { bigint: true });
    const current = await fd.stat({ bigint: true });
    if (
      named.dev !== lock.dev ||
      named.ino !== lock.ino ||
      named.uid !== lock.uid ||
      (named.mode & 0o777n) !== 0o600n ||
      !named.isFile() ||
      named.nlink !== 1n ||
      !boundContents(current)
    )
      throw Error("Version archive lease changed");
    await rootStat(deploymentRoot, deploymentIdentity);
  }
  let contents: BigIntStats | undefined;
  function boundContents(info: BigIntStats) {
    return (
      contents &&
      info.size === contents.size &&
      info.ctimeNs === contents.ctimeNs &&
      info.mtimeNs === contents.mtimeNs
    );
  }
  const lease = Object.freeze({
    /** Consumers must resolve only after the exact reader/child/HTTP server is closed. */
    trackReader(closed: PromiseLike<unknown>) {
      if (!accepting || expected.kind !== "read" || typeof closed?.then !== "function")
        throw Error("Exact reader closure is required in an active read lease");
      consumers.push(
        Promise.resolve(closed).then(
          () => {
            return true;
          },
          () => {
            preserve = true;
            return false;
          },
        ),
      );
    },
    /** The native updater may outlive this process; leave the fence for separately verified recovery. */
    retainForNativeHandoff() {
      if (!accepting || expected.kind !== "read")
        throw Error("Native handoff requires its exact read lease");
      preserve = true;
    },
  });
  try {
    await fd.writeFile(record);
    await fd.sync();
    if (stage) {
      await fs.link(stage, lockPath).catch((error: NodeJS.ErrnoException) => {
        if (error.code === "EEXIST") throw new InstalledVersionArchiveBusy();
        throw error;
      });
      await fs.unlink(stage);
      stageExists = false;
    }
    contents = await fd.stat({ bigint: true });
    await syncRoot(deploymentRoot);
    await assertNamed();
    scopes.set(lease, {
      root: deploymentRoot,
      operationBytes: JSON.stringify(expected),
      assertNamed,
      assertCurrent,
    });
    mayRelease = true;
    await assertInstalledVersionArchiveLease(lease, { deploymentRoot, operation: expected });
    return await runOperation(lease);
  } finally {
    accepting = false;
    await Promise.all(consumers);
    scopes.delete(lease);
    try {
      if (mayRelease && !preserve) {
        await assertNamed();
        await fs.unlink(lockPath);
        await syncRoot(deploymentRoot);
      }
    } finally {
      await fd.close();
      if (stage && stageExists) {
        const current = await fs.lstat(stage, { bigint: true });
        if (current.dev !== lock.dev || current.ino !== lock.ino || !current.isFile())
          throw Error("Retirement lease staging changed");
        await fs.unlink(stage);
      }
    }
  }
}
