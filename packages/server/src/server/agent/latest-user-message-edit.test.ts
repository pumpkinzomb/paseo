import { describe, expect, test } from "vitest";
import { assertLatestUserMessageEdit } from "./latest-user-message-edit.js";
import type { AgentTimelineItem } from "./agent-sdk-types.js";

const user = (id: string, plain = true, acknowledged = true) => ({
  item: {
    type: "user_message",
    messageId: id,
    text: id + " text",
    ...(plain ? { confirmedPlainUserText: true } : {}),
  } satisfies AgentTimelineItem,
  ...(acknowledged ? { providerMessageId: "provider-" + id } : {}),
});

describe("latest user message editing", () => {
  const rows = [
    user("older"),
    user("latest"),
    { item: { type: "assistant_message", text: "latest response" } satisfies AgentTimelineItem },
  ];
  const input = { rows, messageId: "latest", mode: "conversation", running: false } as const;

  test("allows an exact latest acknowledged text prompt before replacing its answer", () => {
    expect(() => assertLatestUserMessageEdit(input)).not.toThrow();
  });

  test("protects later turns, live work and files", () => {
    expect(() => assertLatestUserMessageEdit({ ...input, messageId: "older" })).toThrow(/latest/);
    expect(() => assertLatestUserMessageEdit({ ...input, mode: "files" })).toThrow(/files/);
    expect(() => assertLatestUserMessageEdit({ ...input, running: true })).toThrow(/active/);
  });

  test("requires trusted text provenance and provider acknowledgement", () => {
    for (const row of [user("latest", false), user("latest", true, false)]) {
      expect(() => assertLatestUserMessageEdit({ ...input, rows: [row] })).toThrow(/confirmed/);
    }
  });
});
