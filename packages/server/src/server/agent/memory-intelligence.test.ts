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
  return { memory, catalog, accept, capture, review, history };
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
