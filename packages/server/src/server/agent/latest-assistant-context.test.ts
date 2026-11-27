import { describe, expect, it } from "vitest";
import type { AgentTimelineItem } from "./agent-sdk-types.js";
import {
  selectLatestPlainAssistantContext,
  selectLatestPostToolAssistantContext,
} from "./latest-assistant-context.js";

describe("latest assistant context control", () => {
  const question = {
    item: {
      type: "user_message",
      text: "Original question",
      messageId: "ui-question",
      confirmedPlainUserText: true,
    } satisfies AgentTimelineItem,
    turnId: "turn-latest",
    providerMessageId: "native-question",
  };
  const answer = {
    item: {
      type: "assistant_message",
      text: "Answer to omit",
      messageId: "ui-answer",
    } satisfies AgentTimelineItem,
    turnId: "turn-latest",
    providerMessageId: "native-answer",
  };
  const input = { messageId: "ui-answer", running: false, rows: [question, answer] };
  it("selects completed tool context only for the explicit post-tool path", () => {
    const tool = {
      item: {
        type: "tool_call",
        status: "completed",
        name: "test",
        callId: "native-call",
        detail: { type: "unknown", input: null, output: "result" },
        error: null,
      } satisfies AgentTimelineItem,
      turnId: question.turnId,
    };
    const withTool = { ...input, rows: [question, tool, answer] };
    expect(selectLatestPostToolAssistantContext(withTool)).toEqual(
      selectLatestPlainAssistantContext(input),
    );
    expect(() => selectLatestPlainAssistantContext(withTool)).toThrow(/actions/);
    expect(() => selectLatestPostToolAssistantContext(input)).toThrow(/no completed/);
    expect(() => selectLatestPostToolAssistantContext({ ...withTool, running: true })).toThrow(
      /finished/,
    );
    expect(() =>
      selectLatestPostToolAssistantContext({ ...withTool, messageId: "earlier" }),
    ).toThrow(/latest/);
    expect(() =>
      selectLatestPostToolAssistantContext({
        ...withTool,
        rows: [question, { ...tool, item: { ...tool.item, status: "running" } }, answer],
      }),
    ).toThrow(/could not be verified/);
    expect(() =>
      selectLatestPostToolAssistantContext({
        ...withTool,
        rows: [{ ...question, providerMessageId: undefined }, tool, answer],
      }),
    ).toThrow(/original question/);
  });
  it("keeps an exact plain question without returning the answer text", () => {
    expect(selectLatestPlainAssistantContext(input)).toEqual({
      assistantMessageId: "native-answer",
      userMessageId: "ui-question",
      userProviderMessageId: "native-question",
      userText: "Original question",
    });
  });
  it("allows the same read-only reasoning that the native Codex verifier accepts", () => {
    const reasoning = {
      item: { type: "reasoning", text: "read-only thought" } satisfies AgentTimelineItem,
      turnId: question.turnId,
    };
    const rows = [question, reasoning, answer];
    expect(selectLatestPlainAssistantContext({ ...input, rows })).toEqual(
      selectLatestPlainAssistantContext(input),
    );
    const action = {
      item: { type: "notification", message: "unverified action" } satisfies AgentTimelineItem,
      turnId: question.turnId,
    };
    expect(() =>
      selectLatestPlainAssistantContext({
        ...input,
        rows: [question, reasoning, action, answer],
      }),
    ).toThrow(/unverified/);
    expect(() =>
      selectLatestPlainAssistantContext({
        ...input,
        rows: [question, answer, reasoning],
      }),
    ).toThrow(/later context/);
  });
  it("won't use legacy prompts, stale targets, or a running turn", () => {
    expect(() => selectLatestPlainAssistantContext({ ...input, running: true })).toThrow(
      /finished/,
    );
    expect(() => selectLatestPlainAssistantContext({ ...input, messageId: "earlier" })).toThrow(
      /latest/,
    );
    expect(() =>
      selectLatestPlainAssistantContext({
        ...input,
        rows: [
          { ...question, item: { ...question.item, confirmedPlainUserText: undefined } },
          answer,
        ],
      }),
    ).toThrow(/unverified/);
  });
});
