import { z } from "zod";
const sites = [
  "https://news.google.com/rss?hl=ko&gl=KR&ceid=KR:ko",
  "https://hn.algolia.com/api/v1/search?tags=front_page",
];
const list = z.object({
  hits: z.array(z.object({ title: z.string().nullable(), objectID: z.string().regex(/^\d+$/) })),
});
function label(s: string) {
  return s
    .replace(/&amp;/g, "&")
    .replace(/&quot;/g, '"')
    .replace(/&#39;/g, "'")
    .replace(/[\p{Cc}\p{Cf}]/gu, " ")
    .trim()
    .slice(0, 220);
}
export function parseHeadlines(text: string, source: number) {
  if (source === 1)
    return list
      .parse(JSON.parse(text))
      .hits.filter((item) => item.title)
      .map((item) => ({
        title: label(item.title!),
        url: "https://news.ycombinator.com/item?id=" + item.objectID,
      }));
  const items = [];
  for (const match of text.matchAll(/<item>([\s\S]*?)<\/item>/g)) {
    const block = match[1]!;
    const title = block.match(/<title>([^<]+)<\/title>/)?.[1];
    const url = block.match(
      /<link>(https:\/\/news\.google\.com\/rss\/articles\/[a-zA-Z0-9_?&=.-]+)<\/link>/,
    )?.[1];
    if (title && url) items.push({ title: label(title), url });
  }
  if (!items.length) throw Error("No news");
  return items;
}
async function headlines(site: string, index: number) {
  const res = await fetch(site, {
    redirect: "error",
    signal: AbortSignal.timeout(10000),
    credentials: "omit",
  });
  if (!res.ok || !res.body) throw Error("News unavailable");
  const decoder = new TextDecoder();
  const reader = res.body.getReader();
  let bytes = 0,
    text = "";
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      bytes += value.byteLength;
      if (bytes > 1500000) throw Error("Feed size");
      text += decoder.decode(value, { stream: true });
    }
  } finally {
    await reader.cancel().catch(() => {});
  }
  return parseHeadlines(text + decoder.decode(), index).slice(0, 100);
}
async function collect() {
  const feeds = await Promise.allSettled(sites.map(headlines));
  return {
    checked: Date.now(),
    items: feeds.flatMap((f) => (f.status === "fulfilled" ? f.value : [])),
    partial: feeds.some((f) => f.status === "rejected"),
  };
}
let cache: ReturnType<typeof collect> | undefined;
let expires = 0;
export function briefNews() {
  if (!cache || Date.now() >= expires) {
    expires = Date.now() + 3600000;
    cache = collect();
  }
  return cache;
}
