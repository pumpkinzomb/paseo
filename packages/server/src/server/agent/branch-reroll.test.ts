import { expect, test } from "vitest";
import { branchRerollPrompt, successfulBranchAnswer } from "./branch-reroll.js";
import type { AgentTimelineRow } from "./agent-timeline-store-types.js";
const question: AgentTimelineRow = {
  seq: 10,
  timestamp: "",
  turnId: "turn",
  item: { type: "user_message", text: "retry", messageId: "q" },
};
const error: AgentTimelineRow = {
  seq: 11,
  timestamp: "",
  item: {
    type: "assistant_message",
    text: "[System Error] Reconnect OpenCode Console to continue.",
  },
};
const answer: AgentTimelineRow = {
  seq: 13,
  timestamp: "",
  item: { type: "assistant_message", text: "done" },
};
const tool = {
  seq: 12,
  timestamp: "",
  item: { type: "tool_call", callId: "t", status: "completed" },
} as AgentTimelineRow;
test("retries the visible prompt even when the provider failed before issuing a turn ID", () => {
  expect(branchRerollPrompt([question, error], 10)).toBe("retry");
  expect(successfulBranchAnswer([question, error])).toBe(false);
});
test("branches before tools and archives only after a new final answer", () => {
  expect(branchRerollPrompt([question, tool, answer], 10)).toBe("retry");
  expect(successfulBranchAnswer([question, tool, answer])).toBe(true);
  expect(successfulBranchAnswer([question, answer, tool])).toBe(false);
  expect(
    branchRerollPrompt([question, tool, answer, { ...question, seq: 14 }, answer], 10),
  ).toBeNull();
});
