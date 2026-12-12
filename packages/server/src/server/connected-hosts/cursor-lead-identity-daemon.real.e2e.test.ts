import { homedir } from "node:os";
import path from "node:path";
import { createPaseoApi } from "@getpaseo/client";
import { createHostClient } from "@getpaseo/client/node";
import { expect, test } from "vitest";
import { createTestPaseoDaemon } from "../test-utils/paseo-daemon.js";

test.runIf(process.env.NEKO_CURSOR_DAEMON_IDENTITY_REAL === "1")(
  "saving host identity updates the same native Cursor Lead on its next turn",
  { timeout: 95_000 },
  async () => {
    const daemon = await createTestPaseoDaemon({
      mcpEnabled: false,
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
    const client = createHostClient("127.0.0.1:" + daemon.port, {
      clientId: crypto.randomUUID(),
      reconnect: { enabled: false },
    });
    const api = createPaseoApi(client);
    try {
      await client.connect();
      const cwd = daemon.staticDir;
      const workspace = await api.workspaces.create({ source: { kind: "directory", path: cwd } });
      const lead = await client.createAgent({
        provider: "cursor",
        cwd,
        workspaceId: workspace.id,
        modeId: "agent",
        title: "Identity test fixture",
        labels: { "paseo.role": "assistant" },
      });
      const prompt = "Without using any tools, reply with just your current saved identity name.";
      let nativeSessionId: string | null = null;
      for (const [index, marker] of ["HAZEL-5274", "IRIS-8362"].entries()) {
        const leadPersona = "Your name is " + marker + ".";
        const saved = await client.patchDaemonConfig({ leadPersona });
        expect(saved.config.leadPersona).toBe(leadPersona);
        await client.sendAgentMessage(lead.id, prompt, { messageId: crypto.randomUUID() });
        await expect
          .poll(
            async () => {
              const agent = (await client.fetchAgent(lead.id))?.agent;
              if (agent?.pendingPermissions.length) return "unexpected-approval";
              if (agent?.status === "error") return "provider-error";
              const { entries } = await client.fetchAgentTimeline(lead.id, { limit: 80 });
              const latest = entries.findLast(
                ({ item }) => item.type === "assistant_message",
              )?.item;
              return agent?.status === "idle" &&
                !agent.activeTurn &&
                latest?.type === "assistant_message"
                ? latest.text.trim().replace(/\.$/, "")
                : "waiting";
            },
            { timeout: 35_000, interval: 500 },
          )
          .toBe(marker);
        const agent = (await client.fetchAgent(lead.id))!.agent;
        const currentNativeId = agent.runtimeInfo?.sessionId;
        expect(currentNativeId).toBeTruthy();
        if (index === 0) nativeSessionId = currentNativeId ?? null;
        else expect(currentNativeId).toBe(nativeSessionId);
        const { entries } = await client.fetchAgentTimeline(lead.id, { limit: 80 });
        const userPrompts = entries.flatMap(({ item }) =>
          item.type === "user_message" ? [item.text] : [],
        );
        expect(userPrompts).toEqual(Array(index + 1).fill(prompt));
      }
    } finally {
      await Promise.allSettled([client.close(), api.dispose()]);
      await daemon.close();
    }
  },
);
