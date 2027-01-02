import { standaloneSignal } from "./memory-evidence.js";
import { failureKind, type MemoryTrace } from "./memory-diagnostics.js";
import { createHash } from "node:crypto";
import { MemoryFailureKindSchema } from "@getpaseo/protocol/messages";
import { z } from "zod";
import type { LocalMemoryCatalog } from "./local-memory-catalog.js";
import type { OwnerMemorySnapshot } from "@getpaseo/protocol/messages";
export const HISTORY_WINDOW_ROWS = 32;
const count = z.number().int().nonnegative();
// Keep cursors and fingerprints only. Empty output for a concrete decision
// can be revisited once, on the next explicit repair on its original provider.
const windowSchema = z.object({
  agent: z.string(),
  epoch: z.string(),
  seq: z.number().int(),
  end: count,
  total: count,
  done: count,
  rows: count.min(1).max(HISTORY_WINDOW_ROWS),
  fingerprint: z.string().length(64),
});
export const backfillState = z.object({
  held: z.array(windowSchema).optional(),
  deferred: z.array(windowSchema).optional(),
  retrying: z.array(windowSchema).optional(),
  unresolved: count.optional(),
  failureKind: MemoryFailureKindSchema.optional(),
  policyVersion: z.number().int().optional(),

  unverified: count.optional(),
  provider: z.string(),
  after: count,
  scopes: z.array(
    z.object({
      recheckThrough: z.number().int().optional(),
      agent: z.string(),
      epoch: z.string(),
      end: count,
      total: count,
      done: count,
      seq: z.number().int(),
    }),
  ),
  created: count,
  merged: count,
  duplicate: count,
  excluded: count,
  invalid: count,
  rejections: z.record(z.string(), count).optional(),
  reviewed: count,
  emptyBatches: count,
  paused: z.enum(["failed", "invalid", "changed", "provider_mismatch", "empty"]).optional(),
});
export type Progress = z.infer<typeof backfillState>;
export function progressOf(job?: Progress) {
  if (!job) return;
  const total = job.scopes.reduce((s, c) => s + c.total, 0);
  // Retry windows are outstanding work, not a rewind of the history cursor.
  const scanned = job.scopes.reduce((s, c) => s + c.done, 0);
  const processed =
    scanned -
    (job.held ?? []).reduce((n, w) => n + w.rows, 0) -
    (job.retrying ?? []).reduce((n, w) => n + w.rows, 0);
  const { scopes: _scopes, after: _after, held, deferred, retrying, ...counts } = job;
  let phase: "pending" | "complete" | "paused" = processed < total ? "pending" : "complete";
  if (job.paused) phase = "paused";
  return {
    ...counts,
    deferredBatches: deferred?.length ?? 0,
    failedBatches: held?.length ?? 0,
    retryingBatches: retrying?.length ?? 0,
    total,
    scanned,
    processed,
    remaining: total - processed,
    phase,
  };
}
export function beginHistory(
  catalog: LocalMemoryCatalog,
  ids: string[],
  provider: string,
  after: number,
) {
  const scopes = ids.flatMap((agent) => {
    const scope = catalog.repairRange(agent);
    return scope?.total ? [{ agent, ...scope, done: 0, seq: -1 }] : [];
  });
  return backfillState.parse({
    scopes,
    policyVersion: 4,
    unverified: 0,
    provider,
    after,
    created: 0,
    merged: 0,
    duplicate: 0,
    excluded: 0,
    invalid: 0,
    reviewed: 0,
    emptyBatches: 0,
  });
}
export type Scope = Progress["scopes"][number];
export function resumeHistory(
  prior: Progress,
  next: Progress,
  catalog: LocalMemoryCatalog,
  initial: OwnerMemorySnapshot,
) {
  for (const scope of next.scopes) {
    const old = prior.scopes.find((c) => c.agent === scope.agent && c.epoch === scope.epoch);
    if (old && catalog.recoveryPrefixCount(scope.agent, old.seq) === old.done) {
      scope.seq = old.seq;
      scope.done = old.done;
      scope.recheckThrough = old.recheckThrough;
    }
  }
  resumeWindows(prior, next);
  // A deliberate repair of an already scanned notebook audits the source
  // pages of generated memories. Never reset an in-flight or deferred scan.
  if (
    prior.provider === next.provider &&
    !prior.paused &&
    !progressOf(prior)?.remaining &&
    !next.retrying?.length &&
    initial.entries.some((e) => e.source.kind === "conversation")
  ) {
    for (const scope of next.scopes) {
      scope.recheckThrough = scope.seq;
      scope.seq = -1;
      scope.done = 0;
    }
  }
}
function resumeWindows(prior: Progress, next: Progress) {
  if (prior.provider !== next.provider || prior.after !== next.after) return;
  // An explicit retry of failed windows must not also replay successful empty responses.
  const eligible = (w: z.infer<typeof windowSchema>) =>
    next.scopes.some(
      (s) => s.agent === w.agent && s.epoch === w.epoch && w.done + w.rows <= s.done,
    );
  const queued = [...(prior.held ?? []), ...(prior.retrying ?? [])];
  const empty = prior.deferred ?? [];
  next.retrying = queued.filter(eligible);
  const deferred = empty.filter(eligible);
  if (next.retrying.length) next.deferred = deferred;
  else next.retrying = deferred;
  next.unresolved =
    (prior.unresolved ?? 0) +
    queued.length +
    empty.length -
    next.retrying.length -
    (next.deferred?.length ?? 0);
}
function fingerprint(data: string) {
  return createHash("sha256").update(data).digest("hex");
}
export function holdFailure(
  job: Progress,
  scope: Scope,
  page: CursorPage,
  digest: string,
  error: unknown,
  trace: MemoryTrace | undefined,
  valid: () => boolean,
) {
  // A page error must not strand unrelated history. Keep only verified
  // boundaries and a digest until the owner requests another repair.

  trace?.fail(error);
  const kind = failureKind(error);
  if (
    !trace ||
    trace.data.stage !== "generate" ||
    !(
      kind === "timeout" ||
      (kind === "unknown" &&
        (trace.data.detail === "invalid_response" ||
          trace.data.detail === "no_response" ||
          trace.data.detail === "provider_error" ||
          trace.data.detail === "unexpected"))
    ) ||
    !valid()
  )
    throw error;
  (job.held ??= []).push({ ...scope, rows: page.done, fingerprint: fingerprint(digest) });
  advancePage(job, scope, page);
  trace.data.heldForRepair = true;
  trace.data.failureKind = job.failureKind = kind;
}
export function finishReview(job: Progress, trace: MemoryTrace) {
  if (trace.data.result !== "changed" && !trace.data.heldForRepair)
    trace.data.result = job.paused ?? (trace.data.saved ? "saved" : "reviewed");
  if (
    job.held?.length &&
    job.scopes.every((s) => s.done === s.total) &&
    !job.retrying?.length &&
    !job.paused
  )
    job.paused = "failed";
}
type Report = ReturnType<typeof progressOf>;
export function historyAdvanced(before: Report, after: Report) {
  return (
    !!before &&
    !!after &&
    (before.processed !== after.processed || before.failedBatches !== after.failedBatches)
  );
}

interface CursorPage {
  done: number;
  seq: number;
}
export function advancePage(job: Progress, scope: Scope, page: CursorPage) {
  if (job.retrying?.length) job.retrying.shift();
  else {
    scope.done += page.done;
    scope.seq = page.seq;
  }
}
export function matchesRetry(job: Progress, page: CursorPage, digest: string) {
  const retry = job.retrying?.[0];
  if (!retry || (page.done === retry.rows && fingerprint(digest) === retry.fingerprint))
    return true;
  job.retrying?.shift();
  job.unresolved = (job.unresolved ?? 0) + 1;
  return false;
}
function hasDurableSignal(turns: { request: string }[]) {
  return turns.some((t) => standaloneSignal(t.request));
}
export function finishPage(
  job: Progress,
  scope: Scope,
  page: CursorPage & { turns: { request: string }[]; unverified: number },
  digest: string,
  empty: boolean,
  uncertain = false,
) {
  if (empty && page.turns.length) job.emptyBatches++;
  if (job.retrying?.length) {
    if (empty || uncertain) job.unresolved = (job.unresolved ?? 0) + 1;
  } else {
    if (
      (empty || uncertain) &&
      requiresReview(job, scope, page.seq) &&
      hasDurableSignal(page.turns)
    ) {
      (job.deferred ??= []).push({ ...scope, rows: page.done, fingerprint: fingerprint(digest) });
    }
  }
  advancePage(job, scope, page);
  job.unverified = (job.unverified ?? 0) + page.unverified;
  job.excluded += page.done - page.turns.length;
  job.reviewed += page.turns.length;
}
export function requiresReview(job: Progress, scope: Scope, seq: number) {
  return !!job.retrying?.length || scope.recheckThrough === undefined || seq > scope.recheckThrough;
}
