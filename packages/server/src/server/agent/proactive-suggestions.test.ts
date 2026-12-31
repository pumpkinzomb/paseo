import { TASK_IN_USE } from "../task-process-consumers.js";
import { readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { createTempDir, removeTempDir } from "../../test-utils/temp-dir.js";
import { expect, test, vi } from "vitest";
import type { OwnerMemorySnapshot } from "@getpaseo/protocol/messages";
import type { PersistedWorkspaceRecord } from "../workspace-registry.js";
import {
  type Initiative,
  ProactiveSuggestions,
  recognizeOwnerCue,
} from "./proactive-suggestions.js";

const nowDate = () => new Date(2026, 11, 4, 10).getTime();
const tomorrow = new Date(2026, 11, 5, 23, 59, 59, 999).getTime();
const auth = () => true;
const createFixture = async (review?: (input: Initiative) => Promise<void>) => {
  const home = await createTempDir("neko-proactive-test-");
  let now = nowDate();
  let memory: OwnerMemorySnapshot = { revision: 0, enabled: true, entries: [] };
  const rows: Pick<
    PersistedWorkspaceRecord,
    | "workspaceId"
    | "projectId"
    | "title"
    | "displayName"
    | "taskCompletion"
    | "workspacePurpose"
    | "archivedAt"
  >[] = [];
  const workspaces = vi.fn(async () => rows);
  const make = () =>
    new ProactiveSuggestions({
      home,
      now: () => now,
      memory: async () => memory,
      workspaces,
      review,
    });
  const engine = make();
  return {
    home,
    engine,
    make,
    rows,
    workspaces,
    advance: (hours: number) => {
      now += hours * 3600000;
    },
    day: () => {
      now += 86_400_000;
    },
    setMemory: (value: OwnerMemorySnapshot) => {
      memory = value;
    },
  };
};

test("recognizes clear Korean and English commitments without interpreting quotes, requests or invalid dates", () => {
  expect(recognizeOwnerCue("지원사업 신청 2026-12-05까지 해야 해", nowDate())).toMatchObject({
    kind: "pending",
    due: tomorrow,
    topic: "지원사업신청",
  });
  expect(recognizeOwnerCue("지원사업 신청 내일까지 해야 해", nowDate())).toMatchObject({
    kind: "pending",
    due: tomorrow,
    topic: "지원사업신청",
  });
  expect(
    recognizeOwnerCue("I need to submit the revised plan by tomorrow", nowDate()),
  ).toMatchObject({ kind: "pending", due: tomorrow });
  expect(recognizeOwnerCue("지원사업 신청 완료했어", nowDate())).toMatchObject({
    kind: "closed",
    topic: "지원사업신청",
  });
  for (const text of [
    "지원사업 신청 2026-12-05까지 해야 해?",
    "지원사업 신청 2026-02-31까지 해야 해",
    "승인이 나면 가능하면 내일까지 신청해야 해",
    "보고서 준비 내일까지 해야 해 token: abc",
    "/memory save x = 보고서 제출 내일까지 해야 해",
    "보고서 준비해야 해",
    "보고서 준비 내일까지 해야 해 https://example.invalid",
  ])
    expect(recognizeOwnerCue(text, nowDate()), text).toBeNull();
});

test("does not scan until opted in, then reasons from a new direct commitment and clears it on completion", async () => {
  const f = await createFixture();
  try {
    await f.engine.note("지원사업 신청 내일까지 해야 해", { agentId: "private" }, auth);
    await f.engine.tick();
    expect(f.workspaces).not.toHaveBeenCalled();
    expect(await f.engine.state(auth, true)).toEqual({
      enabled: false,
      publicEnabled: false,
      revision: 0,
      current: null,
    });
    await expect(f.engine.toggle(true, 0, () => false)).rejects.toThrow(/authority/i);
    await f.engine.toggle(true, 0, auth);
    await f.engine.note(
      "지원사업 신청 내일까지 해야 해",
      { agentId: "private", messageId: "reference" },
      auth,
    );
    expect((await f.engine.state(auth, true)).current).toMatchObject({
      dueDate: "2026-12-05",
      reason: "deadline",
      source: { kind: "conversation", agentId: "private", messageId: "reference" },
    });
    expect((await f.engine.state(auth, false)).current).toBeNull();
    await f.engine.note("지원사업 신청 완료했어", { agentId: "private" }, auth);
    expect((await f.engine.state(auth, true)).current).toBeNull();
    expect(await readFile(join(f.home, "proactive-suggestions-v1.json"), "utf8")).not.toContain(
      "지원사업",
    );
  } finally {
    await f.engine.close();
    await removeTempDir(f.home);
  }
});

test("anchors relative memory to the saved date and does not re-offer dismissed items after restart", async () => {
  const f = await createFixture();
  let restarted: ProactiveSuggestions | undefined;
  try {
    f.setMemory({
      revision: 1,
      enabled: true,
      entries: [
        {
          key: "지원 일정",
          text: "지원사업 신청 내일까지 해야 해",
          updatedAt: new Date(nowDate()).toISOString(),
          source: { kind: "settings" },
        },
      ],
    });
    f.day();
    await f.engine.toggle(true, 0, auth);
    const shown = await f.engine.state(auth, true);
    expect(shown.current).toMatchObject({
      dueDate: "2026-12-05",
      source: { kind: "memory", key: "지원 일정" },
    });
    await f.engine.dismiss(shown.current!.id, shown.revision, auth);
    await f.engine.close();
    restarted = f.make();
    await restarted.tick();
    expect((await restarted.state(auth, true)).current).toBeNull();
  } finally {
    await f.engine.close();
    await restarted?.close();
    await removeTempDir(f.home);
  }
});

test("uses current blocked project evidence, skips completed work, and suppresses resolved recommendations", async () => {
  const f = await createFixture();
  try {
    const completion = (state: "blocked" | "retired") =>
      ({
        state,
        task: { id: state, updatedAt: new Date(nowDate()).toISOString() },
      }) as NonNullable<PersistedWorkspaceRecord["taskCompletion"]>;
    f.rows.push(
      {
        workspaceId: "old",
        projectId: "project",
        displayName: "Finished",
        title: null,
        workspacePurpose: "task",
        taskCompletion: completion("retired"),
      },
      {
        workspaceId: "active",
        projectId: "project",
        displayName: "API review",
        title: null,
        workspacePurpose: "task",
        taskCompletion: completion("blocked"),
      },
    );
    await f.engine.toggle(true, 0, auth);
    expect((await f.engine.state(auth, true)).current).toMatchObject({
      title: "API review",
      reason: "blocked",
      source: { kind: "workspace", workspaceId: "active" },
    });
    f.rows[1]!.taskCompletion = completion("retired");
    await f.engine.tick();
    expect((await f.engine.state(auth, true)).current).toBeNull();
  } finally {
    await f.engine.close();
    await removeTempDir(f.home);
  }
});

test("migrates the old topic catalog without replaying suggestions or changing private follow-ups", async () => {
  const f = await createFixture();
  try {
    await writeFile(
      join(f.home, "proactive-suggestions-v1.json"),
      JSON.stringify({
        revision: 7,
        enabled: true,
        cues: [],
        dismissed: [],
        offered: [],
        nextOfferAt: 0,
        publicEnabled: true,
        publicTopics: [{ topic: "ir" }],
        publicFindings: [],
        publicNextCheckAt: 1,
        current: { reason: "public-opportunity" },
      }),
    );
    expect(await f.engine.state(auth, true)).toMatchObject({
      enabled: true,
      revision: 7,
      publicEnabled: false,
      current: null,
    });
    await expect(f.engine.togglePublic(true, 7, auth)).rejects.toThrow("coordinator");
    await f.engine.note("IR 피드백 받을 곳 알아봐야 해", { agentId: "lead" }, auth);
    await f.engine.tick();
    expect((await f.engine.state(auth, true)).current).toBeNull();
  } finally {
    await f.engine.close();
    await removeTempDir(f.home);
  }
});

function interests(...texts: string[]): OwnerMemorySnapshot {
  return {
    revision: 1,
    enabled: true,
    entries: texts.map((text) => ({
      key: text,
      text,
      updatedAt: "2024-01-03T10:00:00Z",
      source: { kind: "settings" },
    })),
  };
}
test("background review is opt-in and deduplicates old memories across restarts and reordered snapshots", async () => {
  const review = vi.fn(async (request: Initiative) => {
    expect(await request.current()).toBe(true);
    await request.reserve();
  });
  const f = await createFixture(review);
  try {
    f.setMemory(interests("새 관찰을 좋아해", "오래된 필름 카메라가 좋아"));
    const e = f.engine;
    await e.toggle(true, 0, auth);
    await e.check();
    expect(review).not.toHaveBeenCalled();
    await e.configureReview("root", true, (await e.state(auth, true)).revision, auth);
    await Promise.all([e.check(), e.check()]);
    expect(review).toHaveBeenCalledTimes(1);
    await e.close();
    const next = f.make();
    f.day();
    f.setMemory(interests("오래된 필름 카메라가 좋아", "새 관찰을 좋아해"));
    await next.check();
    expect(review).toHaveBeenCalledTimes(1);
    f.advance(11); // 21:00: new information is eligible even late at night.
    f.setMemory(interests("새로 이사를 준비하고 있어"));
    await next.check();
    expect(review).toHaveBeenCalledTimes(2);
    f.advance(13);
    await next.check();
    expect(review).toHaveBeenCalledTimes(2);
    f.setMemory(interests("마라톤 준비를 시작했어"));
    await next.check();
    expect(review).toHaveBeenCalledTimes(3);
    f.setMemory(interests("다음 여행은 기차로 갈래"));
    await next.check();
    expect(review).toHaveBeenCalledTimes(4);
    f.advance(7 * 24);
    await next.check();
    expect(review).toHaveBeenCalledTimes(5);
    await next.close();
  } finally {
    await removeTempDir(f.home);
  }
});
test("revocation prevents handoff and provider failure cannot create a retry loop", async () => {
  let revoke = true;
  const review = vi.fn(async (request: Initiative) => {
    if (revoke) await f.engine.toggle(false, (await f.engine.state(auth, true)).revision, auth);
    await request.reserve();
    throw Error("provider failed");
  });
  const f = await createFixture(review);
  try {
    f.setMemory(interests("겨울 캠핑을 좋아해"));
    const enable = async () =>
      f.engine.configureReview("root", true, (await f.engine.state(auth, true)).revision, auth);
    await enable();
    await expect(f.engine.check()).rejects.toThrow("changed");
    revoke = false;
    await enable();
    await expect(f.engine.check()).rejects.toThrow("provider failed");
    f.day();
    await f.make().check();
    expect(review).toHaveBeenCalledTimes(2);
  } finally {
    await removeTempDir(f.home);
  }
});

test("an explicit off prevents a concurrent first-run default and persists on restart", async () => {
  const f = await createFixture(async () => {});
  try {
    await f.engine.toggle(false, 0, auth);
    await expect(f.engine.configureReview("root", true, 0, auth)).rejects.toThrow("Reload");
    expect(await f.make().state(auth, true)).toMatchObject({
      revision: 1,
      reviewEnabled: false,
      enabled: false,
    });
  } finally {
    await removeTempDir(f.home);
  }
});

test("distinguishes actionable closeout from retrying cleanup and clears stale briefing cards", async () => {
  const review = vi.fn(async (_request: Initiative) => {});
  const f = await createFixture(review);
  try {
    const completion = {
      state: "blocked",
      task: { id: "same", updatedAt: new Date(nowDate()).toISOString() },
    } as NonNullable<PersistedWorkspaceRecord["taskCompletion"]>;
    f.rows.push({
      workspaceId: "active",
      projectId: "project",
      displayName: "Studio",
      title: null,
      workspacePurpose: "task",
      taskCompletion: completion,
    });
    const e = f.engine;
    await e.toggle(true, 0, auth);
    await e.configureReview("root", true, (await e.state(auth, true)).revision, auth);
    await e.check();
    expect(review).toHaveBeenCalledWith(
      expect.objectContaining({ reason: "blocked", workspaceId: "active" }),
    );
    completion.reason = TASK_IN_USE;
    await e.check();
    expect((await e.state(auth, true)).current).toBeNull();
    expect(review).toHaveBeenCalledTimes(1);
    f.day();
    completion.reason = undefined;
    completion.inventoryPending = true;
    completion.task.id = "second";
    await e.check();
    expect((await e.state(auth, true)).current).toBeNull();
    expect(review).toHaveBeenCalledTimes(1);
  } finally {
    await f.engine.close();
    await removeTempDir(f.home);
  }
});

test("a legacy offer timer and a silent review do not block a second commitment", async () => {
  const reviews: string[] = [];
  const f = await createFixture(async (req) => {
    await req.reserve();
    reviews.push(req.title);
  });
  try {
    await writeFile(
      join(f.home, "proactive-suggestions-v1.json"),
      JSON.stringify({
        enabled: true,
        revision: 1,
        reviewAnchor: "root",
        cues: [],
        dismissed: [],
        offered: [],
        current: null,
        nextOfferAt: tomorrow,
        reviewedAt: nowDate(),
      }),
    );
    f.advance(13);
    for (const title of ["내일까지 여행 숙소 예약해야 해", "내일까지 사진 전시 신청해야 해"]) {
      await f.engine.note(title, { agentId: "root" }, auth);
      await f.engine.check();
    }
    expect(reviews).toEqual(["내일까지 여행 숙소 예약해야 해", "내일까지 사진 전시 신청해야 해"]);
  } finally {
    await f.engine.close();
    await removeTempDir(f.home);
  }
});

test("batches notes and suppresses repeat findings and restart bursts without losing new evidence", async () => {
  const requests: Initiative[] = [];
  const f = await createFixture(async (req) => {
    await req.reserve();
    requests.push(req);
  });
  try {
    await f.engine.configureReview("root", true, 0, auth);
    f.setMemory(interests(...Array.from({ length: 30 }, (_, i) => "여행 후보 지역 " + i)));
    await f.engine.check();
    expect(requests[0]?.topics).toHaveLength(30);
    const send = requests[0]!.publish!;
    expect(await send("열차 14시 출발.\n\n열차 14시 출발!")).toBe("열차 14시 출발.");
    expect(await send("NO_UPDATE")).toBe("");
    expect(await send("**NO_UPDATE**.")).toBe("");
    expect(await send("Owner-enabled personal check-in.\n\nPrivate notes")).toBe("");
    expect(await send("consolidate_own_memory skipped")).toBe("");
    expect(await send('<neko-personal-memory version="1">\n\nprivate')).toBe("");
    expect(await send('{"ticket":"private"}')).toBe("");
    await f.engine.close();
    const next = f.make();
    for (let i = 0; i < 8; i++) {
      f.setMemory(interests("다음에 갈 산 " + i));
      await next.check();
    }
    expect(requests).toHaveLength(3);
    expect(await requests[1]!.publish!("**열차** 14시 출발!")).toBe("");
    expect(await requests[2]!.publish!("열차 14시 출발.\n\n열차 15시 출발.")).toBe(
      "열차 15시 출발.",
    );
    f.advance(0.5);
    await next.check();
    expect(requests).toHaveLength(4);
    await next.toggle(false, (await next.state(auth, true)).revision, auth);
    expect(await requests[3]!.publish!("새 소식")).toBe("");
    await next.close();
  } finally {
    await removeTempDir(f.home);
  }
});

test("legacy topic placeholders cannot initiate research until a real fact replaces them", async () => {
  const review = vi.fn(async (request: Initiative) => {
    await request.reserve();
  });
  const f = await createFixture(review);
  try {
    const snapshot = interests("여러 차례 대화한 주제는 ‘기차여행’입니다.");
    const note = snapshot.entries[0]!;
    note.source = { kind: "conversation", agentId: "root" };
    note.key = "Topic · 기차여행";
    f.setMemory(snapshot);
    await f.engine.toggle(true, 0, auth);
    await f.engine.configureReview("root", true, (await f.engine.state(auth, true)).revision, auth);
    await f.engine.check();
    expect(review).not.toHaveBeenCalled();
    note.text = "기차여행을 갈 때는 바다를 볼 수 있는 노선을 좋아해";
    f.setMemory({ ...snapshot, revision: 2 });
    f.day();
    await f.engine.check();
    expect(review).toHaveBeenCalledTimes(1);
  } finally {
    await f.engine.close();
    await removeTempDir(f.home);
  }
});
