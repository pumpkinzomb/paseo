import { join } from "node:path";
import { expect, test, onTestFinished, vi } from "vitest";
import { createTempDir } from "../../test-utils/temp-dir.js";
import { createTestLogger } from "../../test-utils/test-logger.js";
import { openDaemonDatabase } from "../database/index.js";
import { LocalMemoryCatalog, localMemorySchema } from "./local-memory-catalog.js";
import { LocalEmbeddings, type Embedder } from "./local-embeddings.js";
import { OwnerMemory, withOwnerMemory } from "./owner-memory.js";
import { rankMemory } from "./memory-recall.js";
import { boundedRecall } from "./memory-vectors.js";

function unit(i: number) {
  const vector = new Float32Array(384);
  vector[i] = 1;
  return vector;
}
async function setup(model: Embedder) {
  const home = await createTempDir("semantic-memory-");
  const db = openDaemonDatabase({
    path: join(home, "memory.db"),
    modules: [localMemorySchema],
    logger: createTestLogger(),
  });
  const warn = vi.fn();
  const catalog = new LocalMemoryCatalog(db, warn, model);
  const memory = new OwnerMemory(home, Date.now, catalog);
  onTestFinished(() => {
    catalog.close();
    db.close();
  });
  const row = () =>
    db.read((sql) =>
      sql.get<{ size: number | null; model: string | null; deleted_at: number | null }>(
        "SELECT length(vector) AS size,model,deleted_at FROM local_memory_records LIMIT 1",
      ),
    );
  const save = (text: string) => memory.apply({ kind: "save", key: "topic", text }, () => true);
  return { memory, db, save, row, catalog, warn };
}

test("vector cache is per version, invalidated on edit, paused on opt-out and erased on delete", async () => {
  const embed = vi.fn(async (texts: string[]) => texts.map(() => unit(0)));
  const { save, memory, row, db } = await setup({ embed });
  await save("test first");
  await memory.recall("unit tests");
  expect(row()?.size).toBe(1536);
  await memory.recall("tests");
  expect(embed.mock.calls[1][0]).toEqual(["tests"]);
  db.write((sql) => sql.run("UPDATE local_memory_records SET model='obsolete'"));
  await memory.recall("tests");
  expect(embed.mock.calls[2][0]).toHaveLength(2);
  await save("review first");
  expect(row()?.size).toBeNull();
  await memory.recall("check");
  await memory.apply({ kind: "toggle", enabled: false }, () => true);
  expect((await memory.recall("private")).similarities).toBeUndefined();
  expect(embed).toHaveBeenCalledTimes(4);
  await memory.apply({ kind: "remove", key: "topic" }, () => true);
  expect(row()).toMatchObject({ size: null, model: null, deleted_at: expect.any(Number) });
});

test("a slow response cannot restore an old note after an edit", async () => {
  let finish!: (input: Float32Array[]) => void;
  const started = Promise.withResolvers<void>();
  const { memory, save, row } = await setup({
    embed: () =>
      new Promise((resolve) => {
        finish = resolve;
        started.resolve();
      }),
  });
  await save("old");
  const result = memory.recall("question");
  await started.promise;
  await save("new");
  finish([unit(1), unit(1)]);
  expect((await result).snapshot.entries[0].text).toBe("new");
  expect((await result).similarities).toBeUndefined();
  expect(row()?.size).toBeNull();
});

test("projects never share vectors and replacement discards derived data", async () => {
  const embed = vi.fn(async (texts: string[]) => texts.map(() => unit(2)));
  const { catalog, db } = await setup({ embed });
  catalog.projects(["a", "b"].map((project) => ({ id: "same", project, approvedAt: 1 })));
  for (const id of ["a", "b"]) await catalog.recall(id, "query", [{ locator: "same", text: id }]);
  expect(embed.mock.calls.map((call) => call[0])).toEqual([
    ["query", "a"],
    ["query", "b"],
  ]);
  catalog.projects([{ id: "same", project: "a", approvedAt: 1 }]);
  expect(
    db.read((sql) => sql.get("SELECT vector FROM local_memory_records WHERE project_id='b'")),
  ).toEqual({ vector: null });
});

test("unavailable worker backs off and timeouts do not block lexical lookup", async () => {
  const warn = vi.fn();
  const model = new LocalEmbeddings(
    join(await createTempDir("missing-model-"), "absent.mjs"),
    warn,
  );
  const { memory, save } = await setup(model);
  await save("install");
  expect((await memory.recall("install")).similarities).toBeUndefined();
  // Lexical fallback can return before the worker reports its asynchronous startup error.
  await vi.waitFor(() => expect(warn).toHaveBeenCalledTimes(1), { timeout: 5000 });
  await memory.recall("retry");
  expect(warn).toHaveBeenCalledTimes(1);
  expect(await boundedRecall(new Promise(() => {}), 5)).toBeUndefined();
});

test("temporal cues, evidence links and diversity affect ranking", () => {
  const now = new Date(2026, 3, 18, 12).getTime();
  const docs = [
    { text: "test", updated: now, evidence: ["x"] },
    { text: "test", updated: now - 86400000, evidence: ["x"] },
    { text: "test", updated: now - 2 * 86400000, evidence: ["y"] },
  ];
  const results = rankMemory("어제 테스트", docs, (d) => d, undefined, now);
  expect(results[0].item).toEqual(docs[1]);
  expect(results[0].related).toEqual([docs[0]]);
  const diverse = rankMemory("test", docs, (d) => d, {
    scores: [0.9, 0.9, 0.85],
    vectors: [unit(0), unit(0), unit(1)],
  });
  expect(diverse[1].item).toEqual(docs[2]);
});

const worker = process.env.NEKO_TEST_MEMORY_WORKER;
test.runIf(worker)(
  "real multilingual MiniLM picks a Korean paraphrase without shared terms",
  async () => {
    const warn = vi.fn();
    const model = new LocalEmbeddings(worker!, warn);
    const { memory, save, row } = await setup(model);
    await save("우천 시에는 우산을 준비하세요");
    await memory.apply(
      { kind: "save", key: "other", text: "맥북 업데이트는 내일 시작한다" },
      () => true,
    );
    const query = "비가 오면 뭘 챙겨야 돼?";
    // Separate cold startup from the bounded foreground path. On a slow machine
    // late inference must populate the cache without blocking the user.
    const cold = await memory.recall(query);
    if (!cold.similarities) expect(withOwnerMemory(query, cold.snapshot, query)).toContain("우산");
    await vi.waitFor(() => expect(row()?.size).toBe(1536), { timeout: 10000 });
    const { snapshot, similarities } = await memory.recall(query);
    const cached = await model.embed([query, query]);
    expect(cached?.[0]).toEqual(cached?.[1]);
    expect(cached?.[0]).not.toBe(cached?.[1]);
    expect(similarities?.scores[0]).toBeGreaterThan(0.45);
    expect(similarities!.scores[0] - similarities!.scores[1]).toBeGreaterThan(0.2);
    const prompt = String(withOwnerMemory(query, snapshot, query, undefined, similarities));
    expect(prompt).toContain("우산");
    expect(prompt).toContain("맥북");
    expect(prompt.indexOf("우산")).toBeLessThan(prompt.indexOf("맥북"));
    expect(row()?.size).toBe(1536);
    expect(warn).not.toHaveBeenCalled();
  },
  15000,
);

test("catalog synchronization alone never starts inference", async () => {
  const model = { embed: vi.fn(async () => null), warm: vi.fn() };
  const { save, catalog } = await setup(model);
  await save("test first");
  catalog.projects([{ project: "project", id: "one", approvedAt: 1 }]);
  expect(model.warm).not.toHaveBeenCalled();
  expect(model.embed).not.toHaveBeenCalled();
});
