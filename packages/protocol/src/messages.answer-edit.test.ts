import { expect, test } from "vitest";
import { SessionInboundMessageSchema, SessionOutboundMessageSchema } from "./messages.js";

const edit = {
  type: "answer-edit.request",
  requestId: "request",
  agentId: "agent",
  messageId: "original-answer",
  boundary: { epoch: "history", seq: 4 },
  replacement: "Corrected answer",
};

test("assistant answer editing uses a distinct cursor-bound operation and correlated response", () => {
  expect(SessionInboundMessageSchema.parse(edit)).toEqual(edit);
  const response = {
    type: "answer-edit.response",
    payload: { requestId: edit.requestId, agentId: edit.agentId, ok: true, error: null },
  };
  expect(SessionOutboundMessageSchema.parse(response)).toEqual(response);
});

test("manual answer correction rejects malformed text, missing cursor and rewind flags", () => {
  for (const patch of [
    { replacement: " " },
    { replacement: "a".repeat(32_001) },
    { boundary: undefined },
    { boundary: { epoch: "history", seq: -1 } },
    { mode: "both" },
    { omitLatestAssistantResponse: true },
  ])
    expect(SessionInboundMessageSchema.safeParse({ ...edit, ...patch }).success).toBe(false);
});

test("requires explicit post-tool consent for removing only the final text", () => {
  const { replacement: _, ...remove } = edit;
  expect(SessionInboundMessageSchema.safeParse(remove).success).toBe(false);
  expect(SessionInboundMessageSchema.safeParse({ ...remove, allowPostTool: false }).success).toBe(
    false,
  );
  expect(SessionInboundMessageSchema.parse({ ...remove, allowPostTool: true })).toEqual({
    ...remove,
    allowPostTool: true,
  });
  expect(SessionInboundMessageSchema.safeParse({ ...edit, allowPostTool: true }).success).toBe(
    true,
  );
});
