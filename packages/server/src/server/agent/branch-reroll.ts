import type { AgentTimelineRow } from "./agent-timeline-store-types.js";

/** A replayable answer must follow one regular prompt and no tool activity. */
export function plainBranchRerollPrompt(rows: readonly AgentTimelineRow[], promptSeq: number) {
  const prompt = rows.find((row) => row.seq === promptSeq);
  if (
    !prompt ||
    prompt.rejected ||
    prompt.item.type !== "user_message" ||
    prompt.item.confirmedPlainUserText !== true ||
    !prompt.item.text.trim() ||
    prompt.item.voiceCallId ||
    prompt.item.avatarAction ||
    prompt.item.avatarGesture ||
    (prompt.item.source && prompt.item.source !== "user")
  )
    return null;
  const after = rows.filter((row) => row.seq > promptSeq);
  if (after.some(({ item }) => item.type !== "assistant_message" && item.type !== "reasoning"))
    return null;
  const answer = after.at(-1)?.item;
  return answer?.type === "assistant_message" &&
    !answer.source &&
    !answer.voiceCallId &&
    answer.text.trim()
    ? prompt.item.text
    : null;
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
