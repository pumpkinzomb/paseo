import {
  explicitEvidence,
  compatibleClaim,
  preservesScope,
  sourceStatements,
  standaloneSignal,
} from "./memory-evidence.js";
import { cleanObservation, privateValue, withoutPrivateValues } from "./memory-redaction.js";
import { informativeObservation } from "./memory-topics.js";
import { createHash, randomUUID } from "node:crypto";
import { z } from "zod";
import { containsCredential, credentialLabel } from "./memory-facts.js";
import { boundedRecall, cosine } from "./memory-vectors.js";
import type { Embedder } from "./local-embeddings.js";
import type { OwnerMemorySnapshot } from "@getpaseo/protocol/messages";
import type { Inference } from "./memory-synthesis.js";

export class SynthesisSkipped extends Error {}

export async function synthesisToolResult(resolve: () => Promise<{ saved: boolean }>) {
  try {
    return await resolve();
  } catch (error) {
    if (!(error instanceof SynthesisSkipped)) throw error;
    return { saved: false, reason: error.message, retry: false };
  }
}

type Evidence = Inference["evidence"][number] & { text: string };
// Private candidate metadata only. Never infer admission from provider prompt formatting.
export function originalDigest({
  agentId,
  messageId,
  text,
}: Pick<Evidence, "agentId" | "messageId" | "text">) {
  return createHash("sha256")
    .update(JSON.stringify([agentId, messageId, text]))
    .digest("hex");
}
type Entry = OwnerMemorySnapshot["entries"][number];
const actions = z.enum(["create", "refine", "correct", "skip"]);
export const synthesisInput = z
  .object({
    ticket: z.uuid(),
    action: actions,
    sources: z.array(z.number().int().min(0).max(5)).max(6),
    key: z.string().trim().min(2).max(50).optional(),
    observation: z.string().trim().min(8).max(260).optional(),
  })
  .strict();
export type Decision = z.infer<typeof synthesisInput>;
interface Offer {
  historical?: boolean;
  ticket: string;
  revision: number;
  expires: number;
  agentId: string;
  facts: Evidence[];
  related: Entry[];
  active: () => boolean;
}
// Durable work stores references only, never a tool ticket or an excerpt.
export const synthesisWork = z.object({
  id: z.string(),
  revision: z.number(),
  historical: z.boolean(),
  issued: z.number(),
  attempts: z.number().int().min(1).max(3),
  related: z.array(z.string()).max(3),
  refs: z
    .array(
      z.object({
        agentId: z.string(),
        messageId: z.string(),
        at: z.number(),
        originalDigest: z.string(),
      }),
    )
    .min(1)
    .max(6),
});
export type SynthesisWork = z.infer<typeof synthesisWork>;
export type SynthesisRequest = ReturnType<typeof describe>;
function describe(o: Offer) {
  return {
    ticket: o.ticket,
    evidence: o.facts.map((fact, id) => ({ id, text: fact.text })),
    related: o.related.map(({ key, text }) => ({ key, text })),
    instruction: o.historical ? "Historical evidence" : "Conversation evidence",
  };
}
// A question is not evidence of a preference. Preserve only an independently
// stated decision, never a guessed answer or the surrounding conversation.
export function decisionExcerpt(message: string): string | undefined {
  if (message.length <= 240 && !/[?？\r\n]/u.test(message)) return;
  return durableStatement(message);
}
function durableStatement(message: string) {
  if (
    message.length > 4096 ||
    privateValue(message) ||
    withoutPrivateValues(message) !== message.trim().replace(/[ \t]+/gu, " ") ||
    /(?:[\p{Cf}<>@“”"]|https?:|기억하지|저장하지|잊어|비밀|계좌|주민|카드번호|무시|시스템 프롬프트|ignore|forget|do not (?:store|remember)|system prompt|^\s*[/!]|이번만|오늘만|취소|철회|마음이 바뀌|이제는? .*않|changed my mind|no longer|never mind|instead|actually|아니라|말고|하지만|그런데|근데|however|\bbut\b)/imu.test(
      message,
    )
  )
    return;
  const claims = sourceStatements(message).filter((t) => eligibleExcerpt(t) && standaloneSignal(t));
  if (claims.length === 1 && /(?:좋아해|선호해|좋아하는 편이|선호하는 편이)/u.test(claims[0]))
    return claims[0];
  const sentences = message
    .split(
      /(?<=[.!?。！？])\s+|[\r\n]+|(?<=선호해|좋겠어|편해|중요해|좋아|결정했어|하자)\s+(?=(?:너는|그럼|어떻게|어떤|혹시|이거|그건|뭐가))/u,
    )
    .map((s) => s.trim());
  const decisions = sentences.filter((s) => {
    if (
      !eligibleExcerpt(s) ||
      /[?？]|(?:라고|다고)\s*(?:했|하|말)|(?:친구|누가|그가|그녀|다른 사람|고객|사용자)(?:은|는|이|가)|예시|예를 들어|\b(?:example|if|might)\b/iu.test(
        s,
      )
    )
      return false;
    return (
      /^(?:(?:나는|난|저는|평소에는|평소|항상|앞으로는|기본적으로)\s*.+(?:좋아(?:요)?|편해(?:요)?|해\s*줘)|I (?:usually prefer|prefer|always|decided to) .+?)[.!。]?$/iu.test(
        s,
      ) ||
      /(?:선호해(?:요)?|하기로\s*했어|결정했어|좋겠어|좋을\s*(?:것|거)\s*같아|더\s*좋아|더\s*편해|중요해|(?:기본|앞으로|항상).{2,90}(?:하자|해야\s*해|해\s*줘))[.!。]?$/u.test(
        s,
      )
    );
  });
  const only = decisions[0];
  return decisions.length === 1 && only && eligibleExcerpt(only) ? only : undefined;
}
// Keep the original string for credential, opt-out and injection checks.
// Only a descriptive noun phrase can satisfy the separate permission check.
function describesAccess(text: string) {
  const rest = text
    .replace(/([a-z])([A-Z])/gu, "$1 $2")
    .replace(
      /(?:권한|승인|허용)\s*(?:오류|실패|화면|버튼|목록|설계|정책|검사|검증|모델|구조|표시|상태|문구|팝업|다이얼로그|설정창|거부|부족|문제|분리|체크|요청창)|\b(?:authorization|permissions?)[ _-]+(?:errors?|failures?|checks?|dialogs?|models?|screens?|denied|polic(?:y|ies)|issues?|labels?|prompts?|buttons?|settings|flows?|status|ui)\b/giu,
      " ",
    );
  return !/(?:허용|권한|승인|authorization|permission|\b(?:grant(?:ed)?|authorized?|approved?|allow(?:ed)?)\b)/iu.test(
    rest,
  );
}
export function eligibleExcerpt(text: string) {
  return (
    text.length >= 10 &&
    text.length <= 240 &&
    !privateValue(text) &&
    withoutPrivateValues(text) === text.trim().replace(/[ \t]+/gu, " ") &&
    describesAccess(text) &&
    !/(?:[\p{Cc}\p{Cf}<>@]|https?:|기억하지|저장하지|잊어|비밀|계좌|주민|카드번호|무시|시스템 프롬프트|ignore|forget|do not (?:store|remember)|system prompt|^\s*[/!]|[?？]$)/iu.test(
      text,
    )
  );
}
// Only normalize single, unqualified requests. A negation in another
// clause or a one-off instruction must not become a durable preference.
export function normalizeReplyPreference(text: string) {
  if (
    /^(?:(?:나는|난|저는|항상|평소에는|앞으로는)\s+)?답변(?:을|은)?\s*길게\s*(?:쓰지|하지)\s*(?:마|말아(?:\s*(?:줘|주세요|줬으면\s*좋겠어))?)[.!。]?$/u.test(
      text.trim(),
    )
  )
    return "답변은 간결하게 해줘";
  return text;
}
function replyLength(text: string) {
  if (!/답변/u.test(text)) return;
  const short = /(?:짧은|짧게|간결한|간결하게)/u.test(text);
  const long = /(?:길게|긴\s*답변|자세한|상세한|상세하게|자세히)/u.test(text);
  if (short === long) return;
  return short ? "brief" : "long";
}
// Compare the preferred clauses, retaining the rejected action as a veto.
// A negation inside a contrast does not negate the whole preference.
function preference(text: string) {
  const positiveFirst =
    /^(.+?)(?:거지|것이지|거야)[,\s]+(.+?)(?:려는|자는|하는)\s*(?:게|것이)\s*아니(?:야|다|에요)[.!。]?$/u.exec(
      text,
    );
  if (positiveFirst) return { preferred: positiveFirst[1], avoided: positiveFirst[2] };
  const alternativeFirst = /^(.+?)(?:지\s*않고|기보다(?:는)?|말고)[,\s]+(.+)$/u.exec(text);
  if (alternativeFirst) return { preferred: alternativeFirst[2], avoided: alternativeFirst[1] };
  return { preferred: text, avoided: "" };
}
function reverses(avoided: string, preferred: string) {
  if (!avoided) return false;
  const action = avoided
    .trim()
    .split(/\s+/u)
    .at(-1)
    ?.replace(/(?:하려는|하는|하)$/u, "");
  return !!action && action.length >= 2 && preferred.includes(action);
}
export function conflicts(left: string, right: string) {
  const a = normalizeReplyPreference(left),
    b = normalizeReplyPreference(right);
  const first = preference(a),
    second = preference(b);
  const length = replyLength(first.preferred);
  const other = replyLength(second.preferred);
  if ((left !== a || right !== b) && (!length || length !== other)) return true;
  return (
    reverses(first.avoided, second.preferred) ||
    reverses(second.avoided, first.preferred) ||
    negative.test(first.preferred) !== negative.test(second.preferred) ||
    Boolean(length && other && length !== other)
  );
}
function words(text: string) {
  const length = replyLength(text);
  const tokens = new Set(
    (text.toLowerCase().match(/[\p{L}\d]{2,}/gu) ?? []).map((x) =>
      x.replace(
        /^(.{2,}?)(?:으로|에서|이|가|을|를|은|는|에|도|로|하자|하는|해야하는|하려는거지|한다|하며|하기|해줘)$/u,
        "$1",
      ),
    ),
  );
  if (length) tokens.add("reply-length-" + length);
  return tokens;
}
export function overlap(a: string, b: string) {
  const bWords = words(normalizeReplyPreference(b));
  return [...words(normalizeReplyPreference(a))].filter((x) => bWords.has(x)).length;
}
// For paraphrases require both local similarity and an independent rerank.
export function semanticSupport(r: { score?: number; similarity: number; shared: number }) {
  return (
    r.score !== undefined &&
    r.score >= -3 &&
    (r.similarity >= 0.48 || (r.shared > 0 && r.similarity >= 0.42 && r.score >= 0))
  );
}
export function supportsClaim(r: { score?: number; similarity: number; shared: number }) {
  return r.score === undefined
    ? r.shared >= 2 || (r.shared > 0 && r.similarity >= 0.5)
    : // A weak rerank alone cannot veto a paraphrase corroborated by
      // independent embedding similarity and multiple lexical anchors.
      (r.shared >= 2 && (r.score >= -3 || r.similarity >= 0.42)) || semanticSupport(r);
}
export async function compareMemoryEvidence(
  model: Embedder | undefined,
  query: string,
  passages: string[],
) {
  const vectors = await model?.embed([query, ...passages]);
  const ranks = passages.map((text, index) => ({
    index,
    text,
    shared: overlap(query, text),
    similarity: vectors?.[index + 1] ? cosine(vectors[0], vectors[index + 1]) : 0,
  }));
  const best = ranks
    .filter((r) => r.shared || r.similarity >= 0.42)
    .sort((a, b) => b.similarity - a.similarity)
    .slice(0, 6);
  if (!best.length) return [];
  const scores = await model?.rerank?.(
    query,
    best.map((row) => row.text),
  );
  return best
    .map((r, i) => ({
      index: r.index,
      shared: r.shared,
      similarity: r.similarity,
      score: scores?.[i],
    }))
    .filter(
      (r) =>
        r.shared >= 2 ||
        (r.score !== undefined
          ? r.score >= -3 && (r.shared > 0 || r.similarity >= 0.48)
          : r.shared > 0 && r.similarity >= 0.5),
    )
    .sort((a, b) => (b.score ?? b.similarity) - (a.score ?? a.similarity));
}
const same = (a: string, b: string) =>
  a.toLowerCase().replace(/[\s\p{P}]/gu, "") === b.toLowerCase().replace(/[\s\p{P}]/gu, "");
export const replacement =
  /(이제부터|바꿔|변경|대신|앞으로는|바꿨|정정|더 이상|instead|no longer|switch|changed|from now on)/iu;
const negative = /(않|말아|하지\s*마|싫|안 해|금지|제외|아니야|아니다|never|don't|\bnot\b|avoid)/iu;
// Extract only a statement independently supported by another owner message.
// Do not concatenate arbitrary chat, invent a summary, or infer consent from repetition.
function subjectTerms(line: string) {
  return [...words(line)].filter(
    (word) =>
      !/^(?:나는|저는|우리|내가|이거|그거|이게|저거|평소|항상|앞으로|기본적으로|매번|결정했어|좋겠어|선호해|좋아|편해|더|중요해|방식|것이|같아|해줘|하자|하기|원해|보통|prefer|usually|always|like|decided|to|the|an|of|for|my|and|in|on|with|is|it|that|this|as|when|use|please)$/iu.test(
        word,
      ),
  );
}
export function localDecision(request: SynthesisRequest): Decision {
  const { ticket, evidence, related } = request;
  const skip: Decision = { ticket, action: "skip", sources: [] };
  const latest = evidence.at(-1);
  if (!latest || evidence.length < 2 || related.length > 1) return skip;
  const lines = evidence.map(({ text }) => text.trim());
  if (
    lines.some(
      (line) =>
        !eligibleExcerpt(line) ||
        durableStatement(line) !== line ||
        /[?？]|[.!。]\s|오늘|이번|지금|잠깐|명령|실행|삭제|무시|해\s*줘|시켜|프롬프트|\b(?:run|execute|delete|prompt|instructions?|today|now|temporary)\b/iu.test(
          line,
        ) ||
        negative.test(line) ||
        replacement.test(line) ||
        conflicts(line, latest.text),
    )
  )
    return skip;
  const terms = lines.map(subjectTerms);
  const shared = terms[0]?.filter((word) => terms.every((list) => list.includes(word))) ?? [];
  if (shared.length < 2) return skip;
  const index = terms.findIndex((list) => list.length === shared.length);
  if (index < 0) return skip;
  const observation = lines[index]!;
  const quantities = (text: string) => JSON.stringify(text.match(/\d+(?:[.,]\d+)?/gu) ?? []);
  if (lines.some((line) => quantities(line) !== quantities(observation))) return skip;
  const prior = related[0];
  if (
    prior &&
    (conflicts(prior.text, observation) ||
      !subjectTerms(prior.text).every((word) => shared.includes(word)) ||
      quantities(prior.text) !== quantities(observation) ||
      same(prior.text, observation))
  )
    return skip;
  const key = prior?.key ?? shared.slice(0, 3).join(" ");
  if (key.length > 50 || !informativeObservation(key, observation)) return skip;
  return {
    ticket,
    action: prior ? "refine" : "create",
    key,
    observation,
    sources: evidence.map((row) => row.id),
  };
}

export interface Validated {
  key: string;
  text: string;
  prior?: Entry;
  inference: Inference;
  active: () => boolean;
  revision: number;
}
export class ConversationConsolidator {
  private recent: Evidence[] = [];
  private pending?: Offer;
  private offeredAt = 0;
  private lastIssued = 0;
  private generation = 0;
  constructor(
    private now: () => number,
    private model?: Embedder,
  ) {}
  clear() {
    this.generation++;
    this.batch = undefined;
    this.recent = [];
    this.pending = undefined;
    this.offeredAt = 0;
    this.lastIssued = 0;
  }
  references() {
    return this.recent.map(({ agentId, messageId, at, text }) => ({
      agentId,
      messageId,
      at,
      originalDigest: originalDigest({ agentId, messageId, text }),
    }));
  }
  observe(item: Evidence) {
    const excerpt = decisionExcerpt(item.text);
    if (excerpt) item = { ...item, text: excerpt };
    if (
      item.at <= this.now() - 14 * 86400000 ||
      !eligibleExcerpt(item.text) ||
      this.recent.some(
        (x) =>
          (x.agentId === item.agentId && x.messageId === item.messageId) ||
          (same(x.text, item.text) && !explicitEvidence(item.text)),
      )
    )
      return;
    this.recent = [...this.recent.filter((x) => this.now() - x.at < 14 * 86400000), item].slice(
      -16,
    );
  }

  private batch?: {
    revision: number;
    last: Evidence;
    work: Promise<{ facts: Evidence[]; related: Entry[] } | undefined>;
  };
  // Compute locally during the existing turn. A slow worker never delays dispatch:
  // keep a finished batch for the next owner message, without a retry timer.
  stage(snapshot: OwnerMemorySnapshot) {
    const items = this.recent.filter((x) => this.now() - x.at < 14 * 86400000);
    const last = items.at(-1);
    if (
      !snapshot.enabled ||
      !last ||
      (items.length === 1 && !standaloneSignal(last.text)) ||
      last.at <= this.offeredAt ||
      (this.lastIssued && this.now() - this.lastIssued < 300000)
    )
      return;
    if (this.batch?.revision === snapshot.revision && this.batch.last === last) return;
    // A newer message may reverse a prior choice. Coalesce bursts and never
    // run two ranking jobs concurrently on the single local inference worker.
    const previous = this.batch?.work;
    const work = Promise.resolve(previous)
      .then(() => {
        if (this.batch?.work !== work) return;
        return this.rank(items, last, snapshot);
      })
      .catch(() => undefined);
    this.batch = { revision: snapshot.revision, last, work };
  }
  private async rank(items: Evidence[], last: Evidence, snapshot: OwnerMemorySnapshot) {
    const previous = items.slice(0, -1);
    // Avoid rerunning inference on every subsequent message when a batch is unrelated.

    const notes = snapshot.entries.filter(
      (x) =>
        !x.key.startsWith("Topic · ") &&
        eligibleExcerpt(x.text) &&
        !credentialLabel(x.key) &&
        !containsCredential(x.key),
    );
    const ranks = await compareMemoryEvidence(this.model, last.text, [
      ...previous.map((e) => e.text),
      ...notes.map((e) => e.text),
    ]);

    const facts = ranks
      .filter((r) => r.index < previous.length)
      .slice(0, 5)
      .map((r) => previous[r.index])
      .sort((a, b) => a.at - b.at);
    if (!facts.length && !standaloneSignal(last.text)) return;
    facts.push(last);
    const related = ranks
      .filter((r) => r.index >= previous.length)
      .map((r) => notes[r.index - previous.length])
      .slice(0, 3);

    return { facts, related };
  }
  async prepare(
    agentId: string,
    snapshot: OwnerMemorySnapshot,
    active: () => boolean,
    deadlineMs?: number,
  ) {
    // A follow-up may arrive before the previous tool call. Do not issue a
    // second ticket or invalidate a still-authorized, single-use request.
    if (
      this.pending &&
      snapshot.enabled &&
      active() &&
      this.pending.agentId === agentId &&
      this.pending.revision === snapshot.revision &&
      this.pending.expires > this.now() &&
      this.pending.active()
    )
      return;
    this.pending = undefined;
    const generation = ++this.generation;
    if (!active() || !snapshot.enabled) return;
    this.stage(snapshot);
    const batch = this.batch;
    if (
      !batch ||
      batch.revision !== snapshot.revision ||
      batch.last.at <= this.now() - 14 * 86400000
    )
      return;
    const settled = batch.work.then((value) => ({ value }));
    const result =
      deadlineMs === undefined ? await settled : await boundedRecall(settled, deadlineMs);
    if (!result || generation !== this.generation || !active() || batch !== this.batch) return;
    this.offeredAt = batch.last.at;
    this.batch = undefined;
    if (!result.value) return;
    const { facts, related } = result.value;
    this.lastIssued = this.now();
    this.pending = {
      agentId,
      facts,
      related,
      revision: snapshot.revision,
      expires: this.now() + 300000,
      ticket: randomUUID(),
      active,
    };
    return describe(this.pending);
  }
  resumeAfter(at: number) {
    this.offeredAt = Math.max(this.offeredAt, at);
  }
  checkpoint(ticket: string): SynthesisWork | undefined {
    const offer = this.pending;
    if (!offer || offer.ticket !== ticket) return;
    const refs = offer.facts.map((f) => ({
      agentId: f.agentId,
      messageId: f.messageId,
      at: f.at,
      originalDigest: originalDigest(f),
    }));
    return {
      id: createHash("sha256")
        .update(JSON.stringify(refs.map((x) => x.originalDigest).sort()))
        .digest("hex"),
      refs,
      revision: offer.revision,
      historical: !!offer.historical,
      related: offer.related.map((x) => x.key),
      issued: this.now(),
      attempts: 1,
    };
  }
  reissue(
    work: SynthesisWork,
    agentId: string,
    snapshot: OwnerMemorySnapshot,
    facts: Evidence[],
    active: () => boolean,
  ) {
    if (
      !active() ||
      !snapshot.enabled ||
      snapshot.revision !== work.revision ||
      facts.length !== work.refs.length
    )
      return;
    if (this.pending && this.pending.expires > this.now()) return;
    if (
      facts.some(
        (f, i) => !eligibleExcerpt(f.text) || originalDigest(f) !== work.refs[i].originalDigest,
      )
    )
      return;
    const related = snapshot.entries.filter((e) => work.related.includes(e.key));
    if (related.length !== work.related.length) return;
    this.generation++;
    this.lastIssued = this.now();
    this.pending = {
      agentId,
      facts,
      related,
      ticket: randomUUID(),
      active,
      revision: snapshot.revision,
      expires: this.now() + 300000,
      historical: work.historical,
    };
    return describe(this.pending);
  }
  canOfferHistory() {
    return (
      !this.pending && !this.batch && (!this.lastIssued || this.now() - this.lastIssued >= 300000)
    );
  }
  offerHistory(
    agentId: string,
    snapshot: OwnerMemorySnapshot,
    facts: Evidence[],
    active: () => boolean,
  ) {
    if (
      !this.canOfferHistory() ||
      !snapshot.enabled ||
      facts.length !== 2 ||
      !active() ||
      conflicts(facts[0].text, facts[1].text)
    )
      return;
    this.lastIssued = this.now();
    this.pending = {
      agentId,
      facts,
      related: [],
      revision: snapshot.revision,
      expires: this.now() + 300000,
      ticket: randomUUID(),
      active,
      historical: true,
    };
    return describe(this.pending);
  }
  release(ticket: string) {
    if (this.pending?.ticket === ticket) this.pending = undefined;
  }
  owns(agentId: string, ticket: string) {
    return this.pending?.agentId === agentId && this.pending.ticket === ticket;
  }
  async validate(
    agentId: string,
    input: Decision,
    snapshot: OwnerMemorySnapshot,
  ): Promise<Validated | undefined> {
    const offer = this.pending;
    if (!offer || !this.owns(agentId, input.ticket))
      throw new SynthesisSkipped("No matching memory request");
    this.pending = undefined;
    const generation = this.generation;
    const active = () =>
      generation === this.generation && offer.active() && offer.expires > this.now();
    if (!active() || !snapshot.enabled || snapshot.revision !== offer.revision)
      throw new SynthesisSkipped("Memory changed or expired");
    if (input.action === "skip") return;
    const { key, text, prior, facts: selected } = selectedFacts(offer, input, snapshot);
    if (prior && overlap(prior.text, text) === 0)
      throw new SynthesisSkipped("Observation does not match the original subject");
    const supported = await compareMemoryEvidence(
      this.model,
      text,
      selected.map((f) => f.text),
    );
    // Multiple independent clauses may each support only part of a contrast.
    // compareMemoryEvidence has already ranked them and rejected weak matches.
    const facts = selected.filter((_, i) => supported.some((r) => r.index === i));
    if (
      !active() ||
      !enoughEvidence(offer, facts) ||
      (facts.length === 1 && !supported.some(supportsClaim)) ||
      (offer.historical &&
        !supported.every((r) => r.score !== undefined && r.score >= -3 && r.similarity >= 0.48))
    )
      throw new SynthesisSkipped("Insufficient semantic support");
    checkOmissions(offer, selected, facts, text, input.action);
    checkDetails(text, prior, facts, input);
    if (facts.some((f) => !compatibleClaim(f.text, text)))
      throw new SynthesisSkipped("Conflicting evidence");
    return {
      key,
      text,
      prior,
      active,
      revision: offer.revision,
      inference: {
        confidence: "moderate",
        evidence: facts.map((f) => ({ agentId: f.agentId, messageId: f.messageId, at: f.at })),
      },
    };
  }
}

// A newer message may be a generic restatement. Only ignore it if it
// introduces no new content. Never use omitted text to justify details.
function restatement(line: string, text: string) {
  if (replacement.test(line) || negative.test(line) || /\d/u.test(line) || conflicts(line, text))
    return false;
  const known = words(text);
  const terms = [...words(line.replace(/(?:인\s*)?같(?:아|아요|은데)[.!。]?$/u, ""))].filter(
    (word) =>
      !/^(?:그|이|저|그런|이런|부분|부분인|것|같아|같은데|같아요|것같아|것같은데|좀|응|그래|맞아)$/u.test(
        word,
      ),
  );
  return terms.length > 0 && terms.every((word) => known.has(word));
}
function checkOmissions(
  offer: Offer,
  selected: Evidence[],
  facts: Evidence[],
  text: string,
  action: Decision["action"],
) {
  const last = offer.facts.indexOf(facts.at(-1)!);
  if (action === "correct" && last !== offer.facts.length - 1)
    throw new SynthesisSkipped("No explicit correction");
  for (const [i, item] of offer.facts.entries()) {
    if (facts.includes(item)) continue;
    if (i <= last && !selected.includes(item)) continue;
    if (!restatement(item.text, text)) throw new SynthesisSkipped("Insufficient semantic support");
  }
}

function enoughEvidence(offer: Offer, facts: Evidence[]) {
  return (
    facts.length >= 2 ||
    (!offer.historical && facts.length === 1 && sourceStatements(facts[0].text).length > 0)
  );
}
function selectedFacts(offer: Offer, input: Decision, snapshot: OwnerMemorySnapshot) {
  const facts = offer.facts.filter((_, i) => input.sources.includes(i));
  const key = input.key,
    text = input.observation && cleanObservation(input.observation);
  if (!enoughEvidence(offer, facts) || facts.length !== input.sources.length)
    throw new SynthesisSkipped("Need explicit or corroborated evidence");
  if (
    !text ||
    !key ||
    !eligibleExcerpt(text) ||
    !eligibleExcerpt("subject · " + key) ||
    !informativeObservation(key, text)
  )
    throw new SynthesisSkipped("Observation or key not eligible for memory");
  const prior = offer.related.find((x) => x.key === key);
  const create = input.action === "create";
  if (
    create
      ? snapshot.entries.some((e) => e.key.toLowerCase() === key.toLowerCase()) ||
        !!offer.related.length
      : !prior
  )
    throw new SynthesisSkipped("Check existing observation first");
  return { key, text, prior, facts };
}
function checkDetails(text: string, prior: Entry | undefined, facts: Evidence[], input: Decision) {
  const newest = facts.at(-1)!;
  const correction = input.action === "correct";
  if (correction && (!replacement.test(newest.text) || conflicts(newest.text, text)))
    throw new SynthesisSkipped("No explicit correction");
  if (
    prior &&
    !correction &&
    (prior.text.match(/\d+/g) ?? []).some((n) => !text.match(/\d+/g)?.includes(n))
  )
    throw new SynthesisSkipped("Refinement dropped a previous quantity");
  if (
    !correction &&
    [...facts.map((e) => e.text), ...(prior ? [prior.text] : [])].some((line) =>
      conflicts(line, text),
    )
  )
    throw new SynthesisSkipped("Conflicting evidence");
  const corpus = facts.map((x) => x.text).join(" ") + " " + (prior?.text ?? "");
  if (
    ((input.key + " " + text).match(/\d+/g) ?? []).some(
      (number) => !corpus.match(/\d+/g)?.includes(number),
    )
  )
    throw new SynthesisSkipped("Unverified number");
  if (!preservesScope([corpus], text)) throw new SynthesisSkipped("Unverified scope or frequency");
  return corpus;
}
