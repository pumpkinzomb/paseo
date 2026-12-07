import { readdir } from "node:fs/promises";
import path from "node:path";
import { isDeepStrictEqual } from "node:util";
import { z } from "zod";

const uuid = /^[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}$/;
const operation = z.enum(["prepare", "inspect", "renew", "commit", "abort", "reclaimDependencies"]);
const descriptorSchema = z
  .object({
    version: z.literal(1),
    generation: z.string().regex(uuid),
    daemonIdentity: z.string().min(1),
    workerPid: z.number().int().positive(),
    serverId: z.string().min(1),
    capabilities: z.object({ daemonCommit: z.literal(true) }).passthrough(),
    instance: z.object({ pid: z.number(), uid: z.number(), startedAt: z.string() }).passthrough(),
  })
  .passthrough();
interface ExpectedInstance {
  pid: number;
  uid: number;
  startedAt: string;
  serverId: string;
}

interface PrivateFiles {
  directory(path: string): Promise<void>;
  record(path: string): Promise<{ bytes: string; dev: number; ino: number }>;
}

/** The descriptor names the former worker even when there is no live status reply. */
export async function inspectRecordedOfflineWorker(
  root: string,
  original: ExpectedInstance,
  files: PrivateFiles,
) {
  const control = path.join(root, "update-control");
  await files.directory(control);
  const descriptor = await files.record(path.join(control, "descriptor.json"));
  const { workerPid } = descriptorSchema.parse(JSON.parse(descriptor.bytes));
  const checked = await inspectQuietInstalledMailbox(root, original, workerPid, files);
  if (!isDeepStrictEqual(checked, descriptor))
    throw Error("Installed control changed during offline inspection");
  return workerPid;
}
/** A prior fully released handoff can leave an empty retired mailbox only for
 * the exact legacy build verified by the caller. This is never a live mailbox. */
export async function inspectRetiredEmptyInstalledMailbox(
  root: string, retired: ExpectedInstance, current: ExpectedInstance, currentWorkerPid: number,
  files: PrivateFiles,
) {
  const rootDir = path.join(root, "update-control");
  await files.directory(rootDir);
  const descriptor = await files.record(path.join(rootDir, "descriptor.json"));
  const old = descriptorSchema.parse(JSON.parse(descriptor.bytes));
  if (old.instance.pid === current.pid || old.workerPid === currentWorkerPid ||
      old.instance.uid !== current.uid || old.serverId !== current.serverId ||
      old.instance.startedAt === current.startedAt)
    throw Error("Retired mailbox is not distinct from the reviewed live owner");
  const checked = await inspectQuietInstalledMailbox(root, retired, old.workerPid, files);
  if (!isDeepStrictEqual(checked, descriptor)) throw Error("Retired mailbox changed");
  const generation = path.join(rootDir, old.generation);
  for (const folder of ["requests", "responses"])
    if ((await readdir(path.join(generation, folder))).length)
      throw Error("Legacy finalized recovery requires an empty retired mailbox");
  if (!isDeepStrictEqual(await files.record(path.join(rootDir, "descriptor.json")), descriptor))
    throw Error("Retired mailbox changed during review");
  return descriptor;
}
function assertExpiredTicket(value: unknown, daemonIdentity: string) {
  const ticket = z
    .object({
      expiresAt: z.number().finite(),
      daemonIdentity: z.literal(daemonIdentity),
    })
    .parse(value);
  if (ticket.expiresAt > Date.now()) throw Error("Installed control has an unexpired update lease");
}

/** Read-only. The signed helper supplies its pinned local instance; never enumerate
 * a routing environment or accept a request path. A mailbox that is writing,
 * torn or unacknowledged cannot authorize superseding a pending offer.
 */
export async function inspectQuietInstalledMailbox(
  root: string,
  original: ExpectedInstance,
  workerPid: number,
  files: PrivateFiles,
) {
  const control = path.join(root, "update-control");
  await files.directory(control);
  const file = path.join(control, "descriptor.json");
  const snapshot = await files.record(file);
  const descriptor = descriptorSchema.parse(JSON.parse(snapshot.bytes));
  if (
    descriptor.workerPid !== workerPid ||
    descriptor.serverId !== original.serverId ||
    descriptor.instance.pid !== original.pid ||
    descriptor.instance.uid !== original.uid ||
    descriptor.instance.startedAt !== original.startedAt
  )
    throw Error("Installed control descriptor does not own the inspected original");
  const generation = path.join(control, descriptor.generation);
  const requests = path.join(generation, "requests"),
    responses = path.join(generation, "responses");
  for (const directory of [generation, requests, responses]) await files.directory(directory);
  const names = (await readdir(requests)).sort();
  const replies = (await readdir(responses)).sort();
  if (names.length > 2048 || !isDeepStrictEqual(names, replies))
    throw Error("Installed control has unresolved, foreign or excessive mailbox work");
  for (const name of names) {
    const id = name.slice(0, -5);
    if (!name.endsWith(".json") || !uuid.test(id)) throw Error("Unknown installed mailbox file");
    const request = z
      .object({
        version: z.literal(1),
        id: z.literal(id),
        operation,
        ticket: z.unknown().optional(),
      })
      .parse(JSON.parse((await files.record(path.join(requests, name))).bytes));
    const response = z
      .object({
        version: z.literal(1),
        id: z.literal(id),
        ok: z.boolean(),
        result: z.unknown().optional(),
      })
      .parse(JSON.parse((await files.record(path.join(responses, name))).bytes));
    if (!response.ok) continue;
    if (["prepare", "renew", "inspect"].includes(request.operation))
      assertExpiredTicket(response.result, descriptor.daemonIdentity);
    if (request.operation === "commit") {
      const ticket = z.object({ mode: z.enum(["renderer", "daemon"]) }).parse(request.ticket);
      if (ticket.mode === "daemon")
        throw Error("Installed control generation has a daemon commit, not precommit");
      assertExpiredTicket(response.result, descriptor.daemonIdentity);
    }
  }
  if (
    !isDeepStrictEqual((await readdir(requests)).sort(), names) ||
    !isDeepStrictEqual((await readdir(responses)).sort(), replies) ||
    !isDeepStrictEqual(await files.record(file), snapshot)
  )
    throw Error("Installed control changed during inspection");
  return snapshot;
}
