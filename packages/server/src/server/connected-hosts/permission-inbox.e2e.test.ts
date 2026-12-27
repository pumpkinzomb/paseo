import {
  markLinkedLeadToolReview,
  withRuntimePaseoMcpServer,
} from "../agent/runtime-mcp-config.js";
import { readFile } from "node:fs/promises";
import { join } from "node:path";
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

async function connectedLead(coordinator = false) {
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
  const lead = coordinator
    ? (await origin.client.ensureDefaultAssistant()).agent!
    : await origin.client.createAgent({
        provider: "claude",
        cwd: a.workDir,
        workspaceId: local.id,
        labels: { "paseo.role": "assistant" },
      });
  if (coordinator) {
    await origin.client.updateAgent(lead.id, { labels: { "neko.coordinator": "true" } });
    await origin.client.sendMessage(lead.id, "Initialize coordinator");
    await expect
      .poll(
        () =>
          bindings.some(
            (entry) =>
              entry.headers?.Authorization ===
              "Bearer " + a.daemon.agentManager.getAgentMcpToken(lead.id),
          ),
        { timeout: 10000 },
      )
      .toBe(true);
  }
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
  return { a, b, mcp, serverId, remote, destination, lead };
}

test("lead requests a right panel for the same terminal without a subscribed view", async () => {
  const { mcp } = await connectedLead();
  const create = (args: Record<string, unknown>) =>
    mcp.callTool({ name: "create_terminal", arguments: args });
  const created = await create({ name: "beside", showBeside: true });
  expect(created.structuredContent, JSON.stringify(created)).toMatchObject({
    id: expect.any(String),
    revealRequested: false,
  });
  const id = created.structuredContent!.id;
  try {
    const reused = await create({ existingTerminalId: id, showBeside: true });
    expect(reused.structuredContent, JSON.stringify(reused)).toMatchObject({
      id,
      revealRequested: false,
    });
    expect((await create({ existingTerminalId: "missing", showBeside: true })).isError).toBe(true);
  } finally {
    await mcp.callTool({ name: "kill_terminal", arguments: { terminalId: id } });
  }
});

test("an unrelated lead operates a real terminal only in the selected connected workspace", async () => {
  const { a, b, mcp, remote, serverId, lead } = await connectedLead();
  const target = { serverId, workspaceId: remote.id };
  const call = (name: string, args: Record<string, unknown>) =>
    mcp.callTool({ name, arguments: { ...target, ...args } });
  const created = await call("create_terminal", { name: "remote-test" });
  expect(created.structuredContent, JSON.stringify(created)).toMatchObject({ cwd: b.workDir });
  const terminalId = created.structuredContent?.id;
  expect(typeof terminalId).toBe("string");
  expect((await call("list_terminals", {})).structuredContent).toMatchObject({
    terminals: expect.arrayContaining([expect.objectContaining({ id: terminalId })]),
  });
  expect(
    (await call("send_terminal_keys", { terminalId, keys: "x", workspaceId: "missing" })).isError,
  ).toBe(true);
  const setRole = (role: "lead" | "worker") =>
    a.daemon.agentManager.setSessionCoordinationRole(lead.id, role, () => true);
  await setRole("worker");
  expect((await call("kill_terminal", { terminalId })).isError).toBe(true);
  await setRole("lead");
  const response = await call("send_terminal_keys", {
    terminalId,
    keys: "echo remote-proof > proof.txt; echo done-$((60+7))\r",
    literal: true,
  });
  expect(response.structuredContent, JSON.stringify(response)).toMatchObject({ success: true });
  await expect
    .poll(() => readFile(join(b.workDir, "proof.txt"), "utf8").catch(() => ""), { timeout: 10000 })
    .toContain("remote-proof");
  await expect(readFile(join(a.workDir, "proof.txt"))).rejects.toMatchObject({ code: "ENOENT" });
  await expect
    .poll(
      async () =>
        JSON.stringify((await call("capture_terminal", { terminalId })).structuredContent),
      { timeout: 10000 },
    )
    .toContain("done-67");
  expect((await call("kill_terminal", { terminalId })).structuredContent).toEqual({
    success: true,
  });
});
test.each(["lead", "coordinator"])(
  "%s reviews remote shell, inspection, dependency, messaging and completion requests",
  async (role) => {
    const { a, lead, mcp, b, serverId, remote, destination } = await connectedLead(
      role === "coordinator",
    );
    const list = async () =>
      (await mcp.callTool({ name: "list_pending_permissions", arguments: {} })).structuredContent;
    for (const command of [
      "cargo test",
      "vite build",
      "inspect_workspace",
      "ensure_task_dependencies",
      "send_agent_prompt",
      "complete_task",
      "delete_owned_worker_session",
    ]) {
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
      if (command === "ensure_task_dependencies") {
        const setup = await mcp.callTool({
          name: command,
          arguments: { serverId, agentId: worker.id },
        });
        // A plain folder is not a task. The remote native handler must receive it and refuse setup.
        expect(setup.structuredContent, JSON.stringify(setup)).toMatchObject({
          status: "blocked",
          code: "task_scope_unavailable",
        });
      }
      if (
        [
          "ensure_task_dependencies",
          "inspect_workspace",
          "send_agent_prompt",
          "complete_task",
          "delete_owned_worker_session",
        ].includes(command)
      ) {
        if (command === "inspect_workspace")
          b.daemon.agentManager.getAgent(worker.id)!.currentModeId = "read-only";
        request.name = "paseo." + command;
        request.metadata = { nekoToolReview: "manager_once" };
        expect((await review()).isError).toBe(true);
        const config = withRuntimePaseoMcpServer({
          config: { provider: "codex", cwd: b.workDir },
          mcpBaseUrl: "http://127.0.0.1:3179/mcp/agents",
          mcpAuthToken: "fixture",
        });
        markLinkedLeadToolReview(request, config, "paseo", command, {
          allow: "allow_once",
          deny: "deny",
        });
      } else {
        recordProjectCommand(request, cwd, command);
        request.metadata = { nekoCommandReview: "manager_once" };
      }
      expect(await list()).toMatchObject({
        permissions: [
          {
            serverId,
            reviewScope: "manager_once",
            agentId: worker.id,
            request: { id: request.id },
          },
        ],
      });
      if (role === "lead" && command === "inspect_workspace") {
        // A pending request must survive a role change on the same live connection.
        await a.daemon.agentManager.setSessionCoordinationRole(lead.id, "worker", () => true);
        expect((await review()).isError).toBe(true);
        expect(pending().get(request.id)).toBe(request);
        await a.daemon.agentManager.setSessionCoordinationRole(lead.id, "lead", () => true);
        expect(await list()).toMatchObject({
          permissions: [
            {
              serverId,
              agentId: worker.id,
              reviewScope: "manager_once",
              request: { id: request.id },
            },
          ],
        });
      }
      const response = await review();
      expect(response.structuredContent, JSON.stringify(response)).toEqual({ success: true });
      await expect.poll(() => pending().size, { timeout: 10000 }).toBe(0);
      expect((await review()).isError).toBe(true);
    }
    expect(await list()).toEqual({ permissions: [] });
  },
  45000,
);
