import { readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { expect, test } from "vitest";
import { createHostClient } from "@getpaseo/client/node";
import { createTestPaseoDaemon } from "../test-utils/paseo-daemon.js";
import { createTestAgentClient } from "../test-utils/fake-agent-client.js";

test.each(["cursor", "codex", "claude"] as const)(
  "strict user-message fork preserves a running %s source and its files",
  async (provider) => {
    let release!: () => void;
    let started!: () => void;
    const gate = new Promise<void>((done) => {
      release = done;
    });
    const running = new Promise<void>((done) => {
      started = done;
    });
    const host = await createTestPaseoDaemon({
      providerOverrides:
        provider === "cursor"
          ? {
              cursor: {
                enabled: true,
                extends: "acp",
                label: "Cursor fixture",
                command: ["/usr/bin/false"],
              },
            }
          : undefined,
      agentClients: {
        [provider]: createTestAgentClient(provider, {
          beforeTurnComplete: async (prompt) => {
            if (JSON.stringify(prompt).includes("SELECTED-TURN")) {
              started();
              await gate;
            }
          },
        }),
      },
    });
    const client = createHostClient(`127.0.0.1:${host.port}`, { clientId: "fork-active-probe" });
    try {
      await client.connect();
      const cwd = host.paseoHome;
      const file = join(cwd, "fixture.txt");
      await writeFile(file, "untouched\n");
      const agent = await client.createAgent({ provider, cwd });
      await client.sendMessage(agent.id, "PRIOR-TURN");
      await client.waitForFinish(agent.id, 12000);
      const past = await client.fetchAgentTimeline(agent.id, { direction: "tail", limit: 0 });
      const first = past.entries.find(({ item }) => item.type === "user_message")!;
      if (first.item.type !== "user_message") throw Error("Expected first user prompt");
      const firstId = first.item.clientMessageId ?? first.item.messageId!;
      const initial = await client.buildAgentForkContext(agent.id, {
        boundaryMode: "before_user_message",
        boundaryMessageId: firstId,
        boundaryCursor: { epoch: past.epoch, seq: first.seqEnd },
      });
      expect(initial.itemCount).toBe(0);
      expect(initial.attachment?.text).not.toContain("PRIOR-TURN");
      await client.sendMessage(agent.id, "SELECTED-TURN");
      await running;
      const current = await client.fetchAgentTimeline(agent.id, { direction: "tail", limit: 0 });
      const selected = current.entries.findLast(({ item }) => item.type === "user_message")!;
      if (selected.item.type !== "user_message") throw Error("Expected selected user prompt");
      const strict = {
        boundaryMode: "before_user_message" as const,
        boundaryMessageId: selected.item.clientMessageId ?? selected.item.messageId!,
        boundaryCursor: { epoch: current.epoch, seq: selected.seqEnd },
      };
      const bounded = await client.buildAgentForkContext(agent.id, strict);
      await expect(
        client.buildAgentForkContext(agent.id, { ...strict, boundaryMessageId: "wrong" }),
      ).rejects.toThrow();
      await expect(
        client.buildAgentForkContext(agent.id, {
          ...strict,
          boundaryCursor: { ...strict.boundaryCursor, epoch: "stale" },
        }),
      ).rejects.toThrow();
      await expect(
        client.buildAgentForkContext(agent.id, { boundaryMode: "before_user_message" }),
      ).rejects.toThrow();
      const assistant = past.entries.findLast(({ item }) => item.type === "assistant_message")!;
      await expect(
        client.buildAgentForkContext(agent.id, {
          ...strict,
          boundaryCursor: { epoch: current.epoch, seq: assistant.seqEnd },
        }),
      ).rejects.toThrow();
      const unbounded = await client.buildAgentForkContext(agent.id);
      expect(bounded.attachment?.text).toContain("PRIOR-TURN");
      expect(bounded.attachment?.text).not.toContain("SELECTED-TURN");
      expect(unbounded.attachment?.text).toContain("SELECTED-TURN");
      expect((await client.fetchAgent(agent.id))?.agent.status).toBe("running");
      expect(await readFile(file, "utf8")).toBe("untouched\n");
    } finally {
      release();
      await client.close();
      await host.close();
    }
  },
  30000,
);
