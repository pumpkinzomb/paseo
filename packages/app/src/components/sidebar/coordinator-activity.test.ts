import { it, expect } from "vitest";
import { recordedWork, activityGroups } from "./coordinator-activity";
function history(...items: unknown[]) {
  return recordedWork(
    items.map((item, i) => ({
      item,
      timestamp: new Date(1000 * i).toISOString(),
      seqStart: i,
    })) as Parameters<typeof recordedWork>[0],
  );
}
const user = (text: string) => ({ type: "user_message", text });
const reply = (text: string) => ({ type: "assistant_message", text });
it("never lists raw requests, approvals, tool chatter or forwarded messages", () => {
  expect(
    history(
      user("좋아."),
      user("계획을 세워줘"),
      reply("알겠어"),
      user("✓ **업데이트** — 끝났어"),
      { ...reply("✓ **작업** — 끝났어"), source: "other" },
    ),
  ).toEqual([]);
});
it("keeps one outcome after plan changes, completion and reopening", () => {
  const result = history(
    user("확인해줘"),
    reply("◐ **메일 연결** — 승인 대기"),
    user("다시 확인"),
    reply("✓ **메일 연결** — 계정을 연결했어."),
  );
  const groups = activityGroups(result, []);
  expect(groups.ongoing).toHaveLength(0);
  expect(groups.finished).toEqual([
    { title: "메일 연결", detail: "계정을 연결했어.", at: 3000, state: "finished" },
  ]);
  expect(activityGroups([...result, { ...result[0], at: 4000 }], []).finished).toHaveLength(0);
  expect(activityGroups(result, ["메일 연결"]).finished).toHaveLength(0);
});
it("honors the last plan snapshot and does not infer completion from a turn ending", () => {
  const plan = {
    type: "todo",
    items: [
      { text: "여행 일정 정리", completed: false, status: "in_progress" },
      { text: "숙소 예약", completed: false, status: "pending" },
    ],
  };
  const rows = history(
    plan,
    { ...plan, items: [{ ...plan.items[0], completed: true, status: "completed" }, plan.items[1]] },
    reply("예약하지 못했어."),
    { type: "turn_completed" },
  );
  expect(rows.map((r) => r.state)).toEqual(["finished", "recent"]);
  expect(rows[0].detail).toBe("");
  expect(history(plan, reply("◐ **여행 계획** — 숙소 확인 중"))).toHaveLength(1);
});
it("keeps older tool reports neutral and ignores ungrounded headings", () => {
  const summary = reply("**캘린더 확인**\n다음 일정은 오후 4시");
  expect(history(summary)).toEqual([]);
  expect(history({ type: "tool_call" }, summary)).toMatchObject([
    { title: "캘린더 확인", state: "recent", detail: "다음 일정은 오후 4시" },
  ]);
});
