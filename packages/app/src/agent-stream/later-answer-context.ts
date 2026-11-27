import { isAgentToolCallItem, type AssistantMessageItem, type StreamItem } from "@/types/stream";

export type LaterAnswerContext =
  | "childResult"
  | "childResultAdded"
  | "childPermission"
  | "newMessage";

function getChildContext(item: StreamItem): Exclude<LaterAnswerContext, "newMessage"> | null {
  if (item.kind !== "tool_call" || !isAgentToolCallItem(item)) return null;
  const delivery = item.payload.data;
  if (
    delivery.name !== "agent_message" ||
    delivery.status !== "completed" ||
    !delivery.callId.startsWith("paseo-agent-message:") ||
    !delivery.agentMessage?.sender.id
  )
    return null;
  if (delivery.agentMessage.event === "finished")
    return delivery.metadata?.providerInputConfirmed === true ? "childResult" : "childResultAdded";
  return delivery.agentMessage.event === "permission-required" ? "childPermission" : null;
}

/** Explain a blocked boundary; never use this display classification to allow a mutation. */
export function getLaterAnswerContext(
  answer: AssistantMessageItem,
  items: readonly StreamItem[],
): LaterAnswerContext | null {
  const position = answer.timelineCursor;
  if (!position) return null;
  const index = items.findIndex((item) => item.id === answer.id);
  if (index < 0) return null;
  let event: LaterAnswerContext | null = null;
  for (const item of items.slice(index + 1)) {
    const cursor = item.timelineCursor;
    if (!cursor || cursor.epoch !== position.epoch || cursor.seq <= position.seq) continue;
    if (item.kind === "user_message" || (item.kind === "assistant_message" && item.text.trim()))
      return "newMessage";
    const child = getChildContext(item);
    if (child === "childResult" || !event) event = child;
  }
  return event;
}
