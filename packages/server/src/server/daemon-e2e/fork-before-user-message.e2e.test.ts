import { readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { expect, test, vi } from "vitest";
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

test("an explicit owner replacement archives only after a new conversation accepts its first prompt", async () => {
  const host = await createTestPaseoDaemon({
    agentClients: { codex: createTestAgentClient("codex") },
  });
  const address = `ws://127.0.0.1:${host.port}/ws`;
  const { DaemonClient } = await import("../test-utils/daemon-client.js");
  const client = new DaemonClient({
    url: address,
    localCredential: async () =>
      (await readFile(join(host.paseoHome, "local-credential"), "utf8")).trim(),
  });
  try {
    await client.connect();
    const workspace = (
      await client.createWorkspace({ source: { kind: "directory", path: host.workDir } })
    ).workspace!;
    const source = await client.createAgent({
      provider: "codex",
      cwd: host.workDir,
      workspaceId: workspace.id,
    });
    const file = join(host.workDir, "source-fixture.txt");
    await writeFile(file, "preserve");
    await client.sendMessage(source.id, "ORIGINAL QUESTION");
    await client.waitForFinish(source.id, 12000);
    const history = await client.fetchAgentTimeline(source.id, { direction: "tail", limit: 0 });
    const original = history.entries.find(({ item }) => item.type === "user_message")!;
    if (original.item.type !== "user_message") throw Error("Expected original prompt");
    const boundary = {
      boundaryMode: "before_user_message" as const,
      boundaryMessageId: original.item.clientMessageId ?? original.item.messageId!,
      boundaryCursor: { epoch: history.epoch, seq: original.seqEnd },
    };
    const ordinary = await client.buildAgentForkContext(source.id, boundary);
    expect(ordinary.replacementReceipt).toBeUndefined();

    const draft = await client.buildAgentForkContext(source.id, {
      ...boundary,
      replaceOriginal: true,
    });
    expect(draft.replacementReceipt).toBeTruthy();
    expect((await client.fetchAgent(source.id))?.agent.archivedAt).toBeNull();
    const archive = vi.spyOn(host.daemon.agentManager, "archiveReplacedConversation");
    const replacement = await client.createAgent({
      provider: "codex",
      cwd: host.workDir,
      workspaceId: workspace.id,
      initialPrompt: "EDITED QUESTION",
      conversationReplacementReceipt: draft.replacementReceipt,
      ...(draft.attachment ? { attachments: [draft.attachment] } : {}),
    });
    expect(replacement.id).not.toBe(source.id);
    expect(archive).toHaveBeenCalledOnce();
    await expect(archive.mock.results[0]?.value).resolves.toHaveProperty("archivedAt");
    expect((await client.fetchAgent(source.id))?.agent.archivedAt).toBeTruthy();
    expect((await client.fetchAgent(replacement.id))?.agent.archivedAt).toBeNull();
    expect(await readFile(file, "utf8")).toBe("preserve");
  } finally {
    await client.close();
    await host.close();
  }
});

test.each([false, true])(
  "plain reroll archives only a completed successor (failure=%s)",
  async (fail) => {
    let rerollStarted!: () => void;
    let resume!: () => void;
    const started = new Promise<void>((resolve) => {
      rerollStarted = resolve;
    });
    const wait = new Promise<void>((resolve) => {
      resume = resolve;
    });
    let count = 0;
    const host = await createTestPaseoDaemon({
      agentClients: {
        codex: createTestAgentClient("codex", {
          beforeTurnComplete: async () => {
            if (++count !== 2) return;
            rerollStarted();
            await wait;
            if (fail) return false;
          },
        }),
      },
    });
    const { DaemonClient } = await import("../test-utils/daemon-client.js");
    const client = new DaemonClient({
      url: `ws://127.0.0.1:${host.port}/ws`,
      localCredential: async () =>
        (await readFile(join(host.paseoHome, "local-credential"), "utf8")).trim(),
    });
    try {
      await client.connect();
      const workspace = (
        await client.createWorkspace({ source: { kind: "directory", path: host.workDir } })
      ).workspace!;
      const source = await client.createAgent({
        provider: "codex",
        cwd: host.workDir,
        workspaceId: workspace.id,
      });
      const prompt = "Give a one sentence summary.";
      await client.sendMessage(source.id, prompt, {
        messageId: "604f8142-655a-43fd-aef0-fe46bffd22f5",
      });
      await client.waitForFinish(source.id, 12000);
      const timeline = await client.fetchAgentTimeline(source.id, { direction: "tail", limit: 0 });
      const original = timeline.entries.find(({ item }) => item.type === "user_message")!;
      if (original.item.type !== "user_message") throw Error("Expected original prompt");
      expect(original.item.confirmedPlainUserText).toBe(true);
      const draft = await client.buildAgentForkContext(source.id, {
        boundaryMode: "before_user_message",
        boundaryMessageId: original.item.clientMessageId ?? original.item.messageId!,
        boundaryCursor: { epoch: timeline.epoch, seq: original.seqEnd },
        replaceOriginal: "after_reply",
      });
      expect(draft.replacementReceipt).toBeTruthy();
      const successor = client.createAgent({
        provider: "codex",
        cwd: host.workDir,
        workspaceId: workspace.id,
        initialPrompt: prompt,
        conversationReplacementReceipt: draft.replacementReceipt,
        clientMessageId: "e1efda2d-c50e-4d07-935c-e3f52a1b41c8",
        ...(draft.attachment ? { attachments: [draft.attachment] } : {}),
      });
      void successor.catch(() => undefined);
      await started;
      expect((await client.fetchAgent(source.id))?.agent.archivedAt).toBeNull();
      resume();
      expect((await successor).id).not.toBe(source.id);
      const archived = (await client.fetchAgent(source.id))?.agent.archivedAt;
      if (fail) expect(archived).toBeNull();
      else expect(archived).toBeTruthy();
    } finally {
      resume();
      await client.close();
      await host.close();
    }
  },
  35_000,
);
