import { z } from "zod";
import { createHash } from "node:crypto";
import { cleanWorkText } from "./work-memory.js";
import { itemTokens, memoryExcerpt } from "./memory-budget.js";
import type { LocalMemoryCatalog } from "./local-memory-catalog.js";

export const reviewRef = z.object({
  agentId: z.string().max(200),
  messageId: z.string().max(200),
  at: z.number(),
  originalDigest: z.string().length(64),
});
type Ref = z.infer<typeof reviewRef>;
const category = z.enum(["decision", "correction", "preference", "open", "outcome"]);
const line = z.string().trim().min(8).max(200);
export const dailyOutput = z
  .object({
    notes: z
      .array(
        z
          .object({
            kind: category,
            text: line,
            sources: z.array(z.number().int().min(0).max(15)).min(1).max(2),
          })
          .strict(),
      )
      .max(4),
  })
  .strict();
export type DailyOutput = z.infer<typeof dailyOutput>;
const proof = reviewRef.extend({ digest: z.string().length(64) });
export const dailyState = z.object({
  since: z.number(),
  retryAfter: z.number().optional(),
  pending: z.array(reviewRef).max(16),
  days: z
    .array(
      z.object({
        at: z.number(),
        notes: z
          .array(
            z.object({
              kind: category,
              text: line,
              sources: z.array(proof).min(1).max(2),
            }),
          )
          .max(4),
      }),
    )
    .max(7),
});
type Daily = z.infer<typeof dailyState>;
export interface DailyTurn {
  id: number;
  request: string;
  reply?: string;
}
export type ReadTurns = (refs: Ref[]) => Array<{ ref: Ref; request: string; reply?: string }>;
export function readDailyTurns(catalog: LocalMemoryCatalog, refs: Ref[]) {
  const windows = new Map<string, ReturnType<LocalMemoryCatalog["workWindow"]>>();
  const admitted = catalog.admittedExcerpts(refs);
  return refs.flatMap((ref) => {
    const row = admitted.find((r) => r.agentId === ref.agentId && r.messageId === ref.messageId);
    const request = cleanWorkText(row?.text);
    if (!request) return [];
    let window = windows.get(ref.agentId);
    if (!window) {
      window = catalog.workWindow(ref.agentId);
      windows.set(ref.agentId, window);
    }
    const pair = window.find(
      (r) => r.kind === "user_message" && r.id === ref.messageId && r.text === row?.text,
    );
    const reply = cleanWorkText(pair?.reply());
    return [
      {
        ref,
        request: memoryExcerpt(request, 256),
        reply: reply ? memoryExcerpt(reply, 384) : undefined,
      },
    ];
  });
}
function digest(turn: { request: string; reply?: string }) {
  return createHash("sha256")
    .update(JSON.stringify([turn.request, turn.reply]))
    .digest("hex");
}
export function dailyOffer(d: Daily, read: ReadTurns) {
  let budget = 4096;
  const selected = [];
  for (const turn of read(d.pending).toReversed()) {
    const cost = itemTokens({ id: 15, request: turn.request, reply: turn.reply });
    if (cost > budget) break;
    budget -= cost;
    selected.push(turn);
  }
  const rows = selected.toReversed();
  const turns = rows.map(({ request, reply }, id) => ({ id, request, reply }));
  const proofs = rows.map((turn) => ({
    agentId: turn.ref.agentId,
    messageId: turn.ref.messageId,
    at: turn.ref.at,
    originalDigest: turn.ref.originalDigest,
    digest: digest(turn),
  }));
  return { turns, proofs };
}
export function dailyNotes(output: DailyOutput, proofs: z.infer<typeof proof>[]) {
  const parsed = dailyOutput.safeParse(output);
  if (!parsed.success) return;
  const notes = [];
  for (const { kind, text, sources } of parsed.data.notes) {
    const refs = sources.map((i) => proofs[i]!);
    if (
      refs.some((r) => !r) ||
      new Set(sources).size !== sources.length ||
      cleanWorkText(text) !== text
    )
      return;
    notes.push({ kind, text, sources: refs });
  }
  return notes;
}
// Only a model's interpretation. Never substitute it for independent owner evidence.
export function verifiedDays(d: Daily | undefined, read: ReadTurns | undefined) {
  if (!d || !read) return [];
  return d.days.flatMap((day) => {
    const sources = day.notes.flatMap((n) => n.sources);
    const live = new Map(read(sources).map((t) => [t.ref.originalDigest, digest(t)]));
    return day.notes.flatMap((n) =>
      n.sources.every((s) => live.get(s.originalDigest) === s.digest)
        ? [{ at: day.at, kind: n.kind, text: n.text, sources: n.sources }]
        : [],
    );
  });
}

import type { Hit } from "./linked-memory.js";

// Shared notes have no conversation ID and never qualify as owner statements.
export function reviewInputs(read: ReadTurns, hits: Hit[], since: number, at: number) {
  const shared = new Map<string, ReturnType<ReadTurns>[number]>();
  for (const hit of hits) {
    const time = Date.parse(hit.updatedAt),
      text = cleanWorkText(hit.text);
    if (!text || hit.aging || hit.key.startsWith("Topic · ") || !(time > since && time <= at))
      continue;
    const hash = createHash("sha256")
      .update(JSON.stringify([hit.lead, hit.key, hit.updatedAt, text]))
      .digest("hex");
    shared.set(hash, {
      ref: { agentId: "", messageId: hash, originalDigest: hash, at: time },
      request: "Shared memory (context only, not user feedback): " + memoryExcerpt(text, 256),
    });
  }
  const reader: ReadTurns = (refs) => {
    const direct = read(refs.filter((r) => r.agentId));
    return refs.flatMap((r) => {
      const row = r.agentId
        ? direct.find((t) => t.ref.originalDigest === r.originalDigest)
        : shared.get(r.originalDigest);
      return row ? [row] : [];
    });
  };
  return {
    reader,
    refs: [...shared.values()]
      .map((s) => s.ref)
      .sort((a, b) => a.at - b.at)
      .slice(-6),
  };
}
