import { mkdir, mkdtemp, rm } from "node:fs/promises";
import path from "node:path";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import { expect, test } from "vitest";
import type { AgentPromptInput, AgentStreamEvent } from "../agent/agent-sdk-types.js";
import { createTestAgentClient } from "../test-utils/fake-agent-client.js";
import { createDaemonTestContext } from "../test-utils/index.js";

test("an attended MCP caller can discover and supply a cross-provider child mode", async () => {
  const artifacts = path.join(process.cwd(), ".artifacts");
  await mkdir(artifacts, { recursive: true });
  const root = await mkdtemp(path.join(artifacts, "create-agent-mode-"));
  const ctx = await createDaemonTestContext({ paseoHomeRoot: root, mcpEnabled: true });
  const mcp = new Client({ name: "mode-contract-test", version: "1" });
  try {
    const parent = await ctx.client.createAgent({
      provider: "claude",
      cwd: root,
      modeId: "default",
      title: "Attended parent",
    });
    await mcp.connect(
      new StreamableHTTPClientTransport(
        new URL(`http://127.0.0.1:${ctx.daemon.port}/mcp/agents?callerAgentId=${parent.id}`),
      ),
    );
    const { tools } = await mcp.listTools();
    const create = tools.find((tool) => tool.name === "create_agent");
    expect.soft(create?.description).toContain("settings.modeId");

    const args = {
      provider: "codex/gpt-5.4-mini",
      title: "Cross-provider child",
      taskKind: "read-only",
      initialPrompt: "Reply with OK",
    };
    const refused = await mcp.callTool({ name: "create_agent", arguments: args });
    expect(refused.isError).toBe(true);
    expect.soft(refused.content).toEqual([
      expect.objectContaining({
        type: "text",
        text: expect.stringContaining("Pass an explicit mode in settings.modeId"),
      }),
    ]);
    expect((await ctx.client.fetchAgents({ subscribe: {} })).entries).toHaveLength(1);

    const inspected = await mcp.callTool({
      name: "inspect_provider",
      arguments: { provider: "codex" },
    });
    expect(inspected.isError).not.toBe(true);
    expect(inspected.structuredContent).toMatchObject({
      modes: expect.arrayContaining([expect.objectContaining({ id: "auto" })]),
    });
    const created = await mcp.callTool({
      name: "create_agent",
      arguments: { ...args, settings: { modeId: "auto" } },
    });
    expect(created.isError, JSON.stringify(created.content)).not.toBe(true);
    expect(created.structuredContent).toMatchObject({ type: "codex", currentModeId: "auto" });
    const childId = (created.structuredContent as { agentId: string }).agentId;
    expect((await ctx.client.fetchAgent(childId))?.agent.currentModeId).toBe("auto");
    expect((await ctx.client.waitForFinish(childId, 5000)).status).toBe("idle");
  } finally {
    await mcp.close();
    await ctx.cleanup();
    await rm(root, { recursive: true, force: true });
  }
}, 30_000);

test("a Lead can stop one worker and hand verified progress to a different provider", async () => {
  const artifacts = path.join(process.cwd(), ".artifacts");
  await mkdir(artifacts, { recursive: true });
  const root = await mkdtemp(path.join(artifacts, "delegate-worker-"));
  const replacementTurns: Array<{ prompt: AgentPromptInput; model?: string }> = [];
  let emitPrevious: ((event: AgentStreamEvent) => void) | undefined;
  const ctx = await createDaemonTestContext({
    paseoHomeRoot: root,
    mcpEnabled: true,
    agentClients: {
      claude: createTestAgentClient("claude", {
        onStartTurn: (_prompt, config, emit) => {
          if (config.model === "haiku") {
            emitPrevious = emit;
            emit({
              type: "background_work",
              provider: "claude",
              items: [{ id: "fixture-job", kind: "shell", description: "Fixture writer" }],
            });
          }
        },
      }),
      codex: createTestAgentClient("codex", {
        beforeCreateSession: async (config) => {
          if (config.model === "gpt-5.4") {
            emitPrevious?.({
              type: "background_work",
              provider: "claude",
              items: [{ id: "late-job", kind: "shell", description: "Started during handoff" }],
            });
          }
        },
        onStartTurn: (prompt, config) => replacementTurns.push({ prompt, model: config.model }),
      }),
    },
  });
  const mcp = new Client({ name: "managed-delegation-test", version: "1" });
  try {
    const lead = await ctx.client.createAgent({
      provider: "claude",
      model: "sonnet",
      cwd: root,
      modeId: "default",
      title: "Lead",
    });
    await mcp.connect(
      new StreamableHTTPClientTransport(
        new URL(`http://127.0.0.1:${ctx.daemon.port}/mcp/agents?callerAgentId=${lead.id}`),
      ),
    );
    const list = await mcp.callTool({ name: "list_providers", arguments: { cwd: root } });
    expect(list.structuredContent).toMatchObject({
      providers: expect.arrayContaining([
        expect.objectContaining({ id: "claude", enabled: true }),
        expect.objectContaining({ id: "codex", enabled: true }),
      ]),
    });
    const models = await mcp.callTool({
      name: "list_models",
      arguments: { provider: "codex", cwd: root },
    });
    expect(models.structuredContent).toMatchObject({
      models: expect.arrayContaining([expect.objectContaining({ id: "gpt-5.4-mini" })]),
    });
    const inspected = await mcp.callTool({
      name: "inspect_provider",
      arguments: { provider: "codex", cwd: root, settings: { model: "gpt-5.4-mini" } },
    });
    expect(inspected.structuredContent).toMatchObject({
      selectedModel: "gpt-5.4-mini",
      modes: expect.arrayContaining([expect.objectContaining({ id: "auto" })]),
    });
    const first = await mcp.callTool({
      name: "create_agent",
      arguments: {
        provider: "claude/haiku",
        title: "Initial review",
        taskKind: "read-only",
        initialPrompt: "sleep",
      },
    });
    expect(first.isError, JSON.stringify(first.content)).not.toBe(true);
    const firstId = (first.structuredContent as { agentId: string }).agentId;
    expect((await ctx.client.fetchAgents({ subscribe: {} })).entries).toHaveLength(2);
    const invalidDevelopment = await mcp.callTool({
      name: "create_agent",
      arguments: {
        provider: "codex/missing-model",
        settings: { modeId: "auto" },
        taskKind: "development",
        title: "Invalid development model",
        initialPrompt: "Do not create a worktree for this model.",
      },
    });
    expect(invalidDevelopment.isError, JSON.stringify(invalidDevelopment.content)).toBe(true);
    expect(JSON.stringify(invalidDevelopment.content)).toContain("is not listed");
    expect((await ctx.client.fetchAgents({ subscribe: {} })).entries).toHaveLength(2);

    const handoff =
      "Objective: review the fixture. Verified progress: input A passed. Check only input B.";
    const replacementArgs = {
      provider: "codex/gpt-5.4-mini",
      settings: { modeId: "auto" },
      title: "Continue review",
      taskKind: "read-only",
      replacesAgentId: firstId,
      initialPrompt: handoff,
    };
    const replace = (args = replacementArgs) =>
      mcp.callTool({ name: "create_agent", arguments: args });
    const status = () =>
      mcp.callTool({ name: "get_agent_status", arguments: { agentId: firstId } });
    const expectRefused = async (result: Awaited<ReturnType<typeof replace>>, reason: string) => {
      expect(result.isError, JSON.stringify(result.content)).toBe(true);
      expect(JSON.stringify(result.content)).toContain(reason);
      expect(replacementTurns).toHaveLength(0);
      expect((await ctx.client.fetchAgents({ subscribe: {} })).entries).toHaveLength(2);
    };

    await expectRefused(await replace(), "still have active or unverified work");

    const stop = await mcp.callTool({ name: "cancel_agent", arguments: { agentId: firstId } });
    expect(stop.structuredContent).toEqual({ success: true });
    expect((await status()).structuredContent).toMatchObject({
      status: "idle",
      snapshot: { backgroundWork: { count: 1 } },
    });
    await expectRefused(await replace(), "still have active or unverified work");
    if (!emitPrevious) throw new Error("The previous runtime never started.");
    emitPrevious({ type: "background_work", provider: "claude", items: null });
    await expectRefused(await replace(), "has not been verified as stopped");
    expect((await status()).structuredContent).toMatchObject({
      snapshot: expect.not.objectContaining({ backgroundWork: expect.anything() }),
    });
    emitPrevious({ type: "background_work", provider: "claude", items: [] });
    await expectRefused(
      await replace({ ...replacementArgs, replacesAgentId: lead.id }),
      "requires a directly owned worker",
    );
    await expectRefused(
      await replace({
        ...replacementArgs,
        provider: "codex/missing-model",
        taskKind: "development",
      }),
      "is not listed",
    );
    expect((await status()).structuredContent).toMatchObject({
      snapshot: { backgroundWork: { count: 0 } },
    });
    const next = await replace();
    expect(next.isError, JSON.stringify(next.content)).not.toBe(true);
    expect(next.structuredContent).toMatchObject({ type: "codex", currentModeId: "auto" });
    const nextId = (next.structuredContent as { agentId: string }).agentId;
    expect((await ctx.client.waitForFinish(nextId, 5000)).status).toBe("idle");
    expect(replacementTurns).toEqual([
      { prompt: expect.stringContaining(`source-agent-id="${lead.id}"`), model: "gpt-5.4-mini" },
    ]);
    expect(String(replacementTurns[0]?.prompt).split("\n").slice(1, -1)).toEqual([handoff]);
    const previous = (await ctx.client.fetchAgent(firstId))?.agent;
    const replacement = (await ctx.client.fetchAgent(nextId))?.agent;
    expect(previous?.labels?.["paseo.parent-agent-id"]).toBe(lead.id);
    expect(replacement?.labels?.["paseo.parent-agent-id"]).toBe(lead.id);
    expect(previous?.status).toBe("idle");
    expect((await ctx.client.fetchAgent(lead.id))?.agent).toMatchObject({
      provider: "claude",
      model: "sonnet",
    });
    const changedDuringHandoff = await replace({
      ...replacementArgs,
      provider: "codex/gpt-5.4",
    });
    expect(changedDuringHandoff.isError).toBe(true);
    expect(JSON.stringify(changedDuringHandoff.content)).toContain("changed during handoff");
    expect(replacementTurns).toHaveLength(1);
  } finally {
    await mcp.close();
    await ctx.cleanup();
    await rm(root, { recursive: true, force: true });
  }
}, 30_000);
