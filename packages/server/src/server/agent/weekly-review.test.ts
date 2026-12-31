import { expect, test } from "vitest";
import { createTempDir, removeTempDir } from "../../test-utils/temp-dir.js";
import { ProactiveSuggestions, type Initiative } from "./proactive-suggestions.js";
import { reviewPrompt } from "./coordinator-review.js";
import { originalDigest } from "./memory-consolidation.js";
import { withOwnerMemory } from "./owner-memory.js";
const week = 7 * 86400000;
const auth = () => true;
const key = "시각 검수";
const observation = "화면을 만들 때 기존 화면과 결과를 비교해서 누락을 확인한다.";
async function fixture() {
  const home = await createTempDir("neko-weekly-");
  let now = new Date(2026, 10, 3, 10).getTime();
  const texts = new Map<string, string>();
  const requests: Initiative[] = [];
  const memory = { enabled: true, revision: 1, entries: [] };
  const make = () =>
    new ProactiveSuggestions({
      home,
      now: () => now,
      memory: async () => memory,
      workspaces: async () => [],
      readFacts: (refs) =>
        refs.flatMap((r) => {
          const text = texts.get(r.messageId);
          return text && originalDigest({ ...r, text }) === r.originalDigest
            ? [{ ...r, text }]
            : [];
        }),
      review: async (request) => {
        await request.reserve("active");
        requests.push(request);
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
    e,
    make,
    requests,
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
    const r = f.requests[0]!;
    expect(r.reason).toBe("weekly");
    const prompt = String(reviewPrompt(r, "Sunny", "weekly-id"));
    expect(prompt).toContain("consolidate_own_memory");
    expect(prompt).not.toContain("pipeline/auto");
    expect(prompt).not.toContain("<neko-personal-memory");
    const decision = {
      ticket: r.weekly!.request.ticket,
      action: "create" as const,
      key,
      observation,
      sources: [0, 1],
    };
    expect(() => f.e.resolveWeek("worker", decision)).toThrow();
    expect(await f.e.resolveWeek("active", decision)).toEqual({ saved: true });
    expect(f.e.resolveWeek("active", decision)).toBeUndefined();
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
    await next.check();
    const offer = f.requests[1]!.weekly!;
    expect(
      await next.resolveWeek("active", {
        ticket: offer.request.ticket,
        action: "correct",
        sources: [0],
        key,
      }),
    ).toEqual({ saved: true });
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
    await f.e.check();
    f.texts.clear();
    expect(
      await f.e.resolveWeek("active", {
        ticket: f.requests[0]!.weekly!.request.ticket,
        action: "create",
        key,
        observation,
        sources: [0, 1],
      }),
    ).toEqual({ saved: false });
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
      const ticket = f.requests[0]!.weekly!.request.ticket;
      await f.e.resolveWeek("active", {
        ticket,
        action: "create",
        key,
        observation,
        sources: [0, 1],
      });
      f.advance();
      if (confirm) {
        await f.add("지난주에 화면을 비교해서 검수한 방식이 좋았어");
        await f.e.check();
        await f.e.resolveWeek("active", {
          ticket: f.requests[1]!.weekly!.request.ticket,
          action: "refine",
          key,
          sources: [0],
        });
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
