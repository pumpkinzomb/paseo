import { describe, expect, it } from "vitest";
import type { AgentStreamEventPayload } from "@getpaseo/protocol/messages";
import type { ThoughtItem } from "@/types/stream";
import { applyStreamEvent } from "@/types/stream";

const baseTimestamp = new Date(0);

describe("concurrent contextual avatar reply", () => {
  it("updates one stable reaction row without flushing the coding head or its thoughts", () => {
    const coding = applyStreamEvent({
      tail: [],
      head: [],
      event: assistantChunk("Working", "work"),
      timestamp: baseTimestamp,
    });
    const touched = applyStreamEvent({
      ...coding,
      event: {
        type: "timeline",
        provider: "codex",
        item: {
          type: "user_message",
          source: "avatar_gesture",
          messageId: "touch",
          text: "[Avatar touch]",
        },
      },
      timestamp: new Date(1),
    });
    expect(touched.head).toBe(coding.head);
    const reaction = (text: string): AgentStreamEventPayload => ({
      type: "timeline",
      provider: "codex",
      item: {
        type: "assistant_message",
        source: "avatar_reaction",
        messageId: "touch-reply",
        text,
      },
    });
    const first = applyStreamEvent({ ...touched, event: reaction("아"), timestamp: new Date(1) });
    expect(first.head).toBe(coding.head);
    const work = applyStreamEvent({
      ...first,
      event: assistantChunk(" carefully", "work"),
      timestamp: new Date(2),
    });
    const second = applyStreamEvent({
      ...work,
      event: reaction(", 느껴져"),
      timestamp: new Date(3),
    });
    expect(second.head).toBe(work.head);
    expect(second.head.find((row) => row.kind === "assistant_message")?.text).toBe(
      "Working carefully",
    );
    expect(second.tail).toHaveLength(2);
    expect(second.tail[1]).toMatchObject({
      id: first.tail[1].id,
      messageId: "touch-reply",
      source: "avatar_reaction",
      text: "아, 느껴져",
      timestamp: new Date(1),
    });
    const final = applyStreamEvent({
      ...second,
      event: reaction("아, 느껴져."),
      timestamp: new Date(4),
      source: "canonical",
    });
    expect(final.head).toBe(second.head);
    expect(final.tail[1]).toMatchObject({ messageId: "touch-reply", text: "아, 느껴져." });
    const replay = applyStreamEvent({
      ...final,
      event: reaction("아, 느껴져."),
      timestamp: new Date(4),
      source: "canonical",
    });
    expect(replay.tail.find((row) => row.kind === "assistant_message")?.text).toBe("아, 느껴져.");
    const late = applyStreamEvent({
      ...second,
      event: reaction("아"),
      timestamp: new Date(4),
      source: "canonical",
    });
    expect(late.tail).toBe(second.tail);
  });

  it("does not finalize an active coding thought when the independent reply is persisted and replayed", () => {
    const coding = applyStreamEvent({
      tail: [],
      head: [],
      event: reasoningChunk("Comparing labels"),
      timestamp: baseTimestamp,
    });
    const reaction = (text: string): AgentStreamEventPayload => ({
      type: "timeline",
      provider: "codex",
      item: { type: "assistant_message", source: "avatar_reaction", messageId: "reply", text },
    });
    const first = applyStreamEvent({ ...coding, event: reaction("아"), timestamp: new Date(1) });
    const final = applyStreamEvent({
      ...first,
      event: reaction("아, 느껴져."),
      timestamp: new Date(2),
      source: "canonical",
    });
    expect(final.head).toBe(coding.head);
    expect(final.head[0]).toMatchObject({
      kind: "thought",
      text: "Comparing labels",
      status: "loading",
    });
    expect(final.tail).toHaveLength(1);
    expect(final.tail[0]).toMatchObject({
      messageId: "reply",
      source: "avatar_reaction",
      text: "아, 느껴져.",
    });
  });
});

const assistantChunk = (text: string, messageId?: string): AgentStreamEventPayload => ({
  type: "timeline",
  provider: "codex",
  item: {
    type: "assistant_message",
    text,
    ...(messageId ? { messageId } : {}),
  },
});

const toolCallEvent = (): AgentStreamEventPayload => ({
  type: "timeline",
  provider: "codex",
  item: {
    type: "tool_call",
    callId: "head-tail-tool-call",
    name: "run",
    status: "running",
    detail: {
      type: "unknown",
      input: { command: "echo hi" },
      output: null,
    },
    error: null,
  },
});

const completionEvent = (): AgentStreamEventPayload => ({
  type: "turn_completed",
  provider: "codex",
});

const permissionEvent = (): AgentStreamEventPayload => ({
  type: "permission_requested",
  provider: "codex",
  request: {
    id: "perm-1",
    provider: "codex",
    name: "test",
    kind: "tool",
  },
});

const reasoningChunk = (text: string): AgentStreamEventPayload => ({
  type: "timeline",
  provider: "claude",
  item: {
    type: "reasoning",
    text,
  },
});

describe("applyStreamEvent", () => {
  it("buffers reasoning chunks in head", () => {
    const result = applyStreamEvent({
      tail: [],
      head: [],
      event: reasoningChunk("Let me think..."),
      timestamp: baseTimestamp,
    });

    expect(result.tail).toHaveLength(0);
    expect(result.head).toHaveLength(1);
    expect(result.head[0].kind).toBe("thought");
    expect((result.head[0] as ThoughtItem).text).toBe("Let me think...");
    expect((result.head[0] as ThoughtItem).status).toBe("loading");
  });

  it("accumulates reasoning chunks in head", () => {
    let result = applyStreamEvent({
      tail: [],
      head: [],
      event: reasoningChunk("Let me "),
      timestamp: baseTimestamp,
    });
    result = applyStreamEvent({
      tail: result.tail,
      head: result.head,
      event: reasoningChunk("think..."),
      timestamp: baseTimestamp,
    });

    expect(result.tail).toHaveLength(0);
    expect(result.head).toHaveLength(1);
    expect((result.head[0] as ThoughtItem).text).toBe("Let me think...");
  });

  it("flushes reasoning to tail when tool call arrives", () => {
    let result = applyStreamEvent({
      tail: [],
      head: [],
      event: reasoningChunk("Thinking..."),
      timestamp: baseTimestamp,
    });
    result = applyStreamEvent({
      tail: result.tail,
      head: result.head,
      event: toolCallEvent(),
      timestamp: baseTimestamp,
    });

    expect(result.head).toHaveLength(0);
    expect(result.tail).toHaveLength(2);
    expect(result.tail[0].kind).toBe("thought");
    expect((result.tail[0] as ThoughtItem).status).toBe("ready");
    expect(result.tail[1].kind).toBe("tool_call");
  });

  it("flushes head on turn completion", () => {
    let result = applyStreamEvent({
      tail: [],
      head: [],
      event: assistantChunk("Hello"),
      timestamp: baseTimestamp,
    });
    result = applyStreamEvent({
      tail: result.tail,
      head: result.head,
      event: completionEvent(),
      timestamp: baseTimestamp,
    });

    expect(result.head).toHaveLength(0);
    expect(result.tail).toHaveLength(1);
    expect(result.tail[0].kind).toBe("assistant_message");
  });

  it("does not continue a tail assistant message when the incoming message id differs", () => {
    const result = applyStreamEvent({
      tail: [
        {
          kind: "assistant_message",
          id: "msg-first",
          messageId: "msg-first",
          text: "First answer.",
          timestamp: baseTimestamp,
        },
      ],
      head: [],
      event: assistantChunk("Second answer.", "msg-second"),
      timestamp: baseTimestamp,
    });

    expect(result.tail).toHaveLength(1);
    expect(result.head).toHaveLength(1);
    expect(result.tail[0].kind).toBe("assistant_message");
    expect(result.head[0].kind).toBe("assistant_message");
    if (
      result.tail[0].kind === "assistant_message" &&
      result.head[0].kind === "assistant_message"
    ) {
      expect(result.tail[0].text).toBe("First answer.");
      expect(result.head[0].text).toBe("Second answer.");
      expect(result.head[0].messageId).toBe("msg-second");
    }
  });

  it("flushes reasoning when assistant message starts", () => {
    let result = applyStreamEvent({
      tail: [],
      head: [],
      event: reasoningChunk("Thinking..."),
      timestamp: baseTimestamp,
    });
    result = applyStreamEvent({
      tail: result.tail,
      head: result.head,
      event: assistantChunk("Here's my answer"),
      timestamp: baseTimestamp,
    });

    expect(result.tail).toHaveLength(1);
    expect(result.tail[0].kind).toBe("thought");
    expect((result.tail[0] as ThoughtItem).status).toBe("ready");
    expect(result.head).toHaveLength(1);
    expect(result.head[0].kind).toBe("assistant_message");
  });

  it("keeps references stable for no-op events", () => {
    const tail: ReturnType<typeof applyStreamEvent>["tail"] = [];
    const head: ReturnType<typeof applyStreamEvent>["head"] = [];

    const result = applyStreamEvent({
      tail,
      head,
      event: permissionEvent(),
      timestamp: baseTimestamp,
    });

    expect(result.tail).toBe(tail);
    expect(result.head).toBe(head);
    expect(result.changedTail).toBe(false);
    expect(result.changedHead).toBe(false);
  });
});
