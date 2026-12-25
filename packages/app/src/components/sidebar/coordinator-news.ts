import { z } from "zod";
import type { DaemonClient } from "@getpaseo/client/internal/daemon-client";
import { getDesktopHost } from "@/desktop/host";
import { headline, rankNews, type Headline, type Context } from "./coordinator-discovery";
export type { Headline } from "./coordinator-discovery";
const feed = z.object({
  checked: z.number(),
  partial: z.boolean(),
  items: z.array(z.unknown()).max(200),
});
export function matchNews(items: Headline[], memory: string[], interests: string) {
  return rankNews(items, memory, interests).items;
}
export async function readNews(
  client: Pick<DaemonClient, "manageOwnerMemory">,
  interests: string,
  context: Context = {},
) {
  if (!getDesktopHost()?.briefNews)
    return { empty: true, pick: undefined, items: [], partial: false, checked: 0 };
  const snapshot = await client.manageOwnerMemory({ kind: "read", localOnly: true });
  const confirmed = new Map(snapshot.context?.insights?.map((x) => [x.key, x.lastConfirmed]));
  const memory = snapshot.enabled
    ? snapshot.entries
        .filter(
          (entry) =>
            !/credential|token|password|secret|account|contact|address|identity|phone|인증|비밀번호|키체인|연락처|주소|계정/iu.test(
              entry.key + " " + entry.text,
            ),
        )
        .map((entry) => ({
          text: entry.text,
          at: Math.max(Date.parse(entry.updatedAt) || 0, confirmed.get(entry.key) ?? 0),
        }))
    : [];
  if (!memory.length && !interests.trim() && !context.recent?.length && !context.projects?.length)
    return { empty: true, pick: undefined, items: [], partial: false, checked: 0 };
  const data = feed.parse(await getDesktopHost()?.briefNews?.());
  const items = data.items.flatMap((raw) => {
    const parsed = headline.safeParse(raw);
    return parsed.success ? [parsed.data] : [];
  });
  return {
    empty: false,
    ...rankNews(items, memory, interests, context),
    checked: data.checked,
    partial: data.partial,
  };
}
