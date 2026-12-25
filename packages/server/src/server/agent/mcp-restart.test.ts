import { expect, it, vi } from "vitest";
import { pendingMcpReload, refreshClaude, inspectCodex, restartMcp } from "./mcp-restart.js";
import type { AgentSession } from "./agent-sdk-types.js";

it("refreshes only the selected Claude connection and reports missing tools", async () => {
  const query = {
    reconnectMcpServer: vi.fn(),
    mcpServerStatus: vi
      .fn()
      .mockResolvedValue([{ name: "studio", status: "connected", tools: [{ name: "old" }] }]),
  };
  const session = {
    externalMcpNames: () => ["studio", "paseo"],
    refreshMcp: (name: string) => refreshClaude(query, name),
  } as unknown as AgentSession;
  expect(await restartMcp(session, "paseo")).toMatchObject({ status: "not_configured" });
  expect(await restartMcp(session, "studio", "project_create")).toMatchObject({
    status: "missing_tool",
  });
  expect(query.reconnectMcpServer.mock.calls).toEqual([["studio"]]);
});
it("checks the caller's Codex thread after reload, including subsequent pages", async () => {
  const request = vi
    .fn()
    .mockResolvedValueOnce({ data: [], nextCursor: "next" })
    .mockResolvedValueOnce({
      data: [{ name: "studio", runtimeStatus: "connected", tools: { project_create: {} } }],
    });
  expect(await inspectCodex({ request }, "thread", "studio")).toEqual({
    scope: "session",
    tools: ["project_create"],
  });
  expect(request.mock.calls.map((c) => c[0])).toEqual([
    "mcpServerStatus/list",
    "mcpServerStatus/list",
  ]);
  expect(request.mock.calls[1]?.[1]).toEqual({
    cursor: "next",
    threadId: "thread",
    serverName: "studio",
  });
});
it("does not claim success from a stale or starting catalog", async () => {
  const request = vi.fn().mockResolvedValue({
    data: [{ name: "studio", runtimeStatus: "starting", tools: { old: {} } }],
  });
  expect((await inspectCodex({ request }, "thread", "studio")).tools).toBeNull();
});
it("coalesces overlapping requests and redacts SDK failures", async () => {
  const refreshMcp = vi.fn().mockRejectedValue(new Error("private headers"));
  const session = { externalMcpNames: () => ["studio"], refreshMcp } as unknown as AgentSession;
  const results = await Promise.all([restartMcp(session, "studio"), restartMcp(session, "studio")]);
  expect(results.map((r) => r.status)).toEqual(["failed", "in_progress"]);
  expect(JSON.stringify(results)).not.toContain("private headers");
  expect(refreshMcp).toHaveBeenCalledTimes(1);
});

it("queues Codex instead of mistaking an old catalog for a successful restart", async () => {
  const inspectMcp = vi.fn().mockResolvedValue({ scope: "session", tools: ["old_tool"] });
  const session = { externalMcpNames: () => ["studio"], inspectMcp } as unknown as AgentSession;
  expect(await restartMcp(session, "studio", "project_create", true)).toMatchObject({
    status: "missing_tool",
  });
  expect(pendingMcpReload.has(session)).toBe(false);
  expect(await restartMcp(session, "studio", "project_create")).toMatchObject({ status: "queued" });
  expect(pendingMcpReload.has(session)).toBe(true);
  expect(inspectMcp).toHaveBeenCalledTimes(1);
});
