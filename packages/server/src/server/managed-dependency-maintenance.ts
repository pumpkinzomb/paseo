import {
  TaskCleanupAccountingSchema,
  type TaskCleanupAccounting,
  type WorkspaceDescriptorPayload,
} from "@getpaseo/protocol/messages";
import path from "node:path";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { pathToFileURL } from "node:url";
import { lstat, realpath } from "node:fs/promises";
import { z } from "zod";
import { UpdateBlocked, type createUpdateQuiescence } from "./update-quiescence.js";

const requestSchema = z
  .object({
    daemonIdentity: z.string(),
    registryId: z.string().regex(/^[a-f0-9]{64}$/),
    evidence: z
      .object({
        sourceRevision: z.string().regex(/^[a-f0-9]{40}$/),
        releaseDigest: z.string().regex(/^[a-f0-9]{64}$/),
      })
      .strict(),
  })
  .strict();
export interface PreparedDependencyRetirement {
  root: string;
  commitSync(): { transactionId: string; [key: string]: unknown };
  purge(): Promise<unknown>;
  abortSync(): void;
}
export type PrepareManagedDetach = (
  registry: string,
  id: string,
  evidence: { sourceRevision: string; releaseDigest: string },
) => Promise<PreparedDependencyRetirement>;

/** Load only a sibling of the supervisor-supplied setup helper, never a request path. */
async function managedRetirementHelperPath(helper: string): Promise<string> {
  if (
    !path.isAbsolute(helper) ||
    path.resolve(helper) !== helper ||
    (await realpath(helper)) !== helper
  )
    throw new UpdateBlocked("Invalid trusted worktree setup helper");
  const file = path.join(path.dirname(helper), "managed-worktree-retirement.mjs");
  const info = await lstat(file);
  if (!info.isFile() || info.isSymbolicLink() || (await realpath(file)) !== file)
    throw new UpdateBlocked("Invalid trusted retirement helper");
  return file;
}

export async function loadManagedDetachHelper(helper: string): Promise<PrepareManagedDetach> {
  const file = await managedRetirementHelperPath(helper);
  const module = await import(pathToFileURL(file).href);
  if (typeof module.prepareManagedDetach !== "function")
    throw new UpdateBlocked("Retirement helper unavailable");
  return module.prepareManagedDetach as PrepareManagedDetach;
}

const inspectReceiptResult = z
  .object({
    root: z.string(),
    fingerprint: z.string().regex(/^[a-f0-9]{64}$/),
  })
  .strict();

/** The configured helper owns code; the host supplies the registry, never the receipt. */
export async function inspectManagedReceiptWithHelper(
  root: string,
  env = process.env,
): Promise<string> {
  const helper = env.PASEO_WORKTREE_SETUP_HELPER;
  const registry = env.PASEO_MANAGED_DEPENDENCY_REGISTRY;
  if (!helper || !registry || !path.isAbsolute(registry) || path.resolve(registry) !== registry)
    throw new Error("Trusted managed dependency receipt validator is unavailable");
  const file = await managedRetirementHelperPath(helper);
  const { stdout } = await promisify(execFile)(
    process.execPath,
    [file, "inspect-receipt", registry, root],
    {
      timeout: 120_000,
      maxBuffer: 4096,
      env,
    },
  );
  const result = inspectReceiptResult.parse(JSON.parse(stdout));
  if (result.root !== root) throw new Error("Managed dependency validator returned another root");
  return result.fingerprint;
}

async function accountingContextToken(env: NodeJS.ProcessEnv): Promise<string> {
  const helper = env.PASEO_WORKTREE_SETUP_HELPER,
    registry = env.PASEO_MANAGED_DEPENDENCY_REGISTRY;
  if (!helper || !registry) throw new Error("Managed cleanup accounting context is unavailable");
  const config = await lstat(path.join(path.dirname(registry), "config.json")),
    code = await lstat(helper);
  return JSON.stringify([
    helper,
    registry,
    ...[config, code].flatMap((stat) => [
      stat.dev,
      stat.ino,
      stat.size,
      stat.mtimeMs,
      stat.ctimeMs,
    ]),
  ]);
}
async function loadCleanupAccounting(
  root: string,
  env: NodeJS.ProcessEnv,
): Promise<TaskCleanupAccounting> {
  const helper = env.PASEO_WORKTREE_SETUP_HELPER!,
    registry = env.PASEO_MANAGED_DEPENDENCY_REGISTRY!;
  const file = await managedRetirementHelperPath(helper);
  const { stdout } = await promisify(execFile)(
    process.execPath,
    [file, "inspect-accounting", registry, root],
    { timeout: 5000, maxBuffer: 4096, env },
  );
  return TaskCleanupAccountingSchema.strict().parse(JSON.parse(stdout));
}
const accountingUnavailable = (reason: string): TaskCleanupAccounting => ({
  state: "unavailable",
  reason,
});

/** Demand-only refresh: callers never await helpers. At most two finite children
 * run, with 32 deduplicated pending roots and 128 individually evicted entries. */
export function createManagedCleanupAccountingProjection({
  now = Date.now,
  token = accountingContextToken,
  load = loadCleanupAccounting,
}: {
  now?: () => number;
  token?: (env: NodeJS.ProcessEnv) => string | Promise<string>;
  load?: (root: string, env: NodeJS.ProcessEnv) => Promise<TaskCleanupAccounting>;
} = {}) {
  interface Entry {
    at: number;
    value: TaskCleanupAccounting;
  }
  interface Job {
    key: string;
    root: string;
    env: NodeJS.ProcessEnv;
    entry: Entry;
  }
  const cache = new Map<string, Entry>(),
    pending = new Map<string, Job>(),
    active = new Set<string>();
  let running = 0;
  const refresh = async (job: Job) => {
    let value: TaskCleanupAccounting;
    try {
      const before = await token(job.env);
      value = await load(job.root, job.env);
      if ((await token(job.env)) !== before)
        value = accountingUnavailable(
          "Managed cleanup accounting configuration changed during refresh",
        );
    } catch (error) {
      value = accountingUnavailable(
        error instanceof Error ? error.message : "Managed cleanup accounting unavailable",
      );
    }
    if (cache.get(job.key) === job.entry) cache.set(job.key, { at: now(), value });
  };
  const pump = () => {
    while (running < 2 && pending.size) {
      const [key, job] = pending.entries().next().value!;
      pending.delete(key);
      if (cache.get(key) !== job.entry) continue;
      running++;
      active.add(key);
      void refresh(job).finally(() => {
        running--;
        active.delete(key);
        pump();
      });
    }
  };
  return (root: string, env: NodeJS.ProcessEnv = process.env): TaskCleanupAccounting => {
    if (!env.PASEO_WORKTREE_SETUP_HELPER || !env.PASEO_MANAGED_DEPENDENCY_REGISTRY)
      return accountingUnavailable("Managed cleanup accounting context is unavailable");
    const key = JSON.stringify([
      env.PASEO_WORKTREE_SETUP_HELPER,
      env.PASEO_MANAGED_DEPENDENCY_REGISTRY,
      root,
    ]);
    const existing = cache.get(key);
    if (existing && now() - existing.at < 5000) {
      cache.delete(key);
      cache.set(key, existing);
      return existing.value;
    }
    if (active.has(key) || pending.has(key))
      return existing?.value ?? accountingUnavailable("Managed cleanup accounting refresh pending");
    const value = accountingUnavailable(
      pending.size >= 32
        ? "Managed cleanup accounting refresh queue is full"
        : "Managed cleanup accounting refresh pending",
    );
    const entry = { at: now(), value: existing?.value ?? value };
    if (!cache.has(key) && cache.size >= 128) cache.delete(cache.keys().next().value!);
    cache.set(key, entry);
    if (pending.size < 32) {
      pending.set(key, { key, root, env: { ...env }, entry });
      pump();
    }
    return entry.value;
  };
}
export const readManagedCleanupAccounting = createManagedCleanupAccountingProjection();

export function taskAccountingProjection(
  workspace: Pick<
    WorkspaceDescriptorPayload,
    "workspacePurpose" | "taskFinalization" | "taskCompletion" | "taskCompletionReview"
  > & { cwd: string },
) {
  if (
    workspace.workspacePurpose !== "task" &&
    !workspace.taskFinalization &&
    !workspace.taskCompletion &&
    !workspace.taskCompletionReview
  )
    return {};
  return { taskCleanupAccounting: readManagedCleanupAccounting(workspace.cwd) };
}

export async function reclaimManagedDependencies(
  input: unknown,
  options: {
    daemonIdentity: string;
    registry: string;
    prepare: PrepareManagedDetach;
    quiescence: ReturnType<typeof createUpdateQuiescence>;
    /** Synchronous check: terminal worker availability and every retained PTY. */
    assertNoTerminals(): void;
    onPurgeError(error: unknown): void;
  },
) {
  const request = requestSchema.parse(input);
  if (request.daemonIdentity !== options.daemonIdentity)
    throw new UpdateBlocked("Daemon instance changed");
  if (!path.isAbsolute(options.registry)) throw new UpdateBlocked("Managed registry unavailable");
  // Hashing/verification happens before the short lease; it cannot expire during a large scan.
  const prepared = await options.prepare(options.registry, request.registryId, request.evidence);
  let result: ReturnType<PreparedDependencyRetirement["commitSync"]>;
  try {
    options.assertNoTerminals();
    const ticket = await options.quiescence.prepare({
      mode: "renderer",
      daemonIdentity: request.daemonIdentity,
      candidateDigest: request.evidence.releaseDigest,
    });
    try {
      await options.quiescence.commit(ticket);
      result = options.quiescence.runSynchronousMaintenance(ticket, () => {
        options.assertNoTerminals();
        // No await between final admission/PTY checks and atomic filesystem detach.
        return prepared.commitSync();
      });
    } finally {
      try {
        options.quiescence.abort(ticket);
      } catch {
        /* Already revoked/expired. */
      }
    }
  } finally {
    // Preparation holds the dependency setup lock even when lease acquisition is denied.
    prepared.abortSync();
  }
  void prepared.purge().catch(options.onPurgeError);
  return {
    detached: true,
    transactionId: result.transactionId,
    root: prepared.root,
    purgePending: true,
  };
}
