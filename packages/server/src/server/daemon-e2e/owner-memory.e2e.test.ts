import { randomUUID } from "node:crypto";
import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { createHostClient } from "@getpaseo/client/node";
import { expect, test, vi } from "vitest";
import { OwnerMemory } from "../agent/owner-memory.js";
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
    expect(baseline).toMatchObject({ revision: 0, enabled: true, entries: [], proactive: { enabled: false } });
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

test("proactive follow-up comes from a normal owner chat, not an extra agent turn or a guest", async () => {
  let turns = 0;
  const server = await createTestPaseoDaemon({
    agentClients: createTestAgentClients({ onStartTurn: () => { turns++; } }),
  });
  const address = `127.0.0.1:${server.port}`;
  const owner = createHostClient(address, {
    clientId: randomUUID(), reconnect: { enabled: false },
    localCredential: async () => (await readFile(join(server.paseoHome, "local-credential"), "utf8")).trim(),
  });
  const guest = createHostClient(address, { clientId: randomUUID(), reconnect: { enabled: false } });
  try {
    await owner.connect();
    await guest.connect();
    const initial = await owner.manageOwnerMemory({ kind: "proactive-read" });
    expect(initial).toMatchObject({ entries: [], proactive: { enabled: false, revision: 0, current: null } });
    await expect(guest.manageOwnerMemory({ kind: "proactive-read" })).rejects.toThrow(/native owner|unavailable/i);
    await owner.manageOwnerMemory({ kind: "proactive-toggle", enabled: true, revision: 0 });
    expect(turns).toBe(0);
    const { agent } = await owner.ensureDefaultAssistant({ newSession: true, provider: "codex" });
    if (!agent) throw Error("Could not create test Lead");
    const id = randomUUID();
    await owner.sendAgentMessage(agent.id, "지원사업 신청 내일까지 해야 해", { messageId: id });
    await expect.poll(async () => (await owner.manageOwnerMemory({ kind: "proactive-read" })).proactive?.current)
      .toMatchObject({
        reason: "deadline", title: "지원사업 신청 내일까지 해야 해",
        source: { kind: "conversation", agentId: agent.id, messageId: id },
      });
    expect(turns).toBe(1);
    const status = (await owner.manageOwnerMemory({ kind: "proactive-read" })).proactive!;
    await expect(guest.manageOwnerMemory({
      kind: "proactive-dismiss", id: status.current!.id, revision: status.revision,
    })).rejects.toThrow(/native owner|unavailable/i);
    await owner.sendAgentMessage(agent.id, "지원사업 신청 완료했어", { messageId: randomUUID() });
    await expect.poll(async () => (await owner.manageOwnerMemory({ kind: "proactive-read" })).proactive?.current)
      .toBeNull();
    expect(turns).toBe(2);
  } finally {
    await guest.close();
    await owner.close();
    await server.close();
  }
}, 60_000);

test("ordinary native Lead chat becomes memory only after corroboration and completed compaction", async () => {
  let turns = 0;
  const server = await createTestPaseoDaemon({
    agentClients: createTestAgentClients({ onStartTurn: () => { turns++; } }),
  });
  const address = `127.0.0.1:${server.port}`;
  const owner = createHostClient(address, {
    clientId: randomUUID(), reconnect: { enabled: false },
    localCredential: async () => (await readFile(join(server.paseoHome, "local-credential"), "utf8")).trim(),
  });
  const guest = createHostClient(address, { clientId: randomUUID(), reconnect: { enabled: false } });
  const finishCompaction = (agentId: string, status: "loading" | "completed" = "completed") =>
    server.daemon.agentManager.appendTimelineItem(agentId, {type:"compaction", status, trigger:"manual"});
  const evidenceCount = async () => {
    const raw = await readFile(join(server.paseoHome, "personal-memory-candidates-v1.json"), "utf8").catch(() => "");
    return raw ? JSON.parse(raw).evidence.length as number : 0;
  };
  try {
    await owner.connect();
    await guest.connect();
    const first = await owner.ensureDefaultAssistant({ newSession: true, provider: "codex" });
    const second = await owner.ensureDefaultAssistant({ newSession: true, provider: "claude" });
    if (!first.agent || !second.agent) throw Error("Could not create test Leads");
    const a = first.agent.id;
    const b = second.agent.id;
    const id = randomUUID();
    await owner.sendAgentMessage(a, "앞으로 답변은 짧게 해줘", { messageId: id });
    await expect.poll(evidenceCount).toBe(1);
    await finishCompaction(a);
    expect((await owner.manageOwnerMemory({kind:"read"})).entries).toEqual([]);
    await guest.sendAgentMessage(b, "By default reply in English.", {messageId:randomUUID()});
    const project = await owner.createAgent({provider:"codex",cwd:server.staticDir});
    await owner.sendAgentMessage(project.id, "From now on, use a formal tone.", {messageId:randomUUID()});
    const secondId = randomUUID();
    await owner.sendAgentMessage(b, "짧은 답변이 좋아", {messageId:secondId});
    await expect.poll(evidenceCount).toBe(2);
    const memoryFile = join(server.paseoHome, "personal-memory-v1.json");
    await finishCompaction(b, "loading");
    await finishCompaction(project.id);
    await server.daemon.agentManager.appendTimelineItem(b, {
      type: "compaction",
      status: "completed",
      completionEvidence: "turn-ended",
    });
    for (const outcome of ["failed", "canceled"] as const) {
      await server.daemon.agentManager.appendTimelineItem(b, {
        type: "compaction",
        status: "completed",
        outcome,
      });
    }
    expect(await owner.manageOwnerMemory({ kind: "read" })).toMatchObject({
      revision: 0,
      entries: [],
    });
    await expect(readFile(memoryFile, "utf8")).rejects.toMatchObject({ code: "ENOENT" });
    expect(await evidenceCount()).toBe(2);
    await finishCompaction(b);
    await expect.poll(evidenceCount).toBe(0);
    const saved = await readFile(memoryFile, "utf8");
    expect(JSON.parse(saved)).toMatchObject({
      revision: 1,
      entries: [{
        key: "Reply length",
        source: { kind: "conversation", agentId: b, messageId: secondId },
      }],
    });
    // Wait for the repeated event to finish its review before checking durable state.
    const review = vi.spyOn(OwnerMemory.prototype, "consolidateCandidates");
    try {
      await finishCompaction(b);
      const index = review.mock.calls.findIndex(([reason, , agentId]) =>
        reason === "compaction" && agentId === b,
      );
      expect(index).toBeGreaterThanOrEqual(0);
      await expect(review.mock.results[index]!.value).resolves.toBe(0);
      expect(await readFile(memoryFile, "utf8")).toBe(saved);
    } finally {
      review.mockRestore();
    }
    expect(turns).toBe(4);
  } finally {
    await guest.close();
    await owner.close();
    await server.close();
  }
}, 60_000);
