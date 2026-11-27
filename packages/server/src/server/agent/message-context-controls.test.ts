import { describe, expect, it } from "vitest";
import { InMemoryAgentTimelineStore } from "./agent-timeline-store.js";
import {
  buildMessageControlForkAttachment,
  planAnswerReroll,
  planContextDeletion,
  planContextEdit,
  planSelectedAnswer,
  planVerifiedAnswerReroll,
  type ContextMessage,
  type ContextSnapshot,
} from "./message-context-controls.js";

const snapshot = (...messages: ContextMessage[]): ContextSnapshot => ({
  version: "epoch:9",
  complete: true,
  idle: true,
  messages,
});
const user: ContextMessage = {
  id: "prompt",
  turnId: "t1",
  role: "user",
  text: "prompt",
  origin: "authored",
};
const answer: ContextMessage = {
  id: "answer",
  turnId: "t1",
  role: "assistant",
  text: "bad answer",
  origin: "authored",
};
const input = (s: ContextSnapshot) => ({
  snapshot: s,
  expectedVersion: "epoch:9",
  messageId: "answer",
});

describe("fresh message controls", () => {
  it("removes the exact message and proven transitive derivatives, preserving independent later text", () => {
    const plan = planContextDeletion(
      input(
        snapshot(
          user,
          answer,
          {
            id: "derived",
            turnId: "t2",
            role: "assistant",
            text: "summary",
            origin: "derived",
            dependencies: ["answer"],
          },
          {
            id: "independent",
            turnId: "t3",
            role: "user",
            text: "user text",
            origin: "authored",
            dependencies: [],
          },
          {
            id: "derived2",
            turnId: "t3",
            role: "assistant",
            text: "derived indirectly",
            origin: "derived",
            dependencies: ["derived"],
          },
        ),
      ),
    );
    expect(plan).toEqual({
      start: "fresh",
      expectedSourceVersion: "epoch:9",
      replay: [
        { role: "user", text: "prompt" },
        { role: "user", text: "user text" },
      ],
      excludedMessageIds: ["answer", "derived", "derived2"],
    });
  });

  it("refuses to guess whether later text is independent", () => {
    expect(() =>
      planContextDeletion(input(snapshot(user, answer, { ...user, id: "unknown", turnId: "t2" }))),
    ).toThrow(expect.objectContaining({ code: "unknown_later_provenance" }));
  });

  it("removes the latest answer when no later provenance is needed", () => {
    expect(planContextDeletion(input(snapshot(user, answer))).replay).toEqual([
      { role: "user", text: "prompt" },
    ]);
  });

  it("carries no derived ancestor/attachment into provider replay", () => {
    for (const impossible of [
      { ...user, hasAttachments: true },
      { ...user, origin: "derived" as const },
      { ...user, origin: "unknown" as const },
    ]) {
      expect(() => planContextDeletion(input(snapshot(impossible, answer)))).toThrow(
        expect.objectContaining({ code: "unsupported_message" }),
      );
    }
  });

  it("plans an isolated reroll without the original answer and seeds only the chosen variant", () => {
    const pending = planAnswerReroll(input(snapshot(user, answer)));
    expect(pending).toEqual({
      start: "fresh",
      expectedSourceVersion: "epoch:9",
      replay: [{ role: "user", text: "prompt" }],
      original: { id: "answer", text: "bad answer" },
      generation: { tools: "disabled", persist: false },
    });
    expect(planSelectedAnswer(pending, "alternative", "epoch:9").replay).toEqual([
      { role: "user", text: "prompt" },
      { role: "assistant", text: "alternative" },
    ]);
    expect(() => planSelectedAnswer(pending, "alternative", "epoch:10")).toThrow(
      expect.objectContaining({ code: "stale_history" }),
    );
  });

  it("does not cut off later work to simulate a reroll", () => {
    expect(() =>
      planAnswerReroll(input(snapshot(user, answer, { ...user, id: "next", turnId: "next" }))),
    ).toThrow(expect.objectContaining({ code: "answer_not_latest" }));
  });

  it("replaces a sent user message, never including its original text or dependent outputs", () => {
    const later = { ...user, id: "later", turnId: "t2", text: "independent", dependencies: [] };
    const source = snapshot(user, { ...answer, dependencies: [user.id] }, later);
    expect(
      planContextEdit({ ...input(source), messageId: user.id, replacement: "edited" }),
    ).toEqual({
      start: "fresh",
      expectedSourceVersion: "epoch:9",
      replay: [
        { role: "user", text: "edited" },
        { role: "user", text: "independent" },
      ],
      excludedMessageIds: [user.id, answer.id],
    });
    expect(source.messages[0]?.text).toBe("prompt");
    expect(() =>
      planContextEdit({
        ...input(snapshot(user, answer)),
        messageId: user.id,
        replacement: "edited",
      }),
    ).toThrow(expect.objectContaining({ code: "unknown_later_provenance" }));
    expect(() => planContextEdit({ ...input(source), replacement: "edited" })).toThrow(
      expect.objectContaining({ code: "unsupported_message" }),
    );
  });

  it("refuses incomplete, active, stale or ambiguous histories", () => {
    for (const [s, code] of [
      [{ ...snapshot(user, answer), complete: false }, "incomplete_history"],
      [{ ...snapshot(user, answer), idle: false }, "active_turn"],
      [{ ...snapshot(user, answer), version: "epoch:10" }, "stale_history"],
      [snapshot(user, { ...answer, id: user.id }), "invalid_history"],
      [snapshot(user, { ...answer, dependencies: [answer.id] }), "invalid_history"],
    ] as const) {
      expect(() => planContextDeletion(input(s))).toThrow(expect.objectContaining({ code }));
    }
  });
});

describe("message-control fresh draft boundary", () => {
  function timelineStore() {
    const store = new InMemoryAgentTimelineStore();
    store.initialize("agent", { epoch: "epoch" });
    store.append(
      "agent",
      {
        type: "user_message",
        messageId: "prompt",
        text: "replace_me",
        confirmedPlainUserText: true,
      },
      { turnId: "turn" },
    );
    store.append(
      "agent",
      { type: "assistant_message", messageId: "answer", text: "exclude_me" },
      { turnId: "turn" },
    );
    return store;
  }

  it("emits only the sanitized draft text; source timeline remains unchanged", () => {
    const store = timelineStore();
    const timeline = store.fetch("agent", { limit: 0 });
    const deleted = buildMessageControlForkAttachment({
      timeline,
      idle: true,
      cursor: { epoch: "epoch", seq: 2 },
      messageId: "answer",
      control: { kind: "delete" },
    });
    expect(deleted.attachment.text).toContain("replace_me");
    expect(deleted.attachment.text).not.toContain("exclude_me");
    const edited = buildMessageControlForkAttachment({
      timeline,
      idle: true,
      cursor: { epoch: "epoch", seq: 1 },
      messageId: "prompt",
      control: { kind: "edit", replacement: "safe_edit" },
    });
    expect(edited.attachment.text).toContain("safe_edit");
    expect(edited.attachment.text).not.toMatch(/replace_me|exclude_me/);
    expect(store.getItems("agent").map((row) => ("text" in row ? row.text : ""))).toEqual([
      "replace_me",
      "exclude_me",
    ]);
  });

  it("does not accept unknown native/imported user text or an unavailable reroll backend", () => {
    const store = new InMemoryAgentTimelineStore();
    store.initialize("agent", { epoch: "epoch" });
    store.append(
      "agent",
      { type: "user_message", messageId: "unverified", text: "unknown attachment shape" },
      { turnId: "turn" },
    );
    store.append(
      "agent",
      { type: "assistant_message", messageId: "answer", text: "answer" },
      { turnId: "turn" },
    );
    const normalized = {
      timeline: store.fetch("agent", { limit: 0 }),
      idle: true,
      cursor: { epoch: "epoch", seq: 2 },
      messageId: "answer",
    };
    expect(() =>
      buildMessageControlForkAttachment({ ...normalized, control: { kind: "delete" } }),
    ).toThrow(expect.objectContaining({ code: "unsupported_message" }));
    expect(() => planVerifiedAnswerReroll({ ...normalized, answerOnlyProvider: false })).toThrow(
      expect.objectContaining({ code: "unavailable" }),
    );
    expect(() => planVerifiedAnswerReroll({ ...normalized, answerOnlyProvider: true })).toThrow(
      expect.objectContaining({ code: "unsupported_message" }),
    );
  });

  it("rejects old boundaries, active runs, and edits or omissions with later independent turns", () => {
    const store = timelineStore();
    store.append(
      "agent",
      { type: "user_message", messageId: "new", text: "later", confirmedPlainUserText: true },
      { turnId: "later" },
    );
    const timeline = store.fetch("agent", { limit: 0 });
    expect(() =>
      buildMessageControlForkAttachment({
        timeline,
        idle: true,
        cursor: { epoch: "epoch", seq: 1 },
        messageId: "prompt",
        control: { kind: "edit", replacement: "edited" },
      }),
    ).toThrow(expect.objectContaining({ code: "unknown_later_provenance" }));
    expect(() =>
      buildMessageControlForkAttachment({
        timeline,
        idle: true,
        cursor: { epoch: "stale", seq: 3 },
        messageId: "new",
        control: { kind: "delete" },
      }),
    ).toThrow(expect.objectContaining({ code: "stale_history" }));
    expect(() =>
      buildMessageControlForkAttachment({
        timeline,
        idle: false,
        cursor: { epoch: "epoch", seq: 3 },
        messageId: "new",
        control: { kind: "delete" },
      }),
    ).toThrow(expect.objectContaining({ code: "active_turn" }));
  });
});
