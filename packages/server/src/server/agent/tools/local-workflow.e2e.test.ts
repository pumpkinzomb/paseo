import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import { expect, test } from "vitest";
import { z } from "zod";
import { DaemonClient } from "../../test-utils/daemon-client.js";
import { createTestAgentClients } from "../../test-utils/fake-agent-client.js";
import { createTestPaseoDaemon } from "../../test-utils/paseo-daemon.js";

const view = z.object({
  workflowId: z.string(),
  nodes: z.array(
    z.object({
      id: z.string(),
      state: z.string(),
      launchKey: z.string().optional(),
      agent: z.object({ agentId: z.string() }).optional(),
    }),
  ),
});

test("authenticated opt-in plan dispatches and joins without touching a manual worker", async () => {
  let releaseManual!: () => void;
  const manualBarrier = new Promise<void>((resolve) => {
    releaseManual = resolve;
  });
  let managerBinding: { url: string; headers?: Record<string, string> } | undefined;
  const daemon = await createTestPaseoDaemon({
    agentClients: createTestAgentClients({
      supportsMcpServers: true,
      async beforeCreateSession(config) {
        const binding = config.mcpServers?.paseo;
        if (binding?.type !== "http") return;
        // Latest main binds caller identity in the injected credential, not the URL.
        managerBinding ??= binding;
      },
      async beforeTurnComplete(prompt) {
        if (JSON.stringify(prompt).includes("MANUAL_FIXTURE_ACTIVE")) await manualBarrier;
      },
    }),
  });
  const client = new DaemonClient({ url: `ws://127.0.0.1:${daemon.port}/ws` });
  const mcp = new Client({ name: "local-workflow-e2e", version: "1" });
  async function call(name: string, args: Record<string, unknown>) {
    const result = await mcp.callTool({ name, arguments: args });
    expect(result.isError, JSON.stringify(result)).not.toBe(true);
    return result.structuredContent;
  }

  try {
    await client.connect();
    const manager = (await client.ensureDefaultAssistant()).agent;
    if (!manager) throw new Error("Expected an assistant with a registered workspace");
    await client.sendMessage(manager.id, "Respond with exactly: MANAGER_READY");
    expect((await client.waitForFinish(manager.id, 5000)).status).toBe("idle");
    const binding = managerBinding;
    if (!binding?.headers) throw new Error("Expected a caller-bound in-test transport");
    await mcp.connect(
      new StreamableHTTPClientTransport(new URL(binding.url), {
        requestInit: { headers: binding.headers },
      }),
    );

    expect((await mcp.listTools()).tools.map(({ name }) => name)).toContain(
      "manage_local_workflow",
    );

    const { agentId: manualId } = z.object({ agentId: z.string() }).parse(
      await call("create_agent", {
        title: "Existing manual worker",
        provider: "codex/gpt-5.4",
        taskKind: "read-only",
        initialPrompt: "Respond with exactly: MANUAL_FIXTURE_ACTIVE",
        notifyOnFinish: false,
      }),
    );
    const manualStatus = async () =>
      z.object({ status: z.string() }).parse(await call("get_agent_status", { agentId: manualId }))
        .status;
    await expect.poll(manualStatus).toBe("running");

    const plan = async (request: Record<string, unknown>) =>
      view.parse(await call("manage_local_workflow", { request }));
    const worker = (title: string) => ({
      title,
      provider: "codex/gpt-5.4",
      prompt: `Respond with exactly: ${title}_DONE`,
    });
    const created = await plan({
      action: "plan",
      maxConcurrent: 2,
      nodes: [
        { id: "a", worker: worker("Research A") },
        { id: "b", worker: worker("Research B") },
        { id: "c", dependsOn: ["a", "b"], worker: worker("Synthesis") },
      ],
    });
    expect(created.nodes.map(({ state }) => state)).toEqual(["queued", "queued", "queued"]);
    const workflowId = created.workflowId;
    const launched = await plan({ action: "advance", workflowId });
    const [a, b, c] = launched.nodes;
    if (!a?.agent || !a.launchKey || !b?.agent || !b.launchKey || !c) {
      throw new Error("Expected two selected workers and a queued dependent");
    }
    expect(c.state).toBe("queued");
    expect(a.agent.agentId).toBe(a.launchKey);
    expect(b.agent.agentId).toBe(b.launchKey);
    expect(await manualStatus()).toBe("running");
    for (const { agentId } of [a.agent, b.agent]) {
      expect((await client.waitForFinish(agentId, 5000)).status).toBe("idle");
    }
    const first = await plan({
      action: "accept",
      workflowId,
      nodeId: "a",
      launchKey: a.launchKey,
      review: "Reviewed A",
    });
    expect(first.nodes.find(({ id }) => id === "c")?.state).toBe("queued");
    const second = await plan({
      action: "accept",
      workflowId,
      nodeId: "b",
      launchKey: b.launchKey,
      review: "Reviewed B",
    });
    expect(second.nodes.find(({ id }) => id === "c")?.agent?.agentId).toBeTruthy();
    expect(await manualStatus()).toBe("running");
  } finally {
    releaseManual();
    await mcp.close();
    await client.close();
    await daemon.close();
  }
}, 30000);
