import { homedir } from "node:os";
import { join } from "node:path";
import pino from "pino";
import { expect, test } from "vitest";
import { createIdleRuntimeCleanup } from "../agent/idle-runtime-cleanup/index.js";
import { DaemonClient } from "../test-utils/index.js";
import { createTestPaseoDaemon } from "../test-utils/paseo-daemon.js";

test.runIf(process.env.NEKO_CURSOR_BLANK_LEAD_REAL === "1")(
  "a collected blank Cursor Lead accepts its first chat message without changing Lead ID",
  async () => {
    const logger = pino({ level: "silent" });
    const command: [string, string] = [
      process.env.NEKO_CURSOR_AGENT ?? join(homedir(), ".local/bin/cursor-agent"),
      "acp",
    ];
    const daemon = await createTestPaseoDaemon({
      providerOverrides: { cursor: { extends: "acp", label: "Cursor", enabled: true, command } },
    });
    const manager = daemon.daemon.agentManager;
    const cleanup = createIdleRuntimeCleanup({
      enabled: true,
      runtimes: () => manager.getRuntimeCleanupCandidates(),
      logger,
      now: () => Date.now() + 61 * 60_000,
      schedule: () => () => {},
    });
    const client = new DaemonClient({ url: `ws://127.0.0.1:${daemon.port}/ws` });
    try {
      await client.connect();
      const lead = await client.ensureDefaultAssistant({
        requestId: "blank-cursor-lead",
        newSession: true,
        provider: "cursor",
        model: "claude-sonnet-5-5",
      });
      expect(lead.error).toBeNull();
      if (!lead.agent || !lead.workspace) throw new Error("Expected a Cursor Lead");
      const agentId = lead.agent.id;
      const before = manager.getAgent(agentId)?.persistence?.sessionId;
      expect(before).toBeTruthy();
      await manager.flush();
      expect((await cleanup.sweep()).collected.map(({ agentId }) => agentId)).toContain(agentId);
      expect(manager.getAgent(agentId)).toBeNull();
      const text = "Without using tools, reply with the single word NEKO-READY.";
      await client.sendMessage(agentId, text);
      expect((await client.waitForFinish(agentId, 35_000)).status).toBe("idle");
      const agent = manager.getAgent(agentId);
      expect(agent?.workspaceId).toBe(lead.workspace.id);
      expect(agent?.persistence?.sessionId).toBeTruthy();
      expect(agent?.persistence?.sessionId).not.toBe(before);
      const timeline = await client.fetchAgentTimeline(agentId, { limit: 20 });
      const items = timeline.entries.map(({ item }) => item);
      expect(items.filter((item) => item.type === "user_message")).toEqual([
        expect.objectContaining({ text }),
      ]);
      expect(items).toContainEqual(
        expect.objectContaining({
          type: "assistant_message",
          text: expect.stringMatching(/NEKO-READY/i),
        }),
      );
    } finally {
      cleanup.close();
      await client.close();
      await daemon.close();
    }
  },
  100_000,
);
