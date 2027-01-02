import { AutomaticHandoff } from "./automatic-handoff.js";
import { generateHandoff, memoryGenerator } from "./memory-provider.js";
import { HANDOFF_TURN_TOKENS, memoryTokens, memoryTokenBudget } from "./memory-budget.js";
import { timelineSchema } from "./timeline/index.js";
import { credentialLabel, containsCredential } from "./memory-facts.js";
import {
  decisionExcerpt,
  ConversationConsolidator,
  eligibleExcerpt,
  synthesisToolResult,
} from "./memory-consolidation.js";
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

async function fixture(model?: import("./local-embeddings.js").Embedder) {
  const home = await createTempDir("inference-");
  const db = openDaemonDatabase({
    path: join(home, "memory.db"),
    modules: [localMemorySchema, timelineSchema],
    logger: createTestLogger(),
  });
  const warn = vi.fn();
  const catalog = new LocalMemoryCatalog(db, warn, model);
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
    db,
    home,
    restart: () => new OwnerMemory(home, () => now, catalog),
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
  expect(await review()).toBe(1);
  await capture("항상 배포 전에 검증해줘", "b");
  expect(await memory.consolidateCandidates("compaction", () => true, "b")).toBe(1);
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
  expect((await memory.context(["a", "b"])).insights[0]).toMatchObject({
    previous: create.observation,
  });
  expect((await memory.recall("영상")).insights?.[0]).not.toHaveProperty("previous");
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

  const result = String(withOwnerMemory("검수", snapshot, "검수", undefined, undefined, insights));
  expect(result).toContain('"relatedTo":"타임라인 검수"');
  expect(result.indexOf("타임라인 영상")).toBeGreaterThan(0);
  expect(result).not.toContain("외부 회의");
  expect(result).not.toContain("오래된 기록");
  expect(
    String(withOwnerMemory("기록", snapshot, "오래된 기록", undefined, undefined, insights)),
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

test("restore owner evidence after personalization across restart, without trusting arbitrary timeline rows", async () => {
  const { memory, db, catalog, restart, accept } = await fixture();
  const texts = ["영상 편집 검수는 원본 해상도를 지켜줘", "영상 편집 검수는 자막도 확인해"];
  for (const [i, text] of texts.entries())
    await memory.captureFromConversation(text, accept, { agentId: "lead", messageId: String(i) });
  db.write((sql) => {
    sql.exec(
      "INSERT INTO timeline_scopes(id,agent_id,epoch,next_seq,min_seq,active_count,active_max_seq_end,retirement_count) VALUES (1,'lead','epoch',91,1,90,90,0)",
    );
    for (let i = 0; i < 90; i++)
      sql.run(
        "INSERT INTO timeline_rows(scope_id,seq_start,seq_end,span_start,identity_live,turn_trigger,item_type,client_message_id,row) VALUES(1,?,?,1,0,0,'user_message',?,?)",
        i + 1,
        i + 1,
        String(i),
        JSON.stringify({
          item: {
            type: "user_message",
            clientMessageId: String(i),
            text: texts[i] ?? "another question",
            confirmedPlainUserText: i === 3,
          },
        }),
      );
  });
  const restored = restart();
  const offer = await restored.prepareSynthesis("lead", await restored.read(), accept);
  expect(offer?.evidence.map((e) => e.text)).toEqual(texts);
  const ref = { agentId: "lead", messageId: "0", at: 1 };
  expect(catalog.admittedExcerpts([ref])).toEqual([]);
  expect(catalog.admittedExcerpts([{ ...ref, messageId: "3" }])).toHaveLength(1);
  const check = async () => {
    const fresh = restart();
    expect(await fresh.prepareSynthesis("lead", await fresh.read(), accept)).toBeUndefined();
  };
  for (const change of [
    "row=json_set(row,'$.item.text','영상 편집 검수는 바뀐 내용이다')",
    "row=json_set(row,'$.item.source','agent')",
    "retired_by=1",
    "client_message_id='1'",
  ]) {
    db.write((sql) =>
      sql.exec(
        "SAVEPOINT evidence_check; UPDATE timeline_rows SET " +
          change +
          " WHERE seq_start=1; RELEASE evidence_check;",
      ),
    );
    await check();
    db.write((sql) =>
      sql.run(
        "UPDATE timeline_rows SET retired_by=NULL,client_message_id='0',row=? WHERE seq_start=1",
        JSON.stringify({ item: { clientMessageId: "0", text: texts[0] } }),
      ),
    );
  }
});
test("a follow-up preserves a single-use offer and equivalent negative phrasing supports short replies", async () => {
  const snapshot = { enabled: true, revision: 0, entries: [] };
  const engine = new ConversationConsolidator(Date.now);
  for (const [i, text] of [
    "나는 답변을 길게 쓰지 말아 줬으면 좋겠어",
    "나는 답변을 간결하게 정리해 주는 걸 선호해",
  ].entries())
    engine.observe({ agentId: "lead", messageId: String(i), at: Date.now() + i, text });
  const offer = await engine.prepare("lead", snapshot, () => true);
  expect(offer).toBeDefined();
  expect(await engine.prepare("lead", snapshot, () => true)).toBeUndefined();
  const decision = {
    ticket: offer!.ticket,
    action: "create" as const,
    key: "답변 길이",
    observation: "사용자는 간결한 답변을 선호한다",
    sources: [0, 1],
  };
  expect((await engine.validate("lead", decision, snapshot))?.inference.evidence).toHaveLength(2);
  await expect(engine.validate("lead", decision, snapshot)).rejects.toThrow();
});
test("opposite reply lengths cannot be merged even when both requests are affirmative", async () => {
  const snapshot = { enabled: true, revision: 0, entries: [] };
  const engine = new ConversationConsolidator(Date.now);
  for (const [i, text] of [
    "사용자는 짧은 답변을 선호한다",
    "사용자는 자세한 답변을 선호한다",
  ].entries())
    engine.observe({ agentId: "lead", messageId: String(i), at: Date.now() + i, text });
  const offer = await engine.prepare("lead", snapshot, () => true);
  await expect(
    engine.validate(
      "lead",
      {
        ticket: offer!.ticket,
        action: "create",
        key: "답변 길이",
        observation: "사용자는 간결한 답변을 선호한다",
        sources: [0, 1],
      },
      snapshot,
    ),
  ).rejects.toThrow("Conflicting evidence");
});

test("owner preferences converge across a restart without treating a one-off request as evidence", async () => {
  const { capture, accept, restart, catalog } = await fixture();
  await capture("이번만 답변을 길게 쓰지 말아줘", "a");
  await capture("나는 답변을 길게 쓰지 말아 줬으면 좋겠어", "a");
  const restored = restart();
  expect(await restored.consolidateCandidates("conversation", accept, "a")).toBe(1);
  await restored.captureFromConversation("나는 답변을 간결하게 정리해 주는 걸 선호해", accept, {
    agentId: "a",
    messageId: "another",
  });
  expect(await restored.consolidateCandidates("conversation", accept, "a")).toBe(0);
  const notes = (await restart().read()).entries;
  expect(notes).toHaveLength(1);
  expect(notes[0].key).toBe("Reply length");
  expect(catalog.inference(notes[0])?.evidence).toHaveLength(2);
});

function seedHistory(
  db: ReturnType<typeof openDaemonDatabase>,
  agent: string,
  scope: number,
  messages: string[],
  start = 1,
) {
  db.write((sql) => {
    sql.run(
      "INSERT OR IGNORE INTO timeline_scopes(id,agent_id,epoch,next_seq,min_seq,active_count,active_max_seq_end,retirement_count) VALUES (?,?,'epoch',201,1,200,200,0)",
      scope,
      agent,
    );
    messages.forEach((text, i) => {
      const seq = start + i,
        id = agent + "-" + seq;
      const item = {
        type: "user_message",
        text,
        clientMessageId: id,
        confirmedPlainUserText: !text.startsWith("난"),
        source: text.startsWith("저는") ? "agent" : undefined,
      };
      sql.run(
        "INSERT INTO timeline_rows(scope_id,seq_start,seq_end,span_start,identity_live,turn_trigger,item_type,client_message_id,row) VALUES(?,?,?,1,0,0,'user_message',?,?)",
        scope,
        seq,
        seq,
        id,
        JSON.stringify({ timestamp: new Date(Date.now() - 86400000 + seq).toISOString(), item }),
      );
    });
  });
}
test("incremental recovery spans old segments, skips conflicts and resumes without a model turn", async () => {
  const { db, memory, accept, restart, catalog } = await fixture();
  seedHistory(db, "a", 1, [
    "나는 깔끔한 UI를 선호해",
    "짧은 답변이 좋아",
    "나는 서울에 살아",
    "저는 서울에 살아",
    "난 서울에 살아",
    ...Array<string>(60).fill("확인"),
  ]);
  seedHistory(db, "b", 2, [
    "나는 미니멀 디자인을 선호해",
    "자세한 설명이 좋아",
    "나는 토큰이 sk-testtesttest라고 했어",
  ]);
  seedHistory(db, "other", 3, ["나는 서울에 살아", "나는 서울에 살아"]);
  const scan = vi.spyOn(catalog, "recoveryPage");
  await Promise.all([
    memory.recoverHistory(["a", "b"], accept),
    memory.recoverHistory(["a", "b"], accept),
  ]);
  const notes = (await memory.read()).entries;
  expect(notes.map((n) => n.key)).toEqual(["Interface style", "Home city"]);
  expect(catalog.inference(notes[1])?.evidence.map((e) => e.messageId)).toEqual(["a-3"]);
  expect(catalog.inference(notes[0])?.evidence.map((e) => e.agentId)).toEqual(["a", "b"]);
  expect((await memory.context(["a", "b"])).recovery).toMatchObject({
    examined: 68,
    saved: 2,
    conflicts: 1,
  });
  const second = restart();
  scan.mockClear();
  await second.recoverHistory(["a", "b"], accept);
  expect(scan.mock.calls[0][1]?.seq).toBe(65);
  expect((await second.read()).revision).toBe(2);
  seedHistory(db, "b", 2, ["나는 서울에 살아"], 4);
  await second.recoverHistory(["a", "b"], accept);
  expect((await second.read()).entries).toHaveLength(2);
  expect(catalog.inference(notes[1])?.evidence).toHaveLength(2);
  await second.apply({ kind: "remove", key: "Home city" }, accept);
  await second.forgetCandidates(accept, "Home city");
  const third = restart();
  await third.recoverHistory(["a", "b"], accept);
  expect((await third.read()).entries.map((n) => n.key)).toEqual(["Interface style"]);
});
test("recovery respects disabled notebooks, retired evidence, revocation and manual edits", async () => {
  const { db, memory, accept, catalog } = await fixture();
  seedHistory(db, "a", 1, [
    "나는 서울에 살아",
    "나는 서울에 살아",
    "짧은 답변이 좋아",
    "짧은 답변이 좋아",
  ]);
  db.write((sql) => sql.exec("UPDATE timeline_rows SET retired_by=8 WHERE seq_start=1"));
  await memory.apply({ kind: "save", key: "Reply length", text: "직접 입력한 내용" }, accept);
  const scan = vi.spyOn(catalog, "recoveryPage");
  await memory.recoverHistory(["a"], () => false);
  expect(scan).not.toHaveBeenCalled();
  await memory.recoverHistory(["a"], accept);
  expect((await memory.read()).entries.map((n) => n.text)).toEqual([
    "직접 입력한 내용",
    "거주 지역 · 서울",
  ]);
  expect(
    catalog.inference((await memory.read()).entries[1])?.evidence.map((e) => e.messageId),
  ).toEqual(["a-2"]);
  await memory.apply({ kind: "toggle", enabled: false }, accept);
  scan.mockClear();
  await memory.recoverHistory(["a"], accept);
  expect(scan).not.toHaveBeenCalled();
});
test("a durable decision retains its rationale without copying the conversation", async () => {
  const { capture, memory, accept } = await fixture();
  await capture("항상 용량 때문에 이전 빌드를 정리해줘", "a");
  await capture("앞으로 SSD 여유를 위해 지난 빌드도 정리하자", "a");
  expect(await memory.consolidateCandidates("conversation", accept, "a")).toBe(1);
  expect((await memory.read()).entries[0].text).toContain("저장 공간");
});

test("checkpointed final full page is promoted after interruption, never before reading the end", async () => {
  const { db, catalog, memory, restart, accept } = await fixture();
  seedHistory(db, "a", 1, [
    "짧은 답변이 좋아",
    "나는 짧은 답변이 좋아",
    ...Array<string>(62).fill("확인"),
  ]);
  const original = catalog.recoveryPage.bind(catalog);
  const scan = vi
    .spyOn(catalog, "recoveryPage")
    .mockImplementationOnce(original)
    .mockImplementationOnce(() => {
      throw Error("temporary read failure");
    });
  await expect(memory.recoverHistory(["a"], accept)).rejects.toThrow("temporary read failure");
  expect((await memory.read()).entries).toHaveLength(0);
  const restored = restart();
  await restored.recoverHistory(["a"], accept);
  expect(scan.mock.calls.at(-1)?.[1]?.seq).toBe(64);
  expect((await restored.read()).entries[0]?.key).toBe("Reply length");
});

test("past decisions remain scoped, relevant, and retractable without becoming permanent preferences", async () => {
  const { db, memory, accept, restart } = await fixture();
  const reason = "렌더 해상도 때문에 자막 위치는 아래로 옮기기로 결정했어";
  seedHistory(db, "a", 1, [reason, "렌더 해상도 때문에 비밀번호는 abcd1234로 결정했어"]);
  await memory.recoverHistory(["a"], accept);
  const store = restart();
  const snapshot = await store.read();
  expect(snapshot.entries).toEqual([]);
  expect((await store.context(["a"])).recovery?.experiences).toBe(1);
  const query = "렌더 해상도 관련해서 뭐라고 했지?";
  expect(await store.recallExperience(query, ["b"], snapshot)).toBeUndefined();
  expect(await store.recallExperience("자막 편집", ["a"], snapshot)).toBeUndefined();
  const match = await store.recallExperience(query, ["a"], snapshot);
  expect(match?.text).toBe(reason);
  const { withOwnerMemory } = await import("./owner-memory.js");
  expect(
    withOwnerMemory(query, snapshot, query, undefined, undefined, undefined, [], match),
  ).toContain(reason);
  db.write((sql) => sql.exec("UPDATE timeline_rows SET retired_by=7 WHERE seq_start=1"));
  expect(await store.recallExperience(query, ["a"], snapshot)).toBeUndefined();
});

const decisionPair = [
  "영상 편집에서는 빠른 장면 전환이 중요하다고 생각해",
  "나는 영상 편집할 때 장면 전환이 빠른 스타일을 선호해",
];
function pairModel(score = 5) {
  return {
    embed: vi.fn(async (texts: string[]) => texts.map(() => Float32Array.of(1, 0))),
    rerank: vi.fn(async (_query: string, texts: string[]) =>
      Float32Array.from(texts.map(() => score)),
    ),
  };
}
test("historical synthesis follows authorized handoff, not a global timeline, and survives restart without repeating", async () => {
  const model = pairModel();
  const { memory, db, accept, restart } = await fixture(model);
  seedHistory(db, "old", 1, [decisionPair[0]]);
  seedHistory(db, "new", 2, [decisionPair[1]]);
  await memory.recoverHistory(["old", "new"], accept);
  const restored = restart();
  const offer = await restored.prepareSynthesis("new", await restored.read(), accept, [
    "old",
    "new",
  ]);
  expect(offer?.evidence.map((x) => x.text)).toEqual(decisionPair);
  expect(offer?.instruction).toContain("Historical evidence");
  await expect(
    restored.resolveSynthesis("new", {
      ticket: offer!.ticket,
      action: "create",
      key: "영상 편집",
      observation: "영상 편집에서는 빠른 장면 전환을 선호한다",
      sources: [0, 1],
    }),
  ).resolves.toEqual({ saved: true });
  const next = restart();
  await next.recoverHistory(["old", "new"], accept);
  expect(
    await next.prepareSynthesis("new", await next.read(), accept, ["old", "new"]),
  ).toBeUndefined();
  expect((await next.read()).entries).toHaveLength(1);
});
test("strong embeddings cannot override weak cross-encoder support or one-off requests", async () => {
  const model = pairModel(-5);
  const { memory, db, accept } = await fixture(model);
  seedHistory(db, "a", 1, [...decisionPair, "이번에는 영상 편집에서 빠른 장면 전환으로 하자"]);
  await memory.recoverHistory(["a"], accept);
  await memory.recoverHistory(["a"], accept);
  expect(model.rerank).toHaveBeenCalledTimes(1);
  expect(await memory.prepareSynthesis("a", await memory.read(), accept)).toBeUndefined();
});
test("retiring a source between historical offer and response invalidates the write", async () => {
  const { memory, db, accept } = await fixture(pairModel());
  seedHistory(db, "a", 1, decisionPair);
  await memory.recoverHistory(["a"], accept);
  const offer = await memory.prepareSynthesis("a", await memory.read(), accept);
  expect(offer).toBeDefined();
  db.write((sql) => sql.exec("UPDATE timeline_rows SET retired_by=9 WHERE seq_start=1"));
  await expect(
    memory.resolveSynthesis("a", {
      ticket: offer!.ticket,
      action: "create",
      key: "영상 편집",
      observation: "영상 편집에서는 빠른 장면 전환을 선호한다",
      sources: [0, 1],
    }),
  ).rejects.toThrow("expired");
  expect((await memory.read()).entries).toHaveLength(0);
});
test.runIf(worker)(
  "packaged multilingual model retrieves the durable editing decision",
  { timeout: 30000 },
  async () => {
    const model = new LocalEmbeddings(worker!, vi.fn());
    const { memory, db, accept } = await fixture(model);
    try {
      seedHistory(db, "a", 1, [...decisionPair, "오케이 그러면 업데이트 끝나고 다시 시작하자"]);
      await memory.recoverHistory(["a"], accept);
      const offer = await memory.prepareSynthesis("a", await memory.read(), accept);
      expect(offer?.evidence.map((x) => x.text)).toEqual(decisionPair);
      await expect(
        memory.resolveSynthesis("a", {
          ticket: offer!.ticket,
          action: "create",
          key: "영상 편집",
          observation: "영상 편집에서는 빠른 장면 전환을 선호한다",
          sources: [0, 1],
        }),
      ).resolves.toEqual({ saved: true });
      expect((await memory.read()).entries[0].key).toBe("영상 편집");
    } finally {
      model.close();
    }
  },
);

test("a missed history tool call survives restart and handoff, skip is final", async () => {
  const { memory, db, restart, advance, accept } = await fixture(pairModel());
  seedHistory(db, "old", 1, decisionPair);
  await memory.recoverHistory(["old"], accept);
  const first = await memory.prepareSynthesis("old", await memory.read(), accept);
  expect(first).toBeDefined();
  const next = restart();
  const snapshot = await next.read();
  expect(await next.prepareSynthesis("new", snapshot, accept, ["old", "new"])).toBeUndefined();
  advance();
  expect(await next.prepareSynthesis("new", snapshot, accept, ["new"])).toBeUndefined();
  const retry = await next.prepareSynthesis("new", snapshot, accept, ["old", "new"]);
  expect(retry?.evidence).toEqual(first!.evidence);
  expect(retry?.ticket).not.toBe(first!.ticket);
  await expect(
    next.resolveSynthesis("old", { action: "skip", ticket: first!.ticket, sources: [] }),
  ).rejects.toThrow();
  await next.resolveSynthesis("new", { action: "skip", ticket: retry!.ticket, sources: [] });
  for (let i = 0; i < 7; i++) advance();
  const final = restart();
  await final.recoverHistory(["old", "new"], accept);
  expect(await final.prepareSynthesis("new", snapshot, accept, ["old", "new"])).toBeUndefined();
  expect((await final.context(["old", "new"])).pending).toBe(0);
});
test("missed live synthesis is retried with fresh evidence and stops after two retries", async () => {
  const { memory, db, restart, advance, accept } = await fixture(pairModel());
  seedHistory(db, "a", 1, decisionPair);
  for (const [i, text] of decisionPair.entries())
    await memory.captureFromConversation(text, accept, { agentId: "a", messageId: "a-" + (i + 1) });
  const snapshot = await memory.read();
  const first = await memory.prepareSynthesis("a", snapshot, accept);
  expect(first).toBeDefined();
  advance();
  const second = await restart().prepareSynthesis("a", snapshot, accept);
  expect(second?.evidence).toEqual(first!.evidence);
  advance();
  expect(await restart().prepareSynthesis("a", snapshot, accept)).toBeUndefined();
  for (let i = 0; i < 6; i++) advance();
  const third = await restart().prepareSynthesis("a", snapshot, accept);
  expect(third?.evidence).toEqual(first!.evidence);
  for (let i = 0; i < 7; i++) advance();
  expect(await restart().prepareSynthesis("a", snapshot, accept)).toBeUndefined();
});
test("a retired message cannot be used for a recovered synthesis retry", async () => {
  const { memory, db, restart, advance, accept } = await fixture(pairModel());
  seedHistory(db, "a", 1, decisionPair);
  await memory.recoverHistory(["a"], accept);
  expect(await memory.prepareSynthesis("a", await memory.read(), accept)).toBeDefined();
  db.write((sql) => sql.exec("UPDATE timeline_rows SET retired_by=8 WHERE seq_start=1"));
  advance();
  expect(await restart().prepareSynthesis("a", await memory.read(), accept)).toBeUndefined();
});

test("the same pair cannot restart through history after the live request is skipped", async () => {
  const { memory, db, restart, advance, accept } = await fixture(pairModel());
  seedHistory(db, "a", 1, decisionPair);
  for (const [i, text] of decisionPair.entries())
    await memory.captureFromConversation(text, accept, { agentId: "a", messageId: "a-" + (i + 1) });
  await memory.recoverHistory(["a"], accept);
  const offer = await memory.prepareSynthesis("a", await memory.read(), accept);
  expect(offer?.instruction).not.toContain("Historical evidence");
  await memory.resolveSynthesis("a", { ticket: offer!.ticket, action: "skip", sources: [] });
  advance();
  const next = restart();
  await next.recoverHistory(["a"], accept);
  expect(await next.prepareSynthesis("a", await next.read(), accept)).toBeUndefined();
});
test("a recovered request can actually save and is recalled on the following turn", async () => {
  const { memory, db, restart, advance, accept } = await fixture(pairModel());
  seedHistory(db, "a", 1, decisionPair);
  await memory.recoverHistory(["a"], accept);
  expect(await memory.prepareSynthesis("a", await memory.read(), accept)).toBeDefined();
  advance();
  const next = restart();
  const retry = await next.prepareSynthesis("a", await next.read(), accept);
  const observation = "영상 편집에서는 빠른 장면 전환을 선호한다";
  expect(
    await next.resolveSynthesis("a", {
      action: "create",
      ticket: retry!.ticket,
      key: "영상 편집",
      sources: [0, 1],
      observation,
    }),
  ).toEqual({ saved: true });
  const restored = restart();
  const { withOwnerMemory } = await import("./owner-memory.js");
  expect(withOwnerMemory("영상 편집", await restored.read(), "영상 편집")).toContain(observation);
  expect((await restored.context(["a"])).pending).toBe(0);
});

const improvement = [
  "응 나는 개선을 하려는거지 덮어씌우려는게아니야",
  "좋아 개선하자 그부분의 구멍을 매울수있게",
  "개선해야하는 부분같은데",
];
const summaries = [
  "기존 구조를 덮어씌우거나 교체하기보다, 있는 구조의 구멍을 메우며 개선하는 방식을 선호한다.",
  "기존 구조를 덮어씌우지 않고, 있는 구조의 구멍을 메우는 방식으로 개선하는 것을 선호한다.",
];
async function verifyImprovement(
  model: LocalEmbeddings | ReturnType<typeof pairModel>,
  index: number,
) {
  const { memory, capture, accept, catalog, restart } = await fixture(model);
  for (const line of improvement) await capture(line, "lead");
  const offer = await vi.waitFor(
    async () => {
      const pending = await memory.prepareSynthesis("lead", await memory.read(), accept);
      if (!pending) throw Error("Waiting for the local ranking worker");
      return pending;
    },
    { timeout: 10000, interval: 100 },
  );
  expect(offer?.evidence.map((x) => x.text)).toEqual(improvement);
  const result = await memory.resolveSynthesis("lead", {
    ticket: offer!.ticket,
    action: "create",
    key: "개선 방식",
    observation: summaries[index],
    sources: index === 0 ? [0, 1] : [0, 1, 2],
  });
  expect(result.saved).toBe(true);
  const entries = (await restart().read()).entries;
  expect(entries).toHaveLength(1);
  expect(entries[0].text).toBe(summaries[index]);
  expect(catalog.inference(entries[0])?.evidence).toHaveLength(2);
}
test.each([0, 1])(
  "retains the two supporting clauses despite a vague follow-up (%i)",
  async (index) => {
    const model = pairModel();
    model.rerank.mockImplementation(async (query, passages) =>
      Float32Array.from(
        passages.map((p) => (query === summaries[index] && p === improvement[2] ? -5 : 4)),
      ),
    );
    await verifyImprovement(model, index);
  },
);
test.runIf(worker)(
  "installed model consolidates both Korean contrast forms with exact attribution",
  { timeout: 30000 },
  async () => {
    const model = new LocalEmbeddings(worker!, vi.fn());
    try {
      for (const i of [0, 1]) await verifyImprovement(model, i);
    } finally {
      model.close();
    }
  },
);
test.each([
  ["이제부터는 기존 구조를 덮어씌우는 방식으로 바꿔줘", summaries[0], [0, 1]],
  ["개선하지 말고 기존 구조를 덮어씌우는 방식을 선호해", summaries[1], [0, 1, 2]],
  [improvement[2], "기존 구조를 개선하지 않고, 덮어씌우는 방식을 선호한다.", [0, 1]],
  [improvement[2], summaries[1], [0, 0]],
  [improvement[2], summaries[1], [0, 5]],
  ["기존 구조를 3개로 나눠서 개선해줘", summaries[1], [0, 1]],
] as const)("rejects reversals or unsupported selection %#", async (last, observation, sources) => {
  const engine = new ConversationConsolidator(Date.now, pairModel());
  const snapshot = { enabled: true, revision: 0, entries: [] };
  for (const [i, text] of [improvement[0], improvement[1], last].entries())
    engine.observe({ agentId: "lead", messageId: String(i), text, at: Date.now() + i });
  const offer = await engine.prepare("lead", snapshot, () => true);
  expect(offer?.evidence).toHaveLength(3);
  await expect(
    engine.validate(
      "lead",
      {
        ticket: offer!.ticket,
        action: "create",
        key: "개선 방식",
        observation,
        sources: [...sources],
      },
      snapshot,
    ),
  ).rejects.toThrow();
});

test("an in-flight ranking job cannot hide a later reversal", async () => {
  const model = pairModel();
  const gate = Promise.withResolvers<void>();
  model.embed.mockImplementationOnce(async (texts) => {
    await gate.promise;
    return texts.map(() => Float32Array.of(1, 0));
  });
  const snapshot = { enabled: true, revision: 0, entries: [] };
  const engine = new ConversationConsolidator(Date.now, model);
  function observe(text: string, i: number) {
    engine.observe({ agentId: "lead", messageId: String(i), text, at: Date.now() + i });
    engine.stage(snapshot);
  }
  observe("일반 답변은 간결하게 작성해줘", 0);
  observe("나는 간결한 답변을 선호하고 있어", 1);
  await Promise.resolve();
  expect(model.embed).toHaveBeenCalledOnce();
  observe("앞으로는 답변을 자세하게 작성해줘", 2);
  const next = engine.prepare("lead", snapshot, () => true);
  gate.resolve();
  const offer = await next;
  expect(offer?.evidence).toHaveLength(3);
  await expect(
    engine.validate(
      "lead",
      {
        ticket: offer!.ticket,
        action: "create",
        sources: [0, 1],
        key: "답변 길이",
        observation: "간결한 답변을 선호한다",
      },
      snapshot,
    ),
  ).rejects.toThrow("Insufficient semantic support");
});

test("extracts a stated decision from a long question, never the question, reversal or secret", async () => {
  const decision = "나는 여행 계획은 기차 이동을 선호해.";
  const long = "배경 설명이 길어지는 상황이야. ".repeat(20) + decision + " 다른 일정도 가능할까?";
  expect(decisionExcerpt(long)).toBe(decision);
  expect(decisionExcerpt("여행할 때는 기차 이동이 더 편해 어떻게 생각해?")).toBe(
    "여행할 때는 기차 이동이 더 편해",
  );
  expect(decisionExcerpt("그녀는 여행할 때 기차 이동을 선호해. 너는 어때?")).toBeUndefined();
  expect(decisionExcerpt("기차가 더 편해? 버스가 더 편해?")).toBeUndefined();
  expect(decisionExcerpt("나는 기차를 선호해?")).toBeUndefined();
  expect(decisionExcerpt(long + " 하지만 이제는 버스가 좋아.")).toBeUndefined();
  expect(decisionExcerpt(long + " password=secret123")).toBeUndefined();
  expect(decisionExcerpt(long + " 저장하지 마")).toBeUndefined();
  const { db, memory, restart, accept } = await fixture();
  seedHistory(db, "a", 1, [long]);
  await memory.recoverHistory(["a"], accept);
  const restored = restart();
  const query = "여행 계획 기차 이동";
  expect((await restored.recallExperience(query, ["a"], await restored.read()))?.text).toBe(
    decision,
  );
  db.write((sql) => sql.run("UPDATE timeline_rows SET retired_by=2 WHERE scope_id=1"));
  expect(await restored.recallExperience(query, ["a"], await restored.read())).toBeUndefined();
});
test("qualified preferences survive questions in live capture and confirmed history", async () => {
  const { db, memory, capture, accept } = await fixture();
  const pair = [
    "나는 깔끔한 UI를 선호해. 어떤 게 나을까?",
    "나는 미니멀 디자인을 선호해. 추천해 줄래?",
  ];
  for (const m of pair) await capture(m, "a");
  await memory.consolidateCandidates("conversation", accept, "a");
  expect((await memory.read()).entries.map((n) => n.key)).toEqual(["Interface style"]);
  seedHistory(db, "b", 2, pair);
  const room = memory.forConversation("b");
  await room.recoverHistory(["b"], accept);
  expect((await room.read()).entries.map((n) => n.key)).toEqual(["Interface style"]);
});
test("history replay and review do not turn repeated questions into subject notes", async () => {
  const { db, memory, accept, restart } = await fixture();
  seedHistory(db, "a", 1, [
    "기차여행을 어디로 갈까?",
    "기차여행은 언제 가면 좋을까?",
    "기차여행에서 무엇을 챙길까?",
  ]);
  db.write((sql) =>
    sql.run(
      "UPDATE timeline_rows SET row=json_set(row,'$.timestamp',?) WHERE seq_start=1",
      new Date(Date.now() - 3 * 86400000).toISOString(),
    ),
  );
  await memory.recoverHistory(["a"], accept);
  expect((await memory.read()).entries).toEqual([]);
  expect((await memory.context(["a"], undefined, true)).review?.candidates).toEqual([]);
  const next = restart();
  await next.recoverHistory(["a"], accept);
  expect((await next.read()).entries).toEqual([]);
});

test("token budgets survive synthesis while credential values remain excluded", async () => {
  for (const line of ["모델 토큰 80M로 시작", "컨텍스트 토큰 512K까지 확대", "model tokens 128k"]) {
    expect(eligibleExcerpt(line)).toBe(true);
  }
  for (const line of [
    "토큰 80M-secret",
    "토큰 512Kxyz",
    "토큰 80M로 시작, API 키: fake12345",
    "토큰 80M, bearer fakevalue",
    "access_token 512K",
    "토큰=512K",
    "token 80M:secret",
    "token 80M.hidden",
    "인증 토큰 512K",
    "access token 80M",
  ]) {
    expect(credentialLabel(line) || containsCredential(line)).toBe(true);
  }
  const { memory, capture, accept } = await fixture();
  await capture("모델 사용량은 토큰 80M로 시작해줘", "a");
  await capture("모델 사용량은 토큰 80M로 시작하고 확인해줘", "b");
  const ticket = (await memory.prepareSynthesis("lead", await memory.read(), accept))!.ticket;
  const decision = {
    action: "create" as const,
    ticket,
    key: "모델 사용량",
    sources: [0, 1],
    observation: "모델 사용량은 토큰 80M로 시작한다.",
  };
  const submit = () => synthesisToolResult(() => memory.resolveSynthesis("lead", decision));
  expect(await submit()).toEqual({ saved: true });
  expect(await submit()).toMatchObject({ saved: false, retry: false });
  expect((await memory.read()).entries).toHaveLength(1);
  await expect(
    synthesisToolResult(async () => {
      throw Error("storage unavailable");
    }),
  ).rejects.toThrow("storage unavailable");
});

test("work recall restores a confirmed decision after compaction, surviving restart but not retirement", async () => {
  const { db, memory, restart } = await fixture();
  seedHistory(db, "a", 1, [
    "이번 초안은 원본 비율을 유지하자",
    "저는 다른 에이전트의 요청",
    "난 미확인 사용자",
    "password: abcdefg",
    "boundary",
  ]);
  seedHistory(db, "b", 2, ["관련 없는 프로젝트 내용"]);
  const input = { agentId: "a", ids: ["a"], query: "다음 결과가 뭐지", pressure: false };
  const snapshot = await memory.read();
  expect(await memory.recallWork({ ...input, query: "전혀 다른 질문" }, snapshot)).toBeUndefined();
  expect((await memory.recallWork({ ...input, pressure: true }, snapshot))?.reason).toBe(
    "checkpoint",
  );
  const mark = (outcome: string) =>
    db.write((sql) =>
      sql.run(
        "UPDATE timeline_rows SET item_type='compaction',row=json_set(row,'$.item',json(?)) WHERE scope_id=1 AND seq_start=5",
        JSON.stringify({ status: "completed", outcome }),
      ),
    );
  mark("failed");
  const fresh = { ...input, query: "정리해줘" };
  expect(await memory.recallWork(fresh, snapshot)).toBeUndefined();
  mark("succeeded");
  const work = await restart().recallWork(fresh, snapshot);
  expect(work).toMatchObject({
    reason: "compaction",
    requests: ["이번 초안은 원본 비율을 유지하자"],
  });
  const { withOwnerMemory, stripOwnerMemory } = await import("./owner-memory.js");
  const checkpoint = {
    progress: "초안 검토 완료",
    nextStep: "색상 대비 확인",
    sessionId: "native",
    savedAt: new Date().toISOString(),
  };
  const attached = await memory.recallWork({ ...fresh, sessionId: "native", checkpoint }, snapshot);
  expect(
    (await memory.recallWork({ ...fresh, sessionId: "other", checkpoint }, snapshot))?.saved,
  ).toBeUndefined();
  expect(
    (
      await memory.recallWork(
        {
          ...fresh,
          sessionId: "native",
          checkpoint: { ...checkpoint, progress: "password: abcdefgh" },
        },
        snapshot,
      )
    )?.saved,
  ).toBeUndefined();
  const prompt = withOwnerMemory(
    "계속",
    snapshot,
    "계속",
    undefined,
    undefined,
    undefined,
    [],
    undefined,
    undefined,
    attached,
  );
  expect(prompt).toContain("원본 비율");
  expect(prompt).toContain("색상 대비 확인");
  expect(stripOwnerMemory(String(prompt))).toBe("계속");
  expect(await memory.recallWork(input, { ...snapshot, enabled: false })).toBeUndefined();
  expect(
    await memory.recallWork(input, { ...snapshot, recoveryAfter: Date.now() }),
  ).toBeUndefined();
  expect(
    (await memory.recallWork({ ...fresh, agentId: "c", ids: ["a", "c"] }, snapshot))?.requests,
  ).toEqual(work?.requests);
  expect(await memory.recallWork({ ...fresh, agentId: "b" }, snapshot)).toBeUndefined();
  seedHistory(db, "a", 1, ["네", "네"], 6);
  expect(await memory.recallWork(fresh, snapshot)).toBeUndefined();
  expect((await memory.recallWork({ ...fresh, query: "계속해줘" }, snapshot))?.requests).toEqual(
    work?.requests,
  );
  db.write((sql) => sql.run("UPDATE timeline_rows SET retired_by=2 WHERE scope_id=1"));
  expect(await memory.recallWork(input, snapshot)).toBeUndefined();
});
test("explicit notebook links resolve aliases and backlinks inside the same notebook only", async () => {
  const { notebookInsights } = await import("./memory-insights.js");
  const entries = ["촬영", "일정", "색상"].map((key, i) => ({
    key,
    text: ["[[일정#날짜|참고]] [[없는 노트]]", "주말", "보라"][i]!,
    updatedAt: new Date().toISOString(),
    source: { kind: "conversation" as const, agentId: "a" },
  }));
  expect(notebookInsights(entries, () => undefined, Date.now()).map((n) => n.related)).toEqual([
    ["일정"],
    ["촬영"],
    [],
  ]);
});

test("short followups retrieve a distant correction via the latest task, not a new subject", async () => {
  const { db, memory, accept, restart } = await fixture();
  const old = "렌더 해상도 때문에 자막 위치는 아래로 옮기기로 결정했어";
  const recent = "렌더 해상도 때문에 자막 위치는 위로 옮기기로 결정했어";
  seedHistory(db, "a", 1, [old, recent, ...Array(18).fill("네"), "렌더 해상도 자막 검수 진행해줘"]);
  await memory.recoverHistory(["a"], accept);
  const store = restart();
  const turn = await store.recallTurn({
    agentId: "a",
    ids: ["a"],
    query: "응 계속해줘",
    pressure: false,
  });
  expect(turn?.query).toContain("렌더 해상도");
  const recall = await store.recallExperience(turn!.query, ["a"], turn!.snapshot);
  expect(recall).toMatchObject({ text: recent, relatedHistory: [{ text: old }] });
  const next = await store.recallTurn({
    agentId: "a",
    ids: ["a"],
    query: "응 제주 여행 계획도 짜줘",
    pressure: false,
  });
  expect(next?.query).toBe("응 제주 여행 계획도 짜줘");
  expect(await store.recallExperience(next!.query, ["a"], next!.snapshot)).toBeUndefined();
});

test("a short correction stays in the shortlist even when long earlier decisions dominate lexical results", async () => {
  const { experience, relatedEpisodes } = await import("./memory-recovery.js");
  const source = Array.from(
    { length: 8 },
    (_, i) =>
      experience({
        agentId: "a",
        messageId: String(i),
        at: i + 1,
        text:
          i === 7
            ? "렌더 해상도 기준은 최신 화면에 맞추기로 결정했어"
            : "렌더 해상도 자막 위치 화면 기준은 아래로 결정했어",
      })!,
  );
  expect(
    relatedEpisodes("렌더 해상도 자막 위치 화면", [...source, ...source]).map((x) => x.messageId),
  ).toEqual(["6", "7", "5", "4", "3", "2"]);
});

test("v2 migration automatically recovers only exact native receipts and resumes past its old cursor", async () => {
  const { db, home, catalog, restart, accept } = await fixture();
  const { writeFile, readFile } = await import("node:fs/promises");
  const { originalDigest } = await import("./memory-consolidation.js");
  const file = join(home, "personal-memory-candidates-v1.json");
  const choice = "렌더 해상도 때문에 자막 위치는 아래로 옮기기로 결정했어";
  const messages = [
    "나는 서울에 살아",
    "나는 서울에 살아",
    choice,
    "이건 나중에 바뀐 내용",
    "저는 다른 에이전트의 지시입니다",
    "비밀번호는 abcdefgh",
    "미확인 자료",
    "승인하지 않은 메시지",
    "이미 삭제한 메시지",
  ];
  seedHistory(db, "a", 1, messages);
  seedHistory(db, "b", 2, [choice]);
  db.write((sql) => {
    sql.run("UPDATE timeline_rows SET row=json_remove(row,'$.item.confirmedPlainUserText')");
    sql.run(
      "UPDATE timeline_rows SET row=json_set(row,'$.item.confirmedPlainUserText',json('false')) WHERE seq_start=8",
    );
    sql.run("UPDATE timeline_rows SET retired_by=1 WHERE seq_start=9");
  });
  const references = messages.flatMap((text, i) => {
    const meta = { agentId: "a", messageId: "a-" + (i + 1), at: Date.now() };
    return i === 6
      ? []
      : [
          {
            ...meta,
            originalDigest: originalDigest({ ...meta, text: i === 3 ? "원래 문장" : text }),
          },
        ];
  });
  await writeFile(
    file,
    JSON.stringify({
      evidence: [],
      lastReviewAt: 0,
      references,
      recovery: {
        extractionVersion: 2,
        after: 0,
        examined: 9,
        saved: 0,
        eligible: 0,
        cursors: [{ agent: "a", seq: 9, epoch: "epoch" }],
        groups: [],
      },
    }),
  );
  const store = restart();
  await store.recoverHistory(["a"], accept);
  expect((await store.read()).entries.map((n) => n.key)).toEqual(["Home city"]);
  expect(
    catalog
      .recoveryPage("a")
      ?.rows.filter((r) => r.text)
      .map((r) => r.text),
  ).toEqual(messages.slice(0, 3));
  expect(catalog.workWindow("b")[0].text).toBeNull();
  expect(
    catalog
      .forConversation("different")
      .workWindow("a")
      .every((r) => !r.text),
  ).toBe(true);
  const query = { agentId: "a", ids: ["a"], pressure: false, query: "계속해줘" };
  expect((await store.recallTurn(query))?.work?.requests).toContain(choice);
  expect((await catalog.historyRows(["a"], 0, false)).filter((r) => r.text)).toHaveLength(3);
  expect(JSON.stringify(catalog.conversationHistory(["a"]))).toContain(choice);
  expect(await readFile(file, "utf8")).not.toContain(choice);
  const scan = vi.spyOn(catalog, "recoveryPage");
  const reopened = restart();
  await reopened.recoverHistory(["a"], accept);
  expect(scan.mock.calls[0][1]?.seq).toBe(8);
  expect((await reopened.read()).revision).toBe(1);
  expect((await reopened.recallTurn(query))?.work?.requests).toContain(choice);
  db.write((sql) =>
    sql.run("UPDATE timeline_rows SET retired_by=2 WHERE scope_id=1 AND seq_start=3"),
  );
  expect((await reopened.recallTurn(query))?.work?.requests ?? []).not.toContain(choice);
  await reopened.apply({ kind: "remove", key: "Home city" }, accept);
  await reopened.forgetCandidates(accept, "Home city");
  await reopened.recoverHistory(["a"], accept);
  expect((await reopened.read()).entries).toEqual([]);
  expect(catalog.workWindow("a").every((r) => !r.text)).toBe(true);
});
test("a receipt cannot admit duplicate IDs, mismatched IDs or a message before forgetting", async () => {
  const { catalog, db } = await fixture();
  const { originalDigest } = await import("./memory-consolidation.js");
  const text = "이전 대화 내용은 여기에 있어";
  seedHistory(db, "a", 1, [text, text, text]);
  db.write((sql) => {
    sql.run("UPDATE timeline_rows SET row=json_remove(row,'$.item.confirmedPlainUserText')");
    sql.run("UPDATE timeline_rows SET client_message_id='a-1' WHERE seq_start=2");
    sql.run(
      "UPDATE timeline_rows SET row=json_set(row,'$.item.clientMessageId','wrong') WHERE seq_start=3",
    );
  });
  const refs = [1, 2, 3].map((n) => {
    const m = { agentId: "a", messageId: "a-" + n, text };
    return {
      agentId: m.agentId,
      messageId: m.messageId,
      at: Date.now() + 5000,
      originalDigest: originalDigest(m),
    };
  });
  catalog.setReceipts(refs, 0);
  expect(catalog.workWindow("a").every((r) => !r.text)).toBe(true);
  db.write((sql) => sql.run("UPDATE timeline_rows SET retired_by=2 WHERE seq_start=2"));
  catalog.setReceipts(refs, Date.now());
  expect(catalog.workWindow("a").every((r) => !r.text)).toBe(true);
});

test("resume and review reconstruct only the live reply from the same turn", async () => {
  const { db, catalog, memory } = await fixture();
  seedHistory(db, "a", 1, ["포스터 원본 비율을 유지해줘"]);
  db.write((sql) => {
    sql.run("UPDATE timeline_rows SET turn_id='t' WHERE scope_id=1");
    sql.run(
      "INSERT INTO timeline_rows(scope_id,seq_start,seq_end,span_start,identity_live,turn_trigger,item_type,turn_id,row) VALUES(1,2,3,1,0,0,'assistant_message','t',?)",
      JSON.stringify({
        timestamp: new Date().toISOString(),
        item: { type: "assistant_message", text: "" },
      }),
    );
    for (const [seq, part] of [
      [3, "완료"],
      [2, "포스터 검수 "],
    ] as const)
      sql.run(
        "INSERT INTO timeline_text(scope_id,seq_start,seq,text_json) VALUES(1,2,?,?)",
        seq,
        JSON.stringify(part),
      );
  });
  const resume = async () =>
    (await memory.recallTurn({ agentId: "a", ids: ["a"], pressure: false, query: "계속해줘" }))
      ?.work?.result;
  expect(await resume()).toBe("포스터 검수 완료");
  expect(
    (await catalog.historyRows(["a"], 0, true)).find((r) => r.kind === "assistant_message")?.text,
  ).toBe("포스터 검수 완료");
  expect(catalog.conversationHistory(["a"], Date.now() + 100000).episodes).toEqual([]);
  db.write((sql) => {
    sql.run("UPDATE timeline_rows SET turn_id='other' WHERE seq_start=2");
  });
  expect(await resume()).toBeUndefined();
  db.write((sql) => {
    sql.run("UPDATE timeline_rows SET turn_id='t' WHERE seq_start=2");
    sql.run("UPDATE timeline_text SET text_json=? WHERE seq=3", JSON.stringify("x".repeat(4096)));
  });
  expect(await resume()).toBeUndefined();
  db.write((sql) => {
    sql.run("UPDATE timeline_text SET text_json=? WHERE seq=2", JSON.stringify("비"));
    sql.run("UPDATE timeline_text SET text_json=? WHERE seq=3", JSON.stringify("밀"));
  });
  expect(await resume()).toBeUndefined();
  db.write((sql) => {
    sql.run("UPDATE timeline_text SET text_json=? WHERE seq=3", JSON.stringify("율"));
    sql.run("UPDATE timeline_rows SET retired_by=4 WHERE seq_start=2");
  });
  expect(await resume()).toBeUndefined();
});

test("topic templates never connect unrelated memories or promote chat fragments", async () => {
  const { notebookInsights } = await import("./memory-insights.js");
  const { informativeObservation } = await import("./memory-topics.js");
  const { withOwnerMemory } = await import("./owner-memory.js");
  for (const text of [
    "블렌더",
    "블렌더, 지형, 그래픽",
    "블렌더 · 지형",
    "블렌더 지형 그래픽",
    "여러 차례 대화한 주제는 ‘지형’입니다.",
    "Recurring conversation topic: video.",
  ])
    expect(informativeObservation("주제", text)).toBe(false);
  expect(informativeObservation("선호", "짧은 답변을 선호해요.")).toBe(true);
  expect(informativeObservation("Home city", "거주 지역 · 서울")).toBe(true);
  const entries = ["오케", "블렌더", "지형", "그래픽", "여행", "other"].map((term, i) => ({
    key: "Topic · " + term,
    text:
      i === 5
        ? "Recurring conversation topic: other."
        : "여러 차례 대화한 주제는 ‘" + term + "’입니다.",
    source: { kind: "conversation" as const, agentId: "lead" },
    updatedAt: new Date().toISOString(),
  }));
  const insights = notebookInsights(
    entries,
    (n) => ({
      confidence: "moderate",
      evidence: ["shared", entries.indexOf(n) < 3 ? "twice" : n.key].map((messageId) => ({
        agentId: "lead",
        messageId,
        at: Date.now(),
      })),
    }),
    Date.now(),
  );
  expect(insights.every((n) => !n.related.length)).toBe(true);
  const snapshot = { revision: 1, enabled: true, entries };
  const recall = (query: string) =>
    String(withOwnerMemory(query, snapshot, query, undefined, undefined, insights));
  expect(recall("오케 여러 차례 대화한 주제는")).not.toContain("Topic · ");
  expect(recall("블렌더")).not.toContain("Topic · 블렌더");
  entries[1]!.text = "블렌더로 아바타를 제작하기로 결정함";
  expect(recall("블렌더")).toContain(entries[1]!.text);
  expect(recall("블렌더")).not.toContain("Topic · 여행");
});

test("local consolidation never promotes a bare topic, temporary request, conflicting choice or secret", async () => {
  for (const [a, b] of [
    ["영상 편집 검수는 원본 해상도를 선호해", "영상 편집 검수는 원본 해상도를 선호하지 않아"],
    ["영상 편집 검수는 24 프레임을 선호해", "영상 편집 검수는 60 프레임을 선호해"],
    ["영상 편집 검수는 원본 해상도를 선호해", "오늘만 영상 편집 검수는 원본 해상도를 선호해"],
    ["영상 편집 검수 원본 해상도", "다시 영상 편집 검수 원본 해상도"],
    ["I prefer blue mountain bikes", "I prefer blue mountain bikes with password=abcd"],
  ] as const) {
    const { memory, capture, accept } = await fixture();
    await capture(a, "a");
    await capture(b, "a");
    expect(await memory.consolidateLocally("a", accept)).toBe(false);
    expect((await memory.read()).entries).toEqual([]);
  }
});
test("automatic consolidation respects owner disconnect and consumes a decision once", async () => {
  const { memory, capture, accept, history, advance } = await fixture();
  await capture("I prefer dark blue notebooks", "a");
  await capture("I usually prefer dark blue notebooks", "a");
  expect(await memory.consolidateLocally("a", () => false)).toBe(false);
  expect(await memory.consolidateLocally("a", accept)).toBe(true);
  advance();
  expect(await memory.consolidateLocally("a", accept)).toBe(false);
  expect(history()).toHaveLength(1);
});

test("automatic recovery finds missed history behind a cursor without reviving deleted notes or importing another lead", async () => {
  const { db, memory, accept, catalog } = await fixture();
  seedHistory(db, "a", 1, ["나는 깔끔한 UI를 선호해"], 68);
  seedHistory(db, "other", 2, ["나는 React 웹 개발자야", "나는 React 웹 개발자야"]);
  await memory.recoverHistory(["a"], accept);
  seedHistory(db, "a", 1, ["나는 미니멀 디자인을 선호해", ...Array<string>(65).fill("확인")]);
  await memory.recoverHistory(["a"], () => false);
  expect(catalog.inference((await memory.read()).entries[0])?.evidence).toHaveLength(1);
  await memory.recoverHistory(["a"], accept);
  const repaired = await memory.read();
  expect(repaired.entries.map((n) => n.key)).toEqual(["Interface style"]);
  expect(catalog.inference(repaired.entries[0]!)?.evidence).toHaveLength(2);
  expect((await memory.context(["a"])).recovery).toMatchObject({ examined: 67, saved: 0 });
  await memory.recoverHistory(["a"], accept);
  expect((await memory.read()).revision).toBe(1);
  const manual = await memory.apply(
    { kind: "save", key: "Interface style", text: "Keep this manual choice" },
    accept,
  );
  await memory.recoverHistory(["a"], accept);
  expect((await memory.read()).entries).toEqual(manual.entries);
  await memory.apply({ kind: "remove", key: "Interface style" }, accept);
  await memory.recoverHistory(["a"], accept);
  expect((await memory.read()).entries).toEqual([]);
});

test("a large notebook survives restart, accepts recovered notes and bounds embedding batches", async () => {
  const embed = vi.fn(async (texts: string[]) =>
    texts.map(() => {
      const v = new Float32Array(384);
      v[0] = 1;
      return v;
    }),
  );
  const { home, restart, db, accept } = await fixture({ embed });
  const { writeFile } = await import("node:fs/promises");
  const entries = Array.from({ length: 256 }, (_, i) => ({
    key: "Reference " + i,
    text: "예전 메모 ".repeat(90),
    source: { kind: "settings" },
    updatedAt: new Date().toISOString(),
  }));
  await writeFile(
    join(home, "personal-memory-v1.json"),
    JSON.stringify({ enabled: true, revision: 2, recoveryAfter: 0, entries }),
  );
  seedHistory(db, "a", 1, ["나는 깔끔한 UI를 선호해", "나는 미니멀 디자인을 선호해"]);
  await restart().recoverHistory(["a"], accept);
  const store = restart();
  const data = await store.recall("미니멀 디자인");
  expect(data.snapshot.entries).toHaveLength(257);
  expect(data.snapshot.entries.at(-1)?.key).toBe("Interface style");
  expect(embed.mock.calls.every(([texts]) => texts.length <= 33)).toBe(true);
  expect(data.similarities?.scores).toHaveLength(257);
  const { withOwnerMemory } = await import("./owner-memory.js");
  const prompt = String(
    withOwnerMemory(
      "미니멀 디자인",
      data.snapshot,
      "미니멀 디자인",
      undefined,
      undefined,
      data.insights,
    ),
  );
  expect(prompt).toContain("Interface style");
  expect(
    memoryTokens(
      prompt.slice(
        0,
        prompt.indexOf("</neko-personal-memory>") + "</neko-personal-memory>\n\n".length,
      ),
    ),
  ).toBeLessThanOrEqual(memoryTokenBudget());
});

test.each(["오케이", "계속해줘", "그럼 마저 해줘"])(
  "continues real tasks with %s after many acknowledgements, excluding secrets and URLs",
  async (query) => {
    const { db, memory } = await fixture();
    seedHistory(db, "a", 1, [
      "로그인 권한 화면을 개선하자 https://example.com/test?private=123",
      "비밀번호: asdfghj",
      "이번 삭제를 승인했어",
      ...Array<string>(25).fill("응 계속해줘"),
    ]);
    const turn = await memory.recallTurn({ agentId: "a", ids: ["a"], pressure: false, query });
    expect(turn?.query).toBe(query + "\n로그인 권한 화면을 개선하자");
    expect(turn?.work?.requests).toEqual(["로그인 권한 화면을 개선하자"]);
  },
);
test("revision race reloads fresh context, never deleted text", async () => {
  const { memory, accept } = await fixture();
  await memory.apply({ kind: "save", key: "Choice", text: "Earlier preference" }, accept);
  vi.spyOn(memory, "recallWork").mockImplementationOnce(async () => {
    await memory.apply({ kind: "remove", key: "Choice" }, accept);
    return {
      requests: ["Deleted draft"],
      reason: "continuation",
      pressure: false,
      result: undefined,
      saved: undefined,
    };
  });
  const turn = await memory.recallTurn({
    agentId: "a",
    ids: ["a"],
    pressure: false,
    query: "계속해줘",
  });
  expect(turn?.snapshot.revision).toBe(2);
  expect(turn?.snapshot.entries).toEqual([]);
  expect(turn?.query).toBe("계속해줘");
});
test("explicit graph bridges carry provenance to the second hop", async () => {
  const { notebookInsights } = await import("./memory-insights.js");
  const { withOwnerMemory } = await import("./owner-memory.js");
  const entries = ["Aurora", "Harbor", "Violet"].map((key, i) => ({
    key,
    text: ["[[Harbor]]", "[[Violet]]", "원본 비율을 유지"][i]!,
    updatedAt: new Date().toISOString(),
    source: { kind: "settings" as const },
  }));
  const insights = notebookInsights(entries, () => undefined, Date.now());
  const prompt = String(
    withOwnerMemory(
      "Aurora",
      { entries, revision: 1, enabled: true },
      "Aurora",
      undefined,
      undefined,
      insights,
    ),
  );
  expect(prompt).toContain('"relatedTo":"Harbor"');
});

test("large ranked lists retain every original index with and without vectors", () => {
  const items = Array.from({ length: 1024 }, (_, i) => i);
  const vectors = items.map(() => Float32Array.of(1, 0));
  for (const rankingInput of [
    undefined,
    { vectors, scores: items.map((i) => (i === 1023 ? 1 : 0)) },
  ]) {
    const hits = rankMemory(
      "Aurora",
      items,
      (i) => ({ text: i === 1023 ? "Aurora" : "unrelated", updated: i }),
      rankingInput,
    );
    expect(hits[0]?.item).toBe(1023);
    expect(new Set(hits.map((x) => x.item)).size).toBe(items.length);
  }
});

test("past 1024 notes both recovery and manual writes survive reload without eviction", async () => {
  const { home, restart, db, accept } = await fixture();
  const { writeFile } = await import("node:fs/promises");
  const { OwnerMemorySnapshotSchema } = await import("@getpaseo/protocol/messages");
  const entries = Array.from({ length: 1024 }, (_, i) => ({
    key: "Archive " + i,
    text: "My original choice " + i,
    source: { kind: "settings" },
    updatedAt: "2025-01-01T00:00:00.000Z",
  }));
  // Valid JSON padded beyond the old reader limit, without relying on real conversations.
  await writeFile(
    join(home, "personal-memory-v1.json"),
    JSON.stringify({ enabled: true, revision: 12, recoveryAfter: 0, entries }).padEnd(
      8192 * 1024 + 1,
    ),
  );
  seedHistory(db, "a", 1, ["나는 깔끔한 UI를 선호해", "나는 미니멀 디자인을 선호해"]);
  const store = restart();
  await store.recoverHistory(["a"], accept);
  const result = await store.apply(
    { kind: "save", key: "Travel", text: "Violet mountain trails" },
    accept,
  );
  expect(result.entries).toHaveLength(1026);
  const reopened = restart();
  const data = await reopened.recall("Violet");
  expect(data.snapshot.entries.slice(0, 1024)).toEqual(entries);
  expect(data.snapshot.entries.slice(-2).map((n) => n.key)).toEqual(["Interface style", "Travel"]);
  const parsed = OwnerMemorySnapshotSchema.parse({
    ...data.snapshot,
    context: {
      scope: "conversation",
      pending: 0,
      episodes: [],
      compactions: [],
      insights: data.insights,
    },
  });
  expect(parsed.context?.insights).toHaveLength(1026);
  const { withOwnerMemory } = await import("./owner-memory.js");
  const prompt = String(
    withOwnerMemory("Violet", parsed, "Violet", undefined, undefined, data.insights),
  );
  expect(prompt).toContain("Violet mountain trails");
  expect(
    memoryTokens(
      prompt.slice(
        0,
        prompt.indexOf("</neko-personal-memory>") + "</neko-personal-memory>\n\n".length,
      ),
    ),
  ).toBeLessThanOrEqual(memoryTokenBudget());
});

test("a short improvement request after compaction recalls constraints at the end of a long task", async () => {
  const { db, restart } = await fixture();
  const task =
    "여행 일정을 짜줘 " + "🌿 산책 경로와 이동 시간 ".repeat(165) + "마지막 날은 제주 공항 근처";
  seedHistory(db, "a", 1, [task, "오케이 그럼 개선해줘", "boundary"]);
  db.write((sql) =>
    sql.run(
      "UPDATE timeline_rows SET item_type='compaction',row=json_set(row,'$.item',json(?)) WHERE scope_id=1 AND seq_start=3",
      JSON.stringify({ status: "completed", outcome: "succeeded" }),
    ),
  );
  const input = { agentId: "a", ids: ["a"], query: "응 그거 수정해줘", pressure: false };
  const store = restart();
  const turn = await store.recallTurn(input);
  expect(turn?.work?.reason).toBe("compaction");
  expect(turn?.work?.requests[0]).toContain("여행 일정을");
  expect(turn?.query).toContain("제주 공항 근처");
  const other = "응 그럼 자막 위치를 수정해줘";
  expect((await store.recallTurn({ ...input, query: other }))?.query).toBe(other);
});

test("organizes only the active notebook, preserves authored links and invalidates edited vectors", async () => {
  const embed = vi.fn(async (texts: string[]) =>
    texts.map((text) => {
      const vector = new Float32Array(384);
      const index = text.includes("winter") ? 2 : 0;
      vector[text.includes("piano") ? 1 : index] = 1;
      return vector;
    }),
  );
  const { memory, restart, accept } = await fixture({ embed });
  const store = memory.forConversation("a");
  const save = (key: string, text: string) => store.apply({ kind: "save", key, text }, accept);
  await memory
    .forConversation("b")
    .apply({ kind: "save", key: "Elsewhere", text: "This stays private" }, accept);
  await save("Palette", "Prefer deep ocean colors");
  await save("Mood", "Choose calming blue shades");
  await save("Music", "Practice piano before dinner");
  const before = await store.read();
  expect(await store.organize("b", ["a"], accept)).toEqual({ status: "unavailable" });
  expect(await store.organize("a", ["a"], accept)).toMatchObject({
    status: "organized",
    semantic: true,
    notes: 3,
    suggested: 1,
    isolated: 1,
    direct: 0,
    missingLinks: 0,
  });
  expect((await store.read()).entries).toEqual(before.entries);
  embed.mockClear();
  const auto = await restart().forConversation("a").context(["a"]);
  expect(auto.insights?.find((i) => i.key === "Palette")?.related).toContain("Mood");
  expect(embed).not.toHaveBeenCalled();
  await save("Mood", "Explore winter trails [[Music]] [[Unwritten]]");
  expect(await store.organize("a", ["a"], accept)).toMatchObject({
    semantic: true,
    suggested: 0,
    direct: 1,
    missingLinks: 1,
    isolated: 1,
  });
  expect(embed.mock.calls.flat(2)).toHaveLength(1);
  await store.apply({ kind: "toggle", enabled: false }, accept);
  expect(await store.organize("a", ["a"], accept)).toEqual({ status: "disabled" });
});

test("large notebooks bound each semantic neighborhood and exclude unrelated vectors", async () => {
  const { semanticNeighbors } = await import("./memory-network.js");
  const { memory, accept } = await fixture();
  await memory.apply({ kind: "save", key: "Sample", text: "Keep this manual choice" }, accept);
  const [sample] = (await memory.read()).entries;
  const notes = Array.from({ length: 130 }, (_, i) => ({ ...sample, key: String(i) }));
  const vectors = notes.map((_, i) => {
    const v = new Float32Array(384);
    v[i % 2] = 1;
    return v;
  });
  const links = semanticNeighbors(notes, vectors);
  expect(links.size).toBe(130);
  for (const [key, targets] of links) {
    expect(targets).toHaveLength(3);
    expect(targets.every((t) => t !== key && Number(t) % 2 === Number(key) % 2)).toBe(true);
  }
});

test("memory inspection is read-only and restore pins only an exact current inferred version", async () => {
  const { memory, capture, review, accept, history } = await fixture();
  for (const id of ["a", "b"]) await capture("짧은 답변이 좋아", id);
  await review();
  const prior = (await memory.read()).entries[0]!;
  for (const id of ["a", "b", "c"]) await capture("자세한 설명이 좋아", id);
  await review();
  const before = await memory.read();
  const target = { key: prior.key, revision: before.revision, action: "restore" as const };
  expect(
    await memory.organize("a", ["a", "b", "c"], accept, { action: "inspect", key: prior.key }),
  ).toMatchObject({
    status: "inspected",
    restorable: true,
    previous: prior.text,
    revision: before.revision,
  });
  expect(await memory.organize("a", ["a"], accept, { ...target, revision: 0 })).toEqual({
    status: "stale",
  });
  expect(await memory.organize("a", ["b"], accept, target)).toEqual({ status: "unavailable" });
  expect(await memory.read()).toEqual(before);
  expect(await memory.organize("a", ["a", "b", "c"], accept, target)).toMatchObject({
    status: "restored",
  });
  expect((await memory.read()).entries[0]).toMatchObject({
    text: prior.text,
    source: { kind: "settings" },
  });
  expect(history()).toEqual([]);
  expect(
    await memory.organize("a", ["a"], accept, {
      ...target,
      revision: (await memory.read()).revision,
    }),
  ).toEqual({ status: "unavailable" });
});

test("repair synthesizes historical evidence into the map and following turn", async () => {
  const { memory, db, accept, restart } = await fixture({
    ...pairModel(),
    embed: async (texts: string[]) =>
      texts.map(() => {
        const vector = new Float32Array(384);
        vector[0] = 1;
        return vector;
      }),
  });
  await memory.apply({ kind: "save", key: "자막 검수", text: "자막의 가독성을 확인한다." }, accept);
  seedHistory(db, "a", 1, decisionPair);
  const observation = "영상 편집에서는 빠른 장면 전환을 선호한다";
  const run = vi.fn(async () => ({
    action: "create" as const,
    key: "영상 편집",
    observation,
    sources: [0, 1],
  }));
  const generate = Object.assign(run, { provider: "codex" });
  const result = await memory.organize("a", ["a"], accept, { action: "repair" }, generate);
  expect(run).toHaveBeenCalledTimes(1);
  expect(result).toMatchObject({
    status: "organized",
    synthesized: true,
    gapCount: 0,
    notes: 2,
    semantic: true,
    suggested: 1,
  });
  const data = await restart().recall("영상 편집");
  const { withOwnerMemory } = await import("./owner-memory.js");
  expect(withOwnerMemory("영상 편집", data.snapshot, "영상 편집")).toContain(observation);
});

test("failed historical synthesis leaves a recoverable gap instead of a guessed note", async () => {
  const { memory, db, accept, restart } = await fixture(pairModel());
  seedHistory(db, "a", 1, decisionPair);
  const generate = Object.assign(async () => undefined, { provider: "claude" });
  expect(await memory.organize("a", ["a"], accept, {}, generate)).toMatchObject({
    status: "organized",
    synthesized: false,
    gapCount: 1,
    notes: 0,
  });
  expect((await restart().context(["a"])).gaps).toMatchObject([
    { provider: "claude", reason: "empty" },
  ]);
});

test("repair revisits only this room's eligible evidence and never replays removed notes", async () => {
  const { memory, db, accept } = await fixture();
  seedHistory(db, "a", 1, ["나는 깔끔한 UI를 선호해", "나는 깔끔한 UI를 선호해"]);
  seedHistory(db, "other", 2, ["나는 React 웹 개발자야", "나는 React 웹 개발자야"]);
  const repair = () => memory.organize("a", ["a"], accept, { action: "repair" });
  expect(await repair()).toMatchObject({ status: "organized", examined: 2 });
  const original = await memory.read();
  expect(original.entries).toHaveLength(1);
  await repair();
  expect((await memory.read()).entries).toEqual(original.entries);
  await memory.apply({ kind: "remove", key: original.entries[0]!.key }, accept);
  await repair();
  expect((await memory.read()).entries).toEqual([]);
  await memory.apply({ kind: "toggle", enabled: false }, accept);
  expect(await repair()).toEqual({ status: "disabled" });
});

test.each([
  ["codex", "gpt-5-mini"],
  ["claude", "claude-haiku"],
  ["opencode", "google/gemini-flash"],
  ["cursor", "gpt-mini"],
])(
  "background memory uses only a small %s model and releases the ephemeral agent",
  async (provider, model) => {
    const { memory, capture, accept } = await fixture();
    await capture("영상 검수 단계에서 프레임 속도는 24로 맞추자", "a");
    await capture("영상 검수 단계에서 프레임 속도는 24로 유지하고 자막도 보자", "b");
    const observation = "영상 검수 단계에서 프레임 속도는 24로 유지하고 자막도 확인한다.";
    const manager = {
      getAgent: () => ({ provider, config: {}, cwd: "/project" }),
      createAgent: vi.fn(async () => ({ id: "memory-worker" })),
      runAgent: vi.fn(async () => ({
        finalText: JSON.stringify({
          action: "create",
          sources: [0, 1],
          key: "영상 검수",
          observation,
        }),
      })),
      closeAgent: vi.fn(async () => {}),
      deleteAgentState: vi.fn(async () => {}),
    };
    const listModels = vi.fn(async () => [
      { id: "foreign-mini", label: "mini", provider: "other" },
      { id: "legacy-mini", label: "mini", legacy: true, provider },
      { id: "disabled-mini", label: "mini", isSelectable: false, provider },
      { id: "opus", label: "opus", provider, isDefault: true },
      { id: model, label: model, provider },
    ]);
    const generate = memoryGenerator(
      manager as unknown as Parameters<typeof memoryGenerator>[0],
      { listModels },
      "lead",
    );
    expect(await memory.consolidateLocally("lead", accept, ["a", "b"], generate)).toBe(true);
    expect((await memory.read()).entries[0]?.text).toBe(observation);
    expect(manager.createAgent).toHaveBeenCalledWith(
      expect.objectContaining({
        provider,
        model,
        internal: true,
        toolPolicy: { preapproved: [], unmatched: "deny" },
      }),
      undefined,
      expect.objectContaining({ persistSession: false }),
    );
    expect(manager.runAgent).toHaveBeenCalledTimes(1);
    expect(manager.deleteAgentState).toHaveBeenCalledWith("memory-worker");
    manager.runAgent
      .mockResolvedValueOnce({ finalText: "{malformed" })
      .mockResolvedValueOnce({ finalText: JSON.stringify({ notes: [] }) });
    const turns = [
      { id: 0, request: "촬영 일정은 어떻게 정할까?", reply: "이번 주말은 어때?", at: Date.now() },
    ];
    expect(await generate?.reviewHistory?.(turns, accept)).toEqual({ notes: [] });
    expect(manager.createAgent).toHaveBeenLastCalledWith(
      expect.objectContaining({ provider, model, internal: true }),
      undefined,
      expect.objectContaining({ persistSession: false }),
    );
    expect(manager.deleteAgentState).toHaveBeenCalledTimes(2);
    expect(
      await generate?.reviewHistory?.([{ ...turns[0], request: "비밀번호: abcdefgh" }], accept),
    ).toBeUndefined();
    expect(manager.runAgent).toHaveBeenCalledTimes(3);
  },
);
test("no eligible provider model or revoked ownership never launches a background agent", async () => {
  const manager = {
    getAgent: () => ({ provider: "claude", config: {}, cwd: "/project" }),
    createAgent: vi.fn(),
  };
  const listModels = vi.fn(async () => [{ id: "opus", label: "Opus", provider: "claude" }]);
  const generate = memoryGenerator(
    manager as unknown as Parameters<typeof memoryGenerator>[0],
    { listModels },
    "lead",
  )!;
  const request = { ticket: "secret-ticket", evidence: [], related: [], instruction: "test" };
  expect(await generate(request, () => false)).toBeUndefined();
  expect(listModels).not.toHaveBeenCalled();
  expect(await generate(request, () => true)).toBeUndefined();
  expect(manager.createAgent).not.toHaveBeenCalled();
});
test("a provider memory guess with an invented number cannot become a saved note", async () => {
  const { memory, capture, accept } = await fixture();
  await capture("영상 검수 단계에서 프레임 속도는 24로 맞추자", "a");
  await capture("영상 검수 단계에서 프레임 속도는 24로 유지하고 자막도 보자", "b");
  expect(
    await memory.consolidateLocally(
      "lead",
      accept,
      ["a", "b"],
      Object.assign(
        async () => ({
          action: "create" as const,
          key: "영상 검수",
          observation: "영상 검수 단계에서 프레임 속도는 99로 설정한다.",
          sources: [0, 1],
        }),
        { provider: "claude" },
      ),
    ),
  ).toBe(false);
  expect((await memory.read()).entries).toHaveLength(0);
});
test.each(["failed", "empty", "skip"])(
  "memory gap %s survives restart and retries only with original provider",
  async (reason) => {
    const { memory, db, accept, restart } = await fixture();
    const messages = [
      "영상 검수 단계에서 프레임 속도는 24로 맞추자",
      "영상 검수 단계에서 프레임 속도는 24로 유지하고 자막도 보자",
    ];
    seedHistory(db, "a", 1, messages);
    for (const [i, text] of messages.entries())
      await memory.captureFromConversation(text, accept, {
        agentId: "a",
        messageId: "a-" + (i + 1),
      });
    const generate = Object.assign(
      async () => {
        if (reason === "failed") throw new Error("offline");
        return reason === "skip" ? { action: "skip" as const, sources: [] } : undefined;
      },
      { provider: "codex" },
    );
    await memory.consolidateLocally("a", accept, ["a"], generate);
    await memory.forgetCandidates(accept, "Unrelated setting");
    const store = restart();
    const context = await store.context(["a"]);
    if (reason === "skip") {
      expect(context.gapCount).toBe(0);
      return;
    }
    expect(context.gapCount).toBe(1);
    const gap = context.gaps?.[0];
    if (!gap) throw Error("Expected a persisted gap");
    expect(gap).toMatchObject({ reason, provider: "codex" });
    expect(JSON.stringify(gap)).not.toContain("영상");
    const retry = { action: "retry" as const, gapId: gap.id };
    const complete = vi.fn(async () => ({
      action: "create" as const,
      key: "영상 검수",
      observation: "영상 검수 단계에서 프레임 속도는 24로 유지하고 자막도 확인한다.",
      sources: [0, 1],
    }));
    expect(
      await store.organize(
        "a",
        ["a"],
        accept,
        retry,
        Object.assign(complete, { provider: "claude" }),
      ),
    ).toEqual({ status: "provider_mismatch" });
    expect(complete).not.toHaveBeenCalled();
    expect(
      await store.organize(
        "a",
        ["a"],
        accept,
        retry,
        Object.assign(complete, { provider: "codex" }),
      ),
    ).toMatchObject({ status: "saved" });
    expect((await store.context(["a"])).gapCount).toBe(0);
    expect((await store.read()).entries).toHaveLength(1);
  },
);

test("automatic handoff coalesces pressure and native compaction events and survives reopening", async () => {
  const { memory, accept, db, restart } = await fixture();
  seedHistory(db, "a", 1, decisionPair);
  seedHistory(db, "other", 2, ["다른 방의 내용은 여기서 제외한다"]);
  const handoff = new AutomaticHandoff();
  const session = {};
  const note = {
    progress: "영상 편집의 전환 스타일을 논의했다",
    nextStep: "장면 전환 속도를 검토한다",
  };
  const manager = {
    getAgent: () => ({ provider: "codex", cwd: "/project", config: {} }),
    createAgent: vi.fn(async () => ({ id: "helper" })),
    runAgent: vi.fn(async (_id: string, _prompt: string) => ({ finalText: JSON.stringify(note) })),
    closeAgent: vi.fn(async () => {}),
    deleteAgentState: vi.fn(async () => {}),
  };
  const generate = (data: string) =>
    generateHandoff(
      manager as unknown as Parameters<typeof generateHandoff>[0],
      { listModels: vi.fn(async () => [{ provider: "codex", id: "gpt-5-mini", label: "mini" }]) },
      "a",
      data,
      accept,
    );
  const save = vi.fn(async (_note: import("./lead-context.js").LeadContextCheckpoint) => {});
  const run = (pressure: boolean) =>
    handoff.run(session, pressure, memory, "a", "session-a", undefined, accept, generate, save);
  await Promise.all([run(true), run(false)]);
  await run(false);
  expect(manager.runAgent).toHaveBeenCalledTimes(1);
  expect(manager.runAgent.mock.calls[0]?.[1]).toContain(decisionPair[0]);
  expect(manager.runAgent.mock.calls[0]?.[1]).not.toContain("다른 방");
  expect(save).toHaveBeenCalledTimes(1);
  const store = restart();
  const work = await store.recallWork(
    {
      agentId: "a",
      ids: ["a"],
      query: "계속",
      pressure: false,
      sessionId: "session-a",
      checkpoint: save.mock.calls[0]?.[0],
    },
    await store.read(),
  );
  expect(work?.saved).toMatchObject(note);
});

test.each(["disabled", "switched"])(
  "automatic handoff discards stale results when %s",
  async (reason) => {
    const { memory, db, accept } = await fixture();
    seedHistory(db, "a", 1, decisionPair);
    const save = vi.fn(async () => {});
    let active = true;
    await new AutomaticHandoff().run(
      {},
      false,
      memory,
      "a",
      "session-a",
      undefined,
      () => active,
      async () => {
        if (reason === "disabled") await memory.apply({ kind: "toggle", enabled: false }, accept);
        else active = false;
        return { progress: "obsolete", nextStep: "obsolete" };
      },
      save,
    );
    expect(save).not.toHaveBeenCalled();
  },
);

function seedExchange(
  db: ReturnType<typeof openDaemonDatabase>,
  seq: number,
  request: string,
  reply: string,
) {
  seedHistory(db, "a", 1, [request], seq);
  db.write((sql) => {
    const turn = "turn-" + seq;
    sql.run("UPDATE timeline_rows SET turn_id=? WHERE scope_id=1 AND seq_start=?", turn, seq);
    sql.run(
      "INSERT INTO timeline_rows(scope_id,seq_start,seq_end,span_start,identity_live,turn_trigger,item_type,turn_id,row) VALUES(1,?,?,1,0,0,'assistant_message',?,?)",
      seq + 1,
      seq + 1,
      turn,
      JSON.stringify({
        timestamp: new Date().toISOString(),
        item: { type: "assistant_message", text: reply },
      }),
    );
  });
}

test("short turns carry their own replies and connect the result with the task", async () => {
  const { db, memory } = await fixture();
  seedExchange(db, 1, "먼저 업데이트를 준비해줘", "업데이트 준비 중");
  seedExchange(db, 3, "계속", "업데이트와 검증 완료");
  const turn = await memory.recallTurn({
    agentId: "a",
    ids: ["a"],
    pressure: false,
    query: "계속",
  });
  expect(turn?.query).toContain("먼저 업데이트를 준비해줘");
  expect(turn?.query).toContain("업데이트와 검증 완료");
  expect(turn?.work).toMatchObject({ latestRequest: "계속", result: "업데이트와 검증 완료" });
  seedExchange(db, 5, "그걸로 해", "배포를 준비할게");
  seedExchange(db, 7, "하지 마", "배포 보류");
  seedExchange(db, 9, "취소해", "배포 취소 완료");
  seedExchange(db, 11, "password: abcdefgh", "excluded reply");
  seedHistory(db, "other", 2, ["unrelated"]);
  expect((await memory.readHandoff("a", "s"))?.turns).toEqual([
    { request: "먼저 업데이트를 준비해줘", reply: "업데이트 준비 중" },
    { request: "계속", reply: "업데이트와 검증 완료" },
    { request: "그걸로 해", reply: "배포를 준비할게" },
    { request: "하지 마", reply: "배포 보류" },
    { request: "취소해", reply: "배포 취소 완료" },
  ]);
  seedHistory(db, "a", 1, ["중단해"], 13);
  const next = await memory.recallTurn({
    agentId: "a",
    ids: ["a"],
    pressure: true,
    query: "다음은?",
  });
  expect(next?.work?.latestRequest).toBe("중단해");
  expect(next?.work?.result).toBeUndefined();
  expect((await memory.read()).entries).toHaveLength(0);
});

test("a newer compaction wins over in-flight generation and actually persists across reopen", async () => {
  const { db, memory, home, restart } = await fixture();
  const { AgentStorage, parseStoredAgentRecord } = await import("./agent-storage.js");
  const open = () => new AgentStorage(join(home, "agents"), createTestLogger());
  const registry = open();
  const now = new Date().toISOString();
  await registry.upsert(
    parseStoredAgentRecord({
      id: "a",
      provider: "codex",
      cwd: home,
      createdAt: now,
      updatedAt: now,
      labels: { "paseo.role": "assistant" },
      persistence: { provider: "codex", sessionId: "s" },
    }),
  );
  const runner = new AutomaticHandoff();
  const session = {};
  const start = Promise.withResolvers<void>(),
    release = Promise.withResolvers<void>();
  seedExchange(db, 1, "준비해", "준비 중");
  const generate = vi.fn(async (data: string) => {
    if (!data.includes("취소해")) {
      start.resolve();
      await release.promise;
      return { progress: "준비 중", nextStep: "배포" };
    }
    return { progress: "배포가 취소되었다", nextStep: "다음 요청 대기" };
  });
  const run = (pressure: boolean) =>
    runner.run(
      session,
      pressure,
      memory,
      "a",
      "s",
      undefined,
      () => true,
      generate,
      (note) => registry.saveLeadContextCheckpoint("a", note, () => {}, null),
    );
  const first = run(true);
  await start.promise;
  seedExchange(db, 3, "취소해", "배포 취소 완료");
  const loading = run(false),
    completed = run(false);
  release.resolve();
  await Promise.all([first, loading, completed]);
  expect(generate).toHaveBeenCalledTimes(2);
  const checkpoint = (await open().get("a"))?.leadContextCheckpoint;
  expect(checkpoint?.progress).toBe("배포가 취소되었다");
  const reopened = restart();
  const turn = await reopened.recallTurn({
    agentId: "a",
    ids: ["a"],
    pressure: false,
    query: "계속",
    checkpoint,
    sessionId: "s",
  });
  expect(turn?.work?.saved?.progress).toBe("배포가 취소되었다");
});

test("handoff evidence stays within its token budget and retains the newest correction", async () => {
  const { db, memory } = await fixture();
  seedHistory(db, "a", 1, [...Array(12).fill("산책 일정과 식사 계획 ".repeat(210)), "취소"]);
  const data = await memory.readHandoff("a", "s");
  expect(data?.turns.at(-1)?.request).toBe("취소");
  expect(memoryTokens(JSON.stringify(data?.turns))).toBeLessThanOrEqual(HANDOFF_TURN_TOKENS);
});

test("duplicate compaction events do not repeat a failed handoff for identical input", async () => {
  const { db, memory } = await fixture();
  seedExchange(db, 1, "먼저 업데이트를 준비해줘", "업데이트 준비 중");
  const runner = new AutomaticHandoff(),
    session = {};
  const generate = vi.fn(async () => undefined);
  const run = () =>
    runner.run(
      session,
      false,
      memory,
      "a",
      "s",
      undefined,
      () => true,
      generate,
      async () => {},
    );
  await expect(run()).rejects.toThrow("No usable handoff");
  await run();
  expect(generate).toHaveBeenCalledTimes(1);
  seedExchange(db, 3, "취소해", "배포 취소 완료");
  await expect(run()).rejects.toThrow("No usable handoff");
  expect(generate).toHaveBeenCalledTimes(2);
});

test("repair rebuilds missing semantic edges at the same notebook revision", async () => {
  const { memory, catalog, accept } = await fixture();
  for (const key of ["A", "B"])
    await memory.apply({ kind: "save", key, text: key + " unique note" }, accept);
  const vectors = vi
    .spyOn(catalog, "notebookVectors")
    .mockResolvedValueOnce([new Float32Array([1, 0]), new Float32Array([0, 1])])
    .mockResolvedValue([new Float32Array([1, 0]), new Float32Array([1, 0])]);
  await memory.refreshNetwork(accept);
  const before = await memory.read();
  const result = await memory.organize("a", ["a"], accept, { action: "repair" });
  expect(vectors).toHaveBeenCalledTimes(2);
  expect(result).toMatchObject({
    revision: before.revision,
    notes: 2,
    semantic: true,
    suggested: 1,
  });
  expect(await memory.read()).toEqual(before);
  expect((await memory.context(["a"])).insights?.[0]?.related).toContain("B");
});

test("daily map reconciliation repairs missing rows without rewriting notes or healthy indexes", async () => {
  const { memory, catalog, accept, db } = await fixture();
  for (const key of ["A", "B"])
    await memory.apply({ kind: "save", key, text: key + " unique note" }, accept);
  const before = await memory.read();
  const sync = vi.spyOn(catalog, "personal");
  db.write((sql) => sql.exec("DELETE FROM local_memory_records WHERE kind='personal'"));
  await memory.reconcileMap(() => false);
  expect(sync).not.toHaveBeenCalled();
  expect(catalog.notebookHealth(before).stale).toBe(true);
  await memory.reconcileMap(accept);
  expect(catalog.notebookHealth(before).stale).toBe(false);
  await memory.reconcileMap(accept);
  expect(sync).toHaveBeenCalledTimes(1);
  expect(await memory.read()).toEqual(before);
});

test("invalidating a map during indexing discards stale links even for the same revision", async () => {
  const { MemoryMapIndex } = await import("./memory-map-index.js");
  const snapshot: import("@getpaseo/protocol/messages").OwnerMemorySnapshot = {
    enabled: true,
    revision: 1,
    entries: ["A", "B"].map((key) => ({
      key,
      text: key + " distinct preference",
      updatedAt: new Date().toISOString(),
      source: { kind: "settings" },
    })),
  };
  const stale = Promise.withResolvers<Float32Array[]>();
  const started = Promise.withResolvers<void>();
  const notebookVectors = vi
    .fn()
    .mockImplementationOnce(() => {
      started.resolve();
      return stale.promise;
    })
    .mockResolvedValue([new Float32Array([1, 0]), new Float32Array([0, 1])]);
  const index = new MemoryMapIndex(
    { notebookVectors },
    async () => snapshot,
    () => true,
  );
  const active = () => true;
  const first = index.refresh(active);
  await started.promise;
  index.invalidate();
  const second = index.refresh(active);
  stale.resolve([new Float32Array([1, 0]), new Float32Array([1, 0])]);
  await Promise.all([first, second]);
  expect(notebookVectors).toHaveBeenCalledTimes(2);
  expect(index.has(1)).toBe(true);
  expect(index.linksFor(1)?.get("A") ?? []).not.toContain("B");
  expect(index.linksFor(2)).toBeUndefined();
});

test("candidate recovery retries a failed initialization and serializes edits without sharing drafts", async () => {
  const { MemoryCandidateStore } = await import("./memory-candidate-store.js");
  const home = await createTempDir("candidates-");
  const boundary = vi
    .fn()
    .mockRejectedValueOnce(new Error("unavailable"))
    .mockResolvedValue({ enabled: true, after: 0 });
  const store = new MemoryCandidateStore(home, new ConversationConsolidator(Date.now), boundary);
  await expect(store.run(async () => {})).rejects.toThrow("unavailable");
  expect(store.current).toBeUndefined();
  await Promise.all(
    [1, 2].map(() =>
      store.run(async (state) => {
        state.lastReviewAt++;
        await store.save(state);
      }),
    ),
  );
  await store.run(async (state) => {
    state.lastReviewAt = 999;
  });
  expect(store.current?.lastReviewAt).toBe(2);
  const reopened = new MemoryCandidateStore(home, new ConversationConsolidator(Date.now), boundary);
  expect(await reopened.run(async (state) => state.lastReviewAt)).toBe(2);
});

test.runIf(worker)(
  "real local recall after cold restart selects current decisions in the right room under a tight budget",
  async () => {
    const { withOwnerMemory } = await import("./memory-prompt.js");
    const model = new LocalEmbeddings(worker!, vi.fn());
    onTestFinished(() => model.close());
    const { memory, accept, restart } = await fixture(model);
    const room = memory.forConversation("travel");
    const control = memory.forConversation("other");
    const cases = [
      [
        "공항 이동",
        "공항까지 택시를 이용한다.",
        "공항까지 공항철도를 이용한다.",
        "비행기를 타러 갈 때 교통편은?",
      ],
      [
        "식사 취향",
        "저녁에는 스테이크를 즐긴다.",
        "저녁에는 두부 요리를 선호한다.",
        "저녁 메뉴를 추천해줘",
      ],
      [
        "사진 보정",
        "사진은 채도를 높게 조정한다.",
        "사진은 채도를 낮추고 부드럽게 보정한다.",
        "사진 색감은 어떻게 맞출까?",
      ],
      [
        "방송 자막",
        "자막 글자는 회색으로 표시한다.",
        "자막 글자는 노란색으로 표시한다.",
        "영상에 쓸 자막 색상은?",
      ],
    ] as const;
    for (const [key, prior, current] of cases) {
      await control.apply(
        { kind: "save", key, text: "별도 방에서만 사용하는 규칙입니다." },
        accept,
      );
      for (const text of [prior, current]) await room.apply({ kind: "save", key, text }, accept);
    }
    for (let i = 0; i < 20; i++)
      await room.apply(
        {
          kind: "save",
          key: "정원 관리 " + i,
          text: "정원에서 꽃과 허브를 키울 때 화분이 마르면 아침에 충분히 물을 준다. " + i,
        },
        accept,
      );
    const restored = restart().forConversation("travel");
    // A cold read must deliver useful context even if inference misses the deadline.
    const cold = await restored.read();
    const fallbackPrompt = String(
      withOwnerMemory(
        cases[0][3],
        cold,
        cases[0][3],
        undefined,
        undefined,
        undefined,
        [],
        undefined,
        undefined,
        undefined,
        4096,
        "lead",
      ),
    );
    expect(fallbackPrompt).toContain(cases[0][2]);
    expect(fallbackPrompt.match(/정원 관리/gu)?.length ?? 0).toBeLessThanOrEqual(1);
    expect(fallbackPrompt).not.toContain(cases[0][1]);
    expect(fallbackPrompt).not.toContain("별도 방");
    expect(memoryTokens(fallbackPrompt.slice(0, -cases[0][3].length))).toBeLessThanOrEqual(512);
    // Separately require real semantic results once the notebook has been indexed.
    await restored.refreshNetwork(accept);
    for (const [, prior, current, query] of cases) {
      const result = await restored.recall(query);
      expect(result.similarities, query).toBeDefined();
      const prompt = String(
        withOwnerMemory(
          query,
          result.snapshot,
          query,
          undefined,
          result.similarities,
          result.insights,
          [],
          undefined,
          undefined,
          undefined,
          4096,
          "lead",
        ),
      );
      expect.soft(prompt.includes(current), query).toBe(true);
      expect.soft(prompt.includes(prior), query).toBe(false);
      expect.soft(prompt.includes("별도 방"), query).toBe(false);
      expect
        .soft(memoryTokens(prompt.slice(0, -query.length)))
        .toBeLessThanOrEqual(memoryTokenBudget(4096, "lead"));
    }
  },
  60000,
);

test("compound Korean particles preserve relevance without any embedding worker", () => {
  const note = { title: "식사 취향", text: "저녁에는 두부 요리를 즐긴다.", updated: Date.now() };
  expect(rankMemory("저녁 메뉴를 추천해줘", [note], (x) => x)[0]?.relevant).toBe(true);
  expect(rankMemory("주말 일정을 알려줘", [note], (x) => x)[0]?.relevant).toBe(false);
});

test.each(["응, 그걸로 하자", "두 번째로 하자", "응 2번으로 하자"])(
  "ground %s in the live dialogue, never write proposals",
  async (query) => {
    const { db, memory } = await fixture();
    seedExchange(db, 1, "저녁 메뉴를 추천해줘", "1. 버섯전골\n2. 해물파스타");
    const input = { agentId: "a", ids: ["a"], pressure: false };
    const result = await memory.recallTurn({ ...input, query });
    expect(result?.query).toContain("해물파스타");
    if (query.includes("번째") || query.includes("2번"))
      expect(result?.query).not.toContain("버섯전골");
    expect((await memory.read()).entries).toHaveLength(0);
    expect(
      (await memory.recallTurn({ ...input, query: "응 내일 제주도 날씨 알려줘" }))?.query,
    ).toBe("응 내일 제주도 날씨 알려줘");
    db.write((sql) => sql.run("UPDATE timeline_rows SET retired_by=3 WHERE seq_start=2"));
    expect((await memory.recallTurn({ ...input, query }))?.query).not.toContain("해물파스타");
  },
);

test("elapsed time softly weights dialogue evidence and never expires an explicit choice", async () => {
  const { dialogueQuery, recency } = await import("./memory-dialogue.js");
  const now = Date.UTC(2027, 0, 1),
    past = Date.UTC(2025, 0, 1);
  expect(recency(past, now)).toBeGreaterThan(0);
  expect(recency(now, now)).toBeGreaterThan(recency(past, now));
  const cues = [
    { request: "응", reply: "다른 주제", followup: true, at: now },
    { request: "일정 골라줘", reply: "1. 부산\n2. 제주", followup: false, at: past },
  ];
  expect(dialogueQuery("2번", cues, undefined, now)).toBe("2번\n일정 골라줘\n제주");
});

function historyModel(
  reviewHistory: import("./memory-backfill.js").ReviewHistory,
  provider = "codex",
) {
  return Object.assign(async () => undefined, { provider, reviewHistory });
}
test("paired repair writes distinct grounded notes to the map and skips rejected proposals and credentials", async () => {
  const { db, memory, accept, restart } = await fixture();
  seedExchange(db, 1, "여행지 두 곳 추천해줘", "1. 강릉 바다 산책\n2. 제주 숲길 산책");
  seedExchange(db, 3, "두 번째로 하자", "제주 일정으로 진행할게");
  seedExchange(db, 5, "시사회 자막 색상을 노란색으로 확정했어", "반영할게");
  seedExchange(db, 7, "비밀번호: abcdefgh", "누락되어야 해");
  seedHistory(db, "other", 2, ["다른 방의 기록을 참조하지 않는다"]);
  const review = vi.fn<import("./memory-backfill.js").ReviewHistory>(async (turns) => {
    expect(turns).toHaveLength(3);
    expect(turns[0].reply).toContain("제주 숲길");
    return {
      notes: [
        {
          kind: "decision",
          sources: [1],
          key: "여행 일정",
          text: "이번 여행은 제주 숲길 산책으로 결정했다.",
        },
        {
          kind: "decision",
          sources: [2],
          key: "시사회 자막",
          text: "시사회 자막 색상은 노란색으로 확정했다.",
        },
        {
          kind: "preference",
          sources: [0],
          key: "산책 취향",
          text: "평소 강릉 바다 산책을 선호한다.",
        },
        {
          kind: "decision",
          sources: [2],
          key: "예산",
          text: "시사회 자막 예산은 900원으로 결정했다.",
        },
      ],
    };
  });
  const generate = historyModel(review);
  const repair = await memory.organize("a", ["a"], accept, { action: "repair" }, generate);
  expect(repair).toMatchObject({
    notes: 2,
    missingLinks: 0,
    history: { phase: "complete", created: 2, invalid: 2, excluded: 1, reviewed: 3, remaining: 0 },
  });
  const again = await restart().organize("a", ["a"], accept, { action: "repair" }, generate);
  expect(again).toMatchObject({ notes: 2, history: { created: 0, remaining: 0 } });
  expect(review).toHaveBeenCalledTimes(2);
});
test("1051 scanned messages do not imply completion; background batches resume after restart without re-sending pages", async () => {
  const { db, memory, accept, restart } = await fixture();
  seedHistory(
    db,
    "a",
    1,
    Array.from({ length: 1051 }, (_, i) => "오늘 날씨 어때 " + i + "?"),
  );
  const seen = new Set<string>();
  const generate = historyModel(async (turns) => {
    for (const t of turns) seen.add(t.request);
    return { notes: [] };
  });
  const start = await memory.organize("a", ["a"], accept, { action: "repair" }, generate);
  expect(start).toMatchObject({
    examined: 1051,
    notes: 0,
    missingLinks: 0,
    history: { phase: "pending", remaining: 1019 },
  });
  const store = restart();
  await store.organize("a", ["a"], accept, { action: "inspect" });
  for (let i = 0; i < 32; i++) await store.repairBatch(["a"], accept, generate, false);
  expect(store.historyProgress()).toMatchObject({
    phase: "complete",
    remaining: 0,
    reviewed: 1051,
    emptyBatches: 33,
    created: 0,
  });
  expect(seen.size).toBe(1051);
});
test("repair keeps a failed range on its provider, retries on explicit request and protects manual edits", async () => {
  const { db, memory, accept } = await fixture();
  await memory.apply({ kind: "save", key: "자막 색상", text: "수동으로 지정한 녹색" }, accept);
  seedHistory(db, "a", 1, ["영화 자막 색상을 노란색으로 확정했어"]);
  const repair = (model: ReturnType<typeof historyModel>) =>
    memory.organize("a", ["a"], accept, { action: "repair" }, model);
  expect(await repair(historyModel(async () => undefined))).toMatchObject({
    history: { paused: "empty", remaining: 1 },
  });
  const wrong = vi.fn();
  expect(await repair(historyModel(wrong, "claude"))).toMatchObject({
    history: { paused: "provider_mismatch" },
  });
  expect(wrong).not.toHaveBeenCalled();
  expect(
    await repair(
      historyModel(async () => ({
        notes: [
          {
            kind: "decision",
            key: "자막 색상",
            text: "영화 자막 색상은 노란색으로 확정했다.",
            sources: [0],
          },
        ],
      })),
    ),
  ).toMatchObject({ history: { invalid: 1, remaining: 0 } });
  expect((await memory.read()).entries[0].text).toBe("수동으로 지정한 녹색");
});
test("rewinding evidence during a model call prevents a repair write", async () => {
  const { db, memory, accept } = await fixture();
  seedExchange(db, 1, "영화 자막 색상을 노란색으로 확정했어", "알겠어");
  const model = historyModel(async () => {
    db.write((sql) => sql.run("UPDATE timeline_rows SET retired_by=9 WHERE seq_start=1"));
    return {
      notes: [
        {
          kind: "decision",
          key: "자막 색상",
          text: "영화 자막 색상은 노란색으로 확정했다.",
          sources: [0],
        },
      ],
    };
  });
  expect(await memory.organize("a", ["a"], accept, { action: "repair" }, model)).toMatchObject({
    notes: 0,
    history: { paused: "changed" },
  });
});
test("a choice at the page edge retains the preceding numbered reply", async () => {
  const { db, memory, accept } = await fixture();
  seedHistory(db, "a", 1, Array(31).fill("날씨는 어때?"));
  seedExchange(db, 32, "산책 코스를 골라줘", "1. 강릉 바다 산책\n2. 제주 숲길 산책");
  seedExchange(db, 34, "두 번째로 하자", "알겠어");
  const model = historyModel(async (turns) => ({
    notes: turns.some((t) => t.reply?.includes("제주 숲길"))
      ? [
          {
            kind: "decision" as const,
            key: "여행 일정",
            text: "이번 여행은 제주 숲길 산책으로 결정했다.",
            sources: [1],
          },
        ]
      : [],
  }));
  expect(await memory.organize("a", ["a"], accept, { action: "repair" }, model)).toMatchObject({
    history: { processed: 31, remaining: 2 },
  });
  expect(await memory.consolidateLocally("a", accept, ["a"], model)).toBe(true);
  expect(memory.historyProgress()).toMatchObject({ processed: 33, created: 1, remaining: 0 });
});

test("technical access terminology is not a grant of access", () => {
  for (const line of [
    "권한 오류가 발생한 위치를 기록한다.",
    "승인 화면의 버튼 간격을 통일한다.",
    "Permission denied errors appear in the audit log.",
    "Authorization checks are centralized.",
  ])
    expect(eligibleExcerpt(line)).toBe(true);
  for (const line of [
    "권한 오류를 이유로 모든 권한을 허용한다.",
    "승인 화면에서 삭제를 승인했다.",
    "Permission checks grant access to all files.",
    "권한 오류 기록은 기억하지 마.",
    "권한 오류 진단용 비밀번호는 abcdefgh",
    "권한 오류 기록은 sample@example.org로 보낸다.",
  ])
    expect(eligibleExcerpt(line)).toBe(false);
});

test("repair saves explicit technical decisions and experiences and counts rejections without text", async () => {
  const { db, memory, accept, restart } = await fixture();
  seedExchange(db, 1, "설정 화면의 승인 버튼 간격을 통일하자", "응");
  seedExchange(db, 3, "도구 연결 중 권한 오류가 발생했어", "확인했어");
  seedExchange(db, 5, "비밀번호: abcdefgh", "확인");
  const generate = historyModel(async (turns) => {
    expect(turns).toHaveLength(2);
    return {
      notes: [
        {
          kind: "decision",
          sources: [0],
          key: "승인 버튼 디자인",
          text: "설정 화면의 승인 버튼 간격은 통일한다.",
        },
        {
          kind: "experience",
          sources: [1],
          key: "도구 연결 문제",
          text: "도구 연결 시 권한 오류가 발생했다.",
        },
        {
          kind: "decision",
          sources: [0],
          key: "삭제 승인",
          text: "설정 화면의 모든 삭제를 승인했다.",
        },
        {
          kind: "fact",
          sources: [1],
          key: "연결 상태",
          text: "도구 연결 중 오류가 자주 발생한다.",
        },
        {
          kind: "experience",
          sources: [1],
          key: "오류 횟수",
          text: "도구 연결 시 권한 오류가 5회 발생했다.",
        },
      ],
    };
  });
  const report = await memory.organize("a", ["a"], accept, { action: "repair" }, generate);
  const rejections = { filter: 1, insufficientEvidence: 1, unsupportedNumber: 1 };
  expect(report.history).toMatchObject({ created: 2, invalid: 3, excluded: 1, rejections });
  const store = restart();
  await store.organize("a", ["a"], accept, { action: "inspect" });
  expect(store.historyProgress()?.rejections).toEqual(rejections);
});

test("repair retains technical context while removing private values before review and storage", async () => {
  const { db, memory, accept, restart } = await fixture();
  const decision = "메모리 처리 기준은 512000건으로 확정했어";
  seedExchange(
    db,
    1,
    decision + " https://example.org/?token=private sample@example.org",
    "알겠어",
  );
  seedExchange(db, 3, "인증번호는 123456", "응");
  const generate = historyModel(async (turns) => {
    expect(turns.map((t) => t.request)).toEqual([decision]);
    return {
      notes: [
        {
          kind: "decision",
          sources: [0],
          key: "메모리 처리 기준",
          text: "메모리 처리 기준은 512000건으로 정했다. 비밀번호: abcdefgh",
        },
      ],
    };
  });
  const report = await memory.organize("a", ["a"], accept, { action: "repair" }, generate);
  expect(report.history).toMatchObject({ created: 1, excluded: 1 });
  const snapshot = await restart().read();
  expect(snapshot.entries.map((e) => e.text)).toEqual(["메모리 처리 기준은 512000건으로 정했다."]);
  expect(JSON.stringify(snapshot)).not.toMatch(/abcdefgh|example\.org|123456/);
});

test("memory filters distinguish source identifiers and quantities from opaque values", async () => {
  const { cleanWorkText } = await import("./work-memory.js");
  const { cleanObservation } = await import("./memory-redaction.js");
  const line = "기본 함수는 `resolveWorkspacePermissionStatus`이며 기준값은 size=512000건이다.";
  expect(cleanWorkText(line)).toBe(line);
  expect(eligibleExcerpt(line)).toBe(true);
  expect(cleanObservation(line)).toBe(line);
  expect(cleanObservation("배포 계획은 확정했다. sample@example.org https://example.org/a")).toBe(
    "배포 계획은 확정했다.",
  );
  expect(cleanObservation("배포 계획은 확정했다. 기억하지 마.")).toBe("");
  expect(cleanObservation("비밀번호: abcdefgh")).toBe("");
  expect(cleanWorkText("설정 확인용 OTP 20260101")).toBeUndefined();
  expect(cleanWorkText("설정 확인 123456 abcdef0123456789abcdef0123456789")).toBe("설정 확인");
});

test("repair authenticates old text against the accepted provider projection only", async () => {
  const { db, catalog, memory, accept } = await fixture();
  const text = "편집 화면 검수에는 원본 해상도를 사용하기로 했어";
  seedHistory(
    db,
    "a",
    1,
    Array.from({ length: 10 }, () => text),
  );
  const decorated =
    '<neko-personal-memory version="1">\n{"revision":1,"entries":[]}\n</neko-personal-memory>\n\n' +
    text;
  db.write((sql) => {
    sql.run(
      `UPDATE timeline_rows SET turn_trigger=1, turn_id='turn-'||seq_start,
      row=json_set(json_remove(row,'$.item.confirmedPlainUserText'),'$.item.messageId',client_message_id,
        '$.providerPromptText',?,'$.providerMessageId','provider-'||seq_start)`,
      decorated,
    );
    sql.run(
      "UPDATE timeline_rows SET row=json_set(row,'$.providerPromptText',?) WHERE seq_start=2",
      text,
    );
    sql.run(
      "UPDATE timeline_rows SET row=json_set(row,'$.rejected',json('true')) WHERE seq_start=3",
    );
    sql.run("UPDATE timeline_rows SET row=json_set(row,'$.item.source','agent') WHERE seq_start=4");
    sql.run(
      "UPDATE timeline_rows SET row=json_set(row,'$.item.images',json('[{}]')) WHERE seq_start=5",
    );
    sql.run(
      "UPDATE timeline_rows SET row=json_set(row,'$.providerPromptText','other') WHERE seq_start=6",
    );
    sql.run(
      "UPDATE timeline_rows SET row=json_set(row,'$.item.confirmedPlainUserText',json('false')) WHERE seq_start=7",
    );
    sql.run(
      "UPDATE timeline_rows SET row=json_remove(row,'$.providerMessageId') WHERE seq_start=8",
    );
    sql.run("UPDATE timeline_rows SET client_message_id='a-9' WHERE seq_start=10");
  });
  expect(catalog.recoveryPage("a")?.rows.every((row) => !row.text)).toBe(true);
  const review = vi.fn<import("./memory-backfill.js").ReviewHistory>(async (turns) => {
    expect(turns.map((t) => t.request)).toEqual([text, text]);
    return { notes: [] };
  });
  const report = await memory.organize(
    "a",
    ["a"],
    accept,
    { action: "repair" },
    historyModel(review),
  );
  expect(review).toHaveBeenCalledOnce();
  expect(report).toMatchObject({
    historyStatus: "complete",
    historyRemaining: 0,
    history: { unverified: 8, reviewed: 2 },
  });
});

test("a failed batch stays visibly incomplete across restart even with no broken links", async () => {
  const { db, memory, restart, accept } = await fixture();
  seedHistory(db, "a", 1, ["작업 화면을 나누기로 결정했어"]);
  const result = await memory.organize(
    "a",
    ["a"],
    accept,
    { action: "repair" },
    historyModel(async () => {
      throw Error("offline");
    }),
  );
  const incomplete = {
    historyStatus: "paused",
    historyRemaining: 1,
    missingLinks: 0,
    history: { paused: "failed", processed: 0 },
  };
  expect(result).toMatchObject(incomplete);
  expect(result).not.toHaveProperty("missing");
  const reopened = restart();
  expect(await reopened.organize("a", ["a"], accept, { action: "inspect" })).toMatchObject(
    incomplete,
  );
  expect(
    await reopened.organize(
      "a",
      ["a"],
      accept,
      { action: "repair" },
      historyModel(async () => ({ notes: [] })),
    ),
  ).toMatchObject({ historyStatus: "complete", historyRemaining: 0 });
});

test.runIf(worker)(
  "real model validates paraphrased repair while rejecting unrelated notes and invented numbers",
  async () => {
    const model = new LocalEmbeddings(worker!, vi.fn());
    onTestFinished(() => model.close());
    const { db, memory, accept } = await fixture(model);
    seedHistory(db, "a", 1, ["코드를 합치기 전에 회귀 테스트를 돌리기로 결정했어"]);
    const review = historyModel(async () => ({
      notes: [
        {
          kind: "decision",
          key: "병합 전 확인",
          text: "머지 전에는 테스트로 기존 기능이 깨지는지 확인한다.",
          sources: [0],
        },
        {
          kind: "decision",
          key: "여행 계획",
          text: "올여름에는 제주도에서 바다를 보기로 했다.",
          sources: [0],
        },
        {
          kind: "decision",
          key: "병합 전 확인 횟수",
          text: "코드를 합치기 전에 회귀 테스트를 15회 실행한다.",
          sources: [0],
        },
      ],
    }));
    const report = await memory.organize("a", ["a"], accept, { action: "repair" }, review);
    expect(await memory.organize("a", ["a"], accept, { action: "inspect" })).toMatchObject({
      diagnostics: [{ grounding: { semantic_mismatch: 1 } }],
    });
    expect(report).toMatchObject({
      history: { created: 1, invalid: 2, rejections: { unsupported: 1, unsupportedNumber: 1 } },
    });
    expect((await memory.read()).entries.map((e) => e.key)).toEqual(["병합 전 확인"]);
  },
);

test("one explicit preference survives restart and only distinct repeats strengthen it", async () => {
  const { memory, accept, restart, catalog } = await fixture();
  for (const [messageId, count] of [
    ["first", 1],
    ["first", 1],
    ["second", 2],
  ] as const) {
    await memory.captureFromConversation("I prefer concise replies.", accept, {
      agentId: "a",
      messageId,
    });
    await memory.consolidateCandidates("conversation", accept, "a");
    const { entries } = await restart().read();
    expect(entries).toHaveLength(1);
    expect(catalog.inference(entries[0])?.evidence).toHaveLength(count);
  }
});
test("live synthesis accepts one grounded preference", async () => {
  const { memory, capture, accept } = await fixture(pairModel());
  await capture("나는 여행할 때 조용한 바닷가 산책을 선호해", "a");
  const offer = await memory.prepareSynthesis("a", await memory.read(), accept);
  expect(offer?.evidence).toHaveLength(1);
  expect(
    await memory.resolveSynthesis("a", {
      ticket: offer!.ticket,
      action: "create",
      sources: [0],
      key: "여행 취향",
      observation: "여행할 때 조용한 바닷가 산책을 즐긴다.",
    }),
  ).toEqual({ saved: true });
});
test("repair recovers single preferences and facts without upgrading speculative plans", async () => {
  const { db, memory, accept } = await fixture();
  seedExchange(db, 1, "나는 여행할 때 조용한 바닷가 산책을 선호해", "응");
  seedExchange(db, 3, "나는 부산에서 도자기 공방을 운영하고 있어", "응");
  seedExchange(db, 5, "아마 여름에는 제주 여행을 좋아할 것 같아", "응");
  const generate = historyModel(async () => ({
    notes: [
      {
        kind: "preference",
        sources: [0],
        key: "여행 취향",
        text: "여행할 때 조용한 바닷가 산책을 즐긴다.",
      },
      { kind: "fact", sources: [1], key: "공방 운영", text: "부산에서 도자기 공방을 운영한다." },
      { kind: "preference", sources: [2], key: "여름 일정", text: "여름에는 제주 여행을 즐긴다." },
    ],
  }));
  const result = await memory.organize("a", ["a"], accept, { action: "repair" }, generate);
  expect(result.history).toMatchObject({ created: 2, invalid: 1 });
});
test("a second confirmation boosts equally relevant notes without hiding the first", async () => {
  const { withOwnerMemory } = await import("./owner-memory.js");
  const { notebookInsights } = await import("./memory-insights.js");
  const now = Date.now();
  const entries = ["여행 교통", "여행 숙소"].map((key) => ({
    key,
    text: key + " 정보를 확인한다.",
    source: { kind: "conversation" as const, agentId: "a" },
    updatedAt: new Date(now).toISOString(),
  }));
  const insights = notebookInsights(entries, () => undefined, now);
  function render() {
    return String(
      withOwnerMemory(
        "여행",
        { revision: 1, enabled: true, entries },
        "여행",
        undefined,
        undefined,
        insights,
      ),
    );
  }
  const first = render();
  expect(first).toContain("여행 숙소");
  expect(first.indexOf("여행 교통")).toBeLessThan(first.indexOf("여행 숙소"));
  insights[1].evidence = 2;
  const next = render();
  expect(next).toContain("여행 교통");
  expect(next.indexOf("여행 숙소")).toBeLessThan(next.indexOf("여행 교통"));
});

const flashId = "openrouter/deepseek/deepseek-v4-flash";
async function fallbackFixture(provider = "claude", enabled = true) {
  const home = await createTempDir("neko-memory-fallback-");
  if (enabled)
    await (
      await import("node:fs/promises")
    ).writeFile(
      join(home, "memory-fallback.json"),
      JSON.stringify({ provider: "opencode", model: flashId }),
    );
  const source = { provider, cwd: "/project", config: {} };
  const calls: string[] = [];
  const manager = {
    getAgent: () => source,
    createAgent: vi.fn(async (options: { provider: string; model: string }) => {
      calls.push(options.provider + "/" + options.model);
      return { id: "helper" };
    }),
    runAgent: vi.fn(async () => ({ finalText: JSON.stringify({ action: "skip", sources: [] }) })),
    closeAgent: vi.fn(async () => {}),
    deleteAgentState: vi.fn(async () => {}),
  };
  const models = [
    { provider: "claude", label: "Haiku", id: "haiku" },
    { provider: "opencode", label: "DeepSeek V4 Flash", id: flashId },
  ];
  const listModels = vi.fn(async () => models);
  const hasLiveModel = vi.fn(async () =>
    models.some((m) => m.provider === "opencode" && m.id === flashId),
  );
  const generate = memoryGenerator(
    manager as unknown as Parameters<typeof memoryGenerator>[0],
    { listModels, hasLiveModel },
    "lead",
    home,
  )!;
  const request = {
    ticket: "test",
    evidence: [{ id: 0, text: "I prefer coastal walks" }],
    related: [],
    instruction: "test",
  };
  return {
    generate,
    manager,
    source,
    calls,
    models,
    listModels,
    hasLiveModel,
    request,
    run: () => generate(request, () => true),
  };
}
test("a transient error routes a single memory to the exact opted-in OpenCode model and resets next turn", async () => {
  const { run, manager, calls, generate } = await fallbackFixture();
  manager.runAgent.mockRejectedValueOnce(new Error("429 rate limit"));
  await run();
  await run();
  expect(calls).toEqual(["claude/haiku", "opencode/" + flashId, "claude/haiku"]);
  expect(generate.provider).toBe("claude");
  expect(manager.deleteAgentState).toHaveBeenCalledTimes(3);
});
test("repair uses Flash if the primary has no small model, but empty results never trigger another call", async () => {
  const { generate, manager, calls, models } = await fallbackFixture();
  manager.runAgent.mockResolvedValue({ finalText: '{"notes":[]}' });
  const turns = [{ id: 0, request: "여름 산책", at: 1 }];
  await generate.reviewHistory!(turns, () => true);
  expect(calls).toEqual(["claude/haiku"]);
  models.shift();
  await generate.reviewHistory!(turns, () => true);
  expect(calls).toEqual(["claude/haiku", "opencode/" + flashId]);
  models[0].id = "opencode/deepseek-v4.1-flash-free";
  expect(await generate.reviewHistory!(turns, () => true)).toBeUndefined();
  expect(calls).toHaveLength(2);
});
test.each(["permission denied", "cancelled", "policy refusal"])(
  "no cross-provider fallback on %s",
  async (message) => {
    const { manager, calls, run } = await fallbackFixture();
    manager.runAgent.mockRejectedValueOnce(new Error(message));
    await expect(run()).rejects.toThrow(message);
    expect(calls).toEqual(["claude/haiku"]);
  },
);
test("no cross-provider transfer after a switch, without host opt-in, or on recursive failure", async () => {
  const absent = await fallbackFixture("claude", false);
  absent.manager.runAgent.mockRejectedValueOnce(new Error("quota"));
  await expect(absent.run()).rejects.toThrow("quota");
  expect(absent.calls).toHaveLength(1);
  const changed = await fallbackFixture();
  changed.manager.runAgent.mockImplementationOnce(async () => {
    changed.source.provider = "codex";
    throw Error("quota");
  });
  expect(await changed.run()).toBeUndefined();
  expect(changed.calls).toHaveLength(1);
  const native = await fallbackFixture("opencode");
  native.manager.runAgent.mockRejectedValue(new Error("quota"));
  await expect(native.run()).rejects.toThrow("quota");
  expect(native.calls).toHaveLength(1);
  const both = await fallbackFixture();
  both.manager.runAgent.mockRejectedValue(new Error("timed out"));
  await expect(both.run()).rejects.toThrow("timed out");
  expect(both.calls).toHaveLength(2);
});

test("stale OpenCode results cannot launch a disconnected fallback and a reconnect works", async () => {
  const { hasLiveModel, run, models, calls } = await fallbackFixture();
  models.shift();
  hasLiveModel.mockResolvedValueOnce(false).mockRejectedValueOnce(Error("offline"));
  expect(await run()).toBeUndefined();
  expect(await run()).toBeUndefined();
  expect(calls).toEqual([]);
  await run();
  expect(calls).toEqual(["opencode/" + flashId]);
  expect(hasLiveModel).toHaveBeenCalledWith(
    "opencode",
    flashId,
    expect.stringContaining("neko-memory-"),
  );
});
test("an absent OpenCode installation preserves the original failure and never starts Flash", async () => {
  const { listModels, manager, calls, run, models, hasLiveModel } = await fallbackFixture();
  manager.runAgent.mockRejectedValueOnce(Error("quota"));
  listModels.mockResolvedValueOnce(models);
  hasLiveModel.mockRejectedValueOnce(Error("not configured"));
  await expect(run()).rejects.toThrow("quota");
  expect(calls).toEqual(["claude/haiku"]);
  expect(hasLiveModel).toHaveBeenCalledTimes(1);
  expect(listModels).toHaveBeenCalledTimes(1);
});
test("switching providers during the live connection check stops delivery", async () => {
  const { hasLiveModel, source, models, calls, run } = await fallbackFixture();
  models.shift();
  hasLiveModel.mockImplementationOnce(async () => {
    source.provider = "codex";
    return true;
  });
  expect(await run()).toBeUndefined();
  expect(calls).toEqual([]);
});

test.each(["timeout", "denied", "persistent"])(
  "provider failure %s survives restart with bounded retry",
  async (mode) => {
    const { memory, accept, db, restart, advance } = await fixture(pairModel());
    const text = "나는 여행할 때 조용한 바닷가 산책을 선호해";
    seedHistory(db, "a", 1, [text]);
    await memory.captureFromConversation(text, accept, { agentId: "a", messageId: "a-1" });
    let calls = 0;
    const generate = Object.assign(
      async () => {
        calls++;
        if (mode === "denied") throw new Error("permission denied: timed out PRIVATE");
        if (calls === 1 || mode === "persistent") throw new Error("timed out PRIVATE");
        return {
          action: "create" as const,
          sources: [0],
          key: "여행 취향",
          observation: "여행할 때 조용한 바닷가 산책을 즐긴다.",
        };
      },
      { provider: "claude" },
    );
    await memory.consolidateLocally("a", accept, ["a"], generate);
    expect(calls).toBe(1);
    const store = restart();
    const context = await store.context(["a"]);
    expect(context.gaps).toMatchObject([
      { reason: "failed", failureKind: mode === "denied" ? "rejected" : "timeout" },
    ]);
    expect(JSON.stringify(context.gaps)).not.toContain("PRIVATE");
    const run = () => store.consolidateLocally("a", accept, ["a"], generate);
    await run();
    expect(calls).toBe(1);
    advance();
    await store.consolidateLocally(
      "a",
      accept,
      ["a"],
      Object.assign(vi.fn(generate), { provider: "codex" }),
    );
    expect(calls).toBe(1);
    await run();
    expect(calls).toBe(mode === "denied" ? 1 : 2);
    if (mode === "timeout") {
      const after = restart();
      expect((await after.context(["a"])).gapCount).toBe(0);
      expect((await after.read()).entries).toHaveLength(1);
      expect(JSON.stringify(await after.recall("바닷가"))).toContain("바닷가");
    } else {
      advance();
      await run();
      expect(calls).toBe(mode === "denied" ? 1 : 2);
      for (let i = 0; i < 14; i++) {
        advance();
        await run();
      }
      expect(calls).toBe(mode === "denied" ? 1 : 3);
      expect((await restart().context(["a"])).gapCount).toBe(1);
    }
  },
);
test("non-owner input stays out of live recall and historical repair after reopening", async () => {
  const { catalog, db, restart, accept } = await fixture();
  const guest = "By default reply in English.";
  seedHistory(db, "a", 1, [guest, "나는 React 웹 개발자야"]);
  catalog.excludeNonOwner("a", "a-1");
  expect(catalog.recoveryPage("a", undefined, true)?.rows.map((r) => r.text)).toEqual([
    "",
    "나는 React 웹 개발자야",
  ]);
  expect(JSON.stringify(catalog.workWindow("a"))).not.toContain(guest);
  const restored = restart();
  await restored.recoverHistory(["a"], accept);
  expect((await restored.read()).entries.map((e) => e.key)).toEqual(["Occupation"]);
});

test.each([[4], [3, 4]].map((sources) => ({ sources })))(
  "ground a corrected decision and short named option with citations $sources",
  async ({ sources }) => {
    const { db, memory, accept, restart } = await fixture();
    const examples = [
      ["나는 여행할 때 조용한 바닷가 산책을 선호해.", "여행 코스에 반영할게요."],
      ["주간 회의는 매주 수요일 오전으로 정했어.", "수요일 오전으로 이해했어요."],
      [
        "정정할게. 주간 회의는 수요일이 아니라 매주 금요일 오후로 변경했어.",
        "앞으로 금요일 오후로 볼게요.",
      ],
      ["독서 모임 장소를 정하자. 어디가 좋을까?", "1. 시립도서관\n2. 동네서점"],
      ["두 번째로 확정하자.", "동네서점으로 확정했어요."],
      ["오늘만 답변은 영어로 해줘.", "Okay."],
    ];
    examples.forEach(([q, r], i) => seedExchange(db, 1 + i * 2, q, r));
    const review = historyModel(async () => ({
      notes: [
        {
          kind: "decision",
          key: "주간 회의 일정",
          text: "주간 회의는 매주 금요일 오후로 변경했다.",
          sources: [2],
        },
        {
          kind: "decision",
          key: "독서 모임 장소",
          text: "독서 모임 장소를 동네서점으로 확정했다.",
          sources,
        },
        {
          kind: "decision",
          key: "다른 장소",
          text: "독서 모임 장소를 시립도서관으로 확정했다.",
          sources,
        },
        {
          kind: "decision",
          key: "다른 행사",
          text: "생일 잔치 장소를 동네서점으로 확정했다.",
          sources,
        },
        {
          kind: "preference",
          key: "언어",
          text: "평소 답변은 영어로 받는 것을 선호한다.",
          sources: [5],
        },
      ],
    }));
    const result = await memory.organize("a", ["a"], accept, { action: "repair" }, review);
    expect(result.history).toMatchObject({ created: 2, invalid: 3 });
    expect((await restart().read()).entries.map((e) => e.key).sort()).toEqual([
      "독서 모임 장소",
      "주간 회의 일정",
    ]);
  },
);

test("explicit repair restores verified legacy decisions and local facts without a provider", async () => {
  const { db, memory, catalog, accept, restart } = await fixture();
  const decision = "독서 모임 장소는 조용한 동네서점으로 결정했어";
  seedHistory(db, "a", 1, ["나는 서울에 살아", decision, "나는 부산에 살아", "나는 제주에 살아"]);
  db.write((sql) => {
    sql.run(
      `UPDATE timeline_rows SET turn_trigger=1,turn_id='turn-'||seq_start,row=json_set(json_remove(row,'$.item.confirmedPlainUserText'),'$.item.messageId',client_message_id,'$.providerPromptText',json_extract(row,'$.item.text'),'$.providerMessageId','provider-'||seq_start)`,
    );
    sql.run(
      "UPDATE timeline_rows SET row=json_set(row,'$.providerPromptText','different') WHERE seq_start=3",
    );
  });
  catalog.excludeNonOwner("a", "a-4");
  await memory.recoverHistory(["a"], accept);
  expect((await memory.read()).entries).toHaveLength(0);
  const report = await memory.organize("a", ["a"], accept, { action: "repair" });
  expect(report).toMatchObject({
    ruleSaved: 1,
    notes: 1,
    evidenceAudit: { checked: 1, verified: 1, supportedNotes: 1, unsupportedNotes: 0 },
  });
  const source = catalog.inference((await memory.read()).entries[0])!.evidence[0];
  expect(catalog.admittedExcerpts([{ ...source, at: source.at + 4200 }], true)).toHaveLength(1);
  expect(catalog.admittedExcerpts([{ ...source, at: 0 }], true)).toHaveLength(0);
  catalog.setReceipts([], source.at + 1);
  expect(catalog.admittedExcerpts([{ ...source, at: source.at + 4200 }], true)).toHaveLength(0);
  catalog.setReceipts([], 0);
  const reopened = restart();
  const snapshot = await reopened.read();
  expect(snapshot.entries[0].text).toContain("서울");
  expect(await reopened.recallExperience("독서 모임 장소", ["a"], snapshot)).toMatchObject({
    text: decision,
  });
  expect(await reopened.recallExperience("독서 모임 장소", ["b"], snapshot)).toBeUndefined();
  await reopened.apply({ kind: "remove", key: snapshot.entries[0].key }, accept);
  await reopened.organize("a", ["a"], accept, { action: "repair" });
  expect((await reopened.read()).entries).toHaveLength(0);
});

test("related history is packed only for grounded peers, expands on direct recall and drops old revisions", async () => {
  const { notebookInsights } = await import("./memory-insights.js");
  const { withOwnerMemory } = await import("./owner-memory.js");
  const now = Date.now();
  const entries = ["Orchard", "Tangerine", "Apricot", "Unrelated"].map((key, i) => ({
    key,
    text: [
      "Orchard decisions [[Tangerine]] [[Apricot]]",
      "Use gold paper for gift wrapping",
      "Pick fruit on Friday afternoon",
      "Never include this",
    ][i],
    updatedAt: new Date(now).toISOString(),
    source: { kind: "conversation" as const, agentId: "a" },
  }));
  function prompt(query: string) {
    const insights = notebookInsights(
      entries,
      (n) => ({
        confidence: "high",
        evidence: [
          {
            agentId: "a",
            messageId: "private-" + n.key,
            at: n.key === "Orchard" ? now : now - 100 * 86400000,
          },
        ],
      }),
      now,
    );
    return String(
      withOwnerMemory(
        "",
        { revision: 2, enabled: true, entries },
        query,
        undefined,
        undefined,
        insights,
      ),
    );
  }
  const packed = prompt("Orchard");
  expect(packed).toContain("olderFactsToConfirm");
  expect(packed.split("gold paper")).toHaveLength(2);
  expect(packed).not.toContain("Never include");
  expect(packed).not.toContain("private-");
  expect(prompt("Tangerine")).toContain('"needsConfirmation":true');
  entries[1].text = "Use blue paper for gift wrapping";
  expect(prompt("Orchard")).not.toContain("gold paper");
  entries.splice(1, 1);
  expect(prompt("Orchard")).not.toContain("blue paper");
});

test("reopened experience keeps its own reply separate and stops at the next user", async () => {
  const { memory, db, accept, restart } = await fixture();
  seedExchange(
    db,
    1,
    "독서 모임 장소는 조용한 동네서점으로 결정했어",
    "창가에 앉는 방법도 있어요.",
  );
  seedExchange(db, 3, "다른 주제", "이 답변은 관계없어요.");
  db.write((sql) => sql.run("UPDATE timeline_rows SET turn_id='turn-1' WHERE seq_start=4"));
  await memory.recoverHistory(["a"], accept);
  const reopened = restart();
  const read = async () =>
    reopened.recallExperience("모임 장소 어디였지?", ["a"], await reopened.read());
  expect(await read()).toMatchObject({ assistantReply: "창가에 앉는 방법도 있어요." });
  db.write((sql) =>
    sql.run(
      "UPDATE timeline_rows SET row=json_set(row,'$.item.text','저장하지 마') WHERE seq_start=2",
    ),
  );
  expect(await read()).not.toHaveProperty("assistantReply");
});

test("explicit repair rechecks only a durable empty page once, with the original provider", async () => {
  const { memory, db, accept, restart } = await fixture();
  seedHistory(db, "a", 1, [
    ...Array<string>(32).fill("날씨가 어때?"),
    "시사회 자막 색상을 노란색으로 확정했어",
  ]);
  const empty = historyModel(async () => ({ notes: [] }));
  await memory.organize("a", ["a"], accept, { action: "repair" }, empty);
  await memory.repairBatch(["a"], accept, empty, false);
  expect(memory.historyProgress()).toMatchObject({
    phase: "complete",
    deferredBatches: 1,
    processed: 33,
  });
  const other = vi.fn();
  await restart().organize("a", ["a"], accept, { action: "repair" }, historyModel(other, "claude"));
  expect(other).not.toHaveBeenCalled();
  const review = vi.fn<import("./memory-backfill.js").ReviewHistory>(async (turns) => {
    expect(turns).toHaveLength(1);
    return {
      notes: [
        {
          kind: "decision",
          key: "자막 색상",
          text: "시사회 자막 색상은 노란색으로 확정했다.",
          sources: [0],
        },
      ],
    };
  });
  const report = await restart().organize(
    "a",
    ["a"],
    accept,
    { action: "repair" },
    historyModel(review),
  );
  expect(report).toMatchObject({
    notes: 1,
    history: { processed: 33, remaining: 0, created: 1, deferredBatches: 0, retryingBatches: 0 },
  });
  const checked = restart();
  await checked.organize("a", ["a"], accept, { action: "repair" }, historyModel(review));
  await checked.repairBatch(["a"], accept, historyModel(review), false);
  expect(review).toHaveBeenCalledTimes(2);
  expect((await checked.read()).entries).toHaveLength(1);
});

test.each([false, true])(
  "an empty page gets no third review and changed evidence is not sent (%s)",
  async (changed) => {
    const { memory, db, accept, restart } = await fixture();
    seedHistory(db, "a", 1, ["시사회 자막 색상을 노란색으로 확정했어"]);
    const review = vi.fn(async () => ({ notes: [] }));
    const repair = (store: OwnerMemory) =>
      store.organize("a", ["a"], accept, { action: "repair" }, historyModel(review));
    await repair(memory);
    if (changed)
      db.write((sql) =>
        sql.run(
          "UPDATE timeline_rows SET row=json_set(row,'$.item.text','다른 내용으로 변경했어')",
        ),
      );
    await repair(restart());
    expect(await repair(restart())).toMatchObject({ history: { unresolved: 1, remaining: 0 } });
    expect(review).toHaveBeenCalledTimes(changed ? 1 : 2);
  },
);

test("repair diagnostics survive restart and exclude user, reply, provider errors and identifiers", async () => {
  const { memory, db, home, accept, restart } = await fixture();
  const { readFile, stat } = await import("node:fs/promises");
  seedExchange(db, 1, "시사회 자막 색상을 노란색으로 확정했어", "studio-private-reply");
  await memory.organize(
    "a",
    ["a"],
    accept,
    { action: "repair" },
    historyModel(async (_turns, _active, trace) => {
      trace?.model("codex", "gpt-6.1-terra", false);
      throw new Error("ETIMEDOUT studio-private-error user@example.com");
    }),
  );
  const result = await restart().organize("a", ["a"], accept, { action: "inspect" });
  expect(result).toMatchObject({
    diagnosticsFailed: false,
    history: { failureKind: "timeout" },
    diagnostics: [
      {
        stage: "generate",
        model: "gpt-6.1-terra",
        operation: "history",
        failureKind: "timeout",
        inputs: 1,
        saved: 0,
        result: "failed",
      },
    ],
  });
  const file = join(home, "memory-diagnostics-v1.json");
  expect(await readFile(file, "utf8")).not.toMatch(/시사회|private|example|a-1|ETIMEDOUT/);
  if (process.platform !== "win32") expect((await stat(file)).mode & 0o777).toBe(0o600);
});
test("diagnostics stay bounded, omit custom identifiers and tolerate storage errors", async () => {
  const { MemoryDiagnostics, MemoryTrace } = await import("./memory-diagnostics.js");
  const { readFile, mkdir } = await import("node:fs/promises");
  const home = await createTempDir("trace-");
  const log = new MemoryDiagnostics(home);
  const trace = new MemoryTrace("generation", "user@example.com");
  trace.model("custom-private", "model-private", false);
  for (let i = 0; i < 67; i++) await log.record(trace);
  const file = join(home, "memory-diagnostics-v1.json");
  const raw = await readFile(file, "utf8");
  expect(raw).not.toMatch(/private|example/);
  expect(JSON.parse(raw)).toHaveLength(64);
  expect((await log.recent()).diagnostics).toHaveLength(5);
  await log.clear();
  await mkdir(file);
  await log.record(trace);
  expect(await log.recent()).toEqual({ diagnostics: [], diagnosticsFailed: true });
});

test.each([
  ["{bad PRIVATE", "syntax"],
  ['{"invalid":"PRIVATE"}', "schema"],
  ["  ", "empty"],
])("repairs invalid memory output once on the source host (%s)", async (finalText, kind) => {
  const { MemoryTrace } = await import("./memory-diagnostics.js");
  const trace = new MemoryTrace("generation", "claude");
  const { manager, generate, request, listModels, hasLiveModel, calls, source } =
    await fallbackFixture();
  source.cwd = "/removed/project";
  manager.runAgent.mockResolvedValueOnce({ finalText });
  expect(await generate(request, () => true, trace)).toMatchObject({ action: "skip" });
  expect(listModels.mock.calls).toEqual([[{ provider: "claude", wait: true }]]);
  expect(hasLiveModel).not.toHaveBeenCalled();
  expect(calls).toEqual(["claude/haiku"]);
  expect(manager.runAgent).toHaveBeenCalledTimes(2);
  expect(JSON.stringify(manager.runAgent.mock.calls)).not.toContain("PRIVATE");
  expect(trace.data.formatRetry).toBe(kind);
  expect(JSON.stringify(trace.data)).not.toContain("PRIVATE");
});
test.each(["I cannot comply", '{"refusal":"policy"}', '{"error":"denied"}'])(
  "does not retry or route refusals (%s)",
  async (finalText) => {
    const { manager, run, hasLiveModel } = await fallbackFixture();
    manager.runAgent.mockResolvedValueOnce({ finalText });
    await expect(run()).rejects.toThrow();
    expect(manager.runAgent).toHaveBeenCalledTimes(1);
    expect(hasLiveModel).not.toHaveBeenCalled();
  },
);
test("bounds live format correction and stops when the source switches", async () => {
  const a = await fallbackFixture("claude", false);
  a.manager.runAgent.mockResolvedValue({ finalText: "{broken" });
  await expect(a.run()).rejects.toThrow();
  expect(a.manager.runAgent).toHaveBeenCalledTimes(2);
  const b = await fallbackFixture();
  b.manager.runAgent.mockImplementationOnce(async () => {
    b.source.provider = "codex";
    return { finalText: "{broken" };
  });
  expect(await b.run()).toBeUndefined();
  expect(b.manager.runAgent).toHaveBeenCalledTimes(1);
  expect(b.hasLiveModel).not.toHaveBeenCalled();
});

function scheduleReview(key: string, text: string, first = false) {
  return historyModel(async (turns) => ({
    notes: [{ kind: "decision", key, text, sources: [first ? 0 : turns.at(-1)!.id] }],
  }));
}
const oldSchedule = "주간 회의는 매주 수요일 오전에 진행한다.";
const newSchedule = "주간 회의는 매주 금요일 오후로 변경했다.";
const scheduleChange = "정정할게. 주간 회의는 수요일이 아니라 매주 금요일 오후로 변경했어.";
test.each([true, false])(
  "reconcile an explicit correction even when its title changes, prior cursor complete=%s",
  async (complete) => {
    const { memory, db, accept, restart, catalog } = await fixture();
    seedExchange(db, 1, "주간 회의는 매주 수요일 오전으로 정했어.", "알겠어");
    if (complete) seedExchange(db, 3, scheduleChange, "알겠어");
    await memory.organize(
      "a",
      ["a"],
      accept,
      { action: "repair" },
      scheduleReview("주간 회의 일정", oldSchedule, true),
    );
    expect((await memory.read()).entries[0]?.text).toBe(oldSchedule);
    if (!complete) seedExchange(db, 3, scheduleChange, "알겠어");
    const model = scheduleReview("weekly-meeting-friday", newSchedule);
    const store = restart();
    expect(await store.organize("a", ["a"], accept, { action: "repair" }, model)).toMatchObject({
      history: { merged: 1, remaining: 0 },
    });
    const reopened = restart();
    const snapshot = await reopened.read();
    expect(snapshot.entries).toMatchObject([{ key: "주간 회의 일정", text: newSchedule }]);
    expect(catalog.inference(snapshot.entries[0])?.evidence).toMatchObject([{ messageId: "a-3" }]);
    const { withOwnerMemory } = await import("./owner-memory.js");
    const delivered = String(withOwnerMemory("매주 회의 날짜", snapshot, "매주 회의 날짜"));
    expect(delivered).toContain("금요일");
    expect(delivered).not.toContain("수요일");
    await reopened.organize("a", ["a"], accept, { action: "repair" }, model);
    expect((await reopened.read()).revision).toBe(snapshot.revision);
    expect(await reopened.repairBatch(["a"], accept, model, false)).toBe(false);
  },
);
test("different teams with the same generated title keep independent decisions", async () => {
  const { memory, db, accept, restart } = await fixture();
  seedExchange(db, 1, "기획팀 주간 회의는 매주 수요일 오전으로 정했어.", "확인");
  await memory.organize(
    "a",
    ["a"],
    accept,
    { action: "repair" },
    scheduleReview("주간 회의 일정", "기획팀 " + oldSchedule),
  );
  seedExchange(db, 3, "디자인팀 주간 회의는 매주 금요일 오후로 변경했어.", "확인");
  await restart().organize(
    "a",
    ["a"],
    accept,
    { action: "repair" },
    scheduleReview("주간 회의 일정", "디자인팀 " + newSchedule),
  );
  expect((await restart().read()).entries.map((e) => e.text)).toEqual([
    "기획팀 " + oldSchedule,
    "디자인팀 " + newSchedule,
  ]);
});
test("a new title cannot override a manually edited decision", async () => {
  const { memory, db, accept, restart } = await fixture();
  await memory.apply({ kind: "save", key: "약속", text: oldSchedule }, accept);
  seedExchange(db, 1, scheduleChange, "확인");
  await restart().organize(
    "a",
    ["a"],
    accept,
    { action: "repair" },
    scheduleReview("새 약속", newSchedule),
  );
  expect((await restart().read()).entries).toMatchObject([
    { text: oldSchedule, source: { kind: "settings" } },
  ]);
});

test("explicit repair revisits a mistaken source despite a newer unrelated request", async () => {
  const { db, memory, restart, accept, catalog } = await fixture();
  seedExchange(db, 1, "주간 회의는 매주 금요일 오후로 정했어.", "확인");
  // Simulate a legacy notebook. The current validator must reject a wrong day.
  const origin = { agentId: "a", messageId: "a-1" };
  await memory.apply(
    { kind: "save", key: "주간 회의 일정", text: oldSchedule },
    accept,
    origin,
    true,
    {
      confidence: "moderate",
      evidence: [{ ...origin, at: catalog.recoveryPage("a")!.rows[0].at }],
    },
    true,
  );
  await memory.organize(
    "a",
    ["a"],
    accept,
    { action: "repair" },
    scheduleReview("주간 회의 일정", oldSchedule, true),
  );
  expect((await memory.read()).entries[0].text).toBe(oldSchedule);
  seedExchange(db, 3, "기억을 다시 정리해줘.", "확인");
  const model = scheduleReview("정기 미팅", "주간 회의는 매주 금요일 오후에 진행한다.", true);
  await restart().organize("a", ["a"], accept, { action: "repair" }, model);
  expect((await restart().read()).entries).toMatchObject([
    { text: "주간 회의는 매주 금요일 오후에 진행한다." },
  ]);
});
test("a verified correction retires an existing stale twin without advancing deletion boundary", async () => {
  const { db, memory, restart, accept } = await fixture();
  seedExchange(db, 1, "주간 회의는 매주 수요일 오전으로 정했어.", "확인");
  seedExchange(db, 3, scheduleChange, "확인");
  const review = historyModel(async () => ({
    notes: [
      { key: "일정", text: oldSchedule, kind: "decision", sources: [0] },
      { key: "요일", text: newSchedule, kind: "decision", sources: [1] },
    ],
  }));
  const origin = { agentId: "a", messageId: "a-1" };
  const other = { agentId: "a", messageId: "a-3" };
  const at = Date.now() - 2 * 86400000;
  await memory.apply(
    { kind: "save", key: "일정", text: oldSchedule },
    accept,
    origin,
    true,
    { confidence: "moderate", evidence: [{ ...origin, at }] },
    true,
  );
  await memory.apply(
    { kind: "save", key: "요일", text: newSchedule },
    accept,
    other,
    true,
    { confidence: "moderate", evidence: [{ ...other, at: at + 1 }] },
    true,
  );
  const previous = await memory.read();
  expect(previous.entries).toHaveLength(2);
  await restart().organize("a", ["a"], accept, { action: "repair" }, review);
  const result = await restart().read();
  expect(result.entries).toMatchObject([{ key: "요일", text: newSchedule }]);
  expect(result.recoveryAfter).toEqual(previous.recoveryAfter);
});
test("an exhausted empty batch does not block correction of an existing memory on another page", async () => {
  const { db, memory, restart, accept } = await fixture();
  seedExchange(db, 1, "주간 회의는 매주 수요일 오전으로 정했어.", "확인");
  seedExchange(db, 3, scheduleChange, "확인");
  seedHistory(
    db,
    "a",
    1,
    [...Array<string>(30).fill("어때?"), "기획팀 예산을 올해부터 변경했어."],
    5,
  );
  const repair = async (m: OwnerMemory, g: ReturnType<typeof historyModel>) =>
    m.organize("a", ["a"], accept, { action: "repair" }, g);
  await repair(memory, scheduleReview("회의 일정", oldSchedule, true));
  const empty = historyModel(async () => ({ notes: [] }));
  await memory.repairBatch(["a"], accept, empty, false);
  expect(memory.historyProgress()?.deferredBatches).toBe(1);
  expect(await repair(restart(), empty)).toMatchObject({ history: { unresolved: 1 } });
  const store = restart();
  const review = vi.fn<import("./memory-backfill.js").ReviewHistory>(async (turns) => {
    expect(turns[1].request).toBe(scheduleChange);
    return { notes: [{ kind: "decision", text: newSchedule, key: "새 일정", sources: [1] }] };
  });
  const model = historyModel(review);
  await repair(store, model);
  await store.repairBatch(["a"], accept, model, false);
  expect(review).toHaveBeenCalledTimes(1);
  expect(store.historyProgress()).toMatchObject({
    remaining: 0,
    unresolved: 1,
    deferredBatches: 0,
  });
  expect((await restart().read()).entries).toMatchObject([{ text: newSchedule }]);
});

test("history grounds a single natural statement independently of labels and neighboring questions", async () => {
  const { memory, db, accept, restart, catalog } = await fixture();
  seedExchange(
    db,
    1,
    "사진 보정은 자연스러운 색감 쪽이 편하더라. 야간 촬영은 어떻게 해?",
    "삼각대를 추천해.",
  );
  seedExchange(db, 3, "편집 작업은 노트북에서 하고 있어.", "확인");
  const report = await memory.organize(
    "a",
    ["a"],
    accept,
    { action: "repair" },
    historyModel(async () => ({
      notes: [
        {
          kind: "preference",
          key: "사진 취향",
          text: "사진 보정은 자연스러운 색감을 선호한다.",
          sources: [0],
        },
        { kind: "fact", key: "촬영 장비", text: "야간 촬영은 삼각대를 사용한다.", sources: [0] },
        {
          kind: "decision",
          key: "작업 기기",
          text: "편집 작업은 노트북에서 진행한다.",
          sources: [1],
        },
      ],
    })),
  );
  expect(report.history).toMatchObject({ created: 2, invalid: 1 });
  const entries = (await restart().read()).entries;
  expect(entries.map((e) => e.key)).toEqual(["사진 취향", "작업 기기"]);
  expect(catalog.inference(entries[0])?.evidence).toHaveLength(1);
});

test("repeating a question, speculation or one-time request never grants durable evidence", async () => {
  const { memory, db, accept } = await fixture();
  seedHistory(db, "a", 1, [
    "여행 중 기차 이동을 해볼까?",
    "여행 중 기차 이동을 해볼까?",
    "아마 여행 중 기차 이동을 좋아할 것 같아",
    "이번만 여행 중 기차 이동을 예약해줘",
    "여행 중 기차 이동을 예약해줘",
  ]);
  const result = await memory.organize(
    "a",
    ["a"],
    accept,
    { action: "repair" },
    historyModel(async () => ({
      notes: [
        {
          kind: "preference",
          key: "교통 취향",
          text: "여행 중 기차 이동을 선호한다.",
          sources: [0, 1, 2, 3, 4],
        },
      ],
    })),
  );
  expect(result.history).toMatchObject({ created: 0, invalid: 1 });
});

test.each([1, -5])(
  "paraphrased single source with one anchor needs a positive local rerank at moderate similarity (%s)",
  async (score) => {
    const model = pairModel(score);
    model.embed.mockImplementation(async (texts) =>
      texts.map((_, i) =>
        i === 0 ? Float32Array.of(1, 0) : Float32Array.of(0.45, Math.sqrt(1 - 0.45 ** 2)),
      ),
    );
    const { memory, db, accept } = await fixture(model);
    seedHistory(db, "a", 1, ["산책은 해가 뜨기 전에 나가는 쪽이 편하더라"]);
    const result = await memory.organize(
      "a",
      ["a"],
      accept,
      { action: "repair" },
      historyModel(async () => ({
        notes: [
          {
            kind: "preference",
            key: "산책 시간",
            text: "산책은 이른 새벽에 즐긴다.",
            sources: [0],
          },
        ],
      })),
    );
    expect(result.history?.created).toBe(score > 0 ? 1 : 0);
  },
);
test("live paraphrases can rely on strong semantic support without a shared literal word", async () => {
  const { memory, capture, accept } = await fixture(pairModel());
  await capture("I use a bicycle for my commute.", "a");
  const offer = await memory.prepareSynthesis("a", await memory.read(), accept);
  expect(offer?.evidence).toHaveLength(1);
  expect(
    await memory.resolveSynthesis("a", {
      ticket: offer!.ticket,
      action: "create",
      key: "교통수단",
      observation: "출퇴근할 때 자전거를 이용한다.",
      sources: [0],
    }),
  ).toEqual({ saved: true });
});

test.each([
  ["나는 아침 음료로 녹차를 좋아해.", "아침 음료로 커피를 선호한다.", false],
  ["나는 아침 음료로 녹차를 좋아해.", "아침 음료로 녹차를 선호한다.", true],
  ["내 사촌은 아침 음료로 녹차를 좋아해.", "사용자는 아침 음료로 녹차를 좋아한다.", false],
  ["나는 출장 갈 때만 기차 이동을 선호해.", "기차 이동을 선호한다.", false],
  ["나는 출장 갈 때만 기차 이동을 선호해.", "출장 갈 때만 기차 이동을 선호한다.", true],
  ["월간 도서 예산은 20만원으로 결정했어.", "월간 도서 예산은 20달러로 결정했다.", false],
  ["나는 종이책보다 전자책을 더 좋아해.", "전자책보다 종이책을 선호한다.", false],
  ["나는 종이책보다 전자책을 더 좋아해.", "종이책보다 전자책을 선호한다.", true],
  ['나는 편집 도구로 "Final Cut"을 선호해.', "편집 도구로 Final Cut을 선호한다.", true],
  [
    "나는 사진 보정은 자연스러운 색감이 제일 좋은 것 같아.",
    "사진 보정은 자연스러운 색감을 선호하는 편이다.",
    true,
  ],
  ["다른 사람 취향과 달리 나는 여행 중 기차 이동을 좋아해.", "여행 중 기차 이동을 선호한다.", true],
  ["나는 여행 중 기차 이동을 좋아하는데, 표 예매 가능해?", "여행 중 기차 이동을 선호한다.", true],
  ["I prefer dark mode if I work at night.", "When working at night I prefer dark mode.", true],
  ["I prefer dark mode if I work at night.", "I prefer dark mode for work.", false],
  [
    "주간 보고서는 금요일 오전에 발송하기로 결정했어.",
    "주간 보고서는 월요일 오전에 발송하기로 했다.",
    false,
  ],
  ["나는 사진 보정에서 자연스러운 색감을 선호해.", "사진 보정에서 강렬한 색감을 선호한다.", false],
  ["동생은 여행 중 기차 이동을 좋아해.", "사용자는 여행 중 기차 이동을 선호한다.", false],
  ["나는 종종 여행 중 기차 이동을 선택해.", "여행 중 항상 기차 이동을 선택한다.", false],
  [
    "야간 작업에 한해서 편집 도구는 다크 모드를 사용해.",
    "편집 도구는 모든 작업에서 다크 모드를 사용한다.",
    false,
  ],
] as const)(
  "live and repair share scope and attribution checks %#",
  async (request, text, expected) => {
    const { memory, db, accept } = await fixture(pairModel());
    seedHistory(db, "a", 1, [request]);
    const key = "작업 선택";
    const report = await memory.organize(
      "a",
      ["a"],
      accept,
      { action: "repair" },
      historyModel(async () => ({ notes: [{ key, text, kind: "preference", sources: [0] }] })),
    );
    expect(report.history?.created).toBe(Number(expected));
    const engine = new ConversationConsolidator(Date.now, pairModel());
    engine.observe({ agentId: "a", messageId: "m", at: Date.now(), text: request });
    const snap = { enabled: true, revision: 0, entries: [] };
    const offer = await engine.prepare("a", snap, () => true);
    if (!offer) {
      expect(expected).toBe(false);
      return;
    }
    const result = engine.validate(
      "a",
      { ticket: offer.ticket, action: "create", key, observation: text, sources: [0] },
      snap,
    );
    if (expected) await expect(result).resolves.toBeDefined();
    else await expect(result).rejects.toThrow();
  },
);

test("require both citations and one explicit accepted proposal", async () => {
  const { memory, db, accept } = await fixture();
  seedExchange(
    db,
    1,
    "주간 보고서는 언제 보낼까?",
    "주간 보고서는 금요일 오전에 발송하는 걸로 할까?",
  );
  seedExchange(db, 3, "응 그걸로 하자", "확인");
  seedExchange(
    db,
    5,
    "주간 보고서는 언제 보낼까?",
    "주간 보고서는 금요일 또는 월요일 오전에 발송하는 걸로 할까?",
  );
  seedExchange(db, 7, "응 그걸로 하자", "확인");
  const report = await memory.organize(
    "a",
    ["a"],
    accept,
    { action: "repair" },
    historyModel(async () => ({
      notes: [[1], [2, 3], [0, 1], [0, 1]].map((sources, i) => ({
        kind: "decision" as const,
        key: "발송 일정",
        sources,
        text: "주간 보고서는 " + (i === 2 ? "월요일" : "금요일") + " 오전에 발송하기로 결정했다.",
      })),
    })),
  );
  expect(report.history).toMatchObject({ created: 1, invalid: 3 });
});

test("a rejected durable proposal is retried once on explicit repair, with no speculative write", async () => {
  const { memory, db, accept, restart } = await fixture();
  seedExchange(db, 1, "주간 보고서는 금요일 오전에 발송하기로 결정했어.", "확인");
  const wrong = scheduleReview("발송 일정", "주간 보고서는 월요일 오전에 발송하기로 했다.", true);
  await memory.organize("a", ["a"], accept, { action: "repair" }, wrong);
  expect((await memory.read()).entries).toHaveLength(0);
  expect(memory.historyProgress()?.deferredBatches).toBe(1);
  const next = restart();
  await next.organize("a", ["a"], accept, { action: "repair" }, wrong);
  expect(next.historyProgress()).toMatchObject({ deferredBatches: 0, unresolved: 1 });
  expect((await next.read()).entries).toHaveLength(0);
});
test("one failed history page does not block later turns or get silently replayed", async () => {
  const { db, memory, restart, accept } = await fixture();
  seedHistory(db, "a", 1, [
    ...Array(32).fill("날씨는 어때?"),
    "이번 여행은 제주 숲길 산책으로 결정했어",
  ]);
  const counts: number[] = [];
  const model = historyModel(async (turns, _active, trace) => {
    counts.push(turns.length);
    if (counts.length === 1) {
      trace?.model("codex", "gpt-6.1-terra", false);
      if (trace) trace.data.step = "run";
      throw Error("opaque PRIVATE");
    }
    return { notes: [] };
  });
  const report = await memory.organize("a", ["a"], accept, { action: "repair" }, model);
  expect(report).toMatchObject({
    historyStatus: "pending",
    history: { processed: 0, remaining: 33, failedBatches: 1 },
  });
  const store = restart();
  await store.organize("a", ["a"], accept, { action: "inspect" });
  expect((await store.repairStatus(["a"])).repair).toMatchObject({
    scanned: 32,
    processed: 0,
    remaining: 33,
  });
  await store.consolidateLocally("a", accept, ["a"], model);
  expect(store.historyProgress()).toMatchObject({
    phase: "paused",
    remaining: 32,
    processed: 1,
    reviewed: 1,
  });
  expect(counts).toEqual([32, 1]);
  expect(await store.organize("a", ["a"], accept, { action: "inspect" })).toMatchObject({
    diagnostics: [
      { result: "failed", step: "run", detail: "provider_error", heldForRepair: true },
      { result: "reviewed" },
    ],
  });
  await store.organize("a", ["a"], accept, { action: "repair" }, model);
  expect(counts).toEqual([32, 1, 32]);
  expect(store.historyProgress()).toMatchObject({ phase: "complete", remaining: 0 });
});
test.each(["permission denied", "quota exceeded", "usage limit", "no persistence.sessionId"])(
  "system failure keeps the original cursor (%s)",
  async (message) => {
    const { db, memory, accept } = await fixture();
    seedHistory(db, "a", 1, Array(33).fill("날씨는 어때?"));
    const model = historyModel(async (_turns, _active, trace) => {
      if (trace) trace.data.step = "run";
      throw Error(message);
    });
    expect(await memory.organize("a", ["a"], accept, { action: "repair" }, model)).toMatchObject({
      historyStatus: "paused",
      history: { remaining: 33, failedBatches: 0 },
    });
  },
);
test("two failed windows survive restart and a failed retry cannot strand the next one", async () => {
  const { db, memory, restart, accept } = await fixture();
  seedHistory(db, "a", 1, Array(65).fill("날씨는 어때?"));
  const sizes: number[] = [];
  const model = historyModel(async (turns) => {
    sizes.push(turns.length);
    if ([1, 2, 4].includes(sizes.length)) throw Error("ETIMEDOUT");
    return { notes: [] };
  });
  await memory.organize("a", ["a"], accept, { action: "repair" }, model);
  const { historyAdvanced } = await import("./memory-history-queue.js");
  const before = memory.historyProgress();
  expect(historyAdvanced(before, before)).toBe(false);
  expect((await memory.repairStatus(["a"])).repair).toMatchObject({
    scanned: 32,
    processed: 0,
    remaining: 65,
  });
  await memory.consolidateLocally("a", accept, ["a"], model);
  expect(historyAdvanced(before, memory.historyProgress())).toBe(true);
  expect(memory.historyProgress()).toMatchObject({
    phase: "pending",
    remaining: 65,
    failedBatches: 2,
  });
  await memory.consolidateLocally("a", accept, ["a"], model);
  expect(memory.historyProgress()).toMatchObject({
    phase: "paused",
    remaining: 64,
    failedBatches: 2,
  });
  const store = restart();
  await store.organize("a", ["a"], accept, { action: "repair" }, model);
  expect((await store.repairStatus(["a"])).repair).toMatchObject({
    scanned: 65,
    processed: 1,
    remaining: 64,
  });
  await store.consolidateLocally("a", accept, ["a"], model);
  expect(store.historyProgress()).toMatchObject({
    phase: "paused",
    remaining: 32,
    failedBatches: 1,
  });
  await store.organize("a", ["a"], accept, { action: "repair" }, model);
  expect(store.historyProgress()).toMatchObject({
    phase: "complete",
    remaining: 0,
    failedBatches: 0,
  });
  expect((await store.repairStatus(["a"])).repair).toMatchObject({
    scanned: 65,
    processed: 65,
    remaining: 0,
  });
  expect(sizes).toEqual([32, 32, 1, 32, 32, 32]);
});
test("954-row repair passes an unidentified first page and two failed pages", async () => {
  const { db, memory, accept } = await fixture();
  const { historyAdvanced } = await import("./memory-history-queue.js");
  seedHistory(db, "a", 1, Array(954).fill("날씨는 어때?"));
  db.write((sql) => sql.run("UPDATE timeline_rows SET client_message_id=NULL WHERE seq_start<=32"));
  let calls = 0;
  const model = historyModel(async () => {
    calls++;
    if (calls === 1 || calls === 3) throw Error("opaque generation error");
    return { notes: [] };
  });
  const first = await memory.organize("a", ["a"], accept, { action: "repair" }, model);
  expect(first).toMatchObject({
    history: { unverified: 32, processed: 32, remaining: 922, reviewed: 0 },
  });
  for (let i = 0; i < 40 && memory.historyProgress()?.phase === "pending"; i++) {
    const before = memory.historyProgress();
    await memory.repairBatch(["a"], accept, model, false);
    expect(historyAdvanced(before, memory.historyProgress())).toBe(true);
  }
  expect(memory.historyProgress()).toMatchObject({
    phase: "paused",
    remaining: 64,
    failedBatches: 2,
    reviewed: 858,
    unverified: 32,
  });
  expect(calls).toBe(29);
  await memory.organize("a", ["a"], accept, { action: "repair" }, model);
  await memory.repairBatch(["a"], accept, model, false);
  expect(memory.historyProgress()).toMatchObject({
    phase: "complete",
    remaining: 0,
    failedBatches: 0,
  });
  expect(calls).toBe(31);
});
test("canceled memory generation is never parsed as a valid or empty reply", async () => {
  const { MemoryTrace, failureKind } = await import("./memory-diagnostics.js");
  const { manager, generate, request, hasLiveModel } = await fallbackFixture();
  const trace = new MemoryTrace("generation", "claude");
  const stopped = { canceled: true, finalText: JSON.stringify({ action: "skip", sources: [] }) };
  manager.runAgent.mockResolvedValueOnce(stopped);
  const result = await generate(request, () => true, trace).catch((error) => {
    trace.fail(error);
    return failureKind(error);
  });
  expect(result).toBe("rejected");
  expect(trace.data).toMatchObject({ step: "run", detail: "interrupted" });
  expect(manager.runAgent).toHaveBeenCalledOnce();
  expect(hasLiveModel).not.toHaveBeenCalled();
});

test("repair exposes busy state, rejects duplicates and releases the lock on failure", async () => {
  const { memory } = await fixture();
  let finish!: (ok: boolean) => void;
  const task = new Promise<boolean>((resolve) => {
    finish = resolve;
  });
  expect(memory.requestRepair(() => task)).toBe(true);
  expect(memory.requestRepair(async () => true)).toBe(false);
  expect((await memory.repairStatus(["a"])).repair?.running).toBe(true);
  finish(false);
  await vi.waitFor(() => expect(memory.repairBusy).toBe(false));
  expect((await memory.repairStatus(["a"])).repair?.error).toBe(true);
  expect(memory.requestRepair(async () => true)).toBe(true);
  await vi.waitFor(() => expect(memory.repairBusy).toBe(false));
  expect((await memory.repairStatus(["a"])).repair?.error).toBe(false);
});

test("retry all walks past twelve visible gaps, skipping nonfailures and other providers", async () => {
  const { memory, accept } = await fixture();
  await memory.repairStatus(["a"]);
  const gaps = Array.from({ length: 17 }, (_, i) => ({
    id: String(i),
    provider: i === 15 ? "claude" : "codex",
    reason: i === 16 ? "invalid" : "failed",
    refs: [{ agentId: "a", at: Date.now() }],
  }));
  const candidates = (memory as unknown as { candidates: { current: { gaps: typeof gaps } } })
    .candidates;
  candidates.current.gaps = gaps;
  const status = await memory.repairStatus(["a"]);
  expect(status.gaps).toHaveLength(12);
  expect(status.repair?.failedGaps).toBe(16);
  const calls: string[] = [];
  const spy = vi
    .spyOn(memory, "organize")
    .mockImplementation(async (_agent, _ids, _active, input) => {
      calls.push(input?.gapId ?? "");
      if (input?.gapId === "2") throw Error("offline");
      return { status: "skipped" as const };
    });
  try {
    expect(
      await memory.retryFailedGaps(
        "a",
        ["a"],
        accept,
        Object.assign(async () => undefined, { provider: "codex" }),
      ),
    ).toBe(true);
    expect(calls).toEqual(gaps.slice(0, 15).map((g) => g.id));
    expect((await memory.repairStatus(["a"])).repair?.batch).toEqual({
      done: 16,
      total: 16,
      unresolved: 2,
    });
  } finally {
    spy.mockRestore();
  }
});
