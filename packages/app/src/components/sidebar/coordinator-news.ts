import { z } from "zod";
import type { DaemonClient } from "@getpaseo/client/internal/daemon-client";
import { getDesktopHost } from "@/desktop/host";
const feed = z.object({
  checked: z.number(),
  partial: z.boolean(),
  items: z
    .array(
      z.object({
        title: z.string().max(220),
        url: z
          .string()
          .max(4000)
          .regex(
            /^https:\/\/(?:news\.google\.com\/rss\/articles\/[a-zA-Z0-9_?&=.-]+|news\.ycombinator\.com\/item\?id=\d+)$/,
          ),
      }),
    )
    .max(200),
});
export type Headline = z.infer<typeof feed>["items"][number];
const words = (s: string): string[] =>
  s
    .normalize("NFKC")
    .toLowerCase()
    .match(/[\p{L}\p{N}+#]{2,}/gu) ?? [];
const common = new Set(
  "대한 위해 하는 있는 있다 사용자 사용자는 선호한다 관심 관심사 오늘 이번 관련 새로운 앞으로 소식 작업 개발 프로젝트 the and for from that with user prefers interested this about will have".split(
    " ",
  ),
);
export function matchNews(items: Headline[], memory: string[], interests: string) {
  const terms = new Set<string>();
  for (const line of memory) {
    if (/관심\s*없|싫어|제외|알리지|not interested|do not recommend/iu.test(line)) continue;
    for (const word of words(line)) {
      const term = word.replace(/(?:에서|으로|에게|에는|이나|하고|[은는이가을를에와과의])$/u, "");
      if (term.length >= 2 && !common.has(term) && !/^\d+$/.test(term)) terms.add(term);
    }
  }
  const custom = interests
    .split(/[,，]/)
    .map((s) => s.trim().toLowerCase())
    .filter((s) => s.length >= 2);
  const unique = new Map(items.map((i) => [i.url, i]));
  const ranked = [];
  for (const item of unique.values()) {
    const title = item.title.normalize("NFKC").toLowerCase();
    const tokens = words(title);
    const score =
      custom.filter((s) => title.includes(s)).length * 10 +
      [...terms].filter((term) =>
        /[가-힣]/u.test(term) ? title.includes(term) : tokens.includes(term),
      ).length;
    if (score > 0) ranked.push({ item, score });
  }
  return ranked
    .sort((a, b) => b.score - a.score)
    .slice(0, 5)
    .map((row) => row.item);
}
export async function readNews(client: Pick<DaemonClient, "manageOwnerMemory">, interests: string) {
  const snapshot = await client.manageOwnerMemory({ kind: "read", localOnly: true });
  const memory = snapshot.enabled ? snapshot.entries.map((entry) => entry.text) : [];
  if (!memory.length && !interests.trim())
    return { empty: true, items: [], partial: false, checked: 0 };
  const data = feed.parse(await getDesktopHost()?.briefNews?.());
  return {
    empty: false,
    items: matchNews(data.items, memory, interests),
    checked: data.checked,
    partial: data.partial,
  };
}
