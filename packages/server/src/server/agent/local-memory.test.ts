import { randomUUID } from "node:crypto";
import { readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { expect, test, vi, onTestFinished } from "vitest";
import { createTempDir } from "../../test-utils/temp-dir.js";
import { createTestLogger } from "../../test-utils/test-logger.js";
import { openDaemonDatabase } from "../database/index.js";
import { LocalMemoryCatalog, localMemorySchema } from "./local-memory-catalog.js";
import { OwnerMemory, withOwnerMemory, inferAutomaticOwnerPreferences } from "./owner-memory.js";
import { ProjectRetrospectiveStore } from "./project-retrospective-store.js";
import { ProjectRetrospectives } from "./project-retrospectives.js";

function open(home: string) {
  const db = openDaemonDatabase({
    path: join(home, "test.db"),
    modules: [localMemorySchema],
    logger: createTestLogger(),
  });
  onTestFinished(() => db.close());
  const warn = vi.fn();
  return {
    db,
    warn,
    catalog: new LocalMemoryCatalog(db, warn),
    profile: db.read((sql) =>
      sql.get<{ user_id: string; device_id: string }>("SELECT * FROM local_memory_profile"),
    ),
    rows: () =>
      db.read((sql) =>
        sql.all<{ id: string; version: number }>("SELECT * FROM local_memory_records"),
      ),
  };
}

test("imports legacy notes without rewriting, tracks edits, deletion and restoration across restart", async () => {
  const home = await createTempDir("memory-");
  const file = join(home, "personal-memory-v1.json");
  const save = { kind: "save", key: "unique-key", text: "private phrase" } as const;
  await new OwnerMemory(home).apply(save, () => true);
  const original = await readFile(file, "utf8");
  const first = open(home);
  const memory = new OwnerMemory(home, Date.now, first.catalog);
  await memory.read();
  expect(await readFile(file, "utf8")).toBe(original);
  const rows = first.rows();
  expect(rows).toHaveLength(1);
  expect(JSON.stringify(rows)).not.toMatch(/unique-key|private phrase/);
  first.db.close();
  const next = open(home);
  expect(next.profile).toEqual(first.profile);
  const other = open(await createTempDir("other-profile-"));
  expect(other.profile?.user_id).not.toBe(next.profile?.user_id);
  expect(other.profile?.device_id).not.toBe(next.profile?.device_id);
  const restarted = new OwnerMemory(home, Date.now, next.catalog);
  await restarted.read();
  expect(next.rows()).toEqual(rows);
  await restarted.apply({ ...save, key: "UNIQUE-KEY", text: "edited" }, () => true);
  expect(next.rows()).toMatchObject([{ id: rows[0].id, version: 2 }]);
  await restarted.apply({ kind: "remove", key: save.key }, () => true);
  expect(next.rows()).toMatchObject([
    { version: 3, fingerprint: null, source: null, deleted_at: expect.any(Number) },
  ]);
  await restarted.apply(save, () => true);
  expect(next.rows()).toMatchObject([{ id: rows[0].id, version: 4, deleted_at: null }]);
  expect(next.warn).not.toHaveBeenCalled();
  next.db.close();
  await restarted.apply({ kind: "remove", key: save.key }, () => true);
  expect(next.warn).toHaveBeenCalled();
  const repaired = open(home);
  expect((await new OwnerMemory(home, Date.now, repaired.catalog).read()).entries).toEqual([]);
  expect(repaired.rows()).toMatchObject([{ version: 5, fingerprint: null }]);
});

test("ranks the body across languages under the prompt budget and respects pause", () => {
  const entries = Array.from({ length: 50 }, (_, i) => ({
    key: "topic " + i,
    text: i === 0 ? "Verify before deployment" : "x".repeat(200),
    source: { kind: "settings" as const },
    updatedAt: new Date(i).toISOString(),
  }));
  const prompt = (enabled: boolean) =>
    String(withOwnerMemory("질문", { enabled, revision: 1, entries }, "배포를 준비해"));
  expect(prompt(true)).toContain("Verify before deployment");
  expect(prompt(false)).not.toContain("Verify before deployment");
  expect(inferAutomaticOwnerPreferences("항상 비교는 표로 정리해줘")).toMatchObject([
    { key: "Comparison format" },
  ]);
  expect(inferAutomaticOwnerPreferences("이번 비교는 표로 정리해줘")).toEqual([]);
});

test("searches beyond six, links evidence and excludes other projects, superseded and pending notes", async () => {
  const home = await createTempDir("project-recall-");
  const { catalog, rows } = open(home);
  const file = join(home, "projects.json");
  const note = (lesson: string) => ({
    id: randomUUID(),
    lesson,
    evidenceIds: ["report"],
    createdAt: 1,
    approvedAt: 2,
  });
  const target = note("Verify deployment");
  const link = note("Check signature");
  const make = (id: string, memory: ReturnType<typeof note>[]) => ({
    id,
    memory,
    config: { enabled: true, ownerAgentId: "lead", intervalMinutes: 1440 },
    nextRunAt: null,
    cursor: { recordedAt: 0, id: "" },
    active: null,
    pending: {
      id: randomUUID(),
      lesson: "pending deployment",
      createdAt: 2,
      evidenceIds: ["report"],
    },
    reports: [],
    processed: [],
  });
  const old = { ...note("old deployment"), supersededBy: target.id };
  const projects = [
    make("a", [
      old,
      target,
      link,
      ...Array.from({ length: 6 }, () => ({ ...note("misc"), evidenceIds: ["another"] })),
    ]),
    make("b", [note("foreign deployment")]),
  ];
  await writeFile(file, JSON.stringify({ version: 1, projects }));
  const store = new ProjectRetrospectiveStore(file, catalog);
  let workspace = "a";
  const service = new ProjectRetrospectives({
    store,
    agents: {
      get: async (id) => ({
        labels: { "paseo.role": id === "lead" ? "assistant" : "worker" },
        workspaceId: workspace,
        archivedAt: id === "archived" ? new Date() : null,
      }),
    },
    workspaces: {
      get: async (id) => ({ workspaceId: id, projectId: id, archivedAt: null }),
      listAll: async () => [],
    },
    projects: { get: async (id) => ({ projectId: id, archivedAt: null }) },
    manager: { getAgent: () => null, updateAdmission: { enter: () => null } },
    logger: createTestLogger(),
  });
  expect((await service.readMemory("lead")).memory.map((item) => item.id)).not.toContain(target.id);
  for (const id of ["lead", "worker"]) {
    expect(await service.searchMemory(id, "배포")).toEqual({
      projectId: "a",
      memory: [{ ...target, relatedIds: [link.id] }],
    });
  }
  expect(rows()).toHaveLength(9);
  expect((await service.searchMemory("worker", "unrelated")).memory).toEqual([]);
  await expect(service.readMemory("worker")).rejects.toThrow();
  await expect(service.searchMemory("archived", "배포")).rejects.toThrow();
  const snapshot = store.snapshot.bind(store);
  vi.spyOn(store, "snapshot").mockImplementationOnce(async (id) => {
    workspace = "b";
    return snapshot(id);
  });
  await expect(service.searchMemory("worker", "배포")).rejects.toThrow("identity changed");
});
