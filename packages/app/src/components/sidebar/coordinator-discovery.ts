import { z } from "zod";
import type { Message } from "./coordinator-agenda";
export const headline = z.object({
  title: z.string().max(220),
  url: z
    .string()
    .max(4000)
    .regex(
      /^https:\/\/(?:news\.google\.com\/rss\/articles\/[a-zA-Z0-9_?&=.-]+|news\.ycombinator\.com\/item\?id=\d+)$/,
    ),
});
export type Headline = z.infer<typeof headline>;
export const discovery = z.object({
  item: headline,
  topic: z.string().min(2).max(220),
  reason: z.enum(["recent", "project", "interest", "memory"]),
});
export type Discovery = z.infer<typeof discovery>;
export const dayMs = 86400000;
export type Signal = string | { text: string; at?: number };
// Recency is an additive tie-breaker. Older evidence always retains its base relevance.
function recency(at: number | undefined, now: number) {
  if (!at || !Number.isFinite(at)) return 0;
  return 1 / (1 + Math.max(0, now - at) / (30 * dayMs));
}
export const delivered = discovery.extend({ at: z.number() });
export type Delivered = z.infer<typeof delivered>;
export interface Context {
  recent?: Signal[];
  projects?: Signal[];
  now?: number;
  muted?: string[];
  liked?: string[];
  previous?: Delivered[];
}
const words = (s: string): string[] =>
  s
    .normalize("NFKC")
    .toLowerCase()
    .match(/[\p{L}\p{N}+#]{2,}/gu) ?? [];
const common = new Set(
  "대한 위해 하는 있는 있다 사용자 사용자는 선호한다 관심 관심사 오늘 이번 관련 새로운 앞으로 소식 작업 개발 프로젝트 the and for from that with user prefers interested this about will have 좋아한다 좋아해 즐긴다 주로 관심이 있어 주제 관련된 likes loves enjoys interested interests news".split(
    " ",
  ),
);

const negative = /관심(?:이)?\s*없|싫어|제외|알리지|not interested|do not recommend|dislike/iu;
const change =
  /출시|마감|개선|수정|패치|취약점|변경|지원 종료|공개|개최|개막|접수|인하|모집|업데이트|\b(?:releases?|released|launch(?:es|ed)?|fix(?:es|ed)?|patch(?:es)?|vulnerability|deadline|opens?|deprecat(?:ed|ion)|discount|update[sd]?)\b/iu;
const generic = new Set(
  "문제 오류 해결 확인 필요 해줘 알려줘 추천 지금 진행 사용 테스트 기능 추가 방법 적용 관련 최근 업데이트 새로운 버전 개선 수정 공개 출시 fix update release project work need using test support new issue version".split(
    " ",
  ),
);
export const sensitive =
  /credential|token|password|secret|인증|비밀번호|키체인|api[ _-]?key|https?:\/\/|@/iu;
export function recentNeeds(messages: Message[], now: number) {
  return messages
    .filter(
      (m) =>
        !m.assistant &&
        m.at <= now &&
        m.text.length <= 600 &&
        !sensitive.test(m.text) &&
        !/해결됐|해결했|완료했|필요 없|\b(?:resolved|finished)\b/iu.test(m.text),
    )
    .map(({ text, at }) => ({ text, at }));
}
function terms(line: string) {
  return [
    ...new Set(
      words(line)
        .map((w) => w.replace(/(?:에서|으로|에게|에는|이나|하고|[은는이가을를에와과의])$/u, ""))
        .filter((t) => t.length >= 2 && !common.has(t) && !/^\d+$/.test(t)),
    ),
  ];
}
function matches(title: string) {
  const tokens = new Set(words(title));
  return (term: string) =>
    /[가-힣]/u.test(term) || term.includes(" ") ? title.includes(term) : tokens.has(term);
}
function story(title: string) {
  return words(title.split(" - ")[0] ?? title).join(" ");
}
export function repeated(item: Headline, prev: Delivered[]) {
  const key = story(item.title);
  return prev.some((p) => p.item.url === item.url || story(p.item.title) === key);
}
function prepareSignals(memory: Signal[], interests: string, ctx: Context) {
  const now = ctx.now ?? Date.now();
  const sources = { recent: ctx.recent ?? [], project: ctx.projects ?? [], memory };
  const lines = Object.entries(sources).flatMap(([reason, list]) =>
    list
      .map((signal) => (typeof signal === "string" ? { text: signal, at: undefined } : signal))
      .filter(({ text }) => !sensitive.test(text))
      .map(({ text, at }) => ({
        reason: reason as keyof typeof sources,
        negative: negative.test(text),
        terms: terms(text),
        bonus: recency(at, now),
      })),
  );
  const excluded = [
    ...lines.filter((l) => l.negative).flatMap((l) => l.terms.filter((t) => !generic.has(t))),
    ...(ctx.muted ?? []),
  ];
  const custom = interests
    .normalize("NFKC")
    .toLowerCase()
    .split(/[,，]/)
    .map((t) => t.trim())
    .filter((t) => t.length >= 2 && t.length <= 220);
  return { lines, excluded, custom };
}
export function rankNews(
  items: Headline[],
  memory: Signal[],
  interests: string,
  ctx: Context = {},
) {
  const { lines, excluded, custom } = prepareSignals(memory, interests, ctx);
  const seen = new Set<string>();
  const ranked = [];
  for (const item of new Map(items.map((i) => [i.url, i])).values()) {
    const title = item.title.normalize("NFKC").toLowerCase();
    const match = matches(title.split(" - ")[0] ?? title);
    if (excluded.some(match) || seen.has(story(title))) continue;
    seen.add(story(title));
    const explicit = custom.find(match);
    const memoryMatches = new Map<string, number>();
    for (const line of lines.filter((l) => l.reason === "memory" && !l.negative)) {
      for (const term of line.terms.filter(match))
        memoryMatches.set(term, Math.max(memoryMatches.get(term) ?? 0, line.bonus));
    }
    const evidence = lines
      .filter((l) => !l.negative)
      .map((l) => ({
        reason: l.reason,
        bonus: l.bonus,
        hits: l.terms.filter((t) => !generic.has(t) && match(t)),
      }));
    const best = strongest(evidence, explicit, ctx.liked);
    const score = (explicit ? 10 : 0) + memoryMatches.size + Math.max(0, ...memoryMatches.values());
    const candidate =
      best && change.test(title.split(" - ")[0] ?? title) && !repeated(item, ctx.previous ?? [])
        ? { item, reason: best.reason, topic: best.topic }
        : undefined;
    if (score || candidate) ranked.push({ item, score, candidate, weight: best?.weight ?? 0 });
  }
  const pick = ranked.filter((r) => r.candidate).sort((a, b) => b.weight - a.weight)[0]?.candidate;
  return {
    pick,
    items: ranked
      .filter((r) => r.score)
      .sort((a, b) => b.score - a.score)
      .slice(0, 5)
      .map((r) => r.item),
  };
}
function strongest(
  evidence: { reason: Discovery["reason"]; hits: string[]; bonus: number }[],
  explicit?: string,
  liked: string[] = [],
) {
  const sources = new Map<string, Set<string>>();
  for (const { reason, hits } of evidence)
    for (const hit of hits) {
      const seen = sources.get(hit) ?? new Set<string>();
      seen.add(reason);
      sources.set(hit, seen);
    }
  const choices: { weight: number; topic: string; reason: Discovery["reason"] }[] = [];
  if (explicit) choices.push({ reason: "interest", topic: explicit, weight: 5 });
  for (const { reason, hits, bonus } of evidence) {
    const shared = hits.find((t) => (sources.get(t)?.size ?? 0) > 1);
    const topic = shared ?? hits[0];
    if (!topic || (!shared && hits.length < 2)) continue;
    const weight = Math.min(4, hits.length) + (shared ? 4 : 0) + bonus;
    choices.push({ reason, topic, weight });
  }
  for (const c of choices) if (liked.includes(c.topic)) c.weight += 3;
  return choices.sort((a, b) => b.weight - a.weight)[0];
}
