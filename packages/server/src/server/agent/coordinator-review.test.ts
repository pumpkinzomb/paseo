import { test, expect, vi } from "vitest";
import { createCoordinatorReview, createWeeklyReview } from "./coordinator-review.js";
import type { Initiative } from "./proactive-suggestions.js";
const start = vi.hoisted(() => vi.fn());
vi.mock("./agent-prompt.js", () => ({ startAgentRun: start }));
vi.mock("./agent-loading.js", () => ({ ensureUnarchivedAgentLoaded: vi.fn() }));
vi.mock("../default-assistant/index.js", async (original) => ({
  ...(await original<typeof import("../default-assistant/index.js")>()),
  defaultAssistantSelection: () => ({
    memoryAnchors: async () =>
      new Map([
        ["root", null],
        ["active", "root"],
      ]),
    withActiveMessageSegment: async (_: string, fn: () => Promise<boolean>) => fn(),
  }),
}));
test("follows a coordinator handoff, skips busy turns, and reserves immediately before dispatch", async () => {
  const release = vi.fn(),
    dispatch = vi.fn(async () => {}),
    reserve = vi.fn(async () => {});
  const input: Initiative = {
    id: "a".repeat(32),
    anchor: "root",
    reason: "memory",
    title: "interest",
    date: "2022-01-02",
    memory: { enabled: true, revision: 1, entries: [] },
    current: async () => true,
    reserve,
  };
  const getAgent = vi.fn(() => ({ lastUsage: { contextWindowMaxTokens: 8192 } }));
  let busy = true;
  type Deps = Parameters<typeof createCoordinatorReview>[0];
  const review = createCoordinatorReview({
    paseoHome: "/home/test",
    agentManager: {
      getAgent,
      updateAdmission: { enter: () => release },
      hasInFlightRun: () => busy,
      hasPendingPermissions: () => false,
    } as unknown as Deps["agentManager"],
    agentStorage: {
      get: async (id: string) => ({
        lastActivityAt: new Date().toISOString(),
        cwd: "/home/test/assistant/" + "a".repeat(24),
        labels: { "paseo.role": "assistant", "neko.coordinator": String(id === "root") },
      }),
    } as unknown as Deps["agentStorage"],
    logger: {} as Deps["logger"],
    queued: () => false,
    receipts: {
      send: async (req) => {
        expect(req.agentId).toBe("active");
        expect(req.receiptOwnerAgentId).toBe("root");
        await req.prepareDestination?.("hash");
        await req.send(dispatch);
      },
    },
  });
  start.mockImplementation(async (_, agent, prompt, logger, opts) => {
    expect(agent).toBe("active");
    expect(opts.idleOnly).toBe(true);
    expect(JSON.stringify(prompt)).toContain("pipeline/auto");
    expect(JSON.stringify(prompt)).toContain("one short reply");
    expect(JSON.stringify(prompt)).toContain("no user-visible text");
    await opts.beforeRun();
    await opts.beforeProviderHandoff();
  });
  await review(input);
  expect(start).not.toHaveBeenCalled();
  busy = false;
  await review(input);
  expect(getAgent).toHaveBeenCalledWith("active");
  expect(reserve).toHaveBeenCalledTimes(1);
  expect(reserve.mock.invocationCallOrder[0]).toBeLessThan(dispatch.mock.invocationCallOrder[0]!);
  expect(release).toHaveBeenCalledTimes(2);
});

test.each([false, true])(
  "weekly coaching uses only the current segment and never starts a chat turn, switched=%s",
  async (switched) => {
    start.mockClear();
    const release = vi.fn();
    let provider = "codex";
    const createAgent = vi.fn(async () => ({ id: "helper" }));
    const runAgent = vi.fn(async () => {
      if (switched) provider = "claude";
      return { finalText: JSON.stringify({ action: "skip", sources: [] }) };
    });
    type Deps = Parameters<typeof createWeeklyReview>[0];
    const review = createWeeklyReview(
      {
        paseoHome: "/home/test",
        agentManager: {
          updateAdmission: { enter: () => release },
          createAgent,
          runAgent,
          closeAgent: vi.fn(async () => {}),
          deleteAgentState: vi.fn(async () => {}),
        } as unknown as Deps["agentManager"],
        agentStorage: {
          get: async (id: string) => ({
            id,
            provider: id === "root" ? "claude" : provider,
            cwd: "/home/test/assistant/" + "a".repeat(24),
            labels: { "paseo.role": "assistant", "neko.coordinator": String(id === "root") },
          }),
        } as unknown as Deps["agentStorage"],
      },
      { listModels: vi.fn(async () => [{ provider: "codex", id: "gpt-5-mini", label: "mini" }]) },
    );
    const result = await review(
      "root",
      {
        instruction: "Review coaching",
        related: [],
        evidence: [
          { id: 0, text: "Review the existing design first." },
          { id: 1, text: "Check the prior layout before editing." },
        ],
      },
      () => true,
    );
    expect(result).toEqual(switched ? undefined : { action: "skip", sources: [] });
    expect(createAgent).toHaveBeenCalledTimes(1);
    expect(start).not.toHaveBeenCalled();
    expect(release).toHaveBeenCalledTimes(1);
  },
);
