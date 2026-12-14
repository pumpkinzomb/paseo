import { expect, test } from "vitest";
import type { ToolCallItem } from "@/types/stream";
import { isGroupableToolCall } from "@/tool-calls/detail-level/grouping";
import { collapseTurns } from "@/agent-stream/turn-collapse/model";
import { readOpenedBrowserId } from "./opening";

function tool(
  id: string,
  name: string,
  output: unknown,
  status: "completed" | "failed" = "completed",
): ToolCallItem {
  return {
    id,
    kind: "tool_call",
    timestamp: new Date(),
    payload: {
      source: "agent",
      data: {
        provider: "claude",
        callId: id,
        name,
        status,
        error: null,
        detail: { type: "unknown", input: {}, output },
      },
    },
  };
}

test("anchors to successful structured and human-readable Paseo open results only", () => {
  const result = { ok: true, result: { command: "new_tab", browserId: "agent-browser-one" } };
  expect(
    readOpenedBrowserId(tool("a", "mcp__paseo__browser_new_tab", { structuredContent: result })),
  ).toBe("agent-browser-one");
  const text = {
    type: "text",
    text: "Created browser tab browserId=two url=https://example.test. Use this browserId for tab-scoped browser tools.",
  };
  expect(readOpenedBrowserId(tool("b", "paseo.browser_new_tab", { content: [text] }))).toBe("two");
  expect(readOpenedBrowserId(tool("c", "browser_new_tab", JSON.stringify([text])))).toBe("two");
  expect(
    readOpenedBrowserId(tool("d", "mcp__other__browser_new_tab", { content: [text] })),
  ).toBeUndefined();
  expect(
    readOpenedBrowserId(tool("e", "paseo_browser_navigate", { structuredContent: result })),
  ).toBeUndefined();
  expect(
    readOpenedBrowserId(tool("f", "paseo_browser_new_tab", { isError: true, content: [text] })),
  ).toBeUndefined();
  expect(readOpenedBrowserId(tool("g", "paseo_browser_new_tab", result, "failed"))).toBeUndefined();
});

test("later messages cannot move the preview anchor out of the opening turn", () => {
  const timestamp = new Date();
  const open = tool("open", "paseo.browser_new_tab", { command: "new_tab", browserId: "one" });
  const other = tool("other", "paseo.browser_navigate", { command: "navigate", browserId: "one" });
  expect(isGroupableToolCall(open)).toBe(false);
  expect(isGroupableToolCall(other)).toBe(true);
  const result = collapseTurns({
    tail: [
      { kind: "user_message", id: "prompt", text: "Research", timestamp },
      open,
      other,
      { kind: "assistant_message", id: "reply", text: "Found it", timestamp },
      { kind: "user_message", id: "later", text: "Another question", timestamp },
    ],
    isLatestTurnOpen: true,
    expandedHostIds: new Set(),
    unfoldedHostIds: new Set(),
    getGroupedCalls: () => undefined,
    previousSummaryRowsByHostId: new Map(),
  });
  expect(result.tail.map((row) => row.id)).toEqual([
    "prompt",
    "open",
    "turn-summary:prompt",
    "reply",
    "later",
  ]);
});
