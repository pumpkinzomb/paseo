import * as nativeAvatarClassifier from "../agent/native-avatar-classifier.js";
import { randomUUID } from "node:crypto";
import { mkdir, mkdtemp, rm } from "node:fs/promises";
import path from "node:path";
import { expect, test, vi } from "vitest";
import { createDaemonTestContext } from "../test-utils/daemon-test-context.js";
import { createTestAgentClients } from "../test-utils/fake-agent-client.js";
import { DaemonClient } from "../test-utils/daemon-client.js";
import type { AgentSession } from "../agent/agent-sdk-types.js";
import type { NativeVoiceEvent } from "../agent/native-voice.js";
import type { AvatarActionAudit } from "@getpaseo/protocol/avatar-gesture";

test("natural avatar actions dispatch only to the visible socket owner and retain extended typed audit", async () => {
  const onStartTurn = vi.fn();
  const ctx = await createDaemonTestContext({
    agentClients: createTestAgentClients({ onStartTurn }),
  });
  const other = new DaemonClient({ url: `ws://127.0.0.1:${ctx.daemon.port}/ws` });
  try {
    const agent = await ctx.client.createAgent({
      provider: "codex",
      cwd: ctx.daemon.paseoHome,
      modeId: "default",
    });
    if (!agent.workspaceId) throw Error("Workspace missing");
    expect(ctx.client.getLastServerInfoMessage()?.features?.avatarActions).toBe(true);
    const lease = {
      leaseId: randomUUID(),
      sequence: 1,
      active: true,
      interactionOnly: true,
      agentId: agent.id,
      leadAgentId: agent.id,
      workspaceId: agent.workspaceId,
    };
    await ctx.client.updateAvatarPresence(lease);
    await other.connect();
    const actions = [
      { kind: "head_pat", region: "head" },
      { kind: "cheek_stroke", region: "right_cheek" },
      { kind: "shoulder_stroke", region: "left_shoulder" },
      { kind: "shoulder_stroke", region: "right_shoulder" },
    ] as const;
    const makeAction = (index: number) => ({
      leaseId: lease.leaseId,
      sequence: index + 1,
      eventId: randomUUID(),
      gesture: { ...actions[index], count: 1, durationMs: 180 },
    });
    await expect(other.sendAvatarAction(makeAction(0))).rejects.toThrow(/view.*visible/);
    for (let index = 0; index < actions.length; index++)
      await ctx.client.sendAvatarAction(makeAction(index));
    await vi.waitFor(() => expect(onStartTurn).toHaveBeenCalledTimes(4));
    const page = await ctx.client.fetchAgentTimeline(agent.id, {
      direction: "tail",
      limit: 100,
      projection: "canonical",
    });
    const audits = page.entries.flatMap(({ item }) =>
      item.type === "user_message" && item.avatarAction ? [item] : [],
    );
    expect(audits).toHaveLength(4);
    expect(audits.map((item) => item.avatarAction!.gesture)).toEqual(
      actions.map((preset) => ({
        kind: preset.kind,
        region: preset.region,
        count: 1,
        durationMs: 180,
      })),
    );
    expect(audits.every((item) => item.source === "avatar_gesture" && !item.avatarGesture)).toBe(
      true,
    );
    await ctx.client.updateAvatarPresence({ ...lease, sequence: 2, active: false });
    await expect(ctx.client.sendAvatarAction({ ...makeAction(0), sequence: 5 })).rejects.toThrow(
      /visible/,
    );
    expect(onStartTurn).toHaveBeenCalledTimes(4);
  } finally {
    await other.close();
    await ctx.cleanup();
  }
});

test("avatar touch uses real socket leases, aggregates user action and never supplies automatic context", async () => {
  const onStartTurn = vi.fn();
  const ctx = await createDaemonTestContext({
    agentClients: createTestAgentClients({ onStartTurn }),
  });
  const other = new DaemonClient({ url: `ws://127.0.0.1:${ctx.daemon.port}/ws` });
  try {
    const agent = await ctx.client.createAgent({
      provider: "codex",
      cwd: ctx.daemon.paseoHome,
      modeId: "default",
    });
    if (!agent.workspaceId) throw Error("Workspace missing");
    const lease = {
      leaseId: randomUUID(),
      sequence: 1,
      active: true,
      interactionOnly: true,
      nativeExpressions: true,
      agentId: agent.id,
      leadAgentId: agent.id,
      workspaceId: agent.workspaceId,
    };
    const action = (sequence: number) => ({
      leaseId: lease.leaseId,
      sequence,
      eventId: randomUUID(),
      gesture: {
        kind: "cheek_poke" as const,
        region: "left_cheek" as const,
        count: 1,
        durationMs: 80,
      },
    });
    expect(ctx.client.getLastServerInfoMessage()?.features?.avatarGestures).toBe(true);
    await ctx.client.updateAvatarPresence(lease);
    await other.connect();
    await expect(other.sendAvatarGesture(action(1))).rejects.toThrow(/view.*visible/);
    await Promise.all([1, 2, 3].map((sequence) => ctx.client.sendAvatarGesture(action(sequence))));
    await vi.waitFor(() => expect(onStartTurn).toHaveBeenCalledOnce());
    const prompt = String(onStartTurn.mock.calls[0][0]);
    expect(prompt).toContain('"count":3');
    expect(prompt).not.toContain('visible="true"');
    expect(prompt).toContain("not spoken words");
    await vi.waitFor(async () => {
      const timeline = await ctx.client.fetchAgentTimeline(agent.id, {
        direction: "tail",
        limit: 0,
        projection: "canonical",
      });
      expect(timeline.entries.map(({ item }) => item)).toContainEqual(
        expect.objectContaining({
          type: "user_message",
          source: "avatar_gesture",
          avatarGesture: expect.objectContaining({
            gesture: expect.objectContaining({ count: 3, region: "left_cheek" }),
          }),
        }),
      );
    });
    const cancelled = expect(ctx.client.sendAvatarGesture(action(4))).rejects.toThrow(
      /view changed|visible/,
    );
    await ctx.client.updateAvatarPresence({ ...lease, sequence: 2, active: false });
    await cancelled;
    await new Promise((resolve) => setTimeout(resolve, 850));
    expect(onStartTurn).toHaveBeenCalledOnce();
  } finally {
    await other.close();
    await ctx.cleanup();
  }
}, 30000);

test("avatar touch appends promptly to the exact native call without audio cancellation, classifier or ordinary turn", async () => {
  const onStartTurn = vi.fn(),
    clients = createTestAgentClients({ onStartTurn });
  const codex = clients.codex!;
  const appendInteraction = vi.fn(async (_input: AvatarActionAudit, signal: AbortSignal) => {
    expect(signal.aborted).toBe(false);
  });
  const stop = vi.fn(async () => {});
  let emit: (event: NativeVoiceEvent) => void = () => {};
  const create = codex.createSession.bind(codex);
  vi.spyOn(codex, "createSession").mockImplementation(async (...args) =>
    Object.assign(await create(...args), {
      startNativeVoice: async (_offer: string, callback: typeof emit) => {
        emit = callback;
        return { answerSdp: "answer", stop, appendInteraction };
      },
    }),
  );
  const classify = vi.spyOn(nativeAvatarClassifier, "classifyNativeAvatar");
  const ctx = await createDaemonTestContext({ agentClients: clients });
  const other = new DaemonClient({ url: `ws://127.0.0.1:${ctx.daemon.port}/ws` });
  try {
    const agent = await ctx.client.createAgent({
      provider: "codex",
      cwd: ctx.daemon.paseoHome,
      modeId: "default",
    });
    if (!agent.workspaceId) throw Error("Workspace missing");
    const lease = {
      leaseId: randomUUID(),
      sequence: 1,
      active: true,
      interactionOnly: true,
      nativeExpressions: true,
      agentId: agent.id,
      leadAgentId: agent.id,
      workspaceId: agent.workspaceId,
    };
    const action = (leaseId: string, sequence: number) => ({
      leaseId,
      sequence,
      eventId: randomUUID(),
      gesture: {
        kind: "cheek_poke" as const,
        region: "right_cheek" as const,
        count: 1,
        durationMs: 90,
      },
    });
    await ctx.client.updateAvatarPresence(lease);
    await ctx.client.startNativeVoice(agent.id, "offer");
    emit({
      type: "transcript_delta",
      role: "assistant",
      delta: "The assistant is currently speaking.",
    });
    await Promise.all(
      [1, 2].map((sequence) => ctx.client.sendAvatarGesture(action(lease.leaseId, sequence))),
    );
    await vi.waitFor(() => expect(appendInteraction).toHaveBeenCalledOnce());
    expect(appendInteraction.mock.calls[0][0].gesture.count).toBe(2);
    expect(stop).not.toHaveBeenCalled();
    expect(onStartTurn).not.toHaveBeenCalled();
    expect(classify).not.toHaveBeenCalled();
    await ctx.client.sendAvatarAction({
      ...action(lease.leaseId, 3),
      gesture: {
        kind: "shoulder_stroke",
        region: "right_shoulder",
        count: 1,
        durationMs: 180,
      },
    });
    expect(appendInteraction).toHaveBeenCalledTimes(2);
    expect(appendInteraction.mock.calls[1][0].gesture).toMatchObject({
      kind: "shoulder_stroke",
      region: "right_shoulder",
    });
    expect(stop).not.toHaveBeenCalled();
    await other.connect();
    const foreignLease = { ...lease, leaseId: randomUUID() };
    await other.updateAvatarPresence(foreignLease);
    await expect(other.sendAvatarGesture(action(foreignLease.leaseId, 1))).rejects.toThrow(
      /another connection/,
    );
    await vi.waitFor(async () => {
      const timeline = await ctx.client.fetchAgentTimeline(agent.id, {
        direction: "tail",
        limit: 0,
        projection: "canonical",
      });
      expect(
        timeline.entries.some(
          ({ item }) =>
            item.type === "user_message" &&
            item.avatarAction?.gesture.kind === "shoulder_stroke" &&
            !item.avatarGesture,
        ),
      ).toBe(true);
      expect(timeline.entries.map(({ item }) => item)).toContainEqual(
        expect.objectContaining({
          type: "user_message",
          source: "avatar_gesture",
          voiceCallId: expect.any(String),
          avatarGesture: expect.objectContaining({
            gesture: expect.objectContaining({ count: 2 }),
          }),
        }),
      );
    });
    const cancelled = expect(
      ctx.client.sendAvatarGesture(action(lease.leaseId, 4)),
    ).rejects.toThrow(/view changed/);
    await ctx.client.setVoiceMode(false);
    await cancelled;
    await new Promise((resolve) => setTimeout(resolve, 850));
    expect(appendInteraction).toHaveBeenCalledTimes(2);
    expect(onStartTurn).not.toHaveBeenCalled();
  } finally {
    await other.close();
    await ctx.cleanup();
    classify.mockRestore();
  }
}, 30000);

test("native voice negotiates through the real client/daemon and belongs to its source", async () => {
  const root = await mkdtemp(path.resolve("../../.lab/native-voice-contract-"));
  const onStartTurn = vi.fn();
  const clients = createTestAgentClients({ onStartTurn });
  const codex = clients.codex;
  if (!codex) throw new Error("Codex test client missing");
  let emit: (event: NativeVoiceEvent) => void = () => undefined;
  const stop = vi.fn().mockImplementation(async () => {
    emit({ type: "transcript", role: "user", text: "마지막 문장도 보존" });
  });
  const startNativeVoice = vi.fn().mockImplementation(async (_offer, onEvent) => {
    emit = onEvent;
    return { answerSdp: "answer-sdp", stop };
  });
  function withVoice(session: AgentSession): AgentSession {
    return Object.assign(session, { startNativeVoice });
  }
  const create = codex.createSession.bind(codex);
  const resume = codex.resumeSession.bind(codex);
  vi.spyOn(codex, "createSession").mockImplementation(async (...args) =>
    withVoice(await create(...args)),
  );
  vi.spyOn(codex, "resumeSession").mockImplementation(async (...args) =>
    withVoice(await resume(...args)),
  );
  const staticDir = path.join(root, "static");
  await mkdir(staticDir);
  const options = { paseoHomeRoot: root, staticDir, agentClients: clients, cleanup: false };
  let ctx = await createDaemonTestContext(options);
  const other = new DaemonClient({ url: `ws://127.0.0.1:${ctx.daemon.port}/ws` });
  try {
    const agent = await ctx.client.createAgent({
      provider: "codex",
      cwd: root,
      modeId: "always-ask",
    });
    const answer = await ctx.client.startNativeVoice(agent.id, "offer-sdp");
    expect(answer).toBe("answer-sdp");
    expect(startNativeVoice).toHaveBeenCalledWith("offer-sdp", expect.any(Function), undefined);
    emit({ type: "transcript", role: "user", text: "같은 말" });
    emit({ type: "transcript", role: "assistant", text: "음성 응답" });
    emit({ type: "transcript", role: "user", text: "같은 말" });
    await other.connect();
    await other.fetchAgents({ subscribe: {} });
    await other.setVoiceMode(false);
    expect(stop).not.toHaveBeenCalled();
    await ctx.client.setVoiceMode(false);
    expect(stop).toHaveBeenCalledOnce();
    const expected = [
      { type: "notification", text: undefined },
      { type: "user_message", text: "같은 말" },
      { type: "assistant_message", text: "음성 응답" },
      { type: "user_message", text: "같은 말" },
      { type: "user_message", text: "마지막 문장도 보존" },
    ];
    const timeline = await other.fetchAgentTimeline(agent.id, {
      direction: "tail",
      limit: 0,
      projection: "canonical",
    });
    const call = timeline.entries[0]?.item;
    if (!call || call.type !== "notification") throw new Error("Missing native call marker");
    expect(call.level).toBe("info");
    expect(call.message).toBe("Voice call connected");
    expect(call.voiceCallId).toMatch(/\S/);
    expect(
      timeline.entries.map(({ item }) => ({
        type: item.type,
        text: "text" in item ? item.text : undefined,
      })),
    ).toEqual(expected);
    expect(onStartTurn).not.toHaveBeenCalled();
    await other.close();
    await ctx.cleanup();
    ctx = await createDaemonTestContext(options);
    const restored = await ctx.client.fetchAgentTimeline(agent.id, {
      direction: "tail",
      limit: 0,
      projection: "canonical",
    });
    expect(restored.entries[0]?.item).toMatchObject({
      type: "notification",
      level: "info",
      message: "Voice call connected",
      voiceCallId: call.voiceCallId,
    });
    expect(
      restored.entries.map(({ item }) => ({
        type: item.type,
        text: "text" in item ? item.text : undefined,
      })),
    ).toEqual(expected);
    expect(onStartTurn).not.toHaveBeenCalled();
  } finally {
    await other.close();
    await ctx.cleanup();
    await rm(root, { recursive: true, force: true });
  }
}, 30000);

test("native voice refuses unsupported agents through the real client response", async () => {
  const root = await mkdtemp(path.resolve("../../.lab/native-voice-refusal-"));
  const ctx = await createDaemonTestContext({ paseoHomeRoot: root });
  try {
    const agent = await ctx.client.createAgent({
      provider: "claude",
      cwd: root,
      modeId: "default",
    });
    await expect(ctx.client.startNativeVoice(agent.id, "offer-sdp")).rejects.toThrow(
      "does not support native voice",
    );
  } finally {
    await ctx.cleanup();
    await rm(root, { recursive: true, force: true });
  }
}, 30000);

test("avatar presence uses actual socket ownership and visible text/spoken prompt context", async () => {
  const onStartTurn = vi.fn();
  const ctx = await createDaemonTestContext({
    agentClients: createTestAgentClients({ onStartTurn }),
  });
  const other = new DaemonClient({ url: `ws://127.0.0.1:${ctx.daemon.port}/ws` });
  try {
    const a = await ctx.client.createAgent({
      provider: "codex",
      cwd: ctx.daemon.paseoHome,
      modeId: "default",
    });
    const b = await ctx.client.createAgent({
      provider: "codex",
      cwd: ctx.daemon.paseoHome,
      modeId: "default",
    });
    if (!a.workspaceId) throw Error("Workspace missing");
    const lease = {
      leaseId: randomUUID(),
      sequence: 1,
      active: true,
      agentId: a.id,
      leadAgentId: a.id,
      workspaceId: a.workspaceId,
    };
    expect(ctx.client.getLastServerInfoMessage()?.features?.avatarPresence).toBe(true);
    expect(ctx.client.getLastServerInfoMessage()?.features?.nativeAvatarExpressions).toBe(true);
    await expect(ctx.client.updateAvatarPresence({ ...lease, leadAgentId: b.id })).rejects.toThrow(
      /target/,
    );
    const active = { ...lease, leaseId: randomUUID() };
    await ctx.client.updateAvatarPresence(active);
    await ctx.client.sendMessage(a.id, "hello");
    await vi.waitFor(() => expect(onStartTurn).toHaveBeenCalled());
    expect(String(onStartTurn.mock.calls.at(-1)?.[0])).toContain('visible="true"');
    await vi.waitFor(async () =>
      expect((await ctx.client.fetchAgent(a.id))?.agent.status).toBe("idle"),
    );
    await other.connect();
    await other.updateAvatarPresence({ ...active, sequence: 10, active: false });
    await ctx.client.sendMessage(a.id, "still visible");
    await vi.waitFor(() => expect(onStartTurn).toHaveBeenCalledTimes(2));
    expect(String(onStartTurn.mock.calls.at(-1)?.[0])).toContain('visible="true"');
    await vi.waitFor(async () =>
      expect((await ctx.client.fetchAgent(a.id))?.agent.status).toBe("idle"),
    );
    await ctx.client.close();
    await other.fetchAgents({ subscribe: {} });
    await other.sendMessage(a.id, "after disconnect");
    await vi.waitFor(() => expect(onStartTurn).toHaveBeenCalledTimes(3));
    expect(String(onStartTurn.mock.calls.at(-1)?.[0])).toContain('visible="false"');
  } finally {
    await other.close();
    await ctx.cleanup();
  }
}, 30000);

test("native avatar flows from the owned voice callback through real projection transport only while opted in", async () => {
  const onStartTurn = vi.fn();
  const clients = createTestAgentClients({ onStartTurn });
  const codex = clients.codex!;
  let emit: (event: NativeVoiceEvent) => void = () => undefined;
  const create = codex.createSession.bind(codex);
  vi.spyOn(codex, "createSession").mockImplementation(async (...args) =>
    Object.assign(await create(...args), {
      startNativeVoice: async (_offer: string, callback: typeof emit) => {
        emit = callback;
        return { answerSdp: "answer", stop: async () => {} };
      },
    }),
  );
  const classify = vi.spyOn(nativeAvatarClassifier, "classifyNativeAvatar").mockResolvedValue({
    model: "gpt-5.6-luna",
    cue: { expression: "soft-smile", strength: 0.6, duration: 2 },
    usage: { input_tokens: 200, output_tokens: 25 },
  });
  vi.stubEnv("OPENAI_API_KEY", "fake-test-native-avatar-key");
  const ctx = await createDaemonTestContext({ agentClients: clients });
  const updates: import("@getpaseo/protocol/avatar-expression").AvatarExpressionCue[] = [];
  const unsubscribe = ctx.client.on("agent_update", (event) => {
    if (
      event.type === "agent_update" &&
      event.payload.kind === "upsert" &&
      event.payload.agent.avatarExpression
    )
      updates.push(event.payload.agent.avatarExpression);
  });
  try {
    const agent = await ctx.client.createAgent({
      provider: "codex",
      cwd: ctx.daemon.paseoHome,
      modeId: "default",
    });
    if (!agent.workspaceId) throw new Error("Missing workspace");
    const lease = {
      leaseId: randomUUID(),
      sequence: 1,
      active: true,
      agentId: agent.id,
      leadAgentId: agent.id,
      workspaceId: agent.workspaceId,
    };
    await ctx.client.updateAvatarPresence(lease);
    await ctx.client.startNativeVoice(agent.id, "offer");
    emit({
      type: "transcript_delta",
      role: "assistant",
      delta: "아직 유료 분석을 허용하지 않은 상태예요.",
    });
    await new Promise((resolve) => setTimeout(resolve, 550));
    expect(classify).not.toHaveBeenCalled();
    await ctx.client.updateAvatarPresence({ ...lease, sequence: 2, nativeExpressions: true });
    emit({ type: "transcript", role: "assistant", text: "previous output done" });
    emit({
      type: "transcript_delta",
      role: "assistant",
      delta: "오빠, 다시 만나서 정말 반가워요!",
    });
    await vi.waitFor(
      () =>
        expect(updates.some((cue) => cue.expression === "soft-smile" && cue.nativeCallId)).toBe(
          true,
        ),
      { timeout: 5000 },
    );
    expect(classify).toHaveBeenCalledTimes(1);
    expect(onStartTurn).not.toHaveBeenCalled();
    expect((await ctx.client.fetchAgent(agent.id))?.agent.activeTurn).toBeNull();
    await ctx.client.updateAvatarPresence({ ...lease, sequence: 3, active: false });
    emit({
      type: "transcript_delta",
      role: "assistant",
      delta: "숨겨진 화면에서는 추가 비용이 들지 않아요.",
    });
    await new Promise((resolve) => setTimeout(resolve, 550));
    expect(classify).toHaveBeenCalledTimes(1);
    await ctx.client.setVoiceMode(false);
  } finally {
    unsubscribe();
    await ctx.cleanup();
    classify.mockRestore();
    vi.unstubAllEnvs();
  }
}, 30000);

test("native avatar without a direct key keeps voice running and reports unavailable once without a credential prompt", async () => {
  for (const name of ["OPENAI_API_KEY", "OPENAI_STT_API_KEY", "OPENAI_TTS_API_KEY"])
    vi.stubEnv(name, "");
  const classify = vi
    .spyOn(nativeAvatarClassifier, "classifyNativeAvatar")
    .mockRejectedValue(new Error("Unexpected classifier request"));
  const clients = createTestAgentClients();
  const codex = clients.codex!;
  const create = codex.createSession.bind(codex);
  let emit: (event: NativeVoiceEvent) => void = () => undefined;
  const stop = vi.fn(async () => {});
  vi.spyOn(codex, "createSession").mockImplementation(async (...args) =>
    Object.assign(await create(...args), {
      startNativeVoice: async (_offer: string, callback: typeof emit) => {
        emit = callback;
        return { answerSdp: "answer", stop };
      },
    }),
  );
  const ctx = await createDaemonTestContext({ agentClients: clients });
  const statuses: string[] = [];
  const ended = vi.fn();
  const unsubscribe = ctx.client.on("activity_log", (event) => {
    if (event.payload.content.startsWith("Native avatar expressions"))
      statuses.push(event.payload.content);
  });
  const unsubscribeEnded = ctx.client.on("voice_session_ended", ended);
  try {
    const agent = await ctx.client.createAgent({
      provider: "codex",
      cwd: ctx.daemon.paseoHome,
      modeId: "default",
    });
    if (!agent.workspaceId) throw new Error("Missing workspace");
    await ctx.client.updateAvatarPresence({
      leaseId: randomUUID(),
      sequence: 1,
      active: true,
      nativeExpressions: true,
      agentId: agent.id,
      leadAgentId: agent.id,
      workspaceId: agent.workspaceId,
    });
    expect(await ctx.client.startNativeVoice(agent.id, "offer")).toBe("answer");
    emit({
      type: "transcript_delta",
      role: "assistant",
      delta: "아바타가 보여도 키가 없으면 통화는 계속돼요.",
    });
    await vi.waitFor(
      () =>
        expect(statuses).toEqual([
          "Native avatar expressions are unavailable for this call. Voice continues.",
        ]),
      { timeout: 3000 },
    );
    emit({
      type: "transcript_delta",
      role: "assistant",
      delta: "같은 통화에서 안내나 요청을 반복하지 않아요.",
    });
    await new Promise((resolve) => setTimeout(resolve, 550));
    expect(statuses).toHaveLength(1);
    expect(classify).not.toHaveBeenCalled();
    expect(ended).not.toHaveBeenCalled();
    expect(stop).not.toHaveBeenCalled();
    await ctx.client.setVoiceMode(false);
    expect(stop).toHaveBeenCalledOnce();
  } finally {
    unsubscribe();
    unsubscribeEnded();
    await ctx.cleanup();
    classify.mockRestore();
    vi.unstubAllEnvs();
  }
}, 30000);

test("negotiated native touch uses the exact existing call, aggregates receipts, and cancels the changed view", async () => {
  const onStartTurn = vi.fn();
  const clients = createTestAgentClients({ onStartTurn });
  const provider = clients.codex!;
  const appendInteraction = vi.fn(async () => {});
  const reactToInteraction = vi.fn(async (_audit: AvatarActionAudit, signal: AbortSignal) => {
    expect(signal.aborted).toBe(false);
  });
  const stop = vi.fn(async () => {});
  const startNativeVoice = vi.fn(async () => ({
    answerSdp: "answer",
    stop,
    appendInteraction,
    reactToInteraction,
  }));
  const create = provider.createSession.bind(provider);
  vi.spyOn(provider, "createSession").mockImplementation(async (...args) =>
    Object.assign(await create(...args), { startNativeVoice }),
  );
  const ctx = await createDaemonTestContext({ agentClients: clients });
  try {
    const agent = await ctx.client.createAgent({
      provider: "codex",
      cwd: ctx.daemon.paseoHome,
      modeId: "default",
    });
    if (!agent.workspaceId) throw new Error("Missing workspace");
    const lease = {
      leaseId: randomUUID(),
      sequence: 1,
      active: true,
      interactionOnly: true,
      agentId: agent.id,
      leadAgentId: agent.id,
      workspaceId: agent.workspaceId,
    };
    await ctx.client.updateAvatarPresence(lease);
    const connection = await ctx.client.startNativeVoiceConnection(agent.id, "offer");
    if (!connection.reportActivity) throw new Error("Expected negotiated activity");
    await connection.reportActivity({ known: true, inputActive: true, outputActive: false });
    const action = (sequence: number) => ({
      leaseId: lease.leaseId,
      eventId: randomUUID(),
      sequence,
      gesture: {
        kind: "cheek_stroke" as const,
        region: "left_cheek" as const,
        count: 1,
        durationMs: 250,
      },
    });
    const first = action(1),
      second = action(2);
    const receipts = Promise.all([
      ctx.client.sendAvatarAction(first),
      ctx.client.sendAvatarAction(second),
    ]);
    await connection.reportActivity({ known: true, inputActive: false, outputActive: false });
    await receipts;
    expect(reactToInteraction).toHaveBeenCalledOnce();
    expect(reactToInteraction.mock.calls[0][0].gesture.count).toBe(2);
    await expect(ctx.client.sendAvatarAction(first)).rejects.toThrow(/Stale/);
    await connection.reportActivity({ known: true, inputActive: false, outputActive: true });
    await connection.reportActivity({ known: true, inputActive: true, outputActive: false });
    const pending = expect(ctx.client.sendAvatarAction(action(3))).rejects.toThrow(
      /view changed|cancelled|visible/,
    );
    await ctx.client.updateAvatarPresence({ ...lease, sequence: 2, active: false });
    await pending;
    expect(reactToInteraction).toHaveBeenCalledOnce();
    expect(appendInteraction).not.toHaveBeenCalled();
    expect(onStartTurn).not.toHaveBeenCalled();
    expect(startNativeVoice).toHaveBeenCalledOnce();
    expect(stop).not.toHaveBeenCalled();
    await ctx.client.setVoiceMode(false);
    await expect(
      connection.reportActivity({ known: true, inputActive: false, outputActive: false }),
    ).rejects.toThrow(/owner changed/);
  } finally {
    await ctx.cleanup();
  }
}, 30000);
