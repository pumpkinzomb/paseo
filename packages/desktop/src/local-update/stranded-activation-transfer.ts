import { createHash } from "node:crypto";
import { lstat, rename } from "node:fs/promises";
import path from "node:path";
import { isDeepStrictEqual as equal } from "node:util";
import { z } from "zod";
import {
  maintenancePrivateDirectory,
  maintenancePublish,
  maintenanceRecord,
  maintenanceSync,
} from "./installed-maintenance.js";

const sha = z.string().regex(/^[a-f0-9]{64}$/);
const token = z.string().regex(/^[a-f0-9]{32}$/);
const marker = z
  .object({
    schemaVersion: z.literal(1),
    purpose: z.literal("installed-maintenance"),
    home: z.string(),
    serverId: z.string(),
    sourceRevision: z.string().regex(/^[a-f0-9]{40}$/),
    teamId: z.string().regex(/^[A-Z0-9]{10}$/),
    candidateToken: token,
    candidateAsarSha256: sha,
    planDigest: sha,
    nonce: sha,
    owner: z
      .object({ pid: z.number().int().positive(), executable: z.string(), startedAt: z.string() })
      .strict(),
    publicKey: z.string().min(1),
  })
  .strict();
type Snapshot = Awaited<ReturnType<typeof maintenanceRecord>>;

interface Transition {
  home: string;
  control: string;
  reviewed: string;
  previous: Snapshot;
  nextMarkerBytes: string;
  prior: { token: string; digest: string };
  successor: { token: string; digest: string };
  /** Must own the exact old proof, distinct new provision/handoff, GUI and PID fences. */
  assertOwned(): Promise<void>;
  checkpoint?(point: "before-atomic-swap" | "after-atomic-swap"): Promise<void>;
}
async function optional(file: string) {
  try {
    return await maintenanceRecord(file);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
    return null;
  }
}
function assertSuccessor(input: Transition) {
  sha.parse(input.reviewed);
  const old = marker.parse(JSON.parse(input.previous.bytes));
  const next = marker.parse(JSON.parse(input.nextMarkerBytes));
  if (
    old.home !== input.home ||
    next.home !== input.home ||
    old.serverId !== next.serverId ||
    old.teamId !== next.teamId ||
    old.candidateToken === next.candidateToken ||
    old.sourceRevision === next.sourceRevision ||
    old.candidateAsarSha256 === next.candidateAsarSha256 ||
    old.candidateToken !== input.prior.token ||
    old.planDigest !== input.prior.digest ||
    next.candidateToken !== input.successor.token ||
    next.planDigest !== input.successor.digest
  )
    throw Error("Stranded activation successor is not distinct and exact");
}

/** Held-transition primitive only, not a CLI entry or a grant. The marker never
 * ceases to exist, and a crash can only leave the exact reviewed old or new inode.
 */
export async function replaceStrandedActivation(input: Transition): Promise<Snapshot> {
  assertSuccessor(input);
  await maintenancePrivateDirectory(input.home);
  await maintenancePrivateDirectory(input.control);
  if ((await lstat(input.control)).dev !== input.previous.dev)
    throw Error("Activation CAS requires a same-volume owner control");
  await input.assertOwned();
  const activation = path.join(input.home, ".home-activation-lease-v1");
  const prior = path.join(input.control, "activation-preimage.json");
  const staged = path.join(input.control, "activation-next");
  const intentFile = path.join(input.control, "activation-switch-intent.json");
  const receipt = path.join(input.control, "activation-switch-complete.json");
  const previousEvidence = JSON.stringify(input.previous);
  let intentRecord = await optional(intentFile);
  if (!intentRecord) {
    if (!equal(await maintenanceRecord(activation), input.previous))
      throw Error("Old activation is no longer available");
    await maintenancePublish(prior, previousEvidence);
    await maintenancePublish(staged, input.nextMarkerBytes);
    await maintenancePublish(
      intentFile,
      JSON.stringify({
        schemaVersion: 1,
        reviewed: input.reviewed,
        previousSha256: createHash("sha256").update(previousEvidence).digest("hex"),
        successor: await maintenanceRecord(staged),
      }),
    );
    intentRecord = await maintenanceRecord(intentFile);
  }
  const intent = z
    .object({
      schemaVersion: z.literal(1),
      reviewed: z.literal(input.reviewed),
      previousSha256: sha,
      successor: z
        .object({ dev: z.number(), ino: z.number(), bytes: z.literal(input.nextMarkerBytes) })
        .strict(),
    })
    .strict()
    .parse(JSON.parse(intentRecord.bytes));
  if (
    (await maintenanceRecord(prior)).bytes !== previousEvidence ||
    intent.previousSha256 !== createHash("sha256").update(previousEvidence).digest("hex")
  )
    throw Error("Archived old activation proof changed");
  let current = await maintenanceRecord(activation);
  if (equal(current, input.previous)) {
    if (!equal(await optional(staged), intent.successor))
      throw Error("Staged activation inode changed");
    await input.checkpoint?.("before-atomic-swap");
    await input.assertOwned();
    if (
      !equal(await maintenanceRecord(activation), input.previous) ||
      !equal(await maintenanceRecord(staged), intent.successor)
    )
      throw Error("Activation changed at atomic replacement");
    await rename(staged, activation);
    await maintenanceSync(input.home);
    await maintenanceSync(input.control);
    await input.checkpoint?.("after-atomic-swap");
    current = await maintenanceRecord(activation);
  }
  if (!equal(current, intent.successor) || (await optional(staged)))
    throw Error("Activation switch outcome is uncertain");
  await input.assertOwned();
  await maintenancePublish(
    receipt,
    JSON.stringify({ schemaVersion: 1, reviewed: input.reviewed, successor: current }),
  );
  return current;
}
