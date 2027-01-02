import { explicitEvidence } from "./memory-evidence.js";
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
  compareMemoryEvidence,
} from "./memory-consolidation.js";
import { informativeObservation } from "./memory-topics.js";
import type { LocalMemoryCatalog } from "./local-memory-catalog.js";
import type { OwnerMemorySnapshot } from "@getpaseo/protocol/messages";
import type { Inference } from "./memory-synthesis.js";

const count = z.number().int().nonnegative();
export const backfillState = z.object({
  policyVersion: z.number().int().optional(),

  unverified: count.optional(),
  provider: z.string(),
  after: count,
  scopes: z.array(
    z.object({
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
) => Promise<z.infer<typeof historyNotes> | undefined>;
export function progressOf(job?: Progress) {
  if (!job) return;
  const total = job.scopes.reduce((s, c) => s + c.total, 0);
  const processed = job.scopes.reduce((s, c) => s + c.done, 0);
  const { scopes: _scopes, after: _after, ...counts } = job;
  let phase = processed < total ? "pending" : "complete";
  if (job.paused) phase = "paused";
  return {
    ...counts,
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
function pairedChoice(reply: string | undefined, request: string) {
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
  if (!prev || !option || conflicts(option, note.text)) return;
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
  const matched = new Set(consistent.filter((t) => overlap(t.request, text) >= 2));
  const weak = consistent.filter(
    (t) =>
      !matched.has(t) &&
      compact(t.request).length >= 8 &&
      !/^(?:응|오케이|그렇게|좋아|그래)[\s,.!]*(?:해줘|하자|진행해)?[.!]*$/u.test(t.request),
  );
  const model = catalog.synthesisModel();
  if (weak.length && model?.rerank) {
    const scores = await compareMemoryEvidence(
      model,
      text,
      weak.map((t) => t.request),
    );
    for (const r of scores) {
      if (r.score !== undefined && r.score >= -3 && r.similarity >= 0.48)
        matched.add(weak[r.index]);
    }
  }
  return consistent.filter((t) => matched.has(t));
}
async function ground(note: Observation, turns: Turn[], catalog: LocalMemoryCatalog) {
  const { key, text, kind, sources } = note;
  if (!eligibleExcerpt("subject · " + key) || !eligibleExcerpt(text)) return "filter";
  if (!informativeObservation(key, text) || key.includes("[[") || text.includes("[["))
    return "unhelpful";
  const cited = turns.filter((t) => sources.includes(t.id));
  if (cited.length !== sources.length) return "citation";
  const chosen = confirmedChoice(note, turns, cited);
  if (chosen) return chosen;
  const durable = cited.filter((t) => !/[?？]$|이번만|오늘만|just this time/iu.test(t.request));
  const consistent = durable.filter((t) => !conflicts(t.request, text));
  const statements = await matchedStatements(consistent, text, catalog);
  if (!statements.length) return "unsupported";
  if (cited.some((t) => compact(t.request) === compact(text))) return "verbatim";
  const repeated = new Set(statements.map((t) => t.messageId)).size >= 2;
  if (!repeated && !explicitEvidence(statements[0].request, kind)) return "insufficientEvidence";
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
  catalog: LocalMemoryCatalog;
  active: () => boolean;
  read: () => Promise<OwnerMemorySnapshot>;
  save: Save;
  review: ReviewHistory;
  provider: string;
  ids: string[];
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
  const prior = snapshot.entries.find((e) => compact(e.key) === compact(note.key));
  const duplicate = snapshot.entries.find((e) => compact(e.text) === compact(note.text));
  const evidence = sources.map(({ at, messageId }) => ({ agentId, messageId, at }));
  if (duplicate) {
    const old = ctx.catalog.inference(duplicate);
    if (duplicate === prior && old && duplicate.source.kind === "conversation" && valid()) {
      const merged = support([...old.evidence, ...evidence]);
      if (JSON.stringify(merged) !== JSON.stringify(old))
        ctx.catalog.rememberInference(duplicate, merged);
    }
    return "duplicate";
  }
  if (prior) {
    const old = ctx.catalog.inference(prior);
    if (
      !old ||
      prior.source.kind !== "conversation" ||
      prior.key !== note.key ||
      overlap(prior.text, note.text) < 2 ||
      conflicts(prior.text, note.text)
    )
      return "priorConflict";
    if (old.evidence.some((e) => e.at >= evidence.at(-1)!.at)) return "duplicate";
    if ((prior.text.match(/\d+/gu) ?? []).some((n) => !note.text.match(/\d+/gu)?.includes(n)))
      return "priorConflict";
    evidence.unshift(...old.evidence);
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
    } else {
      job.invalid++;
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
export async function reviewBatch(job: Progress, ctx: Context) {
  if (job.provider !== ctx.provider) {
    job.paused = "provider_mismatch";
    return;
  }
  const scope = job.scopes.find((c) => c.done < c.total);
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
  const valid = () => matches() && JSON.stringify(batch(catalog, scope, job.after)) === digest;
  const snapshot = await ctx.read();
  if (
    !snapshot.enabled ||
    (snapshot.recoveryAfter !== undefined && snapshot.recoveryAfter !== job.after)
  ) {
    job.paused = "changed";
    return;
  }
  const response = page.turns.length
    ? await ctx.review(
        page.turns.map(({ id, request, reply, at }) => ({ id, request, reply, at })),
        active,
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
  const output = historyNotes.safeParse(response);
  if (!output.success) {
    job.paused = "invalid";
    return;
  }
  if (
    !(await applyBatchNotes(job, ctx, output.data.notes, page.turns, scope.agent, valid, snapshot))
  )
    return;
  if (!valid()) {
    job.paused = "changed";
    return;
  }
  if (page.turns.length && !output.data.notes.length) job.emptyBatches++;
  job.unverified = (job.unverified ?? 0) + page.unverified;
  job.excluded += page.done - page.turns.length;
  job.reviewed += page.turns.length;
  scope.done += page.done;
  scope.seq = page.seq;
}
