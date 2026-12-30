import type { OwnerMemorySnapshot } from "@getpaseo/protocol/messages";
import type { Inference } from "./memory-synthesis.js";
import { credentialLabel, containsCredential, personalFact } from "./memory-facts.js";
import { topicTerms, topicKey } from "./memory-topics.js";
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
export function notebookInsights(
  entries: Note[],
  evidence: (note: Note) => Inference | undefined,
  now: number,
): NonNullable<Context["insights"]> {
  const data = entries.map((note) => {
    const sources = note.source.kind === "conversation" ? (evidence(note)?.evidence ?? []) : [];
    const refs = new Set(sources.map((e) => JSON.stringify([e.agentId, e.messageId])));
    const last = sources.length
      ? Math.max(...sources.map((e) => e.at))
      : Date.parse(note.updatedAt);
    const independent =
      new Set(sources.map((s) => s.agentId)).size > 1 ||
      last - Math.min(...sources.map((e) => e.at)) >= day;
    const heading = terms(note.key);
    const anchors = new Set([...heading, ...terms(note.text)]);
    // Resolve wiki links against this notebook only. Never follow paths or create notes.
    const links = new Set(
      Array.from(
        note.text.matchAll(/\[\[([^[\]#|\n]+)(?:#[^[\]|\n]*)?(?:\|[^[\]\n]*)?\]\]/gu),
        (m) => m[1]!.trim().normalize("NFKC").toLowerCase(),
      ),
    );
    return { note, refs, last, independent, heading, anchors, links };
  });
  return data.map(({ note, refs, last, independent, anchors, heading, links }) => {
    const related = data
      .filter((other) => other.note !== note)
      .map((other) => {
        const shared = [...anchors].filter((term) => other.anchors.has(term));
        const linked = shared.some((term) => heading.has(term) || other.heading.has(term));
        const sameSource = [...refs].some((id) => other.refs.has(id));
        return {
          key: other.note.key,
          weight:
            (links.has(other.note.key.normalize("NFKC").toLowerCase()) ||
            other.links.has(note.key.normalize("NFKC").toLowerCase())
              ? 10000
              : 0) +
            (sameSource ? 5 : 0) +
            (linked ? 2 : 0) +
            shared.length,
        };
      })
      .filter((x) => x.weight >= 2)
      .sort((a, b) => b.weight - a.weight)
      .slice(0, 4)
      .map((x) => x.key);
    let strength: NonNullable<Context["insights"]>[number]["strength"] = "direct";
    if (refs.size) {
      strength = refs.size >= 3 && independent ? "strong" : "supported";
      if (now - last > 90 * day) strength = "aging";
    }
    return { key: note.key, related, lastConfirmed: last, evidence: refs.size, strength };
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
    if (!facts.length)
      for (const term of topicTerms(row.text))
        facts.push({ key: topicKey(term), variant: term, text: term });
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
    let text = last.text;
    if (key.startsWith("Topic · ")) {
      if (last.row.at - facts[0].row.at < 1200000 || new Set(facts.map((x) => x.row.text)).size < 3)
        continue;
      text = /[가-힣]/u.test(last.row.text)
        ? "여러 차례 대화한 주제 · " + text
        : "Recurring subject · " + text;
    }
    if (notes.some((n) => n.text === text)) continue;
    candidates.push({ key, text, count: group.size, examples: [facts[0].row.text, last.row.text] });
  }
  candidates.sort(
    (a, b) =>
      Number(a.key.startsWith("Topic · ")) - Number(b.key.startsWith("Topic · ")) ||
      b.count - a.count,
  );
  return candidates.slice(0, 12);
}
