import { randomUUID } from "node:crypto";
import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { createHostClient } from "@getpaseo/client/node";
import { expect, test } from "vitest";
import { createTestAgentClients } from "../test-utils/fake-agent-client.js";
import { createTestPaseoDaemon } from "../test-utils/paseo-daemon.js";

test("personal memory follows provider changes but never reaches project or uncredentialed turns", async () => {
  const prompts: string[] = [];
  const clients = createTestAgentClients({
    onStartTurn: (prompt) => {
      prompts.push(String(prompt));
    },
  });
  const server = await createTestPaseoDaemon({ agentClients: clients });
  const url = `127.0.0.1:${server.port}`;
  const owner = createHostClient(url, {
    clientId: randomUUID(),
    reconnect: { enabled: false },
    localCredential: async () =>
      (
        await readFile(join(server.paseoHome, "local-credential"), "utf8")
      ).trim(),
  });
  const uncredentialed = createHostClient(url, {
    clientId: randomUUID(),
    reconnect: { enabled: false },
  });
  async function send(id: string, text: string) {
    await owner.sendAgentMessage(id, text, { messageId: randomUUID() });
  }
  try {
    await owner.connect();
    await uncredentialed.connect();
    const baseline = await owner.manageOwnerMemory({ kind: "read" });
    expect(baseline).toEqual({ revision: 0, enabled: true, entries: [] });
    await expect(
      uncredentialed.manageOwnerMemory({ kind: "read" })
    ).rejects.toThrow(/native owner|unavailable/i);
    const first = await owner.ensureDefaultAssistant({
      newSession: true,
      provider: "codex",
    });
    if (!first.agent) throw new Error(first.error ?? "No personal Lead");
    const firstId = first.agent.id;
    const note = "fixture-style with reply length two sentences";
    await send(firstId, "/memory save style = " + note);
    expect(prompts).toHaveLength(0);
    const active = await owner.manageOwnerMemory({ kind: "read" });
    expect(active.entries).toMatchObject([
      {
        key: "style",
        text: note,
        source: { kind: "conversation", agentId: firstId },
      },
    ]);
    await send(firstId, "Use my style");
    expect(prompts.at(-1)).toContain(note);
    const claude = await owner.ensureDefaultAssistant({
      newSession: true,
      provider: "claude",
    });
    if (!claude.agent) throw new Error(claude.error ?? "No Claude Lead");
    await send(claude.agent.id, "How should I format the summary?");
    expect(prompts.at(-1)).toContain(note);
    const project = await owner.createAgent({
      provider: "codex",
      cwd: server.staticDir,
      labels: { "paseo.role": "assistant" },
    });
    await send(project.id, "Give an update from this project");
    expect(prompts.at(-1)).not.toContain(note);
    await uncredentialed.sendAgentMessage(claude.agent.id, "Guest prompt", {
      messageId: randomUUID(),
    });
    expect(prompts.at(-1)).not.toContain(note);
    await expect(
      owner.manageOwnerMemory({ kind: "remove", key: "style", revision: 0 })
    ).rejects.toThrow(/changed/i);
    const removed = await owner.manageOwnerMemory({
      kind: "remove",
      key: "style",
      revision: active.revision,
    });
    expect(removed.entries).toEqual([]);
    await send(claude.agent.id, "Check the current format");
    expect(prompts.at(-1)).not.toContain(note);
    expect(prompts.at(-1)).toContain('"entries":[]');
    expect(
      await readFile(join(server.paseoHome, "personal-memory-v1.json"), "utf8")
    ).not.toContain(note);
  } finally {
    await uncredentialed.close();
    await owner.close();
    await server.close();
  }
});
