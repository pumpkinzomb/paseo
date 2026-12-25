import { expect, it, vi } from "vitest";
import {
  appointmentTime,
  readAgendaPrefs,
  commitments,
  commitmentState,
  organizeEvents,
  readCommitments,
  relatedTasks,
} from "./coordinator-agenda";
const now = new Date(2026, 11, 31, 10).getTime();
const item = (id: string, text: string, delta = 0) => ({
  id,
  text,
  at: now + delta,
  assistant: false,
});
const proposal = item("a", "내일까지 네코 투자 자료 준비할게", -5000);
it("matches preparation across a year boundary, using the original time even after reopening", () => {
  const tasks = commitments([proposal], [], new Date(2027, 0, 1, 14).getTime());
  expect(tasks[0]?.due).toBe("2027-01-01");
  expect(relatedTasks("네코 미팅", "2027-01-01", tasks)).toEqual(tasks);
  expect(relatedTasks("회의", "2027-01-01", tasks)).toEqual([]);
  expect(relatedTasks("네코 미팅", "2027-01-02", tasks)).toEqual([]);
  expect(commitments([proposal], ["a"], now)).toEqual([]);
});
it("keeps the latest due date, drops closed work and allows a later new commitment", () => {
  const moved = item("b", "모레까지 네코 투자 자료 준비할게", -3000);
  const closed = item("c", "네코 투자 자료 준비 완료했어", -1000);
  expect(commitments([moved, proposal], [], now).map((row) => row.due)).toEqual(["2027-01-02"]);
  expect(commitments([proposal, moved, closed], [], now)).toEqual([]);
  expect(commitments([proposal, item("c", "네코 투자 자료 준비 취소했어")], [], now)).toEqual([]);
  expect(
    commitments([closed, item("d", "1월 3일까지 네코 투자 자료 준비할게")], [], now),
  ).toHaveLength(1);
});
it("excludes invalid dates, questions, sensitive snippets and old promises", () => {
  const examples = [
    "2026-02-30까지 보고서 검토할게",
    "내일까지 보고서 검토할까?",
    "내일까지 비밀번호 확인할게",
    "2026-12-20까지 보고서 준비할게",
    "가능하면 내일까지 보고서 검토할게",
  ];
  expect(
    commitments(
      examples.map((text, i) => item(String(i), text)),
      [],
      now,
    ),
  ).toEqual([]);
});
it("limits stored history to the correct segments and filters tool and relayed messages", async () => {
  const segments = ["a", "b", "c", "d"].map((agentId) => ({
    agentId,
    provider: "codex",
    model: null,
    workspaceId: null,
    createdAt: "now",
  }));
  const conversation = { logicalId: "home", activeWorkspaceId: null, activeAgentId: "d", segments };
  const fetchAgentTimeline = vi.fn(async (agentId: string) => ({
    agentId,
    entries: [
      { item: { type: "user_message", text: "내일 보고서 준비할게" } },
      { item: { type: "user_message", source: "remote", text: "내일 보고서 준비할게" } },
      { item: { type: "tool_call", text: "내일 보고서 준비할게" } },
    ].map((row, i) => ({ item: row.item, timestamp: new Date(now).toISOString(), seqStart: i })),
  }));
  const result = await readCommitments(
    { fetchAgentTimeline: vi.fn().mockImplementation(fetchAgentTimeline) },
    conversation,
  );
  expect(result.partial).toBe(false);
  expect(result.messages).toHaveLength(4);
  const archived = await readCommitments(
    {
      fetchAgentTimeline: vi.fn().mockImplementation(async (agentId: string) => ({
        ...(await fetchAgentTimeline(agentId)),
        agent: { archivedAt: agentId === "a" ? "yesterday" : null },
      })),
    },
    conversation,
  );
  expect(archived.partial).toBe(true);
  expect(archived.messages).toHaveLength(3);
  expect(fetchAgentTimeline).toHaveBeenCalledTimes(8);
  expect(fetchAgentTimeline).toHaveBeenCalledWith(
    "b",
    expect.objectContaining({ storedOnly: true, limit: 240 }),
  );
});
it("deduplicates shared occurrences, preserves distinct meetings and flags only actual time conflicts", () => {
  const meeting = {
    calendar: "Google",
    title: "네코",
    id: "shared",
    start: 10,
    end: 20,
    day: "today",
    allDay: false,
  };
  const rows = organizeEvents(
    [
      meeting,
      { ...meeting, calendar: "iCloud" },
      { ...meeting, id: "second", start: 15 },
      { ...meeting, id: "next", start: 20, end: 25 },
      { ...meeting, id: "holiday", allDay: true },
      { ...meeting, id: "hidden", calendar: "other" },
      { ...meeting, id: "past", start: 1, end: 5 },
    ],
    ["Google", "iCloud"],
    6,
  );
  expect(rows.map((row) => [row.id, row.conflict])).toEqual([
    ["shared", true],
    ["holiday", false],
    ["second", true],
    ["next", false],
  ]);
  expect(organizeEvents([meeting], [], 0)).toEqual([]);
});

it("keeps the editable copy when the same event is synced from two calendars", () => {
  const row = {
    calendar: "first",
    id: "shared",
    start: now + 1000,
    end: now + 60000,
    title: "Review",
    allDay: false,
    day: "2026-12-31",
  };
  const copy = { ...row, calendar: "second", version: "revision" };
  for (const events of [
    [row, copy],
    [copy, row],
  ]) {
    const result = organizeEvents(events, ["first", "second"], now);
    expect(result).toHaveLength(1);
    expect(result[0]).toMatchObject({ version: "revision", calendar: "second" });
  }
});

it("starts without any record and respects saved exclusions", () => {
  expect(readAgendaPrefs(null)).toMatchObject({
    news: true,
    history: true,
    overview: true,
    reminders: true,
    google: [],
    calendars: [],
  });
  const off = {
    news: false,
    history: false,
    overview: false,
    reminders: false,
    calendars: [],
    done: [],
  };
  expect(readAgendaPrefs(JSON.stringify(off))).toMatchObject(off);
  expect(() => readAgendaPrefs("broken")).toThrow();
});
it("recognizes timed meetings and retains unresolved work for three days", () => {
  const tasks = commitments(
    [item("m", "오늘 오후 3시 반 네코 회의"), item("t", "오늘까지 문서 확인할게", -2 * 86400000)],
    [],
    now,
  );
  expect(tasks.map((x) => x.id)).toEqual(["t", "m"]);
  expect(appointmentTime(tasks[1]!.text, tasks[1]!.due)).toBe(
    new Date(2026, 11, 31, 15, 30).getTime(),
  );
  expect(appointmentTime("25:90", "2026-12-31")).toBeUndefined();
});

it("tracks a named meeting in conversation and lets the owner reverse or manually complete it", () => {
  const meeting = item("a", "오늘 오후 3시 디자인 검토 회의", -5000);
  const closed = item("b", "그 회의 끝났어");
  const events = [meeting, closed];
  expect(commitmentState(events, [], now).completed).toMatchObject([{ id: "a", closedBy: "b" }]);
  expect(commitments(events, [], now)).toEqual([]);
  expect(commitments(events, [], now, ["b"])).toHaveLength(1);
  expect(commitmentState(events, ["a"], now, ["b"]).completed).toMatchObject([{ id: "a" }]);
  expect(commitments([meeting, item("z", "디자인 검토 회의 완료 처리해줘")], [], now)).toEqual([]);
});
it("keeps ambiguous, future, negative and cancelled reports out of finished work", () => {
  const meeting = item("a", "오늘 오후 3시 디자인 검토 회의", -5000);
  const other = item("c", "오늘 오후 4시 개발 회의", -4000);
  for (const text of [
    "그 회의 끝났어",
    "회의 끝났어?",
    "개발 회의 아직 안 끝났어",
    "개발 회의 완료 예정",
    "개발 회의 내일 끝낼게",
  ]) {
    expect(commitments([meeting, other, item("b", text)], [], now)).toHaveLength(2);
  }
  expect(commitmentState([meeting, item("x", "디자인 검토 회의 취소했어")], [], now)).toEqual({
    pending: [],
    completed: [],
  });
});
