import { expect, test, vi, onTestFinished } from "vitest";
import { join } from "node:path";
import { createTempDir } from "../../test-utils/temp-dir.js";
import { createTestLogger } from "../../test-utils/test-logger.js";
import { OwnerMemory, withOwnerMemory } from "../agent/owner-memory.js";
import { recallTerms, searchLocal, type LocalSearch, type Hit } from "../agent/linked-memory.js";
import { LocalMemoryCatalog, localMemorySchema } from "../agent/local-memory-catalog.js";
import { openDaemonDatabase } from "../database/index.js";
import { linkedSearch, readPeer } from "./memory-search.js";
import type { ConnectedHosts } from "./index.js";
import type { StoredAgentRecord } from "../agent/agent-storage.js";

const lookup = { query: "render", page: 0, automatic: true };
const current = () => true;
const vector = (n: number) => {
  const v = new Float32Array(384);
  v[n] = 1;
  return v;
};
async function fixture() {
  const home = await createTempDir("linked-");
  const db = openDaemonDatabase({
    path: join(home, "memory.db"),
    modules: [localMemorySchema],
    logger: createTestLogger(),
  });
  const embed = vi.fn(async (texts: string[]) =>
    texts.map((t) => vector(/puppy|강아지/.test(t) ? 0 : 1)),
  );
  const catalog = new LocalMemoryCatalog(db, vi.fn(), { embed });
  const memory = new OwnerMemory(home, Date.now, catalog);
  onTestFinished(() => {
    memory.close();
    db.close();
  });
  const records = ["next", "other", "hidden", "worker"].map(
    (id) =>
      ({
        id,
        title: id,
        workspaceId: "ws",
        labels: { "paseo.role": id === "worker" ? "worker" : "assistant" },
        metadata: {},
        cwd: home,
      }) as unknown as StoredAgentRecord,
  );
  const ctx: LocalSearch = {
    home,
    memory,
    current,
    storage: {
      listActive: async () => records,
      get: async (id) => records.find((r) => r.id === id) ?? null,
    },
    selection: { memoryAnchors: async () => new Map([["next", "first"]]) },
  };
  return { ctx, memory, catalog, embed };
}
const save = (m: OwnerMemory, text: string) =>
  m.apply({ kind: "save", key: "setting", text }, current);
test("one vector batch crosses handoff anchors, excludes paused and worker notes and reuses disk vectors on restart", async () => {
  const { ctx, memory, catalog, embed } = await fixture();
  await save(memory.forConversation("first"), "강아지 이름은 구름");
  await save(memory.forConversation("other"), "Render video");
  await save(memory.forConversation("hidden"), "private");
  await save(memory.forConversation("worker"), "worker note");
  await memory.forConversation("hidden").apply({ kind: "toggle", enabled: false }, current);
  const q = { ...lookup, query: "puppy" };
  const a = await searchLocal(ctx, q, false);
  expect(a.hits).toMatchObject([{ lead: "next", text: "강아지 이름은 구름" }]);
  expect(embed).toHaveBeenCalledTimes(1);
  expect(embed.mock.calls[0][0]).toHaveLength(3);
  const restarted = new OwnerMemory(ctx.home, Date.now, catalog);
  const b = await searchLocal({ ...ctx, memory: restarted }, q, false);
  expect(b.hits).toEqual(a.hits);
  expect(embed.mock.calls[1][0]).toEqual(["puppy"]);
  await restarted.forConversation("first").apply({ kind: "remove", key: "setting" }, current);
  expect((await searchLocal({ ...ctx, memory: restarted }, q, false)).hits).toEqual([]);
});
test("browse is paginated, no embeddings or model requests, disabled memory returns no notes", async () => {
  const { ctx, memory, embed } = await fixture();
  const room = memory.forConversation("other");
  for (let i = 0; i < 14; i++)
    await room.apply({ kind: "save", key: "item" + i, text: "A project note " + i }, current);
  const all = { automatic: false, query: "", page: 0 };
  const first = await searchLocal(ctx, all, false);
  expect(first.more).toBe(true);
  expect(first.hits).toHaveLength(12);
  const second = await searchLocal(ctx, { ...all, page: 1 }, false);
  expect(new Set([...first.hits, ...second.hits].map((h) => h.key)).size).toBe(14);
  expect(embed).not.toHaveBeenCalled();
  await room.apply({ kind: "toggle", enabled: false }, current);
  expect((await searchLocal(ctx, all, false)).hits).toEqual([]);
});
function hosts() {
  return {
    list: async () => ({
      self: { label: "Book", serverId: "book" },
      hosts: ["Mini", "Slow", "Offline"].map((label) => ({
        label,
        serverId: label,
        status: label === "Offline" ? "offline" : "online",
        enabled: true,
      })),
    }),
  } as unknown as ConnectedHosts;
}
test("only reachable hosts receive a lookup, slow peer cannot delay replies indefinitely or inject late", async () => {
  const { ctx } = await fixture();
  const remote = await fixture();
  await save(remote.memory.forConversation("other"), "render using 24 fps");
  const peer = vi.fn(async (_h: ConnectedHosts, id: string) =>
    id === "Slow" ? new Promise<never>(() => {}) : searchLocal(remote.ctx, lookup, true),
  );
  const start = Date.now();
  const result = await linkedSearch(ctx, hosts(), lookup, peer);
  expect(Date.now() - start).toBeLessThan(2000);
  expect(peer).toHaveBeenCalledTimes(2);
  expect(result.hits).toMatchObject([{ host: "Mini", lead: "other", text: "render using 24 fps" }]);
  expect(result.unavailable.sort()).toEqual(["Offline", "Slow"]);
  await expect(
    readPeer(
      {
        trustedOwnerSshRoute: async () => {
          throw Error("not paired");
        },
      } as unknown as ConnectedHosts,
      "Mini",
      lookup,
      current,
    ),
  ).rejects.toThrow("not paired");
});
test("limited context includes at most three unique notes, no secrets or generic follow-ups", () => {
  const hits: Hit[] = Array.from({ length: 20 }, (_, i) => ({
    host: "Mini",
    lead: "lead",
    key: "fps",
    score: 1,
    aging: false,
    text: "render " + i,
    updatedAt: new Date().toISOString(),
  }));
  const prompt = String(
    withOwnerMemory(
      "q",
      { enabled: true, revision: 0, entries: [] },
      "render",
      "Sunny",
      undefined,
      undefined,
      undefined,
      [{ ...hits[0], text: "api_key=sk-123456789123456789" }, hits[0], ...hits],
    ),
  );
  expect(prompt.match(/"host":"Mini"/gu)).toHaveLength(3);
  expect(prompt).not.toContain("sk-");
  expect(prompt).not.toContain("render 3");
  expect(prompt.length).toBeLessThan(3200);
  expect(recallTerms("응 오케이")).toBe("");
  expect(recallTerms("render password=1234")).toBe("");
  expect(recallTerms("https://a.b/session")).toBe("");
});
