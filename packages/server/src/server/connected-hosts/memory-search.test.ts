import { memoryTokens, memoryTokenBudget } from "../agent/memory-budget.js";
import { expect, test, vi, onTestFinished } from "vitest";
import { timelineSchema } from "../agent/timeline/index.js";
import { join } from "node:path";
import { createTempDir } from "../../test-utils/temp-dir.js";
import { createTestLogger } from "../../test-utils/test-logger.js";
import { OwnerMemory, withOwnerMemory } from "../agent/owner-memory.js";
import { ProactiveSuggestions } from "../agent/proactive-suggestions.js";
import { reviewPrompt } from "../agent/coordinator-review.js";
import {
  recoverLeadHistory,
  reviewReferences,
  recallTerms,
  searchLocal,
  type LocalSearch,
  type Hit,
} from "../agent/linked-memory.js";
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
    modules: [localMemorySchema, timelineSchema],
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
      get: async (id) =>
        id === "first"
          ? { ...records[0], id: "first" }
          : (records.find((r) => r.id === id) ?? null),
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
test("linked notes share a token budget, exclude secrets and suppress generic follow-ups", () => {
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
      [{ ...hits[0], text: "api_key=sk-123456789123456789" }, hits[0], ...hits],
    ),
  );
  expect(prompt.match(/"host":"Mini"/gu)!.length).toBeGreaterThan(3);
  expect(prompt.match(/"render 0"/gu)).toHaveLength(1);
  expect(prompt).not.toContain("sk-");
  expect(prompt).not.toContain("render 19");
  expect(memoryTokens(prompt.slice(0, -1))).toBeLessThanOrEqual(memoryTokenBudget());
  expect(recallTerms("응 오케이")).toBe("");
  expect(recallTerms("render password=1234")).toBe("");
  expect(recallTerms("https://a.b/session")).toBe("");
});

test("coordinator can initiate from a lead after handoff with an empty owner notebook and rechecks revocation", async () => {
  const { ctx, memory, catalog } = await fixture();
  const room = memory.forConversation("first");
  await save(room, "오래된 필름 카메라로 여행 사진 찍는 걸 좋아해");
  await save(memory.forConversation("worker"), "worker-only note");
  await save(memory.forConversation("hidden"), "disabled room");
  await memory.forConversation("hidden").apply({ kind: "toggle", enabled: false }, current);
  const restarted = new OwnerMemory(ctx.home, Date.now, catalog);
  const prompts: string[] = [];
  let revoke = false;
  const engine = new ProactiveSuggestions({
    home: ctx.home,
    memory: () => restarted.read(),
    workspaces: async () => [],
    references: () => reviewReferences({ ...ctx, memory: restarted }),
    review: async (req) => {
      if (revoke)
        await restarted.forConversation("first").apply({ kind: "toggle", enabled: false }, current);
      await req.reserve();
      prompts.push(JSON.stringify(reviewPrompt(req, "Nova", req.id)));
    },
  });
  try {
    expect((await restarted.read()).entries).toHaveLength(0);
    await engine.configureReview("root", true, 0, current);
    await engine.check();
    expect(prompts).toHaveLength(1);
    expect(prompts[0]).toContain("필름 카메라");
    expect(prompts[0]).toContain("next");
    expect(prompts[0]).not.toMatch(/worker-only note|disabled room/);
    await engine.check();
    expect(prompts).toHaveLength(1);
    await save(restarted.forConversation("first"), "저녁에 별 보러 가고 싶어");
    revoke = true;
    await expect(engine.check()).rejects.toThrow(/changed/);
    await engine.check();
    expect(prompts).toHaveLength(1);
  } finally {
    await engine.close();
    restarted.close();
  }
});

test("linked deadlines and long evidence survive private review without changing owner memory", async () => {
  const { ctx, memory } = await fixture();
  const room = memory.forConversation("other");
  const deadline = "내일까지 전시회 티켓 예약해야 해";
  const long = "여행을 준비하면서 " + "산길을 천천히 걷고 싶어. ".repeat(30) + "마지막 단서";
  await save(room, deadline);
  await room.apply({ kind: "save", key: "긴 기억", text: long }, current);
  const prompts: string[] = [];
  const engine = new ProactiveSuggestions({
    home: ctx.home,
    memory: () => memory.read(),
    references: () => reviewReferences(ctx),
    workspaces: async () => [],
    review: async (req) => {
      prompts.push(JSON.stringify(reviewPrompt(req, "Nova", req.id)));
      await req.reserve();
    },
  });
  try {
    await engine.configureReview("root", true, 0, current);
    await engine.check();
    expect(prompts[0]).toContain(deadline);
    expect((await engine.state(current, true)).current).toBeNull();
    await engine.check();
    expect(prompts[1]).toContain("마지막 단서");
    await engine.check();
    expect(prompts).toHaveLength(2);
    expect((await memory.read()).entries).toHaveLength(0);
  } finally {
    await engine.close();
  }
});

test("lead recovery respects active segments, paused memory and worker boundaries", async () => {
  const { ctx, memory } = await fixture();
  const recover = vi.spyOn(memory.forConversation("first"), "recoverHistory").mockResolvedValue();
  const worker = vi.spyOn(memory.forConversation("worker"), "recoverHistory");
  const scope = {
    ...ctx,
    selection: {
      ...ctx.selection,
      inspectConversationAgentIds: async (id: string) => (id === "next" ? ["first", "next"] : [id]),
    },
  };
  await recoverLeadHistory(scope);
  expect(recover).toHaveBeenCalledWith(["first", "next"], current);
  expect(worker).not.toHaveBeenCalled();
  await memory.apply({ kind: "toggle", enabled: false }, current);
  await recoverLeadHistory(scope, "next");
  expect(recover).toHaveBeenCalledTimes(1);
});
test("shared themes keep multiple sources without copying or turning them into preferences", async () => {
  const { ctx, memory } = await fixture();
  for (const id of ["first", "other"])
    await memory
      .forConversation(id)
      .apply(
        { kind: "save", key: "Topic · 기차여행", text: "기차여행에 대해 여러 차례 이야기했어요." },
        current,
      );
  const search = (query: string) => searchLocal(ctx, { ...lookup, query }, false);
  expect((await search("무관한 내용")).hits).toHaveLength(0);
  const results = await search("기차여행은 어때");
  expect(results.hits).toHaveLength(2);
  const prompt = String(
    withOwnerMemory(
      "q",
      await memory.read(),
      "기차여행",
      "Coordinator",
      undefined,
      undefined,
      results.hits,
    ),
  );
  expect(prompt).toContain('"alsoSeenIn"');
  expect(prompt).toContain('"other"');
  expect(prompt).toContain('"next"');
  expect(prompt.match(/기차여행에 대해/gu)).toHaveLength(1);
  expect((await memory.read()).entries).toHaveLength(0);
  await memory.forConversation("first").apply({ kind: "toggle", enabled: false }, current);
  expect((await search("기차여행")).hits).toHaveLength(1);
});

test("only the opted-in coordinator may recover its own conversation into the shared book", async () => {
  const { ctx, memory } = await fixture();
  const agent = (await ctx.storage.get("next"))!;
  const coordinator = { ...agent, labels: { ...agent.labels, "neko.coordinator": "true" } };
  const shared = vi.spyOn(memory, "recoverHistory").mockResolvedValue();
  const local = vi.spyOn(memory.forConversation("first"), "recoverHistory").mockResolvedValue();
  const scope = {
    ...ctx,
    storage: {
      listActive: async () => [coordinator],
      get: async (id: string) => ({ ...coordinator, id }),
    },
    selection: { ...ctx.selection, inspectConversationAgentIds: async () => ["first", "next"] },
  };
  await recoverLeadHistory(scope);
  expect(shared).not.toHaveBeenCalled();
  await recoverLeadHistory({ ...scope, coordinatorEnabled: async (anchor) => anchor === "first" });
  expect(shared).toHaveBeenCalledWith(["first", "next"], current);
  expect(local).not.toHaveBeenCalled();
});
