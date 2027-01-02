import { expect, test, vi } from "vitest";
import { createTempDir, removeTempDir } from "../../test-utils/temp-dir.js";
import { ProactiveSuggestions, type Initiative } from "./proactive-suggestions.js";
import { generateWeeklyReview } from "./memory-provider.js";
import type { WeeklyOffer } from "./weekly-review.js";
import type { Decision } from "./memory-consolidation.js";
import { originalDigest } from "./memory-consolidation.js";
import { withOwnerMemory } from "./owner-memory.js";
const week = 7 * 86400000;
const auth = () => true;
const key = "시각 검수";
const observation = "화면을 만들 때 기존 화면과 결과를 비교해서 누락을 확인한다.";
import type { DailyOutput, DailyTurn } from "./daily-review.js";
import type { Hit } from "./linked-memory.js";
async function fixture(daily = false) {
  const maintainMemory = vi.fn(async (_anchor: string, active: () => boolean) => {
    expect(active()).toBe(true);
  });
  const hits: Hit[] = [];
  const reflect = vi.fn(
    async (_turns: DailyTurn[]): Promise<DailyOutput | undefined> => ({
      notes: [{ kind: "correction", text: "기존 화면과 비교하는 단계가 빠졌다.", sources: [0] }],
    }),
  );
  const home = await createTempDir("neko-weekly-");
  let now = new Date(2026, 10, 3, 10).getTime();
  const texts = new Map<string, string>();
  const requests: WeeklyOffer["request"][] = [];
  const chat: Initiative[] = [];
  const decide = vi.fn(
    async (): Promise<Omit<Decision, "ticket"> | undefined> => ({
      action: "create",
      key,
      observation,
      sources: [0, 1],
    }),
  );
  const memory = { enabled: true, revision: 1, entries: [] };
  const make = () =>
    new ProactiveSuggestions({
      home,
      now: () => now,
      memory: async () => memory,
      workspaces: async () => [],
      references: async () => hits,
      readTurns: daily
        ? (refs) =>
            refs.flatMap((ref) => {
              const request = texts.get(ref.messageId);
              return request && originalDigest({ ...ref, text: request }) === ref.originalDigest
                ? [{ ref, request }]
                : [];
            })
        : undefined,
      maintainMemory,
      reviewDaily: daily ? async (_, turns) => reflect(turns) : undefined,
      readFacts: (refs) =>
        refs.flatMap((r) => {
          const text = texts.get(r.messageId);
          return text && originalDigest({ ...r, text }) === r.originalDigest
            ? [{ ...r, text }]
            : [];
        }),
      review: async (request) => {
        await request.reserve("active");
        chat.push(request);
      },
      reviewWeekly: async (anchor, request) => {
        expect(anchor).toBe("root");
        requests.push(request);
        return decide();
      },
    });
  const e = make();
  await e.configureReview("root", true, 0, auth);
  const add = async (text: string, anchor = "root") => {
    const id = String(texts.size);
    texts.set(id, text);
    await e.feedback(anchor, "active", id, text, auth);
  };
  const feedback = async () => {
    await add("디자인하기 전에 기존 화면을 먼저 검토해 줘");
    await add("지난번에도 기존 화면을 안 보고 만들어서 디자인이 달라졌어");
  };
  return {
    home,
    maintainMemory,
    reflect,
    hits,
    now: () => now,
    e,
    make,
    requests,
    decide,
    chat,
    add,
    feedback,
    texts,
    memory,
    advance: (ms = week) => {
      now += ms;
    },
  };
}
test("coaching learns only from owner evidence, survives a model handoff and is withdrawn on reversal", async () => {
  const f = await fixture();
  try {
    await f.feedback();
    await f.e.check();
    expect(f.requests).toHaveLength(0);
    f.advance();
    await Promise.all([f.e.check(), f.e.check()]);
    expect(f.requests).toHaveLength(1);
    expect(f.chat).toHaveLength(0);
    expect(JSON.stringify(f.requests)).not.toMatch(
      /ticket|consolidate_own_memory|neko-personal-memory/,
    );
    await f.e.close();
    const next = f.make();
    const guidance = await next.coaching("root");
    expect(guidance).toEqual([{ key, text: observation, trial: true }]);
    expect(await next.coaching("other")).toBeUndefined();
    expect(
      String(
        withOwnerMemory(
          "작업",
          f.memory,
          "작업",
          "Sunny",
          undefined,
          undefined,
          [],
          undefined,
          guidance,
        ),
      ),
    ).toContain(observation);
    f.advance(3600000);
    f.texts.set("later", "이제 이 비교 절차는 빼줘. 지금 작업에는 방해돼");
    await next.feedback("root", "successor", "later", f.texts.get("later")!, auth);
    await next.check();
    expect(f.requests).toHaveLength(1);
    f.advance();
    f.decide.mockResolvedValueOnce({ action: "correct", key, sources: [0] });
    await next.check();
    expect(await next.coaching("root")).toEqual([]);
    f.advance();
    await next.check();
    expect(f.requests).toHaveLength(2);
  } finally {
    await removeTempDir(f.home);
  }
});
test("requires independent evidence, rejects removed sources and stops on opt-out", async () => {
  const f = await fixture();
  try {
    await f.add("동일한 의견을 여러 번 중복 전송했어");
    await f.add("동일한 의견을 여러 번 중복 전송했어");
    await f.add("권한을 항상 자동으로 변경해 줘");
    await f.add("다른 대화에서 온 전혀 다른 의견이야", "another");
    f.advance();
    await f.e.check();
    expect(f.requests).toHaveLength(0);
    await f.feedback();
    f.decide.mockImplementationOnce(async () => {
      f.texts.clear();
      return { action: "create", key, observation, sources: [0, 1] };
    });
    await f.e.check();
    expect(await f.e.coaching("root")).toEqual([]);
    await f.e.configureReview("root", false, 1, auth);
    await f.feedback();
    f.advance();
    await f.e.check();
    expect(f.requests).toHaveLength(1);
    expect(await f.e.coaching("root")).toBeUndefined();
  } finally {
    await removeTempDir(f.home);
  }
});
test.each([true, false])(
  "requires fresh confirmation to retain a trial, confirm=%s",
  async (confirm) => {
    const f = await fixture();
    try {
      await f.feedback();
      f.advance();
      await f.e.check();
      f.advance();
      if (confirm) {
        await f.add("지난주에 화면을 비교해서 검수한 방식이 좋았어");
        f.decide.mockResolvedValueOnce({ action: "refine", key, sources: [0] });
        await f.e.check();
      }
      f.advance(week * 2);
      expect(await f.e.coaching("root")).toEqual(
        confirm ? [{ key, text: observation, trial: false }] : [],
      );
    } finally {
      await removeTempDir(f.home);
    }
  },
);

test.each(["offline", "empty", "invalid"])(
  "a %s review keeps the same evidence for a delayed retry after restart",
  async (reason) => {
    const f = await fixture();
    try {
      await f.feedback();
      f.advance();
      f.decide.mockImplementationOnce(async () => {
        if (reason === "offline") throw Error("offline");
        if (reason === "invalid") return { action: "create", key, observation, sources: [0, 0] };
        return undefined;
      });
      await f.e.check();
      await f.e.close();
      const next = f.make();
      await next.check();
      expect(f.requests).toHaveLength(1);
      expect(await next.coaching("root")).toEqual([]);
      f.advance(6 * 3600000);
      await next.check();
      expect(f.requests).toHaveLength(2);
      expect(f.requests[1]).toEqual(f.requests[0]);
      expect(await next.coaching("root")).toEqual([{ key, text: observation, trial: true }]);
      expect(f.chat).toHaveLength(0);
    } finally {
      await removeTempDir(f.home);
    }
  },
);
test("feedback during inference is retained for the next week and skip closes only this interval", async () => {
  const f = await fixture();
  try {
    await f.feedback();
    f.advance();
    f.decide.mockImplementationOnce(async () => {
      await f.add("다음에는 모바일 화면에서 먼저 확인해 줘");
      await f.add("모바일 확인을 빠뜨려서 글자가 또 잘렸어");
      return { action: "skip", sources: [] };
    });
    await f.e.check();
    f.advance(6 * 3600000);
    await f.e.check();
    expect(f.requests).toHaveLength(1);
    f.advance();
    await f.e.check();
    expect(f.requests[1]?.evidence.map((x) => x.text)).toEqual([
      "다음에는 모바일 화면에서 먼저 확인해 줘",
      "모바일 확인을 빠뜨려서 글자가 또 잘렸어",
    ]);
  } finally {
    await removeTempDir(f.home);
  }
});
test("weekly inference uses an ephemeral small model without tools or chat tickets", async () => {
  const f = await fixture();
  try {
    await f.feedback();
    f.advance();
    await f.e.check();
    const answer = { action: "skip", sources: [] };
    const manager = {
      createAgent: vi.fn(async () => ({ id: "private-review" })),
      runAgent: vi.fn(async (_agent: string, _prompt: string) => ({
        finalText: JSON.stringify(answer),
      })),
      closeAgent: vi.fn(async () => {}),
      deleteAgentState: vi.fn(async () => {}),
    };
    const listModels = vi.fn(async () => [
      { provider: "claude", id: "claude-haiku", label: "haiku" },
      { provider: "codex", id: "gpt-5-mini", label: "mini" },
    ]);
    expect(
      await generateWeeklyReview(
        manager as unknown as Parameters<typeof generateWeeklyReview>[0],
        { listModels },
        { provider: "codex", cwd: f.home },
        f.requests[0]!,
        auth,
      ),
    ).toEqual(answer);
    expect(manager.createAgent).toHaveBeenCalledWith(
      expect.objectContaining({
        provider: "codex",
        model: "gpt-5-mini",
        internal: true,
        toolPolicy: { preapproved: [], unmatched: "deny" },
      }),
      undefined,
      expect.objectContaining({ persistSession: false }),
    );
    expect(manager.runAgent.mock.calls[0]?.[1]).not.toMatch(
      /consolidate_own_memory|ticket|personal preference/,
    );
    expect(manager.closeAgent).toHaveBeenCalled();
  } finally {
    await removeTempDir(f.home);
  }
});

test("daily review includes short responses once across restart and supplies weekly context", async () => {
  const f = await fixture(true);
  try {
    await f.add("두 번째로");
    await f.feedback();
    f.advance(86400000 - 1);
    await f.e.check();
    expect(f.reflect).not.toHaveBeenCalled();
    f.advance(1);
    await Promise.all([f.e.check(), f.e.check()]);
    await f.make().check();
    expect(f.reflect).toHaveBeenCalledTimes(1);
    expect(f.maintainMemory).toHaveBeenCalledTimes(1);
    expect(f.maintainMemory.mock.calls[0]?.[0]).toBe("root");
    expect(f.reflect.mock.calls[0]?.[0][0]?.request).toBe("두 번째로");
    f.advance(6 * 86400000);
    await f.make().check();
    expect(f.requests[0]?.daily).toHaveLength(1);
    expect(f.requests[0]?.evidence).toHaveLength(2);
    expect(f.reflect).toHaveBeenCalledTimes(1);
  } finally {
    await removeTempDir(f.home);
  }
});
test("shared memory supports daily review without chat, but withdrawn context cannot coach", async () => {
  const f = await fixture(true);
  try {
    f.advance(100);
    f.hits.push({
      key: "디자인",
      lead: "lead",
      text: "기존 화면과 비교하는 단계가 빠졌다.",
      host: "",
      updatedAt: new Date(f.now()).toISOString(),
      score: 1,
      aging: false,
    });
    f.advance(86400000);
    await f.e.check();
    expect(f.reflect).toHaveBeenCalledTimes(1);
    f.hits.length = 0;
    f.advance();
    await f.e.check();
    expect(f.requests).toHaveLength(0);
    await f.feedback();
    await f.e.check();
    expect(f.requests).toHaveLength(1);
    expect(f.requests[0]?.daily).toBeUndefined();
  } finally {
    await removeTempDir(f.home);
  }
});
test("failed daily review retains evidence with a persistent cooldown", async () => {
  const f = await fixture(true);
  try {
    await f.feedback();
    f.reflect.mockResolvedValueOnce(undefined);
    f.advance(86400000);
    await f.e.check();
    f.advance(6 * 3600000 - 1);
    await f.make().check();
    expect(f.reflect).toHaveBeenCalledTimes(1);
    f.advance(1);
    await f.make().check();
    expect(f.reflect).toHaveBeenCalledTimes(2);
    expect(f.reflect.mock.calls[1]).toEqual(f.reflect.mock.calls[0]);
  } finally {
    await removeTempDir(f.home);
  }
});
