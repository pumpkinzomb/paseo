// Only the signed maintenance owner may call this module. No rollback operation.
import { constants } from "node:fs";
import * as nodeFs from "node:fs/promises";
import { createHash } from "node:crypto";
import { createRequire } from "node:module";
import path from "node:path";
import { isDeepStrictEqual as equal } from "node:util";
import { z } from "zod";

const fs = process.versions.electron
  ? (createRequire(__filename)("original-fs") as typeof import("node:fs")).promises
  : nodeFs;
const physicalId = z
  .object({ dev: z.string().regex(/^\d+$/), ino: z.string().regex(/^\d+$/) })
  .strict();
const digestSchema = z.string().regex(/^[a-f0-9]{64}$/);
const intentSchema = z
  .object({
    schemaVersion: z.literal(1),
    purpose: z.literal("installed-app-exchange"),
    digest: digestSchema,
    parent: physicalId,
    original: physicalId,
    candidate: physicalId,
  })
  .strict();
interface ExchangePorts {
  record(file: string): Promise<{ bytes: string; dev: number; ino: number }>;
  publish(file: string, bytes: string): Promise<void>;
  assertOffline(): Promise<void>;
  verifyOriginal(file: string): Promise<void>;
  verifyCandidate(file: string): Promise<void>;
  swap(intentHash: string): Promise<void>;
  checkpoint?(point: "app-exchanged" | "app-exchange-committed" | "app-old-retired"): Promise<void>;
}
interface ExchangePaths {
  control: string;
  installed: string;
  staged: string;
  backup: string;
  candidate: string;
}
type Id = z.infer<typeof physicalId>;

const commitSchema = z
  .object({
    schemaVersion: z.literal(1),
    digest: digestSchema,
    intentSha256: digestSchema,
    repairSource: physicalId,
  })
  .strict();

const hash = (bytes: string) => createHash("sha256").update(bytes).digest("hex");
const missing = (error: unknown) => (error as NodeJS.ErrnoException).code === "ENOENT";
async function stat(file: string) {
  return fs.lstat(file, { bigint: true }).catch((error: unknown) => {
    if (missing(error)) return null;
    throw error;
  });
}
async function identity(file: string): Promise<Id | null> {
  const value = await stat(file);
  if (!value) return null;
  if (
    !value.isDirectory() ||
    value.uid !== BigInt(process.getuid!()) ||
    (value.mode & 0o022n) !== 0n ||
    (await fs.realpath(file)) !== file
  )
    throw Error("Untrusted atomic app replacement directory");
  return { dev: String(value.dev), ino: String(value.ino) };
}
async function syncParent(directory: string) {
  const handle = await fs.open(directory, constants.O_DIRECTORY | constants.O_NOFOLLOW);
  try {
    await handle.sync();
  } finally {
    await handle.close();
  }
}
const intentPath = (p: ExchangePaths) => path.join(p.control, "app-exchange-intent.json");
const commitPath = (p: ExchangePaths) => path.join(p.control, "app-exchange-committed.json");

export function createInstalledAppExchange(p: ExchangePaths, digest: string, ports: ExchangePorts) {
  const parent = path.dirname(p.installed);
  if (path.dirname(p.staged) !== parent || path.dirname(p.backup) !== parent)
    throw Error("Atomic exchange must use one installed app parent");

  async function loadIntent() {
    const snapshot = await ports.record(intentPath(p));
    const intent = intentSchema.parse(JSON.parse(snapshot.bytes));
    if (intent.digest !== digest || equal(intent.original, intent.candidate))
      throw Error("Atomic app replacement intent changed");
    return { snapshot, intent };
  }
  async function observe(intent: z.infer<typeof intentSchema>) {
    if ((await stat(p.backup)) || !equal(await identity(parent), intent.parent))
      throw Error("Atomic app replacement conflicts with existing backup or parent");
    return [await identity(p.installed), await identity(p.staged)] as const;
  }
  async function prepare() {
    await ports.assertOffline();
    if (await stat(p.backup))
      throw Error("Atomic app replacement conflicts with an existing backup");
    const parentId = await identity(parent);
    const original = await identity(p.installed);
    const candidate = await identity(p.staged);
    if (
      !parentId ||
      !original ||
      !candidate ||
      original.dev !== parentId.dev ||
      candidate.dev !== parentId.dev
    )
      throw Error("Atomic app replacement requires an intact same-volume app pair");
    await ports.verifyOriginal(p.installed);
    await ports.verifyCandidate(p.staged);
    const intent = intentSchema.parse({
      schemaVersion: 1,
      purpose: "installed-app-exchange",
      digest,
      parent: parentId,
      original,
      candidate,
    });
    await ports.assertOffline();
    if (!equal(await observe(intent), [original, candidate]))
      throw Error("Atomic app replacement pair changed during verification");
    await ports.publish(intentPath(p), JSON.stringify(intent));
  }
  async function verifyRepairSource(intent: z.infer<typeof intentSchema>, expected?: Id) {
    const repair = await identity(p.candidate);
    if (
      !repair ||
      (expected && !equal(repair, expected)) ||
      equal(repair, intent.original) ||
      equal(repair, intent.candidate)
    )
      throw Error("Independent forward repair source is unavailable or changed");
    await ports.verifyCandidate(p.candidate);
    if (!equal(await identity(p.candidate), repair))
      throw Error("Independent forward repair source changed during verification");
    return repair;
  }
  async function commit() {
    const { snapshot, intent } = await loadIntent();
    const intentSha256 = hash(snapshot.bytes);
    const priorRecord = await ports.record(commitPath(p)).catch((error: unknown) => {
      if (missing(error)) return null;
      throw error;
    });
    const prior = priorRecord && commitSchema.parse(JSON.parse(priorRecord.bytes));
    if (prior && (prior.digest !== digest || prior.intentSha256 !== intentSha256))
      throw Error("Atomic app commit record changed");
    await ports.assertOffline();
    const before = await observe(intent);
    if (!prior && equal(before, [intent.original, intent.candidate])) {
      // Recovery may resume long after preparation; positive inode evidence
      // cannot establish that bytes inside either bundle remained unchanged.
      await ports.verifyOriginal(p.installed);
      await ports.verifyCandidate(p.staged);
      await ports.assertOffline();
      if (!equal(await observe(intent), before))
        throw Error("Atomic app replacement pair changed before the swap");
      // The native helper independently binds the exact pre-swap pair and
      // refuses a replay. Exceptions leave actual placement for recovery.
      await ports.swap(intentSha256);
      await ports.checkpoint?.("app-exchanged");
    } else if (
      !equal(before, [intent.candidate, intent.original]) &&
      !(prior && equal(before, [intent.candidate, null]))
    ) {
      throw Error(
        "Atomic app replacement placement is uncertain; manual forward recovery required",
      );
    }
    await syncParent(parent);
    const after = await observe(intent);
    if (prior && equal(after, [intent.candidate, null])) return;
    if (!equal(after, [intent.candidate, intent.original]))
      throw Error("No proved displaced app to retire");
    await ports.verifyCandidate(p.installed);
    const repairSource = await verifyRepairSource(intent, prior?.repairSource);
    if (!prior) {
      await ports.assertOffline();
      await ports.publish(
        commitPath(p),
        JSON.stringify({ schemaVersion: 1, digest, intentSha256, repairSource }),
      );
      await ports.checkpoint?.("app-exchange-committed");
    }
    await removeDisplaced(intent, repairSource);
  }
  async function removeDisplaced(intent: z.infer<typeof intentSchema>, repairSource: Id) {
    await inspectRemovalTree(p.staged, intent.original.dev);
    await ports.assertOffline();
    if (
      !equal(await observe(intent), [intent.candidate, intent.original]) ||
      !equal(await identity(p.candidate), repairSource)
    )
      throw Error("Displaced app or independent forward repair source changed before retirement");
    // Retire the old inode only. No copy, backup name, fallback or swap back.
    await fs.rm(p.staged, { recursive: true });
    await syncParent(parent);
    if (!equal(await observe(intent), [intent.candidate, null]))
      throw Error("Displaced app retirement outcome is uncertain");
    await ports.checkpoint?.("app-old-retired");
  }
  return { prepare, commit };
}

async function inspectRemovalTree(root: string, expectedDevice: string) {
  let remaining = 65_536;
  async function walk(file: string) {
    if (--remaining < 0) throw Error("Displaced app inventory exceeds the safe bound");
    const info = await fs.lstat(file, { bigint: true });
    if (
      String(info.dev) !== expectedDevice ||
      info.uid !== BigInt(process.getuid!()) ||
      !(info.isDirectory() || info.isFile() || info.isSymbolicLink())
    )
      throw Error("Displaced app has an unsupported or mounted entry");
    if (info.isDirectory())
      for (const name of await fs.readdir(file)) await walk(path.join(file, name));
  }
  await walk(root);
}
