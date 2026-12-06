const origin = "https://www.k-startup.go.kr";
const listing = origin + "/web/main/mainSectionChNaviList.do";
const MAX_BYTES = 2 * 1024 * 1024;
const DAY = 86_400_000;

export const publicInterestTopics = ["ir", "funding", "grants"] as const;
export type PublicInterest = typeof publicInterestTopics[number];
export interface PublicFinding {
  title: string;
  id: string;
  topic: PublicInterest;
  url: string;
  dueDate: string;
  expiresAt: number;
  checkedAt: number;
}

const topicPatterns: Record<PublicInterest, RegExp> = {
  ir: /\bIR(?=\b|[가-힣])|피치덱|피칭|데모데이|투자\s*밋업|\b(?:pitch deck|demo day|investor feedback)\b/iu,
  funding: /투자\s*유치|투자\s*연계|벤처\s*투자|시드\s*투자|투자\s*상담|\b(?:fundraising|venture capital|seed funding|investor)\b/iu,
  grants: /창업\s*지원|사업화\s*지원|지원\s*사업|\b(?:startup grants?|startup support)\b/iu,
};
export function publicInterests(text: string): { topics: PublicInterest[]; muted: boolean } {
  const short = text.normalize("NFKC").slice(0, 400);
  const muted = /관심\s*없|알려주지\s*마|제외해|안\s*찾|\b(?:not interested|no more|do not recommend|don't recommend)\b/iu.test(short);
  if (!muted && !/관심|찾|알아보|알아봐|준비|받고\s*싶|목표|필요|피드백|모집|\b(?:seeking|looking for|interested|working on|need|feedback)\b/iu.test(short))
    return { topics: [], muted };
  return { topics: publicInterestTopics.filter((topic) => topicPatterns[topic].test(short)), muted };
}
function targetUrl(id: string) {
  return origin + "/web/contents/bizpbanc-ongoing.do?schM=view&pbancSn=" + id + "&pbancEndYn=N";
}
function text(html: string): string {
  return html.replace(/&amp;#/gi, "&#")
    .replace(/<[^>]{0,512}>/g, " ")
    .replace(/&#(\d{1,6});/g, (entity, code) => Number(code) < 0xD800 ? String.fromCharCode(Number(code)) : entity)
    .replace(/&(?:nbsp|amp|quot|lt|gt);/gi, (entity) =>
      ({ "&nbsp;": " ", "&amp;": "&", "&quot;": '"', "&lt;": "<", "&gt;": ">" })[entity.toLowerCase()] ?? " ")
    .replace(/[\p{Cc}\p{Cf}]+/gu, " ").replace(/\s+/g, " ").trim();
}
const restriction = /재도전자|기수료|수료기업|선정기업\s*대상|입주기업\s*대상|회원사\s*대상|초청(?:자|기업)\s*대상|전년도\s*선정/iu;
const recruitment = /모집|신청|참가|접수|상담|밋업|매칭|특강|피칭/u;

export function listedOpportunities(
  html: string, interests: readonly PublicInterest[], skip: (id: string) => boolean = () => false,
) {
  const picked = new Map<string, { id: string; title: string; topic: PublicInterest; estimate?: number }>();
  for (const match of html.matchAll(/<a\b[^>]*\bonclick\s*=\s*"btnBizView\('(\d{4,10})','N'\)"[^>]*>([\s\S]{1,400}?)<\/a>/gi)) {
    const [, id, raw] = match;
    const title = text(raw ?? "");
    if (!id || skip(id) || !title || title.length > 160 || !recruitment.test(title) || restriction.test(title)) continue;
    const topic = interests.find((value) => topicPatterns[value].test(title));
    const offset = match.index ?? 0;
    const before = html.slice(Math.max(0, offset - 420), offset);
    const card = before.slice(Math.max(0, before.lastIndexOf("<li")));
    const relative = /마감\s*(\d{1,3})\s*일전/u.exec(card)?.[1];
    const estimate = /오늘\s*마감/u.test(card) ? 0 : /내일\s*마감/u.test(card) ? 1 :
      relative ? Number(relative) : undefined;
    if (topic && (estimate === undefined || estimate <= 14)) picked.set(id, { id, title, topic, estimate });
    if (picked.size >= 24) break;
  }
  // Use the listing's day badge only for ranking. The exact date on the official
  // detail page still decides whether we can suggest the opportunity.
  return [...picked.values()].toReversed()
    .sort((left, right) => (left.estimate ?? 15) - (right.estimate ?? 15))
    .slice(0, 3).map(({ id, title, topic }) => ({ id, title, topic }));
}

export function verifyPublicOpportunity(
  candidate: { id: string; title: string; topic: PublicInterest }, html: string, now: number
): PublicFinding | null {
  const title = /<meta\s+property="og:title"\s+content="([^"]{1,512})"/i.exec(html)?.[1];
  if (!title || text(title) !== candidate.title) return null;
  const actualTarget = /<p\s+class="tit">\s*신청대상\s*<\/p>\s*<p\s+class="txt">([\s\S]{1,700}?)<\/p>/i.exec(html)?.[1];
  if (actualTarget && restriction.test(text(actualTarget))) return null;
  const htmlPeriod = /<p\b[^>]*\bid="rcptPeriod"[^>]*>([\s\S]{1,220}?)<\/p>/i.exec(html)?.[1];
  if (!htmlPeriod) return null;
  const range = /(20\d\d-\d\d-\d\d)(?:\s+(\d\d:\d\d))?\s*~\s*(20\d\d-\d\d-\d\d)(?:\s+(\d\d:\d\d))?/.exec(text(htmlPeriod));
  if (!range) return null;
  const start = Date.parse(range[1] + "T" + (range[2] ?? "00:00") + ":00+09:00");
  const expiresAt = Date.parse(range[3] + "T" + (range[4] ?? "23:59") + ":59+09:00");
  if (!Number.isFinite(start) || !Number.isFinite(expiresAt) ||
      start > now || expiresAt <= now || expiresAt > now + 14 * DAY) return null;
  const day = new Date(expiresAt + 9 * 3_600_000).toISOString().slice(0, 10);
  if (day !== range[3]) return null;
  return { ...candidate, url: targetUrl(candidate.id), dueDate: day, expiresAt, checkedAt: now };
}

async function readOfficial(url: string, request: typeof fetch, signal: AbortSignal) {
  const response = await request(url, {
    signal: AbortSignal.any([signal, AbortSignal.timeout(7000)]),
    method: "GET", redirect: "error", credentials: "omit",
    headers: { Accept: "text/html" },
  });
  if (!response.ok || !response.body || Number(response.headers.get("content-length")) > MAX_BYTES)
    throw Error("Official startup source unavailable");
  const reader = response.body.getReader();
  const decoder = new TextDecoder();
  let data = "";
  let size = 0;
  try {
    for (;;) {
      const chunk = await reader.read();
      if (chunk.done) break;
      size += chunk.value.byteLength;
      if (size > MAX_BYTES) throw Error("Official source response is too large");
      data += decoder.decode(chunk.value, { stream: true });
    }
    return data + decoder.decode();
  } finally {
    await reader.cancel().catch(() => {});
  }
}

/** Queries one fixed public origin with no user text, cookies, file paths, or accounts. */
export async function discoverPublicOpportunity(
  interests: readonly PublicInterest[], now: number, signal: AbortSignal, request = fetch,
  skip?: (id: string) => boolean,
): Promise<PublicFinding[]> {
  if (!interests.length) return [];
  const data = await readOfficial(listing, request, signal);
  const entries = listedOpportunities(data, interests, skip);
  const checked = await Promise.allSettled(entries.map(async (item) =>
    verifyPublicOpportunity(item, await readOfficial(targetUrl(item.id), request, signal), now)));
  signal.throwIfAborted();
  return checked.flatMap((value) => value.status === "fulfilled" && value.value ? [value.value] : []);
}
