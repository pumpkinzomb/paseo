import { mkdtemp, rm } from "node:fs/promises";
import { homedir, tmpdir } from "node:os";
import path from "node:path";
import { expect, test } from "vitest";
import { DaemonClient } from "../test-utils/daemon-client.js";
import { createTestPaseoDaemon } from "../test-utils/paseo-daemon.js";

test.runIf(process.env.NEKO_CURSOR_EXACT_MCP_REAL === "1")(
  "actual Cursor completes first-party Neko discovery without a pending approval",
  async () => {
    const cwd = await mkdtemp(path.join(tmpdir(), "neko-cursor-discovery-"));
    let daemon: Awaited<ReturnType<typeof createTestPaseoDaemon>> | undefined;
    let client: DaemonClient | undefined;
    try {
      daemon = await createTestPaseoDaemon({
        agentClients: {},
        mcpEnabled: true,
        providerOverrides: {
          cursor: {
            enabled: true,
            extends: "acp",
            label: "Cursor",
            command: [
              process.env.NEKO_CURSOR_AGENT ?? path.join(homedir(), ".local/bin/cursor-agent"),
              "acp",
            ],
          },
        },
      });
      client = new DaemonClient({
        url: "ws://127.0.0.1:" + daemon.port + "/ws",
        appVersion: "0.20.3",
      });
      await client.connect();
      await client.fetchAgents({ subscribe: {} });
      const agent = await client.createAgent({ provider: "cursor", cwd });
      const tools = [
        "list_providers",
        "list_profiles",
        "list_hosts",
        "list_workspaces",
        "list_agents",
        "list_project_leads",
      ];
      await client.sendMessage(
        agent.id,
        [
          "Call each of these internal Paseo MCP tools with empty arguments:",
          tools.join(", ") + ".",
          "Do not use any other tool or change settings or write any files.",
          "Reply DONE only after all six tools have returned their results.",
        ].join(" "),
      );
      expect((await client.waitForFinish(agent.id, 75000)).status).toBe("idle");
      const timeline = await client.fetchAgentTimeline(agent.id, { direction: "tail", limit: 80 });
      const titles = timeline.entries.flatMap(({ item }) =>
        item.type === "tool_call" && item.status === "completed"
          ? [item.metadata?.title ?? item.name]
          : [],
      );
      for (const tool of tools)
        expect(
          titles.some((title) => String(title).includes(tool)),
          tool,
        ).toBe(true);
    } finally {
      await client?.close();
      await daemon?.close();
      await rm(cwd, { recursive: true, force: true });
    }
  },
  110_000,
);
