import { createHash } from "node:crypto";
import { lstat, readdir } from "node:fs/promises";
import path from "node:path";
import { isDeepStrictEqual as equal } from "node:util";
import {
  installedMaintenancePlanSchema,
  maintenancePaths,
  maintenancePlanDigest,
  maintenancePrivateDirectory,
  maintenanceRecord,
} from "./installed-maintenance.js";

export const atomicInterrupted0193 = {
  token: "2566a6eb30f6bbd96700039a76c2fb57",
  digest: "89ab6fc3e9cdff50e0840ced65c3cfeaffcd22bcfece5940c5fb16956de1f6dd",
  generation: "bc773567-6546-4e6a-8f64-db6f1df6582a",
  predecessorRevision: "212754dfedb49d7b933aa7c63618a04fad96360d",
  failedRevision: "feeeb95711016cee5bb793ab21deeed3b2fc1ef4",
} as const;
const hash = (bytes: string) => createHash("sha256").update(bytes).digest("hex");
const journals = ["00-prepared", "01-fenced", "02-stopped", "03-archived",
  "04-exchange-prepared", "05-installed", "06-published"] as const;
const files = journals.map(x => x + ".json");

/** Read-only admission for this exact interrupted attempt, not permission to run
 * either installation, adopt a native owner, restore files or change locks. */
export async function reviewAtomicInterrupted0193(home: string, token: string, digest: string) {
  const scope = atomicInterrupted0193;
  if (scope.token !== token || scope.digest !== digest)
    throw Error("Foreign atomic interruption scope");
  const p = maintenancePaths(home, token);
  for (const file of [p.root, p.control, p.transaction, path.join(p.control, "journal")])
    await maintenancePrivateDirectory(file);
  const planBytes = await maintenanceRecord(path.join(p.control, "plan.json"));
  const approved = await maintenanceRecord(path.join(p.control, "approved-plan.json"));
  if (planBytes.bytes !== approved.bytes || hash(planBytes.bytes) !== digest)
    throw Error("Interrupted atomic plan bytes changed");
  const plan = installedMaintenancePlanSchema.parse(JSON.parse(planBytes.bytes));
  if (
    maintenancePlanDigest(plan) !== digest ||
    plan.approval.capability.token !== token ||
    plan.appReplacement !== "atomic-exchange-v1" ||
    !plan.precommit?.finalized || !plan.precommit.legacyFinalizedControl ||
    plan.precommit.previousApproval !== null || plan.originalOffline || plan.stranded ||
    plan.installed.revision !== scope.predecessorRevision ||
    plan.candidate.revision !== scope.failedRevision
  ) throw Error("Unexpected reviewed atomic transition");
  const journal = path.join(p.control, "journal");
  const names = () => readdir(journal).then(entries => entries.sort());
  if (!equal(await names(), files)) throw Error("Interrupted atomic journal advanced or changed");
  for (const phase of journals) {
    const record = await maintenanceRecord(path.join(journal, phase + ".json"));
    if (!equal(JSON.parse(record.bytes), { schemaVersion: 1, digest, phase: phase.slice(3) }))
      throw Error("Interrupted atomic journal proof changed");
  }
  const generationRoot = path.join(p.control, "generations");
  const generation = path.join(generationRoot, scope.generation);
  await maintenancePrivateDirectory(generationRoot);
  await maintenancePrivateDirectory(generation);
  if (!equal(await readdir(generationRoot), [scope.generation]) ||
      !equal(await readdir(generation), ["intent.json"]))
    throw Error("Atomic generation advanced or was acquired");
  const generationIntent = await maintenanceRecord(path.join(generation, "intent.json"));
  if (!equal(JSON.parse(generationIntent.bytes), {
    schemaVersion: 1, digest, capability: plan.approval.capability,
    before: { acquired: null, receipt: null, ready: null }, registration: plan.registration,
  })) throw Error("Atomic startup intent does not match the reviewed unacquired generation");
  const phase = await maintenanceRecord(path.join(p.control, "phase.json"));
  if (!equal(JSON.parse(phase.bytes), {
    schemaVersion: 1, phase: "starting", planDigest: digest, generation: scope.generation,
  })) throw Error("Interrupted atomic generation binding changed");
  for (const name of ["acquired-instance.json", "ready.json", "receipt.json", "release-intent.json"]) {
    try { await lstat(path.join(p.control, name)); throw Error("Atomic installation advanced"); }
    catch (error) { if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error; }
  }
  const intent = await maintenanceRecord(path.join(p.control, "app-exchange-intent.json"));
  const commit = await maintenanceRecord(path.join(p.control, "app-exchange-committed.json"));
  const swapped = JSON.parse(commit.bytes);
  const authority = JSON.parse(intent.bytes);
  const source = await lstat(p.candidate, { bigint: true });
  const installed = await lstat(p.installed, { bigint: true });
  const id = (s: typeof source) => ({ dev: String(s.dev), ino: String(s.ino) });
  if (!source.isDirectory() || !installed.isDirectory() ||
      authority.purpose !== "installed-app-exchange" || authority.digest !== digest ||
      !equal(id(installed), authority.candidate) ||
      !equal(swapped, { schemaVersion: 1, digest, intentSha256: hash(intent.bytes), repairSource: id(source) }))
    throw Error("Atomic committed placement is not the exact reviewed pair");
  if (!equal(await maintenanceRecord(path.join(p.root, "daemon.json")), plan.registration) ||
      !equal(await names(), files) ||
      !equal(await readdir(generation), ["intent.json"]))
    throw Error("Interrupted atomic registration or generation changed during review");
  const fence = async (location: string) => {
    await maintenancePrivateDirectory(location);
    const st = await lstat(location);
    return { dev: st.dev, ino: st.ino };
  };
  const owner = JSON.parse((await maintenanceRecord(path.join(p.control, "owner.lock", "owner.json"))).bytes);
  const activation = await maintenanceRecord(path.join(plan.approval.capability.original.home, ".home-activation-lease-v1"));
  if (
    !equal(owner.marker, JSON.parse(activation.bytes)) ||
    !equal(owner.activation, { dev: activation.dev, ino: activation.ino }) ||
    owner.marker?.candidateToken !== token || owner.marker?.planDigest !== digest ||
    !equal(owner.executor, owner.marker.owner) ||
    !equal(owner.provision, await fence(path.join(p.root, "provision.lock"))) ||
    !equal(owner.handoff, await fence(path.join(p.transaction, "handoff.lock")))
  ) throw Error("Interrupted atomic ownership or startup fence changed");
  return { plan, intent, commit, phase, generation, generationIntent, paths: p };
}
