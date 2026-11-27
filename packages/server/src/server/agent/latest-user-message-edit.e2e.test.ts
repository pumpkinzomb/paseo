import pino from "pino";
import { expect, test, vi } from "vitest";
import { readLocalCredential } from "../local-credential.js";
import { DaemonClient } from "../test-utils/daemon-client.js";
import { createTestPaseoDaemon } from "../test-utils/paseo-daemon.js";
import { createTestAgentClients } from "../test-utils/fake-agent-client.js";
import { CodexAppServerAgentSession } from "./providers/codex-app-server-agent.js";
import { createFakeCodexAppServer } from "./providers/codex/test-utils/fake-app-server.js";

test("same-tab edit rejects older prompts, forks only the latest accepted one, and sends nothing", async () => {
  const fake = createFakeCodexAppServer({
    initialize: () => ({ userAgent: "paseo/0.167.0 (macOS) (paseo; 0)" }),
    "thread/read": (params) => ({
      thread: {
        id: (params as { threadId: string }).threadId,
        historyMode: "legacy",
        turns: [],
      },
    }),
  });
  const logger = pino({ level: "silent" });
  const fixture = createTestAgentClients().codex;
  const daemon = await createTestPaseoDaemon({
    agentClients: {
      codex: {
        provider: "codex",
        isAvailable: async () => true,
        capabilities: fixture.capabilities,
        createSession: async (config) =>
          new CodexAppServerAgentSession(config, null, logger, async () => fake.child),
        resumeSession: fixture.resumeSession.bind(fixture),
        fetchCatalog: fixture.fetchCatalog.bind(fixture),
      },
    },
    logger,
  });
  const client = new DaemonClient({
    url: `ws://127.0.0.1:${daemon.port}/ws`,
    appVersion: "0.1.70",
  });
  try {
    await client.connect();
    const agent = await client.createAgent({
      provider: "codex",
      cwd: daemon.paseoHome,
      model: "gpt-5.4",
    });
    expect(agent.capabilities.supportsEditLatestUserMessage).toBe(true);
    for (const [index, label] of ["first", "second"].entries()) {
      const sending = client.sendAgentMessage(agent.id, `Prompt ${label}`, {
        messageId: `client-${label}`,
      });
      await expect
        .poll(() => fake.requests().filter(({ method }) => method === "turn/start").length)
        .toBe(index + 1);
      fake.startsTurn({ threadId: "thread-1", turnId: `turn-${label}` });
      await sending;
      fake.child.stdout.write(
        `${JSON.stringify({
          method: "item/started",
          params: {
            threadId: "thread-1",
            turnId: `turn-${label}`,
            item: {
              type: "userMessage",
              id: `native-${label}`,
              clientId: `client-${label}`,
              content: [{ type: "text", text: `Prompt ${label}` }],
            },
          },
        })}\n`,
      );
      fake.completeTurn();
      await expect.poll(() => daemon.daemon.agentManager.hasInFlightRun(agent.id)).toBe(false);
    }
    await expect(
      client.rewindAgent(agent.id, "client-first", "conversation", true),
    ).rejects.toThrow(/latest/);
    expect(fake.requests().filter(({ method }) => method === "thread/fork")).toHaveLength(0);
    await client.rewindAgent(agent.id, "client-second", "conversation", true);
    const requests = fake.requests();
    const forks = requests.filter(({ method }) => method === "thread/fork");
    expect(forks).toHaveLength(1);
    expect(forks[0]?.params).toMatchObject({
      threadId: "thread-1",
      beforeTurnId: "turn-second",
    });
    expect(requests.filter(({ method }) => method === "turn/start")).toHaveLength(2);
    expect(fake.recordedRollbacks).toHaveLength(0);
    expect(daemon.daemon.agentManager.getAgent(agent.id)?.id).toBe(agent.id);
    fake.assertNoErrors();
  } finally {
    await client.close();
    await daemon.close();
  }
});

test.each(["omission", "reroll", "adopt", "manual"] as const)(
  "same-tab answer %s preserves provider context across a client reconnect",
  async (action) => {
    const prompt = "Keep the exact prompt";
    const answer = "Remove only this answer";
    const replacement = "Selected alternate answer";
    const model = "gpt-5.4";
    const adopted = vi.fn();
    const discarded = vi.fn(async () => {});
    const sample = vi.fn();
    class FixtureCodexSession extends CodexAppServerAgentSession {
      override get capabilities() {
        return {
          ...super.capabilities,
          supportsOmitLatestAssistantResponse:
            action !== "adopt" && super.capabilities.supportsOmitLatestAssistantResponse,
          supportsSampleLatestAssistantAlternative: action !== "manual",
          supportsAdoptNativeAssistantAlternative: action === "adopt",
        };
      }
      override async sampleLatestAssistantAlternative(
        input: Parameters<CodexAppServerAgentSession["sampleLatestAssistantAlternative"]>[0],
      ) {
        sample(input);
        return {
          text: replacement,
          model,
          ...(action === "adopt"
            ? {
                nativeCandidate: {
                  adopt: async () => {
                    adopted();
                    await super.omitLatestAssistantResponse({ ...input, replacement });
                  },
                  discard: discarded,
                },
              }
            : {}),
        };
      }
    }
    const userItem = {
      type: "userMessage",
      id: "native-user",
      clientId: "client-user",
      content: [{ type: "text", text: prompt }],
    };
    const answerItem = { type: "agentMessage", id: "native-answer", text: answer };
    const fake = createFakeCodexAppServer({
      initialize: () => ({ userAgent: "paseo/0.167.0 (macOS) (paseo; 0)" }),
      "thread/read": (params) => {
        const { threadId } = params as { threadId: string };
        return {
          thread: {
            id: threadId,
            historyMode: "legacy",
            turns:
              threadId === "thread-1" ? [{ id: "native-turn", items: [userItem, answerItem] }] : [],
          },
        };
      },
      "thread/inject_items": () => ({}),
    });
    const logger = pino({ level: "silent" });
    const fixture = createTestAgentClients().codex;
    const daemon = await createTestPaseoDaemon({
      agentClients: {
        codex: {
          provider: "codex",
          isAvailable: async () => true,
          capabilities: fixture.capabilities,
          createSession: async (config) =>
            new FixtureCodexSession(config, null, logger, async () => fake.child),
          resumeSession: fixture.resumeSession.bind(fixture),
          fetchCatalog: fixture.fetchCatalog.bind(fixture),
        },
      },
      logger,
    });
    const connect = (trusted = true) =>
      new DaemonClient({
        url: `ws://127.0.0.1:${daemon.port}/ws`,
        appVersion: "0.1.70",
        ...(trusted
          ? {
              localCredential: () => readLocalCredential(daemon.paseoHome) ?? undefined,
            }
          : {}),
      });
    const client = connect();
    let reopened: DaemonClient | undefined;
    try {
      await client.connect();
      const agent = await client.createAgent({
        provider: "codex",
        cwd: daemon.paseoHome,
        model: "gpt-5.4",
      });
      const sending = client.sendAgentMessage(agent.id, prompt, { messageId: "client-user" });
      await fake.waitForTurnStart();
      fake.startsTurn({ threadId: "thread-1", turnId: "native-turn" });
      await sending;
      for (const [method, item] of [
        ["item/started", userItem],
        ["item/completed", answerItem],
      ] as const) {
        fake.child.stdout.write(
          `${JSON.stringify({
            method,
            params: { threadId: "thread-1", turnId: "native-turn", item },
          })}\n`,
        );
      }
      fake.completeTurn();
      await expect.poll(() => daemon.daemon.agentManager.hasInFlightRun(agent.id)).toBe(false);
      if (action === "manual") {
        const source = await client.fetchAgentTimeline(agent.id, {
          limit: 0,
          projection: "canonical",
        });
        const target = source.entries.find(({ item }) => item.type === "assistant_message");
        if (!target) throw new Error("Missing native answer from fixture");
        const edit = {
          agentId: agent.id,
          messageId: "native-answer",
          boundary: { epoch: source.epoch, seq: target.seqEnd },
          replacement,
        };
        const outsider = connect(false);
        try {
          await outsider.connect();
          await expect(outsider.editLatestAssistantAnswer(edit)).rejects.toThrow(/active owner/i);
        } finally {
          await outsider.close();
        }
        await expect(
          client.editLatestAssistantAnswer({
            ...edit,
            boundary: { ...edit.boundary, seq: target.seqEnd + 1 },
          }),
        ).rejects.toThrow(/selected message changed/i);
        await expect(
          client.editLatestAssistantAnswer({
            ...edit,
            replacement: "   ",
          }),
        ).rejects.toThrow();
        const preserved = await client.fetchAgentTimeline(agent.id, {
          limit: 0,
          projection: "canonical",
        });
        expect(preserved.entries).toEqual(source.entries);
        expect(
          fake
            .requests()
            .some(({ method }) => method === "thread/fork" || method === "thread/inject_items"),
        ).toBe(false);
        await client.editLatestAssistantAnswer(edit);
        expect(sample).not.toHaveBeenCalled();
      } else if (action !== "omission") {
        const source = await client.fetchAgentTimeline(agent.id, {
          limit: 0,
          projection: "canonical",
        });
        const target = source.entries.find(({ item }) => item.type === "assistant_message");
        if (!target) throw new Error("Missing native answer from fixture");
        const selection = {
          agentId: agent.id,
          messageId: "native-answer",
          boundary: { epoch: source.epoch, seq: target.seqEnd },
        };
        const beforePreview = fake.requests().length;

        await expect(
          client.regenerateAnswer({
            ...selection,
            expectedProvider: "different-provider",
            expectedModel: model,
          }),
        ).rejects.toThrow(/provider or model changed/);
        expect(sample).not.toHaveBeenCalled();
        const draft = await client.regenerateAnswer({
          ...selection,
          expectedProvider: "codex",
          expectedModel: model,
        });
        expect(draft).toMatchObject({ text: replacement, model });
        expect(sample).toHaveBeenCalledExactlyOnceWith({
          assistantMessageId: "native-answer",
          userProviderMessageId: "native-user",
          userMessageId: "client-user",
          userText: prompt,
          signal: expect.any(AbortSignal),
        });
        expect(fake.requests()).toHaveLength(beforePreview);
        const unselected = await client.fetchAgentTimeline(agent.id, {
          limit: 0,
          projection: "canonical",
        });
        expect(unselected.entries).toEqual(source.entries);

        expect(adopted).not.toHaveBeenCalled();
        await client.selectRegeneratedAnswer({ ...selection, token: draft.token });
        expect(sample).toHaveBeenCalledTimes(1);
        expect(adopted).toHaveBeenCalledTimes(action === "adopt" ? 1 : 0);
        expect(discarded).not.toHaveBeenCalled();
      } else {
        await client.rewindAgent(agent.id, "native-answer", "conversation", undefined, true);
      }
      const requests = fake.requests();
      expect(requests.filter(({ method }) => method === "turn/start")).toHaveLength(1);
      expect(requests.find(({ method }) => method === "thread/fork")?.params).toMatchObject({
        threadId: "thread-1",
        beforeTurnId: "native-turn",
      });
      expect(requests.find(({ method }) => method === "thread/inject_items")?.params).toEqual({
        threadId: "forked-thread",
        items: [
          { type: "message", role: "user", content: [{ type: "input_text", text: prompt }] },
          ...(action !== "omission"
            ? [
                {
                  type: "message",
                  role: "assistant",
                  content: [{ type: "output_text", text: replacement }],
                },
              ]
            : []),
        ],
      });
      expect(fake.recordedRollbacks).toEqual([]);
      expect(daemon.daemon.agentManager.getAgent(agent.id)?.id).toBe(agent.id);
      await client.close();
      reopened = connect();
      await reopened.connect();
      const history = await reopened.fetchAgentTimeline(agent.id, {
        limit: 0,
        projection: "canonical",
      });
      expect(history.entries.map(({ item }) => ("text" in item ? item.text : null))).toEqual([
        prompt,
        ...(action !== "omission" ? [replacement] : []),
      ]);
      fake.assertNoErrors();
    } finally {
      await reopened?.close();
      await client.close();
      await daemon.close();
    }
  },
);
