import { expect, it } from "vitest";
import { buildAgentForkContextAttachment as fork } from "./activity-curator.js";

const user = {
  seq: 1,
  timestamp: "",
  item: { type: "user_message", messageId: "q", text: "again" },
} as const;
const boundary = {
  boundaryMode: "before_user_message",
  boundaryMessageId: "q",
  cursorBoundary: { timelineEpoch: "e", cursor: { epoch: "e", seq: 1 } },
} as const;
const history = fork({ rows: [{ ...user, item: { ...user.item, text: "earlier" } }] }).attachment
  .text;
it("retains the first question's inherited context through repeated rerolls without echoing the question", () => {
  let text = history;
  for (let n = 0; n < 3; n++) {
    const result = fork({
      ...boundary,
      rows: [{ ...user, providerPromptText: text + "\n\nagain" }],
    });
    text = result.attachment.text;
    expect(text).toEqual(history);
    expect(result.itemCount).toBe(1);
  }
});
it("never copies private provider text or post-cut data", () => {
  for (const rendered of [
    "private",
    history + "\n\nagain\n\nprivate",
    "private" + history + "\n\nagain",
  ]) {
    const result = fork({ ...boundary, rows: [{ ...user, providerPromptText: rendered }] });
    expect(result.itemCount).toBe(0);
    expect(result.attachment.text).not.toContain("private");
  }
});
