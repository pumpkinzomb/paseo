import { decisionExcerpt, eligibleExcerpt, originalDigest } from "./memory-consolidation.js";
import { observeTopics, topicTerms, topicWindow } from "./memory-topics.js";
import { memoryConcept } from "./memory-recall.js";
import { z } from "zod";
import { createHash } from "node:crypto";
import type { Signal } from "./memory-synthesis.js";
import { containsCredential, credentialLabel, personalFact } from "./memory-facts.js";
import type { HistoryRow } from "./memory-insights.js";

const reference = z.object({ agentId: z.string(), messageId: z.string(), at: z.number() });
export const episodeSchema = reference.extend({
  originalDigest: z.string(),
  terms: z.array(z.string()).max(12),
});
export type Episode = z.infer<typeof episodeSchema>;
export const RECOVERY_VERSION = 3;
export const receiptSchema = reference.extend({
  originalDigest: z.string().regex(/^[0-9a-f]{64}$/),
});
export type Receipt = z.infer<typeof receiptSchema>;
export const recoverySchema = z.object({
  extractionVersion: z.number().optional(),
  topicRows: topicWindow.optional(),
  patterns: z
    .object({
      fingerprint: z.string(),
      pair: z.array(z.string()).max(2),
      used: z.array(z.string()).max(96),
    })
    .optional(),
  episodes: z.array(episodeSchema).max(256).optional(),
  unfinished: z.boolean().optional(),
  after: z.number(),
  examined: z.number(),
  eligible: z.number(),
  saved: z.number(),
  cursors: z.array(z.object({ agent: z.string(), epoch: z.string(), seq: z.number() })),
  groups: z
    .array(
      z.object({
        key: z.string(),
        variant: z.string(),
        conflict: z.boolean(),
        refs: z.array(reference).max(12),
      }),
    )
    .max(64),
});
export type Recovery = z.infer<typeof recoverySchema>;
export type Extract = (text: string) => (Pick<Signal, "text" | "variant"> & { key: string })[];
export function initialRecovery(after: number): Recovery {
  return {
    extractionVersion: RECOVERY_VERSION,
    after,
    examined: 0,
    eligible: 0,
    saved: 0,
    cursors: [],
    groups: [],
  };
}
function signals(text: string, extract: Extract) {
  if (
    !text ||
    text.length > 240 ||
    /[<>@\x60]|https?:|기억하지|저장하지|잊어|forget|do not (?:store|remember)|^\s*[/!]/iu.test(
      text,
    ) ||
    containsCredential(text) ||
    credentialLabel(text)
  )
    return [];
  const fact = personalFact(text);
  return fact ? [fact] : extract(text);
}
const digest = (value: string) => createHash("sha256").update(value).digest("hex");
export function collect(state: Recovery, row: HistoryRow, extract: Extract) {
  state.examined++;
  if (!row.id || !(row.at > state.after)) return;
  const episode = experience({ agentId: row.agent, messageId: row.id, at: row.at, text: row.text });
  if (episode) state.episodes = [...(state.episodes ?? []), episode].slice(-256);
  const items = signals(decisionExcerpt(row.text) ?? row.text, extract);
  if (!items.length) {
    const terms = topicTerms(row.text);
    if (terms.length) {
      const observed = observeTopics(state.topicRows ?? [], terms, row.text, {
        agentId: row.agent,
        messageId: row.id,
        at: row.at,
      });
      if (observed) state.topicRows = observed.rows;
    }
    return;
  }
  state.eligible++;
  for (const item of items) {
    let group = state.groups.find((g) => g.key === item.key);
    if (!group) {
      if (state.groups.length >= 64) continue;
      group = { key: item.key, variant: digest(item.variant), conflict: false, refs: [] };
      state.groups.push(group);
    }
    if (group.variant !== digest(item.variant)) group.conflict = true;
    if (group.refs.some((r) => r.agentId === row.agent && r.messageId === row.id)) continue;
    group.refs.push({ agentId: row.agent, messageId: row.id, at: row.at });
    group.refs = group.refs.slice(-12);
  }
}
export function verifiedSignals(
  group: Recovery["groups"][number],
  rows: Array<Recovery["groups"][number]["refs"][number] & { text: string }>,
  extract: Extract,
): Signal[] {
  return rows
    .flatMap(({ text, ...ref }) =>
      signals(decisionExcerpt(text) ?? text, extract)
        .filter((s) => s.key === group.key && digest(s.variant) === group.variant)
        .map((s) => Object.assign({}, ref, s)),
    )
    .sort((a, b) => a.at - b.at);
}

// Index pointers only. Require a decision or causal signal and two separate
// topical matches at retrieval. No past request is a standing instruction.
function anchors(text: string) {
  const terms = new Set<string>();
  for (const word of text
    .normalize("NFKC")
    .toLowerCase()
    .match(/[가-힣a-z]{2,}/gu) ?? []) {
    const stem = word.replace(
      /^(.{2,}?)(?:에서는|에서|으로|이|가|은|는|을|를|에|와|과|도|로|만|부터|까지)$/u,
      "$1",
    );
    if (
      /^(?:이거|저거|그거|우리|내가|이게|그게|하고|하는|그러면|다시|지금|일단|작업|있어|해야|확인|다음|이렇게|그렇게|하는게|좋겠어|때문|이전|계속|이런|please|this|that|should|want|when|need|with|from|have|because|will|then)$/u.test(
        stem,
      )
    )
      continue;
    terms.add(digest(memoryConcept(stem) ?? stem));
  }
  return [...terms].slice(0, 12);
}
export function experience(item: { text: string; agentId: string; messageId: string; at: number }) {
  const { agentId, messageId, at } = item;
  const text =
    eligibleExcerpt(item.text) && !/[?？]/u.test(item.text)
      ? item.text
      : decisionExcerpt(item.text);
  if (!text) return;
  if (
    !eligibleExcerpt(text) ||
    text.length < 16 ||
    /[?？]|비번|연락처|주소|주민|카드|저장하지|개인정보|전화번호|이번만|오늘만|don't remember|private|secret/iu.test(
      text,
    ) ||
    !/(?:때문|그래서|으니까|니까|하기로|결정|의도|기본적|평소|항상|더\s*좋아|편해|스타일|좋을\s*(?:것|거)?\s*같아|좋겠|좋겟|좋을듯|낫겠|선호|중요|실패|문제였|앞으로|방식으로|하자[.! ]*$|because|decided|instead|prefer|failed|so that)/iu.test(
      text,
    )
  )
    return;
  const terms = anchors(text);
  if (terms.length < 2) return;
  return { agentId, messageId, at, terms, originalDigest: originalDigest({ ...item, text }) };
}
export function relatedEpisodes(query: string, episodes: Episode[]) {
  const keys = new Set(anchors(query));
  // Keep an independent recency candidate. A corrective follow-up can be
  // shorter than the original decision, even when both match the subject.
  const candidates = episodes
    .map((item) => ({ item, score: item.terms.filter((t) => keys.has(t)).length }))
    .filter((x) => x.score >= 2);
  const latest = candidates.toSorted((a, b) => b.item.at - a.item.at)[0];
  if (!latest) return [];
  const ranked = candidates.sort((a, b) => b.score - a.score || b.item.at - a.item.at);
  const unique = new Map<string, Episode>();
  for (const { item } of [latest, ...ranked]) {
    const key = JSON.stringify([item.agentId, item.messageId]);
    if (!unique.has(key)) unique.set(key, item);
    if (unique.size === 6) break;
  }
  return [...unique.values()];
}
