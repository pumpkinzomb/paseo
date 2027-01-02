import type { MemoryTrace } from "./memory-diagnostics.js";
import { createHash } from "node:crypto";
import { MemoryFailureKindSchema } from "@getpaseo/protocol/messages";
import {
  explicitEvidence,
  sourceStatements,
  compatibleClaim,
  preservesScope,
  standaloneSignal,
} from "./memory-evidence.js";
import { support } from "./memory-synthesis.js";
import { cleanObservation } from "./memory-redaction.js";
import { ordinal, selectedLine } from "./memory-dialogue.js";
import { z } from "zod";
import { cleanWorkText } from "./work-memory.js";
import { itemTokens, memoryExcerpt } from "./memory-budget.js";
import {
  eligibleExcerpt,
  overlap,
  conflicts,
  replacement,
  compareMemoryEvidence,
  supportsClaim,
} from "./memory-consolidation.js";
import { informativeObservation } from "./memory-topics.js";
import type { LocalMemoryCatalog } from "./local-memory-catalog.js";
import type { OwnerMemorySnapshot } from "@getpaseo/protocol/messages";
import type { Inference } from "./memory-synthesis.js";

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
  rows: count.min(1).max(32),
  fingerprint: z.string().length(64),
});
export const backfillState = z.object({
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
type Progress = z.infer<typeof backfillState>;
export const historyNotes = z
  .object({
    notes: z
      .array(
        z
          .object({
            key: z.string().trim().min(2).max(50),
            text: z.string().trim().min(10).max(240),
            sources: z.array(count).min(1).max(6),
            kind: z.enum(["decision", "experience", "preference", "fact"]),
          })
          .strict(),
      )
      .max(8),
  })
  .strict();
type Observation = z.infer<typeof historyNotes>["notes"][number];
interface Turn {
  id: number;
  request: string;
  reply?: string;
  at: number;
  messageId: string;
}
export type ReviewHistory = (
  turns: Omit<Turn, "messageId">[],
  active: () => boolean,
  trace?: MemoryTrace,
) => Promise<z.infer<typeof historyNotes> | undefined>;
export function progressOf(job?: Progress) {
  if (!job) return;
  const total = job.scopes.reduce((s, c) => s + c.total, 0);
  const processed =
    job.scopes.reduce((s, c) => s + c.done, 0) -
    (job.retrying ?? []).reduce((n, w) => n + w.rows, 0);
  const { scopes: _scopes, after: _after, deferred, retrying, ...counts } = job;
  let phase = processed < total ? "pending" : "complete";
  if (job.paused) phase = "paused";
  return {
    ...counts,
    deferredBatches: deferred?.length ?? 0,
    retryingBatches: retrying?.length ?? 0,
    total,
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
type Scope = Progress["scopes"][number];
function singleProposal(reply: string | undefined, request: string) {
  if (
    !reply ||
    !/^(?:(?:응|좋아|그래|오케이)[, ]*)?(?:그걸로|그렇게|그대로)\s*(?:하자|해줘|진행해|확정하자)[.! ]*$/u.test(
      request.trim(),
    )
  )
    return;
  const proposal = reply.trim().replace(/[?？]$/u, "");
  if (
    !/(?:할까|할까요|어때|어때요|정할까|진행할까)$/u.test(proposal) ||
    /[\n?？;]|또는|아니면|거나|\d[.)]|혹은|\b(?:or|and)\b/iu.test(proposal) ||
    !eligibleExcerpt(proposal)
  )
    return;
  return proposal;
}
function pairedChoice(reply: string | undefined, request: string) {
  if (singleProposal(reply, request)) return true;
  const choice = request.length < 80 ? ordinal(request) : undefined;
  return !!(reply && choice && selectedLine(reply, choice));
}
function batch(catalog: LocalMemoryCatalog, scope: Scope, after: number) {
  const page = catalog.recoveryPage(scope.agent, scope, true);
  if (!page || page.epoch !== scope.epoch) return;
  const turns: Turn[] = [];
  let seq = scope.seq,
    done = 0,
    remaining = 6000;
  for (const row of page.rows) {
    if (row.seq > scope.end || done >= 32) break;
    const user = row.id && row.at > after ? cleanWorkText(row.text) : undefined;
    if (user) {
      const request = memoryExcerpt(user, 768);
      const answer = cleanWorkText(row.reply?.());
      const turn = {
        id: done,
        request,
        reply: answer ? memoryExcerpt(answer, 512) : undefined,
        at: row.at,
        messageId: row.id,
      };
      const cost = itemTokens(turn);
      if (cost > remaining) break;
      remaining -= cost;
      turns.push(turn);
    }
    seq = row.seq;
    done++;
  }
  // Keep a numbered proposal and the user's answer in one batch even at
  // the token boundary. Neither message is counted in two batches.
  const next = page.rows[done];
  const last = turns.at(-1);
  if (
    done > 1 &&
    last?.id === done - 1 &&
    next &&
    next.seq <= scope.end &&
    pairedChoice(last.reply, next.text)
  ) {
    turns.pop();
    done--;
    seq = page.rows[done - 1].seq;
  }
  const unverified = page.rows
    .slice(0, done)
    .filter((r) => r.at > after && (!r.id || !r.text)).length;
  return { seq, done, turns, unverified };
}

const compact = (s: string) =>
  s
    .toLowerCase()
    .normalize("NFKC")
    .replace(/[^\p{L}\p{N}]/gu, "");
function confirmedChoice(note: Observation, turns: Turn[], cited: Turn[]) {
  if (note.kind !== "decision") return;
  const answer = cited.at(-1);
  const accepted = acceptProposal(note, turns, cited, answer);
  if (accepted) return accepted;
  return numberedOption(note, turns, answer);
}
function acceptProposal(note: Observation, turns: Turn[], cited: Turn[], answer: Turn | undefined) {
  if (answer) {
    const previous = turns.find((t) => t.id === answer.id - 1);
    const proposal = singleProposal(previous?.reply, answer.request);
    if (
      previous &&
      proposal &&
      cited.includes(previous) &&
      overlap(previous.request, proposal) >= 1 &&
      overlap(proposal, note.text) >= 2 &&
      !conflicts(proposal, note.text) &&
      compatibleClaim(proposal, note.text) &&
      preservesScope([proposal], note.text) &&
      ((note.key + note.text).match(/\d+/gu) ?? []).every((v) =>
        proposal.match(/\d+/gu)?.includes(v),
      )
    )
      return [previous, answer];
  }
}
function numberedOption(note: Observation, turns: Turn[], answer: Turn | undefined) {
  if (
    !answer ||
    !/^(?:응|그래|그럼|좋아|오케이|[, ]|[1-9]번|[첫두세네]\s*번째|으로|로|하자|해줘|진행해|결정(?:하자)?|확정(?:하자)?|[.!])+$/u.test(
      answer.request,
    )
  )
    return;
  const n = ordinal(answer.request);
  if (!n || answer.request.match(/[1-9]번|[첫두세네]\s*번째/gu)?.length !== 1) return;
  const prev = turns.find((t) => t.id === answer.id - 1);
  const option = n && prev?.reply ? selectedLine(prev.reply, n) : undefined;
  if (
    !prev ||
    !option ||
    conflicts(option, note.text) ||
    !compatibleClaim(option, note.text) ||
    !preservesScope([option], note.text)
  )
    return;
  // A single named option needs both an exact label and the original subject.
  if (
    overlap(option, note.text) < 2 &&
    !(
      /^[\p{L}]{2,32}$/u.test(option) &&
      overlap(prev.request, note.text) >= 2 &&
      note.text
        .normalize("NFKC")
        .split(/[^\p{L}]+/u)
        .some(
          (word) =>
            word === option ||
            (word.startsWith(option) &&
              /^(?:으로|로|을|를|에서|이다|에|이야|입니다)$/u.test(word.slice(option.length))),
        )
    )
  )
    return;
  if (
    ((note.key + note.text).match(/\d+/gu) ?? []).some((v) => !option.match(/\d+/gu)?.includes(v))
  )
    return;
  return [prev, answer];
}
async function matchedStatements(consistent: Turn[], text: string, catalog: LocalMemoryCatalog) {
  const model = catalog.synthesisModel();
  if (!model?.rerank) return consistent.filter((t) => overlap(t.request, text) >= 2);
  if (!consistent.length) return [];
  const scores = await compareMemoryEvidence(
    model,
    text,
    consistent.map((t) => t.request),
  );
  const matched = new Set(scores.filter(supportsClaim).map((r) => r.index));
  return consistent.filter((_, i) => matched.has(i));
}
function copiedRequest(statements: Turn[], text: string) {
  if (
    statements.some((t) => compact(t.request) === compact(text)) &&
    !(text.length <= 100 && /^(?:나는|난|저는) .+(?:선호한다|사용한다|좋아한다)[.!]?$/u.test(text))
  )
    return true;
  return false;
}
async function ground(note: Observation, turns: Turn[], catalog: LocalMemoryCatalog) {
  const { key, text, sources } = note;
  if (!eligibleExcerpt("subject · " + key) || !eligibleExcerpt(text)) return "filter";
  if (!informativeObservation(key, text) || key.includes("[[") || text.includes("[["))
    return "unhelpful";
  const cited = turns.filter((t) => sources.includes(t.id));
  if (cited.length !== sources.length) return "citation";
  const chosen = confirmedChoice(note, turns, cited);
  if (chosen) return chosen;
  // An unverified numbered answer cannot inherit the subject of the question
  // and silently validate the wrong option as a free-standing statement.
  const answer = cited.at(-1);
  if (answer && pairedChoice(turns.find((t) => t.id === answer.id - 1)?.reply, answer.request))
    return "unsupported";
  const durable: Turn[] = [];
  for (const t of cited) {
    for (const request of sourceStatements(t.request)) durable.push({ ...t, request });
  }
  if (!durable.length) return "insufficientEvidence";
  const consistent = durable.filter(
    (t) => !conflicts(t.request, text) && compatibleClaim(t.request, text),
  );
  const statements = await matchedStatements(consistent, text, catalog);
  if (!statements.length) return "unsupported";
  if (copiedRequest(statements, text)) return "verbatim";
  if (
    !preservesScope(
      statements.map((t) => t.request),
      text,
    )
  )
    return "insufficientEvidence";
  const corpus = statements.map((t) => t.request).join(" ");
  if (((key + " " + text).match(/\d+/gu) ?? []).some((n) => !corpus.match(/\d+/gu)?.includes(n)))
    return "unsupportedNumber";
  return statements;
}
type Save = (
  snapshot: OwnerMemorySnapshot,
  note: Observation,
  inference: Inference,
  valid: () => boolean,
) => Promise<boolean>;
interface Context {
  trace?: MemoryTrace;
  catalog: LocalMemoryCatalog;
  active: () => boolean;
  read: () => Promise<OwnerMemorySnapshot>;
  save: Save;
  retire: (snapshot: OwnerMemorySnapshot, key: string, valid: () => boolean) => Promise<boolean>;
  review: ReviewHistory;
  provider: string;
  ids: string[];
}
type Entry = OwnerMemorySnapshot["entries"][number];

// Match the subject of a statement, not a label invented by the model.
// Keep qualifiers (e.g. team names) so two similar decisions stay separate.
function subject(text: string) {
  const line = text
    .normalize("NFKC")
    .toLowerCase()
    .replace(/^(?:정정할게|정정|수정|correction)[.,:!\s]+/iu, "");
  const topic =
    /^([^.,!?。]{2,64}?)(?:은|는|을|를)\s/u.exec(line)?.[1] ??
    /^(?:the |my |our )?(.{3,64}?)\s+(?:is|was|will be|has been|changed|moved|takes place)\b/iu.exec(
      line,
    )?.[1];
  return topic && compact(topic).length >= 2 ? compact(topic) : undefined;
}
function correctionValue(turn: Turn, text: string) {
  if (!replacement.test(turn.request) || !explicitEvidence(turn.request)) return false;
  const clause = turn.request.split(/말고|대신|아니라|에서\s+|\bto\s+|\binstead\s+/iu).at(-1)!;
  const value = clause
    .replace(/^.*?(?:은|는|을|를)\s+/u, "")
    .replace(/(?:으로|로)?\s*(?:변경|정정|바꿔|바꿨).*$/u, "")
    .trim();
  return compact(value).length >= 2 && compact(text).includes(compact(value));
}
function matchingSubject(entry: Entry, topic: string, turn: Turn) {
  if (subject(entry.text) !== topic || !compact(turn.request).includes(topic)) return false;
  // When the owner names the superseded value, it must occur in the old fact.
  const rejected = turn.request.match(/([^\s.,]+?)(?:이|가)?\s*(?:말고|아니라|대신)/u)?.[1];
  return !rejected || compact(entry.text).includes(compact(rejected));
}
function resolvePrior(
  snapshot: OwnerMemorySnapshot,
  note: Observation,
  turn: Turn,
  agentId: string,
  duplicate?: Entry,
) {
  const topic = subject(note.text);
  const named = snapshot.entries.find((e) => compact(e.key) === compact(note.key));
  if (topic && !duplicate) {
    const sameSource = snapshot.entries.filter(
      (e) =>
        e.source.kind === "conversation" &&
        e.source.agentId === agentId &&
        e.source.messageId === turn.messageId &&
        subject(e.text) === topic &&
        overlap(e.text, note.text) >= 2,
    );
    if (sameSource.length === 1) return sameSource[0];
  }
  if (topic && correctionValue(turn, note.text)) {
    const candidates = snapshot.entries.filter(
      (e) => e !== duplicate && matchingSubject(e, topic, turn),
    );
    if (candidates.length > 1) return "conflict";
    if (candidates.length === 1) return candidates[0];
  }
  if (named && topic && subject(named.text) && subject(named.text) !== topic) {
    if (!compact(turn.request).includes(topic)) return "conflict";
    // Storage keys must be unique; a label collision cannot change the old subject.
    const suffix = " · " + topic.slice(0, 24);
    note.key = note.key.slice(0, 50 - suffix.length) + suffix;
    return snapshot.entries.find((e) => compact(e.key) === compact(note.key));
  }
  return named;
}
function strongerEvidence(prior: Entry, note: Observation, turn: Turn) {
  const topic = subject(note.text);
  if (!topic || topic !== subject(prior.text) || !compact(turn.request).includes(topic))
    return false;
  if (!explicitEvidence(turn.request, note.kind) || conflicts(prior.text, note.text)) return false;
  const supportFor = (text: string) => overlap(turn.request, text);
  return supportFor(note.text) >= supportFor(prior.text) + 2;
}
function revisionMode(
  prior: Entry,
  old: Inference | undefined,
  note: Observation,
  turn: Turn,
  agentId: string,
) {
  if (!old || prior.source.kind !== "conversation") return "priorConflict";
  const latest = old.evidence.at(-1);
  if (!latest || latest.at > turn.at) return "duplicate";
  const topic = subject(note.text);
  const correction =
    topic && matchingSubject(prior, topic, turn) && correctionValue(turn, note.text);
  if (latest.at === turn.at) {
    if (latest.agentId !== agentId || latest.messageId !== turn.messageId) return "duplicate";
    if (!correction) return strongerEvidence(prior, note, turn) ? "replace" : "duplicate";
    if (correctionValue(turn, prior.text)) return "duplicate";
  }
  if (correction) return "replace";
  return compatibleUpdate(prior, note, turn);
}
function compatibleUpdate(prior: Entry, note: Observation, turn: Turn) {
  if (replacement.test(turn.request) && /말고|아니라|대신/u.test(turn.request))
    return "priorConflict";
  if (
    prior.key !== note.key ||
    overlap(prior.text, note.text) < 2 ||
    conflicts(prior.text, note.text)
  )
    return "priorConflict";
  if ((prior.text.match(/\d+/gu) ?? []).some((n) => !note.text.match(/\d+/gu)?.includes(n)))
    return "priorConflict";
  return "merge";
}
function mergeSupport(
  catalog: LocalMemoryCatalog,
  duplicate: Entry,
  evidence: Inference["evidence"],
) {
  const old = catalog.inference(duplicate);
  if (old && duplicate.source.kind === "conversation") {
    const merged = support([...old.evidence, ...evidence]);
    if (JSON.stringify(merged) !== JSON.stringify(old))
      catalog.rememberInference(duplicate, merged);
  }
}
function canRetire(
  ctx: Context,
  duplicate: Entry,
  prior: Entry,
  note: Observation,
  turn: Turn,
  agentId: string,
) {
  if (duplicate.source.kind !== "conversation" || !ctx.catalog.inference(duplicate)) return false;
  if (!correctionValue(turn, note.text) || correctionValue(turn, prior.text)) return false;
  return revisionMode(prior, ctx.catalog.inference(prior), note, turn, agentId) === "replace";
}
async function applyNote(
  ctx: Context,
  note: Observation,
  turns: Turn[],
  agentId: string,
  valid: () => boolean,
  snapshot: OwnerMemorySnapshot,
) {
  note = { ...note, text: cleanObservation(note.text) };
  const sources = await ground(note, turns, ctx.catalog);
  if (typeof sources === "string") return sources;

  const duplicate = snapshot.entries.find((e) => compact(e.text) === compact(note.text));
  const evidence = sources.map(({ at, messageId }) => ({ agentId, messageId, at }));
  const turn = sources.at(-1)!;
  const prior = resolvePrior(snapshot, note, turn, agentId, duplicate);
  if (prior === "conflict") return "priorConflict";
  if (duplicate) {
    if (
      prior &&
      prior !== duplicate &&
      canRetire(ctx, duplicate, prior, note, turn, agentId) &&
      valid()
    ) {
      return (await ctx.retire(snapshot, prior.key, valid)) ? "merged" : "priorConflict";
    }
    if (duplicate === prior && valid()) mergeSupport(ctx.catalog, duplicate, evidence);
    return "duplicate";
  }
  if (prior) {
    const old = ctx.catalog.inference(prior);
    const mode = revisionMode(prior, old, note, turn, agentId);
    if (mode === "priorConflict" || mode === "duplicate") return mode;
    note.key = prior.key;
    if (mode === "merge" && old) evidence.unshift(...old.evidence);
  }
  if (!valid()) throw Error("Stale history");
  const saved = await ctx.save(snapshot, note, support(evidence), valid);
  if (!saved) return "duplicate";
  return prior ? "merged" : "created";
}
async function applyBatchNotes(
  job: Progress,
  ctx: Context,
  notes: Observation[],
  turns: Turn[],
  agent: string,
  valid: () => boolean,
  snapshot: OwnerMemorySnapshot,
) {
  for (const note of notes) {
    const result = await applyNote(ctx, note, turns, agent, valid, snapshot);
    if (result === "created" || result === "merged" || result === "duplicate") {
      job[result]++;
      if (ctx.trace) ctx.trace.data[result === "duplicate" ? "duplicates" : "saved"]++;
    } else {
      job.invalid++;
      ctx.trace?.reject(result);
      const reasons = (job.rejections ??= {});
      reasons[result] = (reasons[result] ?? 0) + 1;
    }
    const latest = await ctx.read();
    if (
      !latest.enabled ||
      latest.revision !== snapshot.revision + Number(result === "created" || result === "merged")
    ) {
      job.paused = "changed";
      return false;
    }
    snapshot = latest;
  }
  return true;
}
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
  resumeEmptyWindows(prior, next);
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
export function resumeEmptyWindows(prior: Progress, next: Progress) {
  if (prior.provider !== next.provider || prior.after !== next.after) return;
  const queued = [...(prior.retrying ?? []), ...(prior.deferred ?? [])];
  next.retrying = queued.filter((w) =>
    next.scopes.some(
      (s) => s.agent === w.agent && s.epoch === w.epoch && w.done + w.rows <= s.done,
    ),
  );
  next.unresolved = (prior.unresolved ?? 0) + queued.length - next.retrying.length;
}
function hasDurableSignal(turns: Turn[]) {
  return turns.some((t) => standaloneSignal(t.request));
}
function fingerprint(data: string) {
  return createHash("sha256").update(data).digest("hex");
}
function finishPage(
  job: Progress,
  scope: Scope,
  page: NonNullable<ReturnType<typeof batch>>,
  digest: string,
  empty: boolean,
  uncertain = false,
) {
  if (empty && page.turns.length) job.emptyBatches++;
  if (job.retrying?.length) {
    job.retrying.shift();
    if (empty || uncertain) job.unresolved = (job.unresolved ?? 0) + 1;
  } else {
    if (
      (empty || uncertain) &&
      requiresReview(job, scope, page.seq) &&
      hasDurableSignal(page.turns)
    ) {
      (job.deferred ??= []).push({ ...scope, rows: page.done, fingerprint: fingerprint(digest) });
    }
    scope.done += page.done;
    scope.seq = page.seq;
  }
  job.unverified = (job.unverified ?? 0) + page.unverified;
  job.excluded += page.done - page.turns.length;
  job.reviewed += page.turns.length;
}
function preparePage(job: Progress, ctx: Context) {
  if (job.provider !== ctx.provider) {
    job.paused = "provider_mismatch";
    return;
  }
  const retry = job.retrying?.[0];
  const scope = retry ?? job.scopes.find((c) => c.done < c.total);
  if (!scope) return;
  const { catalog, active } = ctx;
  const matches = () =>
    active() &&
    ctx.ids.includes(scope.agent) &&
    catalog.recoveryPrefixCount(scope.agent, scope.end) === scope.total;
  if (!matches()) {
    job.paused = "changed";
    return;
  }
  const page = batch(catalog, scope, job.after);
  if (!page?.done) {
    job.paused = "changed";
    return;
  }
  const digest = JSON.stringify(page);
  if (retry && (page.done !== retry.rows || fingerprint(digest) !== retry.fingerprint)) {
    if (ctx.trace) ctx.trace.data.result = "changed";
    job.retrying?.shift();
    job.unresolved = (job.unresolved ?? 0) + 1;
    return;
  }
  const valid = () => matches() && JSON.stringify(batch(catalog, scope, job.after)) === digest;
  return { valid, scope, page, digest };
}
function requiresReview(job: Progress, scope: Scope, seq: number) {
  return !!job.retrying?.length || scope.recheckThrough === undefined || seq > scope.recheckThrough;
}
// Exhausted empty pages must not disable explicit audits of saved memories.
// Revisit their actual source pages without reopening unrelated empty batches.
function auditPage(job: Progress, snapshot: OwnerMemorySnapshot, scope: Scope, turns: Turn[]) {
  if (
    !job.unresolved &&
    turns.some((t) => replacement.test(t.request) && explicitEvidence(t.request))
  )
    return true;
  const ids = new Set(turns.map((t) => t.messageId));
  return snapshot.entries.some(
    ({ source }) =>
      source.kind === "conversation" &&
      source.agentId === scope.agent &&
      source.messageId !== undefined &&
      ids.has(source.messageId),
  );
}
export async function reviewBatch(job: Progress, ctx: Context) {
  const prepared = preparePage(job, ctx);
  if (!prepared) return;
  const { valid, scope, page, digest } = prepared;
  const { active } = ctx;
  const snapshot = await ctx.read();
  if (
    !snapshot.enabled ||
    (snapshot.recoveryAfter !== undefined && snapshot.recoveryAfter !== job.after)
  ) {
    job.paused = "changed";
    return;
  }
  if (!requiresReview(job, scope, page.seq) && !auditPage(job, snapshot, scope, page.turns)) {
    scope.done += page.done;
    scope.seq = page.seq;
    return;
  }
  if (ctx.trace) {
    ctx.trace.data.inputs = page.turns.length;
    ctx.trace.data.stage = "generate";
  }
  const response = page.turns.length
    ? await ctx.review(
        page.turns.map(({ id, request, reply, at }) => ({ id, request, reply, at })),
        active,
        ctx.trace,
      )
    : { notes: [] };
  if (!valid()) {
    job.paused = "changed";
    return;
  }
  if (!response) {
    job.paused = "empty";
    return;
  }
  if (ctx.trace) ctx.trace.data.stage = "validate";
  const output = historyNotes.safeParse(response);
  if (!output.success) {
    job.paused = "invalid";
    return;
  }
  const uncertainCount = () =>
    (job.rejections?.unsupported ?? 0) + (job.rejections?.insufficientEvidence ?? 0);
  const previousUncertain = uncertainCount();
  if (ctx.trace) ctx.trace.data.proposed = output.data.notes.length;
  if (
    !(await applyBatchNotes(job, ctx, output.data.notes, page.turns, scope.agent, valid, snapshot))
  )
    return;
  if (!valid()) {
    job.paused = "changed";
    return;
  }
  finishPage(
    job,
    scope,
    page,
    digest,
    !output.data.notes.length,
    uncertainCount() > previousUncertain,
  );
}
