import {
  ProjectRetrospectiveStore,
  type RetrospectiveSnapshot,
} from "./project-retrospective-store.js";
import { join } from "node:path";
import { expect, test, onTestFinished, vi } from "vitest";
import { createTempDir } from "../../test-utils/temp-dir.js";
import { createTestLogger } from "../../test-utils/test-logger.js";
import { openDaemonDatabase } from "../database/index.js";
import { LocalMemoryCatalog, localMemorySchema } from "./local-memory-catalog.js";
import { LocalEmbeddings } from "./local-embeddings.js";
import { OwnerMemory, parseOwnerMemoryCommand } from "./owner-memory.js";
import { rankMemory } from "./memory-recall.js";
import { crossRank } from "./memory-vectors.js";
import { projectObservations } from "./project-observations.js";

async function fixture() {
  const home = await createTempDir("inference-");
  const db = openDaemonDatabase({
    path: join(home, "memory.db"),
    modules: [localMemorySchema],
    logger: createTestLogger(),
  });
  const warn = vi.fn();
  const catalog = new LocalMemoryCatalog(db, warn);
  let now = Date.now();
  const memory = new OwnerMemory(home, () => now, catalog);
  onTestFinished(() => {
    db.close();
    expect(warn).not.toHaveBeenCalled();
  });
  const accept = () => true;
  const capture = async (text: string, agentId: string) => {
    now += 1000;
    await memory.captureFromConversation(text, accept, { agentId, messageId: String(now) });
  };
  const review = () => memory.consolidateCandidates("compaction", accept, "a");
  const history = () =>
    db.read((sql) =>
      sql.all("SELECT confidence,observation FROM local_memory_inferences ORDER BY version"),
    );
  return {
    memory,
    catalog,
    accept,
    capture,
    review,
    history,
    advance: () => {
      now += 301000;
    },
  };
}
test("combines separate workflow contexts and preserves both sources", async () => {
  const { memory, catalog, capture, review } = await fixture();
  await capture("항상 빌드 전에 테스트해줘", "a");
  expect(await review()).toBe(0);
  await capture("항상 배포 전에 검증해줘", "b");
  expect(await review()).toBe(1);
  const note = (await memory.read()).entries[0];
  expect(note.text).toContain("빌드·배포");
  expect(catalog.inference(note)).toMatchObject({
    confidence: "moderate",
    evidence: [{ agentId: "a" }, { agentId: "b" }],
  });
  expect(await review()).toBe(0);
});
test("requires new independent evidence to revise an inference, protects manual edits, purges history on removal", async () => {
  const { memory, accept, capture, review, history } = await fixture();
  for (const id of ["a", "b"]) await capture("짧은 답변이 좋아", id);
  expect(await review()).toBe(1);
  for (const id of ["a", "b"]) await capture("자세한 설명이 좋아", id);
  expect(await review()).toBe(0);
  await capture("자세한 설명이 좋아", "c");
  expect(await review()).toBe(1);
  expect(history()).toMatchObject([{ confidence: "moderate" }, { confidence: "high" }]);
  await memory.apply({ kind: "remove", key: "Reply length" }, accept);
  expect(history()).toEqual([]);
  await memory.apply({ kind: "save", key: "Reply length", text: "personal choice" }, accept);
  for (const id of ["a", "b", "c"]) await capture("짧은 답변이 좋아", id);
  expect(await review()).toBe(0);
  expect((await memory.read()).entries[0].text).toBe("personal choice");
});
test("contradictory statements do not turn into knowledge", async () => {
  const { capture, review, history } = await fixture();
  await capture("짧은 답변이 좋아", "a");
  await capture("자세한 설명이 좋아", "b");
  expect(await review()).toBe(0);
  expect(history()).toEqual([]);
});
test("project patterns disappear on replacement and repeated evidence counts once", () => {
  const note = (id: string, lesson: string, report: string) => ({
    id,
    lesson,
    evidenceIds: [report],
    approvedAt: 1,
    createdAt: 0,
  });
  const first = note("a", "Check launch signature for production", "r1");
  const second = note("b", "Verify launch signature when updating", "r2");
  expect(projectObservations([first, second])).toMatchObject({
    observations: [{ confidence: "moderate", sourceIds: ["a", "b"] }],
  });
  expect(projectObservations([first, { ...second, evidenceIds: ["r1"] }])).toEqual({});
  expect(projectObservations([first, { ...second, supersededBy: "c" }])).toEqual({});
  expect(projectObservations([first, second], new Set(["c"]))).toEqual({});
});
const docs = Array.from({ length: 10 }, (_, i) => ({
  locator: String(i),
  text: "test " + i,
  updated: i,
}));
function similarities(n: number) {
  return {
    vectors: Array.from({ length: n }, (_, i) => {
      const v = new Float32Array(384);
      v[i] = 1;
      return v;
    }),
    scores: Array(n).fill(0.6),
  };
}
test("limits the pair model to eight ranked hits and keeps fallback scores", async () => {
  const base = similarities(10);
  const rerank = vi.fn(async (_q: string, passages: string[]) =>
    Float32Array.from(passages.map((_, i) => (i === 1 ? 8 : -5))),
  );
  const model = { embed: async () => null, rerank };
  await crossRank(model, docs.slice(0, 3), "test", similarities(3));
  expect(rerank).not.toHaveBeenCalled();
  const result = await crossRank(model, docs, "test", base);
  expect(rerank.mock.calls[0][1]).toHaveLength(8);
  expect(rankMemory("test", docs, (d) => d, result)[0].item.locator).toBe("8");
  expect(await crossRank({ ...model, rerank: async () => null }, docs, "test", base)).toBe(base);
});
const worker = process.env.NEKO_TEST_MEMORY_WORKER;
test.runIf(worker)(
  "real cross-encoder distinguishes capital from a water bill in Korean",
  async () => {
    const model = new LocalEmbeddings(worker!, vi.fn());
    onTestFinished(() => model.close());
    const result = await model.rerank("대한민국의 수도는 어디인가요?", [
      "대한민국의 수도 요금은 사용량에 따라 결정됩니다.",
      "대한민국의 수도는 서울입니다.",
      "부산은 항구 도시입니다.",
      "서울은 한국의 수도다.",
    ]);
    expect(result?.length).toBe(4);
    expect(result![1]).toBeGreaterThan(result![0] + 2);
    expect(result![3]).toBeGreaterThan(result![2]);
  },
  20000,
);

test("synthesized project conclusions require independent active sources and the selected Lead", async () => {
  const { catalog } = await fixture();
  const store = new ProjectRetrospectiveStore(
    join(await createTempDir("project-insights-"), "memory.json"),
    catalog,
  );
  const memory = ["one", "two"].map((id) => ({
    id,
    lesson: "test " + id,
    createdAt: 1,
    approvedAt: 2,
    evidenceIds: [id],
  }));
  const entries = memory.map(({ id, approvedAt }) => ({ id, approvedAt, project: "project" }));
  catalog.projects(entries);
  const snapshot: RetrospectiveSnapshot = {
    config: { enabled: true, ownerAgentId: "lead", intervalMinutes: 1440 },
    nextRunAt: null,
    pending: null,
    memory,
  };
  store.saveConclusion("project", "lead", "duplicate", [memory[0], memory[0]], 3);
  expect(store.conclusion("project", "lead", snapshot)).toEqual({});
  store.saveConclusion("project", "lead", "linked", memory, 3);
  expect(store.conclusion("project", "lead", snapshot)).toMatchObject({
    inferredConclusion: { text: "linked", confidence: "moderate", sourceIds: ["one", "two"] },
  });
  expect(store.conclusion("project", "other", snapshot)).toEqual({});
  expect(store.conclusion("foreign", "lead", snapshot)).toEqual({});
  catalog.projects(entries.slice(0, 1));
  expect(store.conclusion("project", "lead", snapshot)).toEqual({});
});

test("a private restore pins the previous value and clears automatic history", async () => {
  const { memory, capture, review, history, accept } = await fixture();
  for (const id of ["a", "b"]) await capture("짧은 답변이 좋아", id);
  await review();
  const prior = (await memory.read()).entries[0];
  for (const id of ["a", "b", "c"]) await capture("자세한 설명이 좋아", id);
  await review();
  expect(parseOwnerMemoryCommand("/memory restore Reply length")).toEqual({ restore: prior.key });
  const command = { restore: prior.key };
  await expect(memory.applyCommand(command, () => false, { agentId: "a" })).rejects.toThrow();
  await memory.applyCommand(command, accept, { agentId: "a" });
  expect((await memory.read()).entries[0]).toMatchObject({
    text: prior.text,
    source: { kind: "settings" },
  });
  expect(history()).toEqual([]);
  for (const id of ["a", "b", "c"]) await capture("자세한 설명이 좋아", id);
  expect(await review()).toBe(0);
});

test("lead consolidation combines evidence and preserves the preceding observation on a supported correction", async () => {
  const { memory, accept, capture, history, catalog, advance } = await fixture();
  const offer = async () => {
    const request = await memory.prepareSynthesis("lead", await memory.read(), accept);
    if (!request) throw Error("Missing synthesis request");
    return request;
  };
  await capture("영상 검수 단계에서 프레임 속도는 24로 맞추자", "a");
  await capture("영상 검수 단계에서 프레임 속도는 24로 유지하고 자막도 보자", "b");
  const first = await offer();
  const key = "영상 검수";
  await expect(
    memory.resolveSynthesis("other", { action: "skip", ticket: first.ticket, sources: [] }),
  ).rejects.toThrow();
  const create = {
    ticket: first.ticket,
    key,
    action: "create" as const,
    sources: [0, 1],
    observation: "영상 검수 단계에서 프레임 속도는 24로 유지하고 자막도 확인한다.",
  };
  expect(await memory.resolveSynthesis("lead", create)).toEqual({ saved: true });
  advance();
  await capture("영상 검수 단계에서 프레임 속도는 이제부터 30으로 변경해", "b");
  const second = await offer();
  expect(second.related[0]?.key).toBe(key);
  const correction = {
    ...create,
    action: "correct" as const,
    ticket: second.ticket,
    sources: [1, 2],
    observation: "영상 검수 단계에서 프레임 속도는 30으로 변경하고 자막도 확인한다.",
  };
  expect(await memory.resolveSynthesis("lead", correction)).toEqual({ saved: true });
  expect(history()).toHaveLength(2);
  const current = (await memory.read()).entries;
  expect(current).toHaveLength(1);
  expect(catalog.previousInference(current[0])).toBe(create.observation);
  expect(catalog.inference(current[0])?.evidence).toHaveLength(3);
  advance();
  await capture("영상 검수 단계에서 프레임 속도는 원본과 일치시켜줘", "a");
  const third = await offer();
  await expect(
    memory.resolveSynthesis("lead", {
      ...correction,
      ticket: third.ticket,
      sources: [2, 3],
      observation: "영상 검수 단계에서 프레임 속도는 99로 변경한다.",
    }),
  ).rejects.toThrow();
  expect(history()).toHaveLength(2);
});

test("manual edits invalidate offers and deleted or credential evidence cannot be reused", async () => {
  const { memory, accept, capture } = await fixture();
  await capture("편집 도구 설정에서 자막을 흰색으로 맞춰줘", "a");
  await capture("편집 도구 설정에서 자막을 중앙에 맞춰줘", "b");
  const offer = await memory.prepareSynthesis("a", await memory.read(), accept);
  expect(offer?.evidence).toHaveLength(2);
  await memory.apply({ kind: "save", key: "자막", text: "수동으로 관리하는 자막 설정" }, accept);
  await expect(
    memory.resolveSynthesis("a", { ticket: offer!.ticket, action: "skip", sources: [] }),
  ).rejects.toThrow(/changed/);
  await memory.forgetCandidates(accept);
  await capture("편집 도구 설정에서 API 키는 fakeToken", "a");
  await capture("편집 도구 설정에서 자막을 오른쪽으로", "a");
  expect(await memory.prepareSynthesis("a", await memory.read(), accept)).toBeUndefined();
});

test.runIf(worker)(
  "real local embeddings and pair scoring support paraphrases without merging an unrelated video request",
  { timeout: 30000 },
  async () => {
    const { ConversationConsolidator } = await import("./memory-consolidation.js");
    const model = new LocalEmbeddings(worker!, vi.fn());
    try {
      const engine = new ConversationConsolidator(Date.now, model);
      const snapshot = { enabled: true, revision: 0, entries: [] };
      const lines = [
        "코드를 합치기 전에 회귀 테스트를 돌려줘",
        "영상은 가로 비율로 만들어줘",
        "머지 전에는 테스트로 기존 기능이 깨지는지 확인해줘",
      ];
      for (const [i, text] of lines.entries())
        engine.observe({ agentId: "lead", messageId: String(i), text, at: Date.now() + i });
      const offer = await engine.prepare("lead", snapshot, () => true);
      expect(offer?.evidence.map((e) => e.text)).toEqual([lines[0], lines[2]]);
    } finally {
      model.close();
    }
  },
);

test("slow semantic ranking is reused on a subsequent turn without issuing a stale ticket or a second model job", async () => {
  const { ConversationConsolidator } = await import("./memory-consolidation.js");
  let release!: () => void;
  const gate = new Promise<void>((resolve) => {
    release = resolve;
  });
  const embed = vi.fn(async () => {
    await gate;
    return null;
  });
  const engine = new ConversationConsolidator(Date.now, { embed });
  const snapshot = { revision: 0, entries: [], enabled: true };
  const eligible = () => true;
  for (const [i, text] of [
    "영상 편집 검수는 원본 해상도를 지켜줘",
    "영상 편집 검수는 자막도 확인해",
  ].entries())
    engine.observe({ agentId: "old", messageId: String(i), at: Date.now() + i, text });
  engine.stage(snapshot);
  expect(await engine.prepare("old", snapshot, eligible, 5)).toBeUndefined();
  release();
  const offer = await engine.prepare("next", snapshot, eligible);
  expect(offer?.evidence.length).toBe(2);
  expect(embed).toHaveBeenCalledTimes(1);
  expect(engine.owns("old", offer!.ticket)).toBe(false);
  expect(engine.owns("next", offer!.ticket)).toBe(true);
  engine.clear();
  expect(engine.owns("next", offer!.ticket)).toBe(false);
});

test("evidence strength changes with corroboration and age; related notes precede unrelated items", async () => {
  const { notebookInsights } = await import("./memory-insights.js");
  const { withOwnerMemory } = await import("./owner-memory.js");
  const now = Date.now();
  const notes = ["타임라인 검수", "타임라인 영상", "외부 회의", "오래된 기록"].map((key) => ({
    key,
    text: key + " 정보",
    source: { kind: "conversation" as const, agentId: "a" },
    updatedAt: new Date(now).toISOString(),
  }));
  const insights = notebookInsights(
    notes,
    (n) => ({
      confidence: "moderate",
      evidence: ["a", "b", "b"].map((agentId, i) => ({
        agentId,
        messageId: n.key + i,
        at: now - (n.key === "오래된 기록" ? 100 : 1) * 86400000,
      })),
    }),
    now,
  );
  expect(insights[0]).toMatchObject({
    strength: "strong",
    evidence: 3,
    related: ["타임라인 영상"],
  });
  expect(insights[3].strength).toBe("aging");
  const snapshot = { revision: 2, enabled: true, entries: notes };

  const result = String(
    withOwnerMemory("검수", snapshot, "검수", undefined, undefined, undefined, insights),
  );
  expect(result.indexOf("타임라인 영상")).toBeGreaterThan(0);
  expect(result.indexOf("타임라인 영상")).toBeLessThan(result.indexOf("외부 회의"));
  expect(result).not.toContain("오래된 기록");
  expect(
    String(
      withOwnerMemory("기록", snapshot, "오래된 기록", undefined, undefined, undefined, insights),
    ),
  ).toContain("needsConfirmation");
});

test("history previews exclude conflicting values, protected text, duplicates and the pause/deletion boundary", async () => {
  const { historyReview } = await import("./memory-insights.js");
  const { inferAutomaticOwnerPreferences } = await import("./owner-memory.js");
  const lines = [
    "내 취미는 여행이야",
    "제 취미는 여행입니다",
    "내 이름은 하나야",
    "내 이름은 둘이야",
    "나는 웹 개발자야",
    "저는 웹 개발자입니다",
    "내 비밀번호는 secret",
    "내 비밀번호는 secret",
  ];
  const rows = lines.map((text, i) => ({
    agent: "lead",
    id: String(i),
    kind: "user_message",
    at: i + 1,
    text,
  }));
  const review = historyReview(rows, [], 2, inferAutomaticOwnerPreferences);
  expect(review.candidates.map((c) => c.key)).toEqual(["Occupation"]);
  expect(JSON.stringify(review)).not.toContain("secret");
  expect(
    historyReview([rows[4], rows[4]], [], 0, inferAutomaticOwnerPreferences).candidates,
  ).toEqual([]);
});
test("answer quality checks distinguish agreement, different quantities and uncertainty", async () => {
  const { historyReview } = await import("./memory-insights.js");
  const notes = [
    {
      key: "프레임",
      text: "기준 24",
      updatedAt: new Date(1).toISOString(),
      source: { kind: "settings" as const },
    },
  ];
  const rows = [
    "프레임은 몇이야?",
    "24",
    "프레임은 몇이야?",
    "30",
    "프레임이 뭐였지?",
    "모르겠어요",
  ].map((text, index) => ({
    text,
    agent: "a",
    at: index + 2,
    kind: index % 2 ? "assistant_message" : "user_message",
    id: String(index),
  }));
  expect(historyReview(rows, notes, 0, () => []).quality).toEqual({
    matched: 1,
    conflict: 1,
    unclear: 1,
  });
});

test("reconfirmation strengthens the same observation without duplicating its version", async () => {
  const { memory, capture, review, catalog, history } = await fixture();
  for (let i = 0; i < 2; i++) {
    await capture("짧은 답변이 좋아", "a");
    await capture("짧은 답변이 좋아", "b");
    await review();
  }
  const inference = catalog.inference((await memory.read()).entries[0]);
  expect(inference?.evidence).toHaveLength(4);
  expect(inference?.confidence).toBe("high");
  expect(history()).toHaveLength(1);
});
