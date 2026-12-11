import { homedir } from "node:os";
import path from "node:path";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import { createPaseoApi } from "@getpaseo/client";
import { createHostClient } from "@getpaseo/client/node";
import { expect, test } from "vitest";
import { createTestPaseoDaemon } from "../test-utils/paseo-daemon.js";

test.runIf(process.env.NEKO_CURSOR_EXACT_MCP_REAL === "1")(
  "a real Cursor Agent can create a remote Claude task in default but not auto mode",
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
    const target = await createTestPaseoDaemon();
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
      const newWorker = (modeId: string) =>
        mcp.callTool({
          name: "create_agent",
          arguments: {
            serverId,
            workspaceId: remoteWorkspace.id,
            title: "Mock Claude worker",
            provider: "claude/claude-test",
            initialPrompt: "Say test. Do not use tools.",
            settings: { modeId },
          },
        });
      const elevated = await newWorker("auto");
      expect(elevated.isError, JSON.stringify(elevated)).toBe(true);
      expect(JSON.stringify(elevated)).toContain("more permissive mode");
      const normal = await newWorker("default");
      expect(normal.isError, JSON.stringify(normal)).not.toBe(true);
      const workerId = (normal.structuredContent as { agentId: string }).agentId;
      expect((await b.fetchAgent(workerId))?.agent.currentModeId).toBe("default");
    } finally {
      await mcp.close().catch(() => undefined);
      await Promise.all([originApi.dispose(), targetApi.dispose()]);
      await Promise.all([a.close(), b.close()]);
      await Promise.all([origin.close(), target.close()]);
    }
  },
  60_000,
);
