import { traceLinks } from "./memory-graph.js";
import type { OwnerMemorySnapshot } from "@getpaseo/protocol/messages";
import type { Inference } from "./memory-synthesis.js";
import { credentialLabel, containsCredential, personalFact } from "./memory-facts.js";
import { isLegacyMemoryTopic, memoryLinkResolver } from "@getpaseo/protocol/memory-quality";
import { memoryConcept } from "./memory-recall.js";

type Context = NonNullable<OwnerMemorySnapshot["context"]>;
type Review = NonNullable<Context["review"]>;
type Note = OwnerMemorySnapshot["entries"][number];
export interface HistoryRow {
  turnId?: string | null;
  kind: string;
  at: number;
  text: string;
  id: string;
  agent: string;
}
const day = 86400000;
function terms(text: string) {
  const words = (
    text
      .normalize("NFKC")
      .toLowerCase()
      .match(/[a-z]{3,}|[가-힣]{2,}/gu) ?? []
  ).map((w) =>
    w.replace(/^(.{2,}?)(?:에서는|에서|에게|으로|이|가|은|는|을|를|에|도|과|와)$/u, "$1"),
  );
  return new Set(
    words
      .filter(
        (x) =>
          !/^(?:the|and|for|from|with|topic|current|prefer|default|reply|remember|기억|사용자|사용|요청|확인|선호해요|대화|주제|여러|차례|프로젝트|에서|기본|방식|설정|저장|유지|합니다|주세요|관련|위해|대한|어떤|하는|해야|있어|하고|먼저|진행|작업|답변|기준|결정|정보)$/u.test(
            x,
          ),
      )
      .map((x) => memoryConcept(x) ?? x),
  );
}
export function linkNames(text: string) {
  return new Set(
    Array.from(text.matchAll(/\[\[([^[\]#|\n]+)(?:#[^[\]|\n]*)?(?:\|[^[\]\n]*)?\]\]/gu), (m) =>
      m[1]!.trim(),
    ),
  );
}

export function explicitTargets(text: string, resolve: ReturnType<typeof memoryLinkResolver>) {
  return new Set([...linkNames(text)].map((name) => resolve(name)));
}
export function notebookInsights(
  entries: Note[],
  evidence: (note: Note) => Inference | undefined,
  now: number,
  semantic?: import("./memory-network.js").Neighbors,
): NonNullable<Context["insights"]> {
  const resolve = memoryLinkResolver(entries.map((entry) => entry.key));
  const data = entries.map((note) => {
    const sources = note.source.kind === "conversation" ? (evidence(note)?.evidence ?? []) : [];
    const refs = new Set(sources.map((e) => JSON.stringify([e.agentId, e.messageId])));
    const last = sources.length
      ? Math.max(...sources.map((e) => e.at))
      : Date.parse(note.updatedAt);
    const independent =
      new Set(sources.map((s) => s.agentId)).size > 1 ||
      last - Math.min(...sources.map((e) => e.at)) >= day;
    const legacy = isLegacyMemoryTopic(note);
    const heading = terms(note.key);
    const anchors = new Set([...heading, ...terms(note.text)]);
    // Resolve wiki links against this notebook only. Never follow paths or create notes.
    const links = explicitTargets(note.text, resolve);
    return { note, refs, last, independent, heading, anchors, links, legacy };
  });
  // Index each signal once. Avoid scanning every pair of note bodies on every turn.
  const headings = new Map(data.map((item, i) => [item.note.key, i]));
  const termsIndex = new Map<string, number[]>();
  const sourcesIndex = new Map<string, number[]>();
  const direct = data.map(() => new Set<number>());
  function append(index: Map<string, number[]>, key: string, i: number) {
    const list = index.get(key);
    if (list) list.push(i);
    else index.set(key, [i]);
  }
  for (const [i, item] of data.entries()) {
    for (const key of item.links) {
      const other = key ? headings.get(key) : undefined;
      if (other === undefined || other === i) continue;
      direct[i].add(other);
      direct[other].add(i);
    }
    if (item.legacy) continue;
    for (const term of item.anchors) append(termsIndex, term, i);
    for (const ref of item.refs) append(sourcesIndex, ref, i);
  }
  function addSemantic(weights: Map<number, number>, title: string) {
    for (const key of semantic?.get(title) ?? []) {
      const j = headings.get(key);
      if (j !== undefined && !data[j].legacy) weights.set(j, 4);
    }
  }
  return data.map(({ note, refs, last, independent, anchors, heading, legacy }, i) => {
    const weights = new Map<number, number>();
    const titles = new Set<number>();
    if (!legacy) {
      addSemantic(weights, note.key);
      for (const id of refs) for (const j of sourcesIndex.get(id) ?? []) weights.set(j, 5);
      for (const term of anchors) {
        const neighbors = termsIndex.get(term) ?? [];
        if (neighbors.length > Math.max(16, data.length / 3)) continue;
        for (const j of neighbors) {
          if (heading.has(term) || data[j].heading.has(term)) titles.add(j);
          weights.set(j, (weights.get(j) ?? 0) + 1);
        }
      }
    }
    for (const j of titles) weights.set(j, weights.get(j)! + 2);
    for (const j of direct[i]) weights.set(j, (weights.get(j) ?? 0) + 10000);
    weights.delete(i);
    const related = [...weights]
      .filter(([, weight]) => weight >= 2)
      .sort(([a, x], [b, y]) => y - x || a - b)
      .slice(0, 4)
      .map(([j]) => data[j].note.key);
    let strength: NonNullable<Context["insights"]>[number]["strength"] = "direct";
    if (refs.size) {
      strength = refs.size >= 3 && independent ? "strong" : "supported";
      if (now - last > 90 * day) strength = "aging";
    }
    return traceLinks(
      { key: note.key, related, lastConfirmed: last, evidence: refs.size, strength },
      (key) => {
        const j = headings.get(key)!;
        if (direct[i].has(j)) return "reference";
        for (const ref of refs) if (data[j].refs.has(ref)) return "sharedSource";
        return semantic?.get(note.key)?.includes(key) ? "semantic" : "lexical";
      },
    );
  });
}
function clean(text: string) {
  return (
    !containsCredential(text) &&
    !credentialLabel(text) &&
    !/(?:@|https?:|계좌|주민|카드번호|비밀|잊어|기억하지|저장하지|forget|[<>\x60]|(?:\d[- ]*){6}|[a-zA-Z0-9_-]{24}|^\s*\/)/iu.test(
      text,
    )
  );
}
// Diagnostics require a question about a specific known attribute. This is
// observable agreement only, never proof that the model used the notebook.
function scoreAnswer(
  question: HistoryRow,
  reply: string,
  notes: Note[],
  quality: Review["quality"],
) {
  if (!/[?？]|기억나|뭐였|뭐지|알려줘|remember/iu.test(question.text)) return;
  const asked = terms(question.text);
  const matching = notes.filter(
    (n) =>
      Date.parse(n.updatedAt) <= question.at &&
      !n.key.startsWith("Topic · ") &&
      clean(n.text) &&
      [...terms(n.key + " " + (n.text.includes(" · ") ? n.text.split(" · ")[0] : ""))].some((w) =>
        asked.has(w),
      ),
  );
  if (matching.length !== 1) return;
  const value = matching[0].text.split(" · ").at(-1)!;
  const quantities = value.match(/\d+(?:\.\d+)?/gu) ?? [];
  const result: string[] = reply.match(/\d+(?:\.\d+)?/gu) ?? [];
  if (quantities.length === 1 && result.length === 1 && quantities[0] !== result[0]) {
    quality.conflict++;
    return;
  }
  const answer = terms(reply);
  const expected = [...terms(value)].filter((w) => !asked.has(w));
  const covered =
    expected.length > 0 &&
    expected.filter((w) => answer.has(w)).length >= Math.ceil(expected.length * 0.6);
  if (
    (covered || quantities.length > 0) &&
    quantities.every((n) => result.includes(n)) &&
    !/아니|않|모르|없어|\bnot\b|don't/iu.test(reply)
  )
    quality.matched++;
  else quality.unclear++;
}
export function historyReview(
  rows: HistoryRow[],
  notes: Note[],
  after: number,
  preferences: (message: string) => Array<{ key: string; text: string; variant: string }>,
): Review {
  const groups = new Map<string, Map<string, { row: HistoryRow; variant: string; text: string }>>();
  const quality = { matched: 0, unclear: 0, conflict: 0 };
  let examined = 0;
  const questions = new Map<string, HistoryRow>();
  const replies = new Map<string, string>();
  function finish(agent: string) {
    const q = questions.get(agent),
      reply = replies.get(agent);
    if (q && reply) scoreAnswer(q, reply, notes, quality);
    questions.delete(agent);
    replies.delete(agent);
  }
  for (const row of rows) {
    if (row.at <= after) continue;
    if (row.kind === "assistant_message") {
      const q = questions.get(row.agent);
      if (q && row.turnId !== null && q.turnId === row.turnId) replies.set(row.agent, row.text);
      continue;
    }
    finish(row.agent);
    if (!row.text || !clean(row.text)) continue;
    questions.set(row.agent, row);
    examined++;
    const value = personalFact(row.text);
    const facts = value ? [value] : preferences(row.text);
    for (const fact of facts) {
      const group = groups.get(fact.key) ?? new Map();
      group.set(row.id, { row, variant: fact.variant, text: fact.text });
      groups.set(fact.key, group);
    }
  }
  for (const id of questions.keys()) finish(id);
  return { examined, after, quality, candidates: reviewCandidates(groups, notes) };
}
function reviewCandidates(
  groups: Map<string, Map<string, { row: HistoryRow; variant: string; text: string }>>,
  notes: Note[],
) {
  const candidates: Review["candidates"] = [];
  for (const [key, group] of groups) {
    if (group.size < 2 || notes.some((x) => x.key.toLowerCase() === key.toLowerCase())) continue;
    const facts = [...group.values()];
    if (new Set(facts.map((x) => x.variant)).size > 1) continue;
    const last = facts.at(-1)!;
    const text = last.text;
    if (notes.some((n) => n.text === text)) continue;
    candidates.push({ key, text, count: group.size, examples: [facts[0].row.text, last.row.text] });
  }
  candidates.sort((a, b) => b.count - a.count);
  return candidates.slice(0, 12);
}
