import { recordProjectCommand } from "../agent/tools/project-git-review.js";
import { createTestAgentClients } from "../test-utils/fake-agent-client.js";
import { createHostClient } from "@getpaseo/client/node";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import { afterEach, expect, test } from "vitest";
import { createPaseoApi } from "@getpaseo/client";
import { createTestPaseoDaemon, type TestPaseoDaemon } from "../test-utils/paseo-daemon.js";
import type { HostDirectory } from "@getpaseo/protocol/hosts";
const cleanup: (() => Promise<unknown>)[] = [];
afterEach(async () => {
  for (const close of cleanup.splice(0).toReversed()) await close();
});
async function daemon(
  options: Parameters<typeof createTestPaseoDaemon>[0] = {},
): Promise<TestPaseoDaemon> {
  const instance = await createTestPaseoDaemon(options);
  cleanup.push(() => instance.close());
  return instance;
}
async function api(instance: TestPaseoDaemon) {
  const client = createHostClient(`127.0.0.1:${instance.port}`, {
    clientId: crypto.randomUUID(),
    reconnect: { enabled: false },
  });
  await client.connect();
  expect(client.getLastServerInfoMessage()).toMatchObject({ sourceId: "owner" });
  expect(client.getLastServerInfoMessage()).not.toHaveProperty("principalId");
  const paseo = createPaseoApi(client);
  cleanup.push(async () => {
    await paseo.dispose();
    await client.close();
  });
  return { paseo, client };
}
async function online(paseo: ReturnType<typeof createPaseoApi>): Promise<HostDirectory> {
  let directory!: HostDirectory;
  await expect
    .poll(
      async () => {
        directory = await paseo.hosts.list();
        return directory.hosts[0]?.status;
      },
      { timeout: 15000 },
    )
    .toBe("online");
  return directory;
}

test("one unrelated lead can find and independently review consecutive remote worker shell cards", async () => {
  const bindings: { url: string; headers?: Record<string, string> }[] = [];
  const a = await daemon({
    agentClients: createTestAgentClients({
      supportsMcpServers: true,
      beforeCreateSession: async (config) => {
        const tool = config.mcpServers?.paseo;
        if (tool?.type === "http") bindings.push(tool);
      },
    }),
  });
  const b = await daemon({ agentClients: createTestAgentClients({ supportsMcpServers: true }) });
  const origin = await api(a),
    destination = await api(b);
  await origin.paseo.hosts.add({ connection: "127.0.0.1:" + b.port });
  const serverId = (await online(origin.paseo)).hosts[0]!.serverId!;
  const local = await origin.paseo.workspaces.create({
    source: { kind: "directory", path: a.workDir },
  });
  const remote = await destination.paseo.workspaces.create({
    source: { kind: "directory", path: b.workDir },
  });
  const lead = await origin.client.createAgent({
    provider: "claude",
    cwd: a.workDir,
    workspaceId: local.id,
    labels: { "paseo.role": "assistant" },
  });
  const mcp = new Client({ name: "inbox-test", version: "1" });
  cleanup.push(() => mcp.close());
  const token = a.daemon.agentManager.getAgentMcpToken(lead.id);
  const binding = bindings.find((entry) => entry.headers?.Authorization === "Bearer " + token);
  if (!binding) throw Error("Missing lead binding");
  await mcp.connect(
    new StreamableHTTPClientTransport(new URL(binding.url), {
      requestInit: { headers: binding.headers },
    }),
  );
  const list = async () =>
    (await mcp.callTool({ name: "list_pending_permissions", arguments: {} })).structuredContent;
  for (const command of ["cargo test", "vite build"]) {
    const worker = await destination.client.createAgent({
      provider: "codex",
      cwd: b.workDir,
      workspaceId: remote.id,
      modeId: "always-ask",
      initialPrompt: "Run echo hello",
    });
    const pending = () => b.daemon.agentManager.getAgent(worker.id)!.pendingPermissions;
    await expect.poll(() => pending().size, { timeout: 10000 }).toBe(1);
    const request = pending().values().next().value!;
    const cwd = b.workDir + "/web";
    request.name = "CodexBash";
    request.input = { cwd, command };
    const review = () =>
      mcp.callTool({
        name: "review_remote_permission",
        arguments: { serverId, agentId: worker.id, requestId: request.id, decision: "allow" },
      });
    expect(await list()).toMatchObject({
      permissions: [{ serverId, agentId: worker.id, request: { id: request.id } }],
    });
    expect((await review()).isError).toBe(true);
    recordProjectCommand(request, cwd, command);
    request.metadata = { nekoCommandReview: "manager_once" };
    expect(await list()).toMatchObject({
      permissions: [
        { serverId, reviewScope: "manager_once", agentId: worker.id, request: { id: request.id } },
      ],
    });
    const response = await review();
    expect(response.structuredContent, JSON.stringify(response)).toEqual({ success: true });
    await expect.poll(() => pending().size, { timeout: 10000 }).toBe(0);
    expect((await review()).isError).toBe(true);
  }
  expect(await list()).toEqual({ permissions: [] });
}, 45000);
