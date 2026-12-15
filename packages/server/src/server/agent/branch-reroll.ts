import type { AgentTimelineRow } from "./agent-timeline-store-types.js";

/** The fork runs from the original user boundary, not an in-place provider edit. */
export function branchRerollPrompt(rows: readonly AgentTimelineRow[], promptSeq: number) {
  const index = rows.findIndex((row) => row.seq === promptSeq);
  const prompt = rows[index]?.item;
  if (
    prompt?.type !== "user_message" ||
    !prompt.text.trim() ||
    prompt.voiceCallId ||
    prompt.avatarAction ||
    prompt.avatarGesture ||
    (prompt.source && prompt.source !== "user")
  )
    return null;
  const after = rows.slice(index + 1);
  const answer = after.at(-1)?.item;
  if (
    answer?.type !== "assistant_message" ||
    answer.source ||
    answer.voiceCallId ||
    !answer.text.trim()
  )
    return null;
  if (after.some(({ item }) => !canReplayAcross(item))) return null;
  return prompt.text;
}

function canReplayAcross(item: AgentTimelineRow["item"]) {
  switch (item.type) {
    case "tool_call":
      return !item.agentMessage;
    case "assistant_message":
      return !item.source && !item.voiceCallId;
    case "reasoning":
    case "todo":
    case "error":
      return true;
    default:
      return false;
  }
}

export function successfulBranchAnswer(rows: readonly AgentTimelineRow[]) {
  const last = rows.findLast(
    ({ item }) =>
      item.type === "assistant_message" || item.type === "tool_call" || item.type === "error",
  )?.item;
  return (
    last?.type === "assistant_message" &&
    !!last.text.trim() &&
    !last.text.trimStart().startsWith("[System Error]") &&
    !rows.some(
      ({ item }) => item.type === "error" || (item.type === "tool_call" && item.agentMessage),
    )
  );
}

// Register before creation so even a fast first turn's terminal event is observed.
export function watchBranchRerollCompletion(
  manager: Pick<import("./agent-manager.js").AgentManager, "subscribe">,
  agentId: string,
) {
  let finish!: (completed: boolean) => void;
  const completed = new Promise<boolean>((resolve) => {
    finish = resolve;
  });
  const timer = setTimeout(() => finish(false), 180_000);
  timer.unref();
  const unsubscribe = manager.subscribe(
    (event) => {
      if (event.type !== "agent_stream" || event.agentId !== agentId) return;
      if (event.event.type === "turn_completed") finish(true);
      if (
        event.event.type === "turn_canceled" ||
        event.event.type === "turn_failed" ||
        event.event.type === "permission_requested"
      )
        finish(false);
    },
    { agentId, replayState: false },
  );
  return {
    completed,
    close() {
      clearTimeout(timer);
      unsubscribe();
      finish(false);
    },
  };
}
