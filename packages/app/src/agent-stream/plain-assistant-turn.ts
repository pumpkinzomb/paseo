import type { AssistantMessageItem, StreamItem, UserMessageItem } from "@/types/stream";

export type PlainAssistantTurnIssue = "toolActivity" | "retainedContext" | "unsupportedContext";

export function getPlainAssistantTurnIssue(
  answer: AssistantMessageItem,
  prompt: UserMessageItem | undefined,
  items: readonly StreamItem[],
): PlainAssistantTurnIssue | null {
  if (!answer.turnId) return "unsupportedContext";
  const inTurn = (item: StreamItem) => "turnId" in item && item.turnId === answer.turnId;
  if (answer.source || answer.voiceCallId || !prompt) return "unsupportedContext";
  if (prompt.turnId !== answer.turnId || prompt.confirmedPlainUserText !== true)
    return "unsupportedContext";
  if (
    (prompt.source && prompt.source !== "user") ||
    prompt.voiceCallId ||
    prompt.attachments?.length ||
    prompt.images?.length
  )
    return "unsupportedContext";
  const middle = items.filter((item) => inTurn(item) && item !== answer && item !== prompt);
  const additionalInputs = middle.filter((item) => item.kind === "user_message");
  if (
    middle.some(
      (item) =>
        item.kind !== "thought" && item.kind !== "tool_call" && item.kind !== "user_message",
    ) ||
    additionalInputs.some(
      (item) =>
        item.confirmedPlainUserText !== true ||
        item.source ||
        item.voiceCallId ||
        item.attachments?.length ||
        item.images?.length,
    ) ||
    additionalInputs.length >= 16
  )
    return "unsupportedContext";
  const tools = middle.filter((item) => item.kind === "tool_call");
  if (!tools.length) return additionalInputs.length ? "retainedContext" : null;
  if (
    tools.some(
      (item) =>
        item.payload.source !== "agent" ||
        item.payload.data.agentMessage ||
        item.payload.data.status === "running",
    )
  )
    return "unsupportedContext";
  return "toolActivity";
}
