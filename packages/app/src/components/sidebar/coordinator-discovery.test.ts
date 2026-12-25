import { it, expect, vi } from "vitest";
import { rankNews, recentNeeds, dayMs } from "./coordinator-discovery";
import { checkAgenda, watchState } from "./coordinator-agenda-watch";
import { agendaPrefs } from "./coordinator-agenda";
const now = new Date(2026, 4, 10, 10).getTime();
const article = (title: string, id = 1) => ({
  title,
  url: "https://news.ycombinator.com/item?id=" + id,
});
const story = article("Blender export patch released");
it("keeps weak matches in the manual list and requires a change for proactive delivery", () => {
  expect(rankNews([story], ["Blender"], "")).toEqual({ items: [story], pick: undefined });
  expect(rankNews([article("Blender export tips")], [], "Blender").pick).toBeUndefined();
  expect(rankNews([article("Architecture release")], [], "arch").pick).toBeUndefined();
  expect(rankNews([article("Unrelated release - Blender")], [], "Blender").pick).toBeUndefined();
});
it("connects recent conversations with remembered interests or project titles without mixing unrelated memories", () => {
  expect(rankNews([story], ["Blender", "export"], "").pick).toBeUndefined();
  expect(rankNews([story], ["Blender"], "", { recent: ["Blender 느려"] }).pick?.reason).toBe(
    "recent",
  );
  expect(rankNews([story], ["Blender"], "", { projects: ["Blender pipeline"] }).pick?.reason).toBe(
    "project",
  );
  expect(rankNews([story], ["Blender 관심 없음"], "Blender").pick).toBeUndefined();
});
it("retains older user text and skips sensitive or resolved messages", () => {
  const m = { id: "1", text: "Blender export", assistant: false, at: now };
  expect(
    recentNeeds(
      [
        m,
        { ...m, assistant: true },
        { ...m, at: now - dayMs * 15 },
        { ...m, text: "비밀번호 재등록" },
        { ...m, text: "렌더 해결했어" },
      ],
      now,
    ),
  ).toEqual([
    { text: m.text, at: now },
    { text: m.text, at: now - 15 * dayMs },
  ]);
});
it("ranks helpful topics, respects muted topics and rotates past syndication", () => {
  const second = article("도예 전시회 개막", 2);
  const items = [story, second];
  const terms = "Blender, 도예";
  expect(rankNews(items, [], terms, { liked: ["도예"] }).pick?.item).toEqual(second);
  expect(rankNews(items, [], terms, { muted: ["blender"] }).items).toEqual([second]);
  expect(
    rankNews(items, [], terms, {
      previous: [
        {
          at: now,
          item: article(story.title + " - press", 4),
          reason: "interest",
          topic: "blender",
        },
      ],
    }).pick?.item,
  ).toEqual(second);
});
it("retains old interests, ranks fresher evidence first and lets context outweigh recency", () => {
  const old = { text: "도예 전시회", at: now - 2000 * dayMs };
  const fresh = { text: "실내 정원", at: now };
  const art = article("도예 전시회 개막", 2);
  const garden = article("실내 정원 공개", 3);
  const items = [art, garden];
  expect(rankNews(items, [old], "", { now }).pick?.item).toEqual(art);
  const ranked = rankNews(items, [old, fresh], "", { now });
  expect(ranked.items).toEqual([garden, art]);
  expect(ranked.pick?.item).toEqual(garden);
  expect(
    rankNews(items, [old, fresh], "", { now, recent: ["도예 배우고 싶어"] }).pick?.item,
  ).toEqual(art);
});
const prefs = agendaPrefs.parse({ news: true, history: false, calendars: [], done: [] });
function setup() {
  const pick = rankNews([story], [], "blender").pick!;
  return {
    overview: vi.fn(async () => ({
      news: 1,
      pick,
      running: 0,
      mail: 0,
      approvals: 0,
      partial: false,
    })),
    current: async () => true,
    save: async () => {},
    due: async () => ({ count: 0, appointments: [] }),
    notify: vi.fn(async () => true),
  };
}
it("reserves one suggestion across restarts and keeps unrelated updates when the same story recurs", async () => {
  const c = setup();
  const first = watchState.parse(await checkAgenda(prefs, undefined, c, now));
  expect(first.discoveries).toHaveLength(1);
  await checkAgenda(prefs, first, c, now + dayMs);
  await checkAgenda(prefs, first, c, now + 5 * dayMs);
  expect(c.notify).toHaveBeenCalledTimes(1);
  const info = await c.overview();
  c.overview.mockResolvedValue({ ...info, mail: 1 });
  await checkAgenda({ ...prefs, overview: true }, first, c, now + dayMs);
  expect(c.notify).toHaveBeenLastCalledWith(
    expect.objectContaining({ overview: expect.objectContaining({ mail: 1, news: 0 }) }),
  );
});
it("allows new relevant stories the next morning without a fixed cooldown", async () => {
  const c = setup();
  const first = await checkAgenda(prefs, undefined, c, now);
  const info = await c.overview();
  c.overview.mockResolvedValue({
    ...info,
    pick: { ...info.pick, item: article("도예 전시회 개막", 5), topic: "도예" },
  });
  await checkAgenda(prefs, first, c, now + dayMs);
  expect(c.notify).toHaveBeenCalledTimes(2);
});
it("rolls back a rejected notification but never duplicates an uncertain one", async () => {
  const c = setup();
  c.notify.mockResolvedValueOnce(false).mockRejectedValueOnce(Error("ipc"));
  const failed = await checkAgenda(prefs, undefined, c, now);
  expect(failed?.discoveries).toBeUndefined();
  const unknown = await checkAgenda(prefs, failed, c, now + 600000);
  expect(unknown?.discoveries).toHaveLength(1);
  await checkAgenda(prefs, unknown, c, now + 1200000);
  expect(c.notify).toHaveBeenCalledTimes(2);
});
