import { randomUUID } from "node:crypto";
import { realpath } from "node:fs/promises";
import { homedir } from "node:os";
import path from "node:path";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import { createPaseoApi } from "@getpaseo/client";
import { createHostClient } from "@getpaseo/client/node";
import { expect, test } from "vitest";
import { z } from "zod";
import { createTestPaseoDaemon } from "../test-utils/paseo-daemon.js";

const count = 121;
const Page = z.object({
  agents: z.array(z.object({ id: z.string() })),
  nextOffset: z.number().int().optional(),
  serverId: z.string(),
});

async function seedRemoteInventory(
  target: Awaited<ReturnType<typeof createTestPaseoDaemon>>,
  cwd: string,
  workspaceId: string,
) {
  const ids = new Set<string>();
  const now = Date.now();
  for (let index = 0; index < count; index++) {
    const id = randomUUID();
    ids.add(id);
    const updatedAt = new Date(now - index * 1000).toISOString();
    await target.daemon.agentStorage.upsert({
      id,
      provider: "claude",
      cwd,
      workspaceId,
      createdAt: updatedAt,
      updatedAt,
      lastActivityAt: updatedAt,
      title: `작업 ${String(index).padStart(3, "0")}: ${"검증 대상 ".repeat(18)}`,
      labels: { role: "worker", summary: "fixture-".repeat(32) },
      metadata: {},
      lastStatus: "closed",
      archivedAt: updatedAt,
      persistence: null,
    });
  }
  return ids;
}

test.runIf(process.env.NEKO_CURSOR_INLINE_AGENT_LIST_REAL === "1")(
  "actual Cursor reads two pages from a large isolated remote agent inventory without shell approval",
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
    let target: Awaited<ReturnType<typeof createTestPaseoDaemon>> | undefined;
    const host = createHostClient("127.0.0.1:" + origin.port, {
      clientId: randomUUID(),
      reconnect: { enabled: false },
    });
    const api = createPaseoApi(host);
    const mcp = new Client({ name: "cursor-inline-agent-list-fixture", version: "1" });
    try {
      target = await createTestPaseoDaemon({ mcpEnabled: true });
      const targetHost = createHostClient("127.0.0.1:" + target.port, {
        clientId: randomUUID(),
        reconnect: { enabled: false },
      });
      const targetApi = createPaseoApi(targetHost);
      let expected: Set<string>;
      const targetCwd = await realpath(target.staticDir);
      try {
        await targetHost.connect();
        const remoteWorkspace = await targetApi.workspaces.create({
          source: { kind: "directory", path: targetCwd },
        });
        expected = await seedRemoteInventory(target, targetCwd, remoteWorkspace.id);
      } finally {
        await targetApi.dispose();
        await targetHost.close();
      }
      await host.connect();
      await api.hosts.add({ connection: "127.0.0.1:" + target.port });
      await expect
        .poll(async () => (await api.hosts.list()).hosts[0]?.status, { timeout: 10000 })
        .toBe("online");
      const serverId = (await api.hosts.list()).hosts[0]!.serverId!;
      const workspace = await api.workspaces.create({
        source: { kind: "directory", path: origin.staticDir },
      });
      const lead = await host.createAgent({
        provider: "cursor",
        modeId: "agent",
        cwd: origin.staticDir,
        workspaceId: workspace.id,
        labels: { "paseo.role": "assistant" },
        title: "Disposable Cursor inline-list test",
      });
      await mcp.connect(
        new StreamableHTTPClientTransport(
          new URL("http://127.0.0.1:" + origin.port + "/mcp/agents?callerAgentId=" + lead.id),
        ),
      );
      const filters = { serverId, includeArchived: true, cwd: targetCwd, limit: 200 };
      const ids: string[] = [];
      let offset = 0;
      for (let i = 0; i < count; i++) {
        const result = await mcp.callTool({
          name: "list_agents",
          arguments: { ...filters, offset },
        });
        expect(result.isError).not.toBe(true);
        const page = Page.parse(result.structuredContent);
        expect(page.serverId).toBe(serverId);
        expect(Buffer.byteLength(JSON.stringify(result.structuredContent))).toBeLessThan(6300);
        ids.push(...page.agents.map(({ id }) => id));
        if (page.nextOffset === undefined) break;
        expect(page.nextOffset).toBe(ids.length);
        offset = page.nextOffset;
      }
      expect(ids).toHaveLength(count);
      expect(new Set(ids)).toEqual(expected);

      const marker = "NEKO_CURSOR_REMOTE_PAGES_INLINE";
      await host.sendMessage(
        lead.id,
        [
          "In this disposable fixture, call the configured Paseo MCP list_agents tool on the remote host using exactly these arguments:",
          JSON.stringify(filters),
          "Read the structured result inline. Then use the exact nextOffset returned as offset with the same arguments for page two.",
          "After both successful calls, reply " +
            marker +
            ". Do not read files, use the shell, change settings, or use other tools.",
          "If the result is replaced by a file pointer or needs permission, stop and say PAGES_DEFERRED. Do not open a file or ask for permission.",
        ].join(" "),
      );
      await expect
        .poll(
          async () => {
            const agent = (await host.fetchAgent(lead.id))!.agent;
            if (agent.pendingPermissions.length) return "permission-requested";
            const timeline = await host.fetchAgentTimeline(lead.id, {
              direction: "tail",
              limit: 100,
            });
            const calls = timeline.entries.flatMap(({ item }) =>
              item.type === "tool_call" ? [item] : [],
            );
            const name = (item: (typeof calls)[number]) =>
              [item.name, item.metadata?.title].filter(Boolean).join(" ");
            if (calls.some((item) => /shell|terminal|read_file/i.test(name(item))))
              return "shell-or-file";
            const completed = new Set(
              calls
                .filter((item) => item.status === "completed" && /list[_ ]agents/i.test(name(item)))
                .map(({ callId }) => callId),
            );
            const said = timeline.entries.some(
              ({ item }) => item.type === "assistant_message" && item.text.includes(marker),
            );
            return agent.status === "idle" && completed.size >= 2 && said
              ? "inline"
              : `${agent.status}:${completed.size}`;
          },
          { timeout: 90000, interval: 500 },
        )
        .toBe("inline");
    } finally {
      await mcp.close().catch(() => undefined);
      await api.dispose();
      await host.close();
      await Promise.all([origin.close(), target?.close()]);
    }
  },
  130000,
);
