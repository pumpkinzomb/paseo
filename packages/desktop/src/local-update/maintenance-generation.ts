import { lstat, mkdir, rename } from "node:fs/promises";
import path from "node:path";
import { randomUUID } from "node:crypto";
import { isDeepStrictEqual as equal } from "node:util";
import {
  maintenancePaths,
  maintenancePlanDigest,
  maintenancePrivateDirectory,
  maintenancePublish,
  maintenanceRecord,
  maintenanceSync,
  maintenanceReceiptSchema,
  type InstalledMaintenancePlan,
} from "./installed-maintenance.js";

type Snapshot = Awaited<ReturnType<typeof maintenanceRecord>>;
export type GenerationRecord = "acquired" | "receipt" | "ready";
interface Intent {
  schemaVersion: 1;
  digest: string;
  capability: InstalledMaintenancePlan["approval"]["capability"];
  before: Record<GenerationRecord, Snapshot | null>;
  registration: Snapshot;
}
function paths(home: string, plan: InstalledMaintenancePlan, generation: string) {
  if (!/^[a-f0-9-]{36}$/.test(generation)) throw Error("Invalid maintenance generation");
  const p = maintenancePaths(home, plan.approval.capability.token);
  return {
    ...p,
    directory: path.join(p.control, "generations", generation),
    files: {
      acquired: path.join(p.control, "acquired-instance.json"),
      receipt: path.join(p.transaction, "receipt.json"),
      ready: path.join(p.control, "ready.json"),
    },
  };
}
async function optional(file: string) {
  try {
    return await maintenanceRecord(file);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return null;
    throw error;
  }
}
/** Caller has proven all previous consumers absent and holds the signed external
 * owner/activation/provision/handoff/PID fences. This is not a stop authority. */
export async function beginMaintenanceGeneration(
  home: string,
  plan: InstalledMaintenancePlan,
  generation: string,
  assertAbsent: () => Promise<void>,
  checkpoint: (name: string) => Promise<void> = async () => {},
) {
  await assertAbsent();
  const p = paths(home, plan, generation),
    parent = path.dirname(p.directory);
  try {
    await mkdir(parent, { mode: 0o700 });
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
  }
  await maintenancePrivateDirectory(parent);
  await mkdir(p.directory, { mode: 0o700 });
  const intent: Intent = {
    schemaVersion: 1,
    digest: maintenancePlanDigest(plan),
    capability: plan.approval.capability,
    before: {
      acquired: await optional(p.files.acquired),
      receipt: await optional(p.files.receipt),
      ready: await optional(p.files.ready),
    },
    registration: await maintenanceRecord(path.join(p.root, "daemon.json")),
  };
  if (intent.before.receipt) {
    const receipt = maintenanceReceiptSchema.parse(JSON.parse(intent.before.receipt.bytes));
    if (
      receipt.token !== plan.approval.capability.token ||
      receipt.revision !== plan.candidate.revision
    )
      throw Error("Foreign recovery receipt");
  }
  await maintenancePublish(path.join(p.directory, "intent.json"), JSON.stringify(intent));
  await maintenanceSync(parent);
  await assertAbsent();
  await checkpoint("generation-intent");
  return openMaintenanceGeneration(home, plan, generation, checkpoint);
}
export async function openMaintenanceGeneration(
  home: string,
  plan: InstalledMaintenancePlan,
  generation: string,
  checkpoint: (name: string) => Promise<void> = async () => {},
) {
  const p = paths(home, plan, generation);
  await maintenancePrivateDirectory(p.directory);
  const intent = JSON.parse(
    (await maintenanceRecord(path.join(p.directory, "intent.json"))).bytes,
  ) as Intent;
  if (
    intent.schemaVersion !== 1 ||
    intent.digest !== maintenancePlanDigest(plan) ||
    !equal(intent.capability, plan.approval.capability) ||
    !equal(Object.keys(intent.before).sort(), ["acquired", "ready", "receipt"])
  )
    throw Error("Foreign maintenance generation intent");
  return {
    id: generation,
    intent,
    async captured() {
      const value = await optional(path.join(p.directory, "acquired-after.json"));
      return value ? JSON.parse(value.bytes) : null;
    },
    async replace(name: GenerationRecord, bytes: string, assertAuthority: () => Promise<void>) {
      await assertAuthority();
      await maintenancePublish(path.join(p.directory, `${name}-after.json`), bytes);
      await checkpoint(`generation-${name}-recorded`);
      const current = await optional(p.files[name]),
        before = intent.before[name];
      if (current?.bytes === bytes) return;
      if (!equal(current, before)) throw Error("Maintenance active generation record changed");
      if (!before) await maintenancePublish(p.files[name], bytes);
      else {
        const temporary = path.join(p.directory, `${name}-${randomUUID()}.tmp`);
        await maintenancePublish(temporary, bytes);
        if (!equal(await maintenanceRecord(p.files[name]), before))
          throw Error("Maintenance active generation CAS changed");
        const from = await lstat(p.directory),
          to = await lstat(path.dirname(p.files[name]));
        if (from.dev !== to.dev) throw Error("Maintenance generation CAS requires one volume");
        await rename(temporary, p.files[name]);
        await maintenanceSync(path.dirname(p.files[name]));
      }
      await checkpoint(`generation-${name}-replaced`);
    },
  };
}
