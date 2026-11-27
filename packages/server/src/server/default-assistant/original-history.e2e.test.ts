import { createHash } from "node:crypto";
import { mkdir, readFile, realpath, stat, writeFile } from "node:fs/promises";
import path from "node:path";
import { expect, test, vi } from "vitest";
import { DaemonClient } from "../test-utils/index.js";
import { createTestPaseoDaemon } from "../test-utils/paseo-daemon.js";
import { createTestAgentClient } from "../test-utils/fake-agent-client.js";
import type { AgentClient } from "../agent/agent-sdk-types.js";
import { readOriginalCodexHistory } from "../agent/providers/codex/original-thread-history.js";

test("ten ordered pairs stay in one GPT source and can be viewed from its Opus successor without transfer", async () => {
  const nativeId = "01810000-0000-7000-8000-000000000000";
  const pair = Array.from({ length: 10 }, (_, i) => ({
    user: `Room fixture exchange ${i + 1}; respond with exactly: GPT-FIXTURE-${i + 1}`,
    assistant: `GPT-FIXTURE-${i + 1}`,
  }));
  const visible = pair.flatMap((x) => [
    { role: "user" as const, text: x.user, clipped: false },
    { role: "assistant" as const, text: x.assistant, clipped: false },
  ]);
  const read = vi.fn<NonNullable<AgentClient["readOriginalLeadHistory"]>>();
  const codex: AgentClient = createTestAgentClient("codex");
  codex.readOriginalLeadHistory = read;
  const turns: string[] = [];
  const daemon = await createTestPaseoDaemon({
    agentClients: {
      codex,
      claude: createTestAgentClient("claude", {
        onStartTurn: (_prompt, config) => turns.push(config.systemPrompt ?? ""),
      }),
    },
  });
  const client = new DaemonClient({ url: `ws://127.0.0.1:${daemon.port}/ws` });
  try {
    await client.connect();
    const src = (await client.ensureDefaultAssistant()).agent;
    if (!src) throw new Error("Expected GPT fixture Lead");
    expect((await client.readAssistantOriginalHistory(src.id)).history).toBeNull();
    for (const { user } of pair) {
      await client.sendMessage(src.id, user);
      await client.waitForFinish(src.id);
    }
    const oldTimeline = await client.fetchAgentTimeline(src.id, {
      direction: "tail",
      limit: 100,
      projection: "canonical",
    });
    const visibleTimeline = oldTimeline.entries.flatMap(({ item }) =>
      item.type === "user_message"
        ? [{ role: "user", text: item.text, clipped: false }]
        : item.type === "assistant_message"
          ? [{ role: "assistant", text: item.text, clipped: false }]
          : [],
    );
    expect(visibleTimeline).toEqual(visible);
    const fixture = await realpath(daemon.paseoHome);
    const home = path.join(fixture, "fixture-codex");
    const cwd = path.join(fixture, "fixture-isolated-cwd");
    await mkdir(path.join(home, "sessions"), { recursive: true });
    await mkdir(cwd);
    const rollout = path.join(home, "sessions", `rollout-fixture-${nativeId}.jsonl`);
    const rows = [
      { type: "session_meta", payload: { id: nativeId, cwd } },
      ...visibleTimeline.map((message) => ({
        type: "event_msg",
        payload: {
          type: message.role === "user" ? "user_message" : "agent_message",
          message: message.text,
        },
      })),
    ];
    await writeFile(rollout, rows.map((row) => JSON.stringify(row)).join("\n") + "\n");
    const snap = async () => {
      const bytes = await readFile(rollout);
      return {
        bytes: (await stat(rollout)).size,
        lines: bytes.toString().split("\n").filter(Boolean).length,
        sha: createHash("sha256").update(bytes).digest("hex"),
      };
    };
    const beforeFile = await snap();
    expect(beforeFile.lines).toBe(21);
    const old = await daemon.daemon.agentStorage.get(src.id);
    expect(old?.persistence).toBeTruthy();
    const nativeRequests: Array<[string, unknown]> = [];
    read.mockImplementation(async (_handle, options) =>
      readOriginalCodexHistory(
        {
          request: async (method, params) => {
            nativeRequests.push([method, params]);
            return {
              thread: {
                id: nativeId,
                cwd,
                historyMode: "legacy",
                forkedFromId: null,
                path: rollout,
              },
            };
          },
        },
        {
          persistedThreadId: nativeId,
          isolatedCwd: cwd,
          isolatedCodexHome: home,
          allowSourceRoot: options.allowSourceRoot,
        },
      ),
    );
    const latest = await client.ensureDefaultAssistant();
    expect(latest.agent?.id).toBe(src.id);
    const nextResult = await client.ensureDefaultAssistant({
      newSession: true,
      provider: "claude",
      handoff: {
        sourceAgentId: src.id,
        sourceUpdatedAt: latest.agent!.updatedAt,
        text: "reviewed summary only",
      },
    });
    const next = nextResult.agent;
    if (!next) throw new Error(nextResult.error ?? "Expected Opus fixture Lead");
    expect(next.id).not.toBe(src.id);
    expect(next.workspaceId).toBe(src.workspaceId);
    expect(nextResult.conversation?.segments.map((s) => s.agentId)).toEqual([src.id, next.id]);
    expect(turns).toHaveLength(0);
    const newTimeline = await client.fetchAgentTimeline(next.id, { direction: "tail", limit: 100 });
    expect(newTimeline.entries).toHaveLength(0);
    const response = await client.readAssistantOriginalHistory(next.id);
    expect(response.error).toBeNull();
    expect(response.history).toEqual({ state: "ready", messages: visible, hasMore: false });
    expect(read).toHaveBeenCalledExactlyOnceWith(old?.persistence, { allowSourceRoot: true });
    expect(nativeRequests).toEqual([["thread/read", { threadId: nativeId, includeTurns: false }]]);
    expect((await daemon.daemon.agentStorage.get(src.id))?.persistence).toEqual(old?.persistence);
    expect(await snap()).toEqual(beforeFile);
    expect(turns).toHaveLength(0);
    await client.sendMessage(next.id, "Fixture-only next Opus turn");
    await expect.poll(() => turns.length).toBe(1);
    expect(turns[0]).toContain("reviewed summary only");
    for (const { assistant } of pair) expect(turns[0]).not.toContain(assistant);
    expect(await snap()).toEqual(beforeFile);
    process.stdout.write(
      `Synthetic source stable: 10 exchanges, 20 turn messages, ${beforeFile.lines} JSONL lines, ${beforeFile.bytes} bytes, sha256 ${beforeFile.sha}\n`,
    );
  } finally {
    await client.close();
    await daemon.close();
  }
}, 45_000);

test("a non-Codex explicit rewind preserves the exact visible preview for the clock", async () => {
  const claude = createTestAgentClient("claude");
  const create = claude.createSession.bind(claude);
  claude.createSession = async (...args) => {
    const session = await create(...args);
    let rewound = false;
    const history = session.streamHistory?.bind(session);
    session.capabilities.supportsRewindConversation = true;
    session.revertConversation = async ({ messageId }) => {
      expect(messageId).toBe("fixture-native-prior-answer");
      rewound = true;
    };
    const subscribe = session.subscribe?.bind(session);
    if (subscribe) {
      session.subscribe = (callback) =>
        subscribe((event) => {
          if (event.type === "timeline" && event.item.type === "assistant_message") {
            callback({
              ...event,
              item: { ...event.item, messageId: "fixture-native-prior-answer" },
            });
          } else {
            callback(event);
          }
        });
    }
    if (history) {
      session.streamHistory = async function* () {
        if (!rewound) yield* history();
      };
    }
    return session;
  };
  const daemon = await createTestPaseoDaemon({
    agentClients: { claude, codex: createTestAgentClient("codex") },
  });
  const client = new DaemonClient({ url: `ws://127.0.0.1:${daemon.port}/ws` });
  try {
    await client.connect();
    const initialLead = (await client.ensureDefaultAssistant()).agent;
    if (!initialLead) throw new Error("Expected initial fixture Lead");
    const setup = await client.ensureDefaultAssistant({
      newSession: true,
      provider: "claude",
      handoff: {
        sourceAgentId: initialLead.id,
        sourceUpdatedAt: initialLead.updatedAt,
        text: "fixture setup",
      },
    });
    const original = setup.agent;
    if (!original) throw new Error(setup.error ?? "Expected Claude fixture Lead");
    await client.sendMessage(original.id, "Keep the previous draft");
    await client.waitForFinish(original.id);
    const initial = await client.fetchAgentTimeline(original.id, { direction: "tail", limit: 30 });
    const anchor = initial.entries.find(({ item }) => item.type === "assistant_message")?.item;
    if (anchor?.type !== "assistant_message" || !anchor.messageId)
      throw new Error("Missing fixture provider anchor");
    expect(
      (await client.readAssistantOriginalHistory(original.id, { listOnly: true }))
        .availableSourceAgentIds,
    ).not.toContain(original.id);
    expect((await client.rewindAgent(original.id, anchor.messageId, "conversation")).ok).toBe(true);
    const listing = await client.readAssistantOriginalHistory(original.id, { listOnly: true });
    expect(listing).toMatchObject({
      history: null,
      error: null,
      availableSourceAgentIds: expect.arrayContaining([original.id]),
    });
    const preview = await client.readAssistantOriginalHistory(original.id, {
      sourceAgentId: original.id,
    });
    expect(preview.error).toBeNull();
    expect(preview.history).toMatchObject({
      state: "ready",
      messages: expect.arrayContaining([
        { role: "user", text: "Keep the previous draft", clipped: false },
      ]),
    });
    await client.sendMessage(original.id, "New current branch");
    await client.waitForFinish(original.id);
    expect(
      (await client.readAssistantOriginalHistory(original.id, { sourceAgentId: original.id }))
        .history,
    ).toEqual(preview.history);
    expect(
      (
        await client.readAssistantOriginalHistory(original.id, {
          sourceAgentId: "not-in-the-chain",
        })
      ).history,
    ).toBeNull();
    const latest = await client.ensureDefaultAssistant();
    const next = (
      await client.ensureDefaultAssistant({
        newSession: true,
        provider: "codex",
        handoff: {
          sourceAgentId: original.id,
          sourceUpdatedAt: latest.agent!.updatedAt,
          text: "explicit summary only",
        },
      })
    ).agent;
    if (!next) throw new Error("Expected Codex fixture successor");
    expect(
      (await client.readAssistantOriginalHistory(next.id, { listOnly: true }))
        .availableSourceAgentIds,
    ).toEqual([original.id]);
    expect(
      (await client.readAssistantOriginalHistory(next.id, { sourceAgentId: original.id })).history,
    ).toEqual(preview.history);
  } finally {
    await client.close();
    await daemon.close();
  }
});
