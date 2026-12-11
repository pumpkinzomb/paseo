import { homedir } from "node:os";
import path from "node:path";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import { createPaseoApi } from "@getpaseo/client";
import { createHostClient } from "@getpaseo/client/node";
import pino from "pino";
import { expect, test } from "vitest";
import { CodexAppServerAgentClient } from "../agent/providers/codex-app-server-agent.js";
import { createTestAgentClients } from "../test-utils/fake-agent-client.js";
import { createTestPaseoDaemon } from "../test-utils/paseo-daemon.js";

test.runIf(process.env.NEKO_CURSOR_EXACT_MCP_REAL === "1")(
  "native Cursor can delegate to remote Claude default or Codex read-only without elevating",
  async () => {
    const origin = await createTestPaseoDaemon({
      mcpEnabled: true,
      providerOverrides: {
        cursor: {
          extends: "acp",
          label: "Cursor",
          enabled: true,
          command: [
            process.env.NEKO_CURSOR_AGENT ?? path.join(homedir(), ".local/bin/cursor-agent"),
            "acp",
          ],
        },
      },
    });
    const targetClients = createTestAgentClients({
      additionalModes: { codex: [{ id: "read-only", label: "Read Only" }] },
    });
    targetClients.codex!.isCreateConfigUnattended = new CodexAppServerAgentClient(
      pino({ level: "silent" }),
    ).isCreateConfigUnattended;
    const target = await createTestPaseoDaemon({ agentClients: targetClients });
    const a = createHostClient("127.0.0.1:" + origin.port, {
      clientId: crypto.randomUUID(),
      reconnect: { enabled: false },
    });
    const b = createHostClient("127.0.0.1:" + target.port, {
      clientId: crypto.randomUUID(),
      reconnect: { enabled: false },
    });
    const originApi = createPaseoApi(a);
    const targetApi = createPaseoApi(b);
    const mcp = new Client({ name: "cursor-mode-test", version: "1" });
    try {
      await a.connect();
      await b.connect();
      await originApi.hosts.add({ connection: "127.0.0.1:" + target.port });
      await expect
        .poll(async () => (await originApi.hosts.list()).hosts[0]?.status, { timeout: 10000 })
        .toBe("online");
      const serverId = (await originApi.hosts.list()).hosts[0]!.serverId!;
      const localWorkspace = await originApi.workspaces.create({
        source: { kind: "directory", path: origin.staticDir },
      });
      const remoteWorkspace = await targetApi.workspaces.create({
        source: { kind: "directory", path: target.staticDir },
      });
      const parent = await a.createAgent({
        provider: "cursor",
        cwd: origin.staticDir,
        workspaceId: localWorkspace.id,
        modeId: "agent",
        title: "Native cursor mode regression",
      });
      await mcp.connect(
        new StreamableHTTPClientTransport(
          new URL("http://127.0.0.1:" + origin.port + "/mcp/agents?callerAgentId=" + parent.id),
        ),
      );
      const newWorker = (provider: string, modeId?: string, features?: Record<string, unknown>) =>
        mcp.callTool({
          name: "create_agent",
          arguments: {
            serverId,
            workspaceId: remoteWorkspace.id,
            title: "Mock remote worker",
            provider,
            initialPrompt: "Say test. Do not use tools.",
            ...(modeId ? { settings: { modeId, ...(features ? { features } : {}) } } : {}),
          },
        });
      const elevated = await newWorker("claude/claude-test", "auto");
      expect(elevated.isError, JSON.stringify(elevated)).toBe(true);
      expect(JSON.stringify(elevated)).toContain("more permissive mode");
      const normal = await newWorker("claude/claude-test");
      expect(normal.isError, JSON.stringify(normal)).not.toBe(true);
      const workerId = (normal.structuredContent as { agentId: string }).agentId;
      expect((await b.fetchAgent(workerId))?.agent.currentModeId).toBe("default");

      const codex = "codex/gpt-5.4";
      for (const mode of ["auto", "auto-review", "full-access"]) {
        const rejected = await newWorker(codex, mode);
        expect(rejected.isError, JSON.stringify(rejected)).toBe(true);
        expect(JSON.stringify(rejected)).toContain("settings.modeId='read-only'");
      }
      const unattended = await newWorker(codex, "read-only", { approval_policy: "never" });
      expect(unattended.isError, JSON.stringify(unattended)).toBe(true);
      const readOnly = await newWorker(codex);
      expect(readOnly.isError, JSON.stringify(readOnly)).not.toBe(true);
      const codexId = (readOnly.structuredContent as { agentId: string }).agentId;
      expect((await b.fetchAgent(codexId))?.agent.currentModeId).toBe("read-only");
      const peer = await b.createAgent({
        provider: "codex",
        model: "gpt-5.4",
        cwd: target.staticDir,
        workspaceId: remoteWorkspace.id,
        modeId: "auto",
        title: "Independent remote peer",
      });
      const send = (sessionMode?: string) =>
        mcp.callTool({
          name: "send_agent_prompt",
          arguments: {
            serverId,
            agentId: peer.id,
            prompt: "Share test status. Do not use tools.",
            activeTurnBehavior: "queue",
            notifyOnFinish: false,
            ...(sessionMode ? { sessionMode } : {}),
          },
        });
      const blocked = await send("full-access");
      expect(blocked.isError, JSON.stringify(blocked)).toBe(true);
      const ordinary = await send();
      expect(ordinary.isError, JSON.stringify(ordinary)).not.toBe(true);
      const redundant = await send("auto");
      expect(redundant.isError, JSON.stringify(redundant)).not.toBe(true);
      expect((await b.fetchAgent(peer.id))?.agent.currentModeId).toBe("auto");
    } finally {
      await mcp.close().catch(() => undefined);
      await Promise.all([originApi.dispose(), targetApi.dispose()]);
      await Promise.all([a.close(), b.close()]);
      await Promise.all([origin.close(), target.close()]);
    }
  },
  60_000,
);
