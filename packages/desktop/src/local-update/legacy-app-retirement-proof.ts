import { createHash } from "node:crypto";
import * as fs from "node:fs/promises";
import path from "node:path";
import { isDeepStrictEqual as equal } from "node:util";
import { INSTALLED_MAINTENANCE_TRUST } from "@getpaseo/server/daemon-control";
import {
  approvedMaintenanceCandidateSchema,
  maintenancePrivateDirectory,
  maintenanceReceiptSchema,
  maintenanceRecord,
} from "./installed-maintenance.js";

const token = /^[a-f0-9]{32}$/;
const oldRecords = [
  "approval.json",
  "approved-update.json",
  "hold.json",
  "native-commit.json",
  "receipt.json",
  "registration-preimage.json",
  "stopped.json",
].sort();
const absent = async (file: string) => {
  try {
    await fs.lstat(file);
    return false;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return true;
    throw error;
  }
};
type Identity = ReturnType<typeof maintenanceReceiptSchema.parse>["instance"];
export interface LegacyAppEdge {
  token: string;
  nextRevision: string;
  instance: Identity;
  oldRevision: string;
  original: Identity;
  digest: string;
  teamId: string;
}

/** Archive continuity before finalization-v1 had a different seven-record
 * protocol. This reader does not change current finalization or rollback. */
async function readEdge(dir: string, name: string): Promise<LegacyAppEdge | null> {
  const historicalOffer = path.join(dir, "approved-update.json");
  if (await absent(historicalOffer)) return null;
  await maintenancePrivateDirectory(dir);
  if (!equal((await fs.readdir(dir)).sort(), oldRecords)) return null;
  const records = await Promise.all(
    oldRecords.map((file) => maintenanceRecord(path.join(dir, file))),
  );
  const value = (filename: string) => JSON.parse(records[oldRecords.indexOf(filename)]!.bytes);
  const offer = approvedMaintenanceCandidateSchema.parse(value("approved-update.json"));
  const hold = offer.capability,
    original = hold.original;
  const saved = maintenanceReceiptSchema.parse(value("receipt.json"));
  const { uid, ...registration } = original;
  if (
    offer.teamId !== INSTALLED_MAINTENANCE_TRUST.teamId ||
    uid !== process.getuid!() ||
    hold.token !== name ||
    saved.token !== name ||
    hold.oldRevision === hold.nextRevision ||
    saved.revision !== hold.nextRevision ||
    saved.instance.version !== hold.nextVersion ||
    ["uid", "home", "serverId", "listen"].some(
      (k) => saved.instance[k as keyof Identity] !== original[k as keyof Identity],
    ) ||
    (saved.instance.pid === original.pid && saved.instance.startedAt === original.startedAt) ||
    !equal(value("hold.json"), hold) ||
    !equal(value("approval.json"), {
      schemaVersion: 1,
      candidateDigest: offer.candidateDigest,
      capability: hold,
    }) ||
    !equal(value("native-commit.json"), {
      schemaVersion: 1,
      token: name,
      revision: hold.nextRevision,
    }) ||
    !equal(value("stopped.json"), { schemaVersion: 1, token: name, original }) ||
    !equal(value("registration-preimage.json"), {
      schemaVersion: 1,
      approved: true,
      ...registration,
    })
  )
    throw Error("Historical predecessor records do not match");
  return {
    token: name,
    nextRevision: saved.revision,
    instance: saved.instance,
    oldRevision: hold.oldRevision,
    original,
    teamId: offer.teamId,
    digest: createHash("sha256").update(JSON.stringify(records)).digest("hex"),
  };
}

export function traceExactLegacyAppChain(
  original: Identity,
  revision: string,
  edges: LegacyAppEdge[],
) {
  const result: LegacyAppEdge[] = [];
  const seen = new Set<string>();
  for (;;) {
    const matches = edges.filter((e) => e.nextRevision === revision && equal(e.instance, original));
    if (!matches.length) return result;
    if (matches.length !== 1 || seen.has(matches[0]!.token))
      throw Error("Historical predecessor handoff is ambiguous");
    const edge = matches[0]!;
    result.push(edge);
    seen.add(edge.token);
    revision = edge.oldRevision;
    original = edge.original;
  }
}

// Verify full controls only when a unique archived receipt actually
// matches the next exact daemon in the chain.
async function readLegacyReceiptIndex(catalog: string) {
  const index: Array<{ name: string; receipt: ReturnType<typeof maintenanceReceiptSchema.parse> }> =
    [];
  const listing = await fs.opendir(catalog);
  let inspected = 0;
  const blockedRevisions = new Set<string>();
  let unknownRevision = false;
  for await (const entry of listing) {
    if (++inspected > 1024) throw Error("Historical predecessor catalog exceeds the proof bound");
    if (!entry.isDirectory() || !token.test(entry.name))
      throw Error("Unknown entry in the historical predecessor catalog");
    const historical = path.join(catalog, entry.name);
    if (await absent(path.join(historical, "approved-update.json"))) continue;
    try {
      const record = await maintenanceRecord(path.join(historical, "receipt.json"));
      index.push({
        name: entry.name,
        receipt: maintenanceReceiptSchema.parse(JSON.parse(record.bytes)),
      });
    } catch {
      try {
        const record = await maintenanceRecord(path.join(historical, "approved-update.json"));
        const offer = approvedMaintenanceCandidateSchema.parse(JSON.parse(record.bytes));
        if (
          offer.capability.token !== entry.name ||
          offer.teamId !== INSTALLED_MAINTENANCE_TRUST.teamId
        )
          throw Error("Legacy offer identity changed");
        blockedRevisions.add(offer.capability.nextRevision);
      } catch {
        unknownRevision = true;
      }
    }
  }
  return { index, blockedRevisions, unknownRevision };
}

/** The supplied anchor is already revalidated by the official finalized
 * historical authority. Require the unique, exact predecessor daemon at the
 * bridge to legacy archives, not a receipt or filename in isolation. */
export async function readLegacyAppRetirementEdges(
  root: string,
  anchor: {
    token: string;
    nextRevision: string;
    nextVersion: string;
    candidateDigest: string;
  },
  onBlocked?: (error: unknown) => void,
) {
  const catalog = path.join(root, "completed-daemon-updates-v1");
  const dir = path.join(catalog, anchor.token);
  const finalization = await maintenanceRecord(path.join(dir, "finalization-v1.json"));
  if (JSON.parse(finalization.bytes).priorPointer !== null) return [];
  const a = await maintenanceRecord(path.join(dir, "approval.json"));
  const approval = JSON.parse(a.bytes);
  const c = approval.capability;
  const r = maintenanceReceiptSchema.parse(
    JSON.parse((await maintenanceRecord(path.join(dir, "receipt.json"))).bytes),
  );
  if (
    c.token !== anchor.token ||
    c.nextRevision !== anchor.nextRevision ||
    c.nextVersion !== anchor.nextVersion ||
    approval.candidateDigest !== anchor.candidateDigest ||
    r.token !== anchor.token ||
    r.revision !== anchor.nextRevision
  )
    throw Error("Modern finalization bridge no longer binds the released anchor");
  const { index, blockedRevisions, unknownRevision } = await readLegacyReceiptIndex(catalog);
  const result: LegacyAppEdge[] = [];
  let original = c.original;
  let revision = c.oldRevision;
  const seen = new Set<string>();
  try {
    for (;;) {
      if (unknownRevision || blockedRevisions.has(revision))
        throw Error("Unreadable legacy receipt prevents proving a unique handoff");
      const matches = index.filter(
        (candidate) =>
          candidate.receipt.revision === revision && equal(candidate.receipt.instance, original),
      );
      if (!matches.length) return result;
      if (matches.length !== 1 || seen.has(matches[0]!.name))
        throw Error("Historical predecessor handoff is ambiguous");
      const { name } = matches[0]!;
      const edge = await readEdge(path.join(catalog, name), name);
      if (!edge || edge.nextRevision !== revision || !equal(edge.instance, original))
        throw Error("Historical predecessor records do not match");
      result.push(edge);
      seen.add(name);
      original = edge.original;
      revision = edge.oldRevision;
    }
  } catch (error) {
    // Keep only the verified newer prefix. Older dependent edges cannot be
    // reached through a broken/forked handoff, but it cannot starve this prefix.
    if (!result.length) throw error;
    onBlocked?.(error);
    return result;
  }
}
