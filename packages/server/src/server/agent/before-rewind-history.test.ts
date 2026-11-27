import { expect, test } from "vitest";
import type { AgentTimelineItem } from "./agent-sdk-types.js";
import { captureBeforeRewindHistory } from "./before-rewind-history.js";

test("retains bounded visible text in order without tool, reasoning, voice or injected rows", () => {
  const items: AgentTimelineItem[] = [
    ...Array.from(
      { length: 41 },
      (_, i): AgentTimelineItem => ({
        type: "user_message",
        text: `msg ${i}`,
        messageId: `u-${i}`,
      }),
    ),
    { type: "user_message", text: "injected", source: "avatar_gesture" },
    { type: "assistant_message", text: "call", voiceCallId: "call-id" },
    { type: "reasoning", text: "not visible" },
    { type: "assistant_message", text: "a".repeat(4100), messageId: "final" },
  ];
  const result = captureBeforeRewindHistory(
    items.map((item, seq) => ({ seq, item, timestamp: "" })),
  );
  expect(result?.hasMore).toBe(true);
  expect(result?.messages).toHaveLength(40);
  expect(result?.messages[0]).toMatchObject({ role: "user", text: "msg 2" });
  expect(result?.messages.at(-1)).toEqual({
    role: "assistant",
    text: "a".repeat(4000),
    clipped: true,
  });
  expect(JSON.stringify(result)).not.toMatch(/injected|not visible|call/);
});
