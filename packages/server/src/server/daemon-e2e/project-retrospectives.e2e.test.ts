import { randomUUID } from "node:crypto";
import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { createHostClient } from "@getpaseo/client/node";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import { expect, test } from "vitest";
import { createTestAgentClients } from "../test-utils/fake-agent-client.js";
import { createTestPaseoDaemon } from "../test-utils/paseo-daemon.js";

test("owner enables retrospective privately and the bound Lead can record its own outcome", async () => {
  const bindings: { url: string; headers?: Record<string, string> }[] = [];
  const prompts: string[] = [];
  const clients = createTestAgentClients({
    supportsMcpServers: true,
    beforeCreateSession: async (config) => {
      const tool = config.mcpServers?.paseo;
      if (tool?.type !== "http") return;
      bindings.push(tool);
    },
    onStartTurn: (prompt) => {
      prompts.push(String(prompt));
    },
  });
  const codex = clients.codex!;
  const create = codex.createSession.bind(codex);
  codex.createSession = async (...args) =>
    Object.assign(await create(...args), {
      proposeProjectRetrospective: async () => null,
    });
  const server = await createTestPaseoDaemon({ mcpEnabled: true, agentClients: clients });
  const owner = createHostClient(`127.0.0.1:${server.port}`, {
    clientId: randomUUID(),
    reconnect: { enabled: false },
    localCredential: async () =>
      (await readFile(join(server.paseoHome, "local-credential"), "utf8")).trim(),
  });
  const mcp = new Client({ name: "retrospective-e2e", version: "1" });
  try {
    await owner.connect();
    const lead = await owner.createAgent({
      provider: "codex",
      cwd: server.workDir,
      title: "Retrospective Lead",
      labels: { "paseo.role": "assistant" },
    });
    const token = server.daemon.agentManager.getAgentMcpToken(lead.id);
    const binding =
      token && bindings.find((entry) => entry.headers?.Authorization === "Bearer " + token);
    if (!binding) throw Error("Expected the project Lead's injected MCP connection");
    await mcp.connect(
      new StreamableHTTPClientTransport(new URL(binding.url), {
        requestInit: { headers: binding.headers },
      }),
    );
    const report = {
      id: randomUUID(),
      kind: "failed",
      text: "Fixture status claim, evidence commit fixture-123.",
    };
    const record = async () => mcp.callTool({ name: "report_project_outcome", arguments: report });
    expect((await record()).isError).toBe(true);
    await owner.sendAgentMessage(lead.id, "/retro on 23:00 +09:00", { messageId: randomUUID() });
    expect(prompts).toEqual([]);
    const submitted = await record();
    expect(submitted.isError, JSON.stringify(submitted.content)).not.toBe(true);
    expect(submitted.structuredContent).toMatchObject({
      id: report.id,
      projectId: expect.any(String),
    });
    const memory = await mcp.callTool({ name: "read_project_memory", arguments: {} });
    expect(memory.structuredContent).toMatchObject({ memory: [] });
    const wiki = (value: string) =>
      mcp.callTool({ name: "read_project_memory", arguments: { wiki: value } });
    expect((await wiki("index")).structuredContent).toMatchObject({
      topics: [
        { topic: "deployment", count: 0 },
        { topic: "decisions", count: 0 },
        { topic: "recurring-bugs", count: 0 },
      ],
    });
    expect((await wiki("deployment")).structuredContent).toMatchObject({ entries: [] });
    expect((await wiki("not-a-topic")).isError).toBe(true);
    await owner.sendAgentMessage(lead.id, "/retro off", { messageId: randomUUID() });
    expect(prompts).toEqual([]);
    expect((await record()).isError).toBe(true);
  } finally {
    await mcp.close();
    await owner.close();
    await server.close();
  }
});
