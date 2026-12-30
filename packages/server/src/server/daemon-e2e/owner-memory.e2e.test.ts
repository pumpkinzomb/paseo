import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import { createTempDir, removeTempDir } from "../../test-utils/temp-dir.js";
import { DaemonClient } from "../test-utils/daemon-client.js";
import { randomUUID } from "node:crypto";
import { mkdir, readFile } from "node:fs/promises";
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
  const owner = new DaemonClient({
    url: `ws://127.0.0.1:${server.port}/ws`,
    clientId: randomUUID(),
    reconnect: { enabled: false },
    socketPath: server.ownerEndpoint,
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
    await expect(uncredentialed.manageExternalAgents({ kind: "list" })).rejects.toThrow(
      /native owner|unavailable|denied/i,
    );
    const baseline = await owner.manageOwnerMemory({ kind: "read" });
    expect(baseline).toMatchObject({
      revision: 0,
      enabled: true,
      entries: [],
      proactive: { enabled: false },
    });
    await expect(uncredentialed.manageOwnerMemory({ kind: "read" })).rejects.toThrow(
      /native owner|unavailable/i,
    );
    const first = await owner.ensureDefaultAssistant({
      newSession: true,
      provider: "codex",
    });
    if (!first.agent) throw new Error(first.error ?? "No personal Lead");
    const firstId = first.agent.id;
    await owner.updateAgent(firstId, { name: "Nova", labels: { "neko.coordinator": "true" } });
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
    expect(prompts.at(-1)).toContain('"coordinatorName":"Nova"');
    await owner.waitForFinish(firstId);
    await send(firstId, "Keep the poster in its original aspect ratio");
    await owner.waitForFinish(firstId);
    await server.daemon.agentManager.appendTimelineItem(firstId, {
      type: "compaction",
      status: "completed",
      trigger: "manual",
    });
    await send(firstId, "What remains?");
    expect(prompts.at(-1)).toContain('"reason":"compaction"');
    expect(prompts.at(-1)).toContain("Keep the poster in its original aspect ratio");
    await owner.waitForFinish(firstId);
    const source = (await owner.fetchAgent(firstId))?.agent;
    if (!source) throw new Error("Missing coordinator");
    const switched = await owner.ensureDefaultAssistant({
      newSession: true,
      provider: "claude",
      handoff: {
        sourceAgentId: firstId,
        sourceUpdatedAt: source.updatedAt,
        text: "Continue the personal conversation.",
      },
    });
    if (!switched.agent) throw new Error(switched.error ?? "Missing successor");
    await send(switched.agent.id, "Continue using my style");
    expect(prompts.at(-1)).toContain('"coordinatorName":"Nova"');
    expect(prompts.at(-1)).toContain(note);
    const claude = await owner.ensureDefaultAssistant({
      newSession: true,
      provider: "claude",
    });
    if (!claude.agent) throw new Error(claude.error ?? "No Claude Lead");
    await send(claude.agent.id, "How should I format the summary?");
    expect(prompts.at(-1)).not.toContain(note);
    await owner.waitForFinish(claude.agent.id);
    await expect(
      uncredentialed.manageOwnerMemory({ kind: "read" }, claude.agent.id),
    ).rejects.toThrow();
    const scoped = await owner.manageOwnerMemory(
      { kind: "save", key: "style", text: "only in this conversation", revision: 0 },
      claude.agent.id,
    );
    expect(scoped.context?.scope).toBe("conversation");
    const search = { query: "style", page: 0, automatic: false };
    await expect(
      owner.manageOwnerMemory({ kind: "read", search }, claude.agent.id),
    ).rejects.toThrow();
    await expect(
      uncredentialed.manageOwnerMemory({ kind: "read", search }, switched.agent.id),
    ).rejects.toThrow();
    const network = await owner.manageOwnerMemory({ kind: "read", search }, switched.agent.id);
    expect(network.context).toMatchObject({ canSearchLeads: true });
    expect(network.linked).toMatchObject({
      hits: [{ key: "style", text: "only in this conversation" }],
    });
    expect(network.entries).toHaveLength(1);
    const remote = await owner.manageOwnerMemory({ kind: "read", localOnly: true, search });
    expect(remote.linked).toMatchObject({
      hits: expect.arrayContaining([
        expect.objectContaining({ text: note }),
        expect.objectContaining({ text: "only in this conversation" }),
      ]),
    });
    await expect(
      owner.manageOwnerMemory({ kind: "read", localOnly: true, search }, claude.agent.id),
    ).rejects.toThrow();
    await owner.waitForFinish(switched.agent.id);
    await send(switched.agent.id, "Recall style");
    expect(prompts.at(-1)).toContain("only in this conversation");
    expect(prompts.at(-1)).toContain('"references"');
    await owner.waitForFinish(switched.agent.id);
    await send(switched.agent.id, "오케이");
    expect(prompts.at(-1)).not.toContain("only in this conversation");
    await owner.waitForFinish(switched.agent.id);
    expect((await owner.manageOwnerMemory({ kind: "read" }, firstId)).entries[0]?.text).toBe(note);
    await send(claude.agent.id, "Continue this conversation");
    expect(prompts.at(-1)).toContain("only in this conversation");
    expect(prompts.at(-1)).not.toContain("Nova");
    const projectDir = join(server.paseoHome, "fixture-project");
    await mkdir(projectDir, { recursive: true });
    const project = await owner.createAgent({
      provider: "codex",
      cwd: projectDir,
      labels: { "paseo.role": "assistant" },
    });
    await send(project.id, "Give an update from this project");
    expect(prompts.at(-1)).not.toContain(note);
    await uncredentialed.sendAgentMessage(claude.agent.id, "Guest prompt", {
      messageId: randomUUID(),
    });
    expect(prompts.at(-1)).not.toContain(note);
    await expect(
      owner.manageOwnerMemory({ kind: "remove", key: "style", revision: 0 }),
    ).rejects.toThrow(/changed/i);
    const removed = await owner.manageOwnerMemory({
      kind: "remove",
      key: "style",
      revision: active.revision,
    });
    expect(removed.entries).toEqual([]);
    const room = claude.agent.id;
    const loadRoom = () => owner.manageOwnerMemory({ kind: "read" }, room);
    await owner.waitForFinish(room);
    await send(room, "나는 React 웹 개발자야");
    await owner.waitForFinish(room);
    await expect.poll(async () => (await loadRoom()).context?.pending, { timeout: 5000 }).toBe(1);
    await send(room, "저는 React 웹 개발자입니다");
    await owner.waitForFinish(room);
    await expect
      .poll(async () => (await loadRoom()).entries.map((entry) => entry.key), { timeout: 5000 })
      .toContain("Occupation");
    expect((await owner.manageOwnerMemory({ kind: "read" })).entries).toEqual([]);
    await send(room, "내가 무슨 일을 하지?");
    expect(prompts.at(-1)).toContain("React 웹 개발자");
    await owner.waitForFinish(room);

    expect((await owner.manageOwnerMemory({ kind: "read" }, claude.agent.id)).context?.scope).toBe(
      "conversation",
    );
    const scan = () => owner.manageOwnerMemory({ kind: "read", reviewHistory: true }, room);
    const reviewed = await scan();
    expect(reviewed.context?.review?.examined).toBeGreaterThanOrEqual(2);
    expect(reviewed.context?.review?.candidates.some((x) => x.key === "Occupation")).toBe(false);
    expect((await loadRoom()).revision).toBe(reviewed.revision);
    const paused = await owner.manageOwnerMemory(
      { kind: "toggle", enabled: false, revision: reviewed.revision },
      room,
    );
    expect((await scan()).context?.review).toBeUndefined();
    await owner.manageOwnerMemory(
      { kind: "toggle", enabled: true, revision: paused.revision },
      room,
    );
    expect((await scan()).context?.review?.examined).toBe(0);
    await send(claude.agent.id, "Check the current format");
    expect(prompts.at(-1)).not.toContain(note);
    expect(prompts.at(-1)).toContain("only in this conversation");
    expect(await readFile(join(server.paseoHome, "personal-memory-v1.json"), "utf8")).not.toContain(
      note,
    );
  } finally {
    await uncredentialed.close();
    await owner.close();
    await server.close();
  }
});

test("proactive follow-up comes from a normal owner chat, not an extra agent turn or a guest", async () => {
  let turns = 0;
  const server = await createTestPaseoDaemon({
    agentClients: createTestAgentClients({
      onStartTurn: () => {
        turns++;
      },
    }),
  });
  const address = `127.0.0.1:${server.port}`;
  const owner = new DaemonClient({
    url: `ws://127.0.0.1:${server.port}/ws`,
    clientId: randomUUID(),
    reconnect: { enabled: false },
    socketPath: server.ownerEndpoint,
  });
  const guest = createHostClient(address, {
    clientId: randomUUID(),
    reconnect: { enabled: false },
  });
  try {
    await owner.connect();
    await guest.connect();
    const initial = await owner.manageOwnerMemory({ kind: "proactive-read" });
    expect(initial).toMatchObject({
      entries: [],
      proactive: { enabled: false, revision: 0, current: null },
    });
    await expect(guest.manageOwnerMemory({ kind: "proactive-read" })).rejects.toThrow(
      /native owner|unavailable/i,
    );
    await owner.manageOwnerMemory({ kind: "proactive-toggle", enabled: true, revision: 0 });
    expect(turns).toBe(0);
    const { agent } = await owner.ensureDefaultAssistant({ newSession: true, provider: "codex" });
    if (!agent) throw Error("Could not create test Lead");
    const id = randomUUID();
    await owner.sendAgentMessage(agent.id, "지원사업 신청 내일까지 해야 해", { messageId: id });
    await expect
      .poll(
        async () => (await owner.manageOwnerMemory({ kind: "proactive-read" })).proactive?.current,
        { timeout: 5000 },
      )
      .toMatchObject({
        reason: "deadline",
        title: "지원사업 신청 내일까지 해야 해",
        source: { kind: "conversation", agentId: agent.id, messageId: id },
      });
    expect(turns).toBe(1);
    const status = (await owner.manageOwnerMemory({ kind: "proactive-read" })).proactive!;
    await expect(
      guest.manageOwnerMemory({
        kind: "proactive-dismiss",
        id: status.current!.id,
        revision: status.revision,
      }),
    ).rejects.toThrow(/native owner|unavailable/i);
    await owner.sendAgentMessage(agent.id, "지원사업 신청 완료했어", { messageId: randomUUID() });
    await expect
      .poll(
        async () => (await owner.manageOwnerMemory({ kind: "proactive-read" })).proactive?.current,
        { timeout: 5000 },
      )
      .toBeNull();
    expect(turns).toBe(2);
  } finally {
    await guest.close();
    await owner.close();
    await server.close();
  }
}, 60_000);

test("coordinator preferences accumulate before compaction and ignore failed compactions", async () => {
  let turns = 0;
  const server = await createTestPaseoDaemon({
    agentClients: createTestAgentClients({
      onStartTurn: () => {
        turns++;
      },
    }),
  });
  const address = `127.0.0.1:${server.port}`;
  const owner = new DaemonClient({
    url: `ws://127.0.0.1:${server.port}/ws`,
    clientId: randomUUID(),
    reconnect: { enabled: false },
    socketPath: server.ownerEndpoint,
  });
  const guest = createHostClient(address, {
    clientId: randomUUID(),
    reconnect: { enabled: false },
  });
  const finishCompaction = (agentId: string, status: "loading" | "completed" = "completed") =>
    server.daemon.agentManager.appendTimelineItem(agentId, {
      type: "compaction",
      status,
      trigger: "manual",
    });
  const evidenceCount = async () => {
    const raw = await readFile(
      join(server.paseoHome, "personal-memory-candidates-v1.json"),
      "utf8",
    ).catch(() => "");
    return raw ? (JSON.parse(raw).evidence.length as number) : 0;
  };
  try {
    await owner.connect();
    await guest.connect();
    const first = await owner.ensureDefaultAssistant({ newSession: true, provider: "codex" });
    const second = await owner.ensureDefaultAssistant({ newSession: true, provider: "claude" });
    if (!first.agent || !second.agent) throw Error("Could not create test Leads");
    const a = first.agent.id;
    const b = second.agent.id;
    for (const agentId of [a, b])
      await owner.updateAgent(agentId, { labels: { "neko.coordinator": "true" } });
    const id = randomUUID();
    await owner.sendAgentMessage(a, "앞으로 답변은 짧게 해줘", { messageId: id });
    await expect.poll(evidenceCount, { timeout: 5000 }).toBe(1);
    await finishCompaction(a);
    expect((await owner.manageOwnerMemory({ kind: "read" })).entries).toEqual([]);
    await guest.sendAgentMessage(b, "By default reply in English.", { messageId: randomUUID() });
    const projectDir = join(server.paseoHome, "fixture-project");
    await mkdir(projectDir, { recursive: true });
    const project = await owner.createAgent({ provider: "codex", cwd: projectDir });
    await owner.sendAgentMessage(project.id, "From now on, use a formal tone.", {
      messageId: randomUUID(),
    });
    const secondId = randomUUID();
    await owner.sendAgentMessage(b, "짧은 답변이 좋아", { messageId: secondId });
    await expect.poll(evidenceCount, { timeout: 5000 }).toBe(0);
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
    expect((await owner.manageOwnerMemory({ kind: "read" }, b)).context?.compactions).toEqual([]);
    await finishCompaction(b);
    await expect
      .poll(
        async () =>
          (await owner.manageOwnerMemory({ kind: "read" }, b)).context?.compactions.length,
        { timeout: 5000 },
      )
      .toBe(1);
    const saved = await readFile(memoryFile, "utf8");
    expect(JSON.parse(saved)).toMatchObject({
      revision: 1,
      entries: [
        {
          key: "Reply length",
          source: { kind: "conversation", agentId: b, messageId: secondId },
        },
      ],
    });
    // Wait for the repeated event to finish its review before checking durable state.
    const review = vi.spyOn(OwnerMemory.prototype, "consolidateCandidates");
    try {
      await finishCompaction(b);
      const index = review.mock.calls.findIndex(
        ([reason, , agentId]) => reason === "compaction" && agentId === b,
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

test("coordinator daily review survives provider handoff and restart without a model turn", async () => {
  const root = await createTempDir("neko-personal-retro-");
  const prompts: string[] = [];
  const workDir = join(root, "work");
  await mkdir(workDir);
  const open = async () => {
    const server = await createTestPaseoDaemon({
      paseoHomeRoot: root,
      workDir,
      cleanup: false,
      agentClients: createTestAgentClients({
        onStartTurn: (prompt) => {
          prompts.push(String(prompt));
        },
      }),
    });
    const owner = new DaemonClient({
      url: `ws://127.0.0.1:${server.port}/ws`,
      clientId: randomUUID(),
      reconnect: { enabled: false },
      socketPath: server.ownerEndpoint,
    });
    return { server, owner };
  };
  let current: Awaited<ReturnType<typeof open>> | undefined;
  const close = async () => {
    await current?.owner.close();
    await current?.server.close();
    current = undefined;
  };
  try {
    current = await open();
    const { owner } = current;
    await owner.connect();
    const first = (await owner.ensureDefaultAssistant({ newSession: true, provider: "codex" }))
      .agent!;
    await owner.updateAgent(first.id, { name: "Nova", labels: { "neko.coordinator": "true" } });
    await owner.sendAgentMessage(first.id, "앞으로 답변은 짧게 해줘", { messageId: randomUUID() });
    await owner.waitForFinish(first.id);
    const source = (await owner.fetchAgent(first.id))!.agent!;
    const moved = await owner.ensureDefaultAssistant({
      newSession: true,
      provider: "claude",
      handoff: { sourceAgentId: first.id, sourceUpdatedAt: source.updatedAt, text: "Continue" },
    });
    const id = moved.agent!.id;
    await owner.sendAgentMessage(id, "짧은 답변이 좋아", { messageId: randomUUID() });
    await owner.waitForFinish(id);
    await expect
      .poll(async () => (await owner.manageOwnerMemory({ kind: "read" })).entries.length, {
        timeout: 5000,
      })
      .toBe(1);
    await close();
    const before = prompts.length;
    current = await open();
    const restored = current.owner;
    await restored.connect();
    const memory = () => restored.manageOwnerMemory({ kind: "read" });
    await expect.poll(async () => (await memory()).entries.length, { timeout: 5000 }).toBe(1);
    const [note] = (await memory()).entries;
    expect(note).toMatchObject({ key: "Reply length", source: { agentId: id } });
    expect(prompts).toHaveLength(before);
    await restored.sendAgentMessage(id, "다음 일 알려줘", { messageId: randomUUID() });
    await restored.waitForFinish(id);
    expect(prompts.at(-1)).toContain('"coordinatorName":"Nova"');
    expect(prompts.at(-1)).toContain(note!.text);
  } finally {
    await close();
    await removeTempDir(root);
  }
}, 60_000);

test(
  "an active lead can submit only grounded synthesis once, without an extra scheduled model turn",
  { timeout: 30000 },
  async () => {
    const prompts: string[] = [];
    let release!: () => void;
    const hold = new Promise<void>((resolve) => {
      release = resolve;
    });
    const host = await createTestPaseoDaemon({
      agentClients: createTestAgentClients({
        onStartTurn: (prompt) => {
          prompts.push(String(prompt));
        },
        beforeTurnComplete: async () => {
          if (prompts.length === 3) await hold;
        },
      }),
    });
    const address = "127.0.0.1:" + host.port;
    const owner = new DaemonClient({
      url: "ws://" + address + "/ws",
      clientId: randomUUID(),
      socketPath: host.ownerEndpoint,
    });
    const mcpClients: Client[] = [];
    const openMcp = async (id: string) => {
      const client = new Client({ name: "local-files-fixture", version: "1" });
      mcpClients.push(client);
      // Use the test daemon's current per-agent token registry. Production
      // issues this token only while preparing the interactive agent runtime.
      const manager = host.daemon.agentManager;
      const testTokens = Reflect.get(manager, "mcpTokenRegistry") as {
        issue(id: string): string;
      };
      const sign = (agentId: string) =>
        manager.getAgentMcpToken(agentId) ?? testTokens.issue(agentId);
      await client.connect(
        new StreamableHTTPClientTransport(new URL(`http://${address}/_internal/mcp/agents`), {
          requestInit: { headers: { Authorization: "Bearer " + sign(id) } },
        }),
      );
      return client;
    };

    try {
      await owner.connect();
      const { agent } = await owner.ensureDefaultAssistant({ newSession: true, provider: "codex" });
      if (!agent) throw Error("missing lead");
      const client = await openMcp(agent.id);
      const send = (text: string) =>
        owner.sendAgentMessage(agent.id, text, { messageId: randomUUID() });
      for (const line of [
        "영상 편집 검수는 원본 해상도를 유지해서 진행해",
        "영상 편집 검수는 자막 시간도 같이 확인해",
      ]) {
        await send(line);
        await owner.waitForFinish(agent.id);
      }
      await send("다음 자료도 같이 보자");
      await expect.poll(() => prompts.length, { timeout: 5000 }).toBe(3);
      const block = JSON.parse(prompts[2].split("\n")[1]);
      expect(block.synthesis.evidence).toHaveLength(2);
      const submit = () =>
        client.callTool({
          name: "consolidate_own_memory",
          arguments: {
            ticket: block.synthesis.ticket,
            action: "create",
            key: "영상 검수",
            sources: [0, 1],
            observation: "영상 편집 검수는 원본 해상도를 유지하고 자막 시간도 확인한다.",
          },
        });
      const result = await submit();
      expect(result.isError, JSON.stringify(result)).not.toBe(true);
      expect(result.structuredContent).toMatchObject({ saved: true });
      const duplicate = await submit();
      expect(duplicate.isError).not.toBe(true);
      expect(duplicate.structuredContent).toMatchObject({ saved: false, retry: false });
      release();
      await owner.waitForFinish(agent.id);
      expect((await owner.manageOwnerMemory({ kind: "read" }, agent.id)).entries[0]?.key).toBe(
        "영상 검수",
      );
      expect(prompts).toHaveLength(3);
    } finally {
      release();
      await Promise.allSettled(mcpClients.map((client) => client.close()));
      await owner.close();
      await host.close();
    }
  },
);

test(
  "ordinary owner messages recall an earlier decision without a memory command or agent tool",
  { timeout: 30000 },
  async () => {
    const prompts: string[] = [];
    const host = await createTestPaseoDaemon({
      agentClients: createTestAgentClients({
        onStartTurn: (prompt) => {
          prompts.push(String(prompt));
        },
      }),
    });
    const owner = new DaemonClient({
      url: "ws://127.0.0.1:" + host.port + "/ws",
      clientId: randomUUID(),
      socketPath: host.ownerEndpoint,
    });
    try {
      await owner.connect();
      const { agent } = await owner.ensureDefaultAssistant({ newSession: true, provider: "codex" });
      if (!agent) throw Error("missing lead");
      await owner.updateAgent(agent.id, { name: "Nova", labels: { "neko.coordinator": "true" } });
      const send = async (text: string) => {
        await owner.sendAgentMessage(agent.id, text, { messageId: randomUUID() });
        await owner.waitForFinish(agent.id);
      };
      const decision = "렌더 해상도 때문에 자막 위치는 아래로 옮기기로 결정했어";
      await send(decision);
      await expect
        .poll(
          async () =>
            (await owner.manageOwnerMemory({ kind: "read" }, agent.id)).context?.recovery
              ?.experiences,
          { timeout: 5000 },
        )
        .toBe(1);
      await send("렌더 해상도 관련해서 전에 뭘 결정했지?");
      expect(prompts[1]).toContain(decision);
      await send("점심에는 뭘 먹을까?");
      expect(prompts[2]).not.toContain(decision);
      expect(prompts).toHaveLength(3);
      expect((await owner.manageOwnerMemory({ kind: "read" }, agent.id)).entries).toEqual([]);
    } finally {
      await owner.close();
      await host.close();
    }
  },
);
