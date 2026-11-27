import { maintenancePaths, maintenancePrivateDirectory } from "./installed-maintenance.js";
import { constants } from "node:fs";
import { lstat, mkdir, open, readdir, realpath, rename, rmdir, unlink } from "node:fs/promises";
import path from "node:path";
import { randomUUID } from "node:crypto";
import { isDeepStrictEqual as equal } from "node:util";
import { readRegisteredDaemon, type RegisteredDaemon } from "../profile/registered-daemon.js";
import {
  createHandoffStore,
  validateExactDaemonUpdate,
  type HandoffIdentity,
  type HandoffReceipt,
  type ExactDaemonUpdate,
} from "./installed-daemon-handoff.js";

const metadata = {
  paseoDistribution: { schemaVersion: 1, channel: "local", updatePolicy: "local-only" },
};
function record(identity: HandoffIdentity): RegisteredDaemon {
  const { uid: _uid, ...fields } = identity;
  return { schemaVersion: 1, approved: true, ...fields };
}
function matches(a: RegisteredDaemon, b: RegisteredDaemon) {
  return Object.keys(b).every(
    (key) => a[key as keyof RegisteredDaemon] === b[key as keyof RegisteredDaemon],
  );
}
async function syncDir(root: string) {
  const handle = await open(root, constants.O_RDONLY);
  try {
    await handle.sync();
  } finally {
    await handle.close();
  }
}
async function privateFile(file: string, maximumBytes = 8192) {
  const handle = await open(file, constants.O_RDONLY | constants.O_NOFOLLOW);
  try {
    const stat = await handle.stat();
    if (
      !stat.isFile() ||
      stat.nlink !== 1 ||
      stat.uid !== process.getuid!() ||
      (stat.mode & 0o777) !== 0o600 ||
      stat.size > maximumBytes
    )
      throw Error("Untrusted CAS file");
    return { stat, bytes: await handle.readFile("utf8") };
  } finally {
    await handle.close();
  }
}
async function exclusiveWrite(file: string, bytes: string) {
  const handle = await open(file, constants.O_CREAT | constants.O_EXCL | constants.O_WRONLY, 0o600);
  try {
    await handle.writeFile(bytes);
    await handle.sync();
  } finally {
    await handle.close();
  }
}
export function validateInstalledHandoffReceipt(
  capability: ExactDaemonUpdate,
  receipt: HandoffReceipt,
) {
  validateExactDaemonUpdate(capability);
  const result = receipt.instance,
    original = capability.original;
  if (
    receipt.schemaVersion !== 1 ||
    receipt.token !== capability.token ||
    ![capability.oldRevision, capability.nextRevision].includes(receipt.revision) ||
    original.uid !== process.getuid!() ||
    result.uid !== original.uid ||
    result.home !== original.home ||
    result.serverId !== original.serverId ||
    result.listen !== original.listen ||
    !Number.isSafeInteger(result.pid) ||
    result.pid <= 0 ||
    !result.startedAt ||
    (result.pid === original.pid && result.startedAt === original.startedAt) ||
    result.version !==
      (receipt.revision === capability.nextRevision ? capability.nextVersion : original.version)
  )
    throw Error("Invalid exact CAS receipt");
}

export interface InstalledProvisionFence {
  readonly kind: "installed-maintenance-provision-fence";
}
const provisionScopes = new WeakMap<
  InstalledProvisionFence,
  { userHome: string; assert(): Promise<void> }
>();

/** Trusted maintenance composition only, never IPC input. The opaque token keeps
 * CAS on the already-owned exact provision inode; it cannot clear/reclaim a lock. */
export async function withOwnedInstalledProvisionFence<T>(
  userHome: string,
  expected: { dev: number; ino: number },
  verifyAuthority: () => Promise<void>,
  operation: (scope: InstalledProvisionFence) => Promise<T>,
) {
  const lock = path.join(userHome, ".paseo-installed", "provision.lock");
  const assert = async () => {
    await verifyAuthority();
    const actual = await lstat(lock);
    if (
      !actual.isDirectory() ||
      actual.isSymbolicLink() ||
      actual.uid !== process.getuid!() ||
      (actual.mode & 0o777) !== 0o700 ||
      actual.dev !== expected.dev ||
      actual.ino !== expected.ino
    )
      throw Error("Owned provision fence changed");
  };
  await assert();
  const scope: InstalledProvisionFence = { kind: "installed-maintenance-provision-fence" };
  provisionScopes.set(scope, { userHome, assert });
  try {
    const result = await operation(scope);
    await assert();
    return result;
  } finally {
    provisionScopes.delete(scope);
  }
}

async function provisionContext(userHome: string, fence?: InstalledProvisionFence) {
  const root = path.join(userHome, ".paseo-installed"),
    lock = path.join(root, "provision.lock");
  const scoped = fence ? provisionScopes.get(fence) : undefined;
  if (fence && (!scoped || scoped.userHome !== userHome)) throw Error("Unissued provision fence");
  if (scoped) await scoped.assert();
  else {
    await mkdir(lock, { mode: 0o700 });
    await syncDir(root);
  }
  const owned = await lstat(lock);
  const assert = async () => {
    if (scoped) await scoped.assert();
    const actual = await lstat(lock);
    if (actual.isSymbolicLink() || actual.dev !== owned.dev || actual.ino !== owned.ino)
      throw Error("CAS lock ownership changed");
  };
  return {
    assert,
    async release() {
      await assert();
      if (!scoped) {
        await rmdir(lock);
        await syncDir(root);
      }
    },
  };
}

/** Main-only cold boot. Keep the completed release receipt immutable. */
export async function registerInstalledColdStart(
  userHome: string,
  previous: RegisteredDaemon,
  start: () => Promise<RegisteredDaemon>,
) {
  const root = path.join(userHome, ".paseo-installed"), file = path.join(root, "daemon.json");
  await maintenancePrivateDirectory(root);
  const lock = await provisionContext(userHome);
  const temp = path.join(root, `.boot-registration-${randomUUID()}.json`);
  let temporaryWritten = false;
  try {
    const original = await privateFile(file);
    if (!equal(JSON.parse(original.bytes), previous))
      throw Error("Daemon registration changed before startup");
    const active = path.join(root, "daemon-update-v1");
    await maintenancePrivateDirectory(active);
    if ((await readdir(active)).length) throw Error("An update is still being processed");
    const next = await start();
    if (!equal({ ...next, pid: previous.pid, startedAt: previous.startedAt }, previous))
      throw Error("Cold start cannot change the registered workspace or version");
    await exclusiveWrite(temp, JSON.stringify(next) + "\n");
    temporaryWritten = true;
    await lock.assert();
    const current = await privateFile(file);
    if (current.stat.dev !== original.stat.dev || current.stat.ino !== original.stat.ino ||
        current.bytes !== original.bytes || (await readdir(active)).length)
      throw Error("Daemon registration or update state changed during startup");
    await rename(temp, file);
    temporaryWritten = false;
    await syncDir(root);
    return next;
  } finally {
    try { if (temporaryWritten) await unlink(temp); } finally { await lock.release(); }
  }
}

/** No production wiring. Same cooperative lock as the official provisioning CLI. */
async function registrationCas(
  userHome: string,
  capability: ExactDaemonUpdate,
  receipt: HandoffReceipt,
  provisionFence?: InstalledProvisionFence,
  recovery?: {
    expected: HandoffIdentity;
    preimage: string;
    snapshot?: { bytes: string; dev: number; ino: number };
  },
): Promise<void> {
  validateInstalledHandoffReceipt(capability, receipt);
  const store = await createHandoffStore(userHome, process.getuid!());
  if (
    JSON.stringify(await store.read("hold")) !== JSON.stringify(capability) ||
    JSON.stringify(await store.read("receipt")) !== JSON.stringify(receipt)
  )
    throw Error("Durable handoff evidence mismatch");
  const root = path.join(userHome, ".paseo-installed");
  const provision = await provisionContext(userHome, provisionFence);
  const expected = recovery ? recovery.expected : capability.original;
  const file = path.join(root, "daemon.json");
  const temporary = path.join(root, `.daemon-update-${randomUUID()}.tmp`);
  let temporaryExists = false;
  try {
    const before = await privateFile(file);
    if (
      recovery?.snapshot &&
      !equal({ bytes: before.bytes, dev: before.stat.dev, ino: before.stat.ino }, recovery.snapshot)
    )
      throw Error("Recovery registration snapshot changed");
    const current = readRegisteredDaemon({
      packaged: true,
      metadata,
      userHome,
      version: expected.version,
    });
    if (!current || !matches(current, record(expected))) throw Error("Registration CAS conflict");
    // Immutable preimage, scoped to the existing single handoff. Never auto-restore.
    const preimage =
      recovery?.preimage ?? path.join(root, "daemon-update-v1", "registration-preimage.json");
    try {
      await exclusiveWrite(preimage, before.bytes);
    } catch (error) {
      if (
        (error as NodeJS.ErrnoException).code !== "EEXIST" ||
        (await privateFile(preimage)).bytes !== before.bytes
      )
        throw error;
    }
    await syncDir(path.dirname(preimage));
    await exclusiveWrite(temporary, JSON.stringify(record(receipt.instance)));
    temporaryExists = true;
    const check = await privateFile(file);
    if (
      check.stat.dev !== before.stat.dev ||
      check.stat.ino !== before.stat.ino ||
      check.bytes !== before.bytes
    )
      throw Error("Registration changed before CAS");
    await provision.assert();
    await rename(temporary, file);
    temporaryExists = false;
    await syncDir(root);
    const verified = readRegisteredDaemon({
      packaged: true,
      metadata,
      userHome,
      version: receipt.instance.version,
    });
    if (!verified || !matches(verified, record(receipt.instance)))
      throw Error("Registration replacement verification failed");
  } finally {
    if (temporaryExists) await unlink(temporary).catch(() => undefined);
  }
  // Failure skips release and retains the exact scope for explicit recovery.
  await provision.release();
}

export async function refreshInstalledRegistration(
  userHome: string,
  capability: ExactDaemonUpdate,
  receipt: HandoffReceipt,
  provisionFence?: InstalledProvisionFence,
) {
  if (provisionFence) {
    const scoped = provisionScopes.get(provisionFence);
    if (!scoped || scoped.userHome !== userHome) throw Error("Unissued provision fence");
  }
  return registrationCas(userHome, capability, receipt, provisionFence);
}
async function assertRetainedGenerationDirectory(location: string) {
  const info = await lstat(location);
  if (
    !info.isDirectory() ||
    info.isSymbolicLink() ||
    info.uid !== process.getuid!() ||
    (info.mode & 0o777) !== 0o700 ||
    (await realpath(location)) !== location
  )
    throw Error("Untrusted retained generation");
}
async function retainedRegistrationIdentity(
  directory: string,
  snapshot: { bytes: string; dev: number; ino: number },
  digest: string,
  capability: ExactDaemonUpdate,
): Promise<HandoffIdentity> {
  const registered = JSON.parse(snapshot.bytes);
  let expected: HandoffIdentity | undefined = equal(registered, record(capability.original))
    ? capability.original
    : undefined;
  const parent = path.dirname(directory);
  for (const name of await readdir(parent)) {
    if (!/^[a-f0-9-]{36}$/.test(name)) throw Error("Unknown retained generation");
    const location = path.join(parent, name);
    await assertRetainedGenerationDirectory(location);
    const historical = JSON.parse(
      (await privateFile(path.join(location, "intent.json"), 131072)).bytes,
    );
    if (historical.digest !== digest || !equal(historical.capability, capability))
      throw Error("Retained generation plan changed");
    if (!equal(historical.registration, snapshot) || !historical.before.receipt) continue;
    const candidate = JSON.parse(historical.before.receipt.bytes) as HandoffReceipt;
    validateInstalledHandoffReceipt(capability, candidate);
    if (
      candidate.revision === capability.nextRevision &&
      equal(record(candidate.instance), registered)
    )
      expected = candidate.instance;
  }
  if (!expected) throw Error("Recovery registration has no exact retained receipt history");
  return expected;
}
/** Exact captured registration bytes/inode, validated against original or retained
 * registered-generation evidence. A newer receipt alone is never a CAS preimage. */
export async function refreshInstalledRegistrationGeneration(
  userHome: string,
  capability: ExactDaemonUpdate,
  receipt: HandoffReceipt,
  generation: string,
  provisionFence: InstalledProvisionFence,
) {
  validateExactDaemonUpdate(capability);
  const scoped = provisionScopes.get(provisionFence);
  if (!scoped || scoped.userHome !== userHome || !/^[a-f0-9-]{36}$/.test(generation))
    throw Error("Unissued recovery registration scope");
  await scoped.assert();
  const root = maintenancePaths(userHome, capability.token).control;
  await maintenancePrivateDirectory(path.dirname(root));
  await maintenancePrivateDirectory(root);
  const plan = await privateFile(path.join(root, "plan.json"), 131072);
  const directory = path.join(root, "generations", generation);
  const intent = JSON.parse((await privateFile(path.join(directory, "intent.json"), 131072)).bytes);
  const { createHash } = await import("node:crypto");
  if (
    intent.digest !== createHash("sha256").update(plan.bytes).digest("hex") ||
    JSON.stringify(intent.capability) !== JSON.stringify(capability)
  )
    throw Error("Recovery registration plan changed");
  const snapshot = intent.registration;
  if (
    !snapshot ||
    typeof snapshot.bytes !== "string" ||
    !Number.isSafeInteger(snapshot.dev) ||
    !Number.isSafeInteger(snapshot.ino)
  )
    throw Error("Missing recovery registration snapshot");
  const expected = await retainedRegistrationIdentity(
    directory,
    snapshot,
    intent.digest,
    capability,
  );
  return registrationCas(userHome, capability, receipt, provisionFence, {
    expected,
    snapshot,
    preimage: equal(expected, capability.original)
      ? path.join(userHome, ".paseo-installed/daemon-update-v1/registration-preimage.json")
      : path.join(directory, "registration-preimage.json"),
  });
}
