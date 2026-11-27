import type { AgentTimelineItem } from "./agent-sdk-types.js";

export function assertLatestUserMessageEdit(input: {
  rows: readonly { item: AgentTimelineItem; providerMessageId?: string }[];
  messageId: string;
  mode: "conversation" | "files" | "both";
  running: boolean;
}): void {
  if (input.mode !== "conversation") throw new Error("Message editing cannot change files.");
  if (input.running) throw new Error("Wait until the active response has finished before editing.");
  const index = input.rows.findLastIndex(({ item }) => item.type === "user_message");
  const row = input.rows[index];
  if (
    row?.item.type !== "user_message" ||
    row.item.messageId !== input.messageId ||
    row.item.confirmedPlainUserText !== true ||
    !row.providerMessageId
  )
    throw new Error("Only the latest confirmed text message can be edited in this tab.");
  if (input.rows.slice(index + 1).some(({ item }) => item.type === "compaction"))
    throw new Error("This response has already been summarized and cannot be safely edited.");
}
