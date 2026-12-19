import type { StreamItem } from "@/types/stream";

export const FIRST_RESPONSE_WAIT_THRESHOLD_MS = 4_000;
export type FirstResponseStatus = "waiting" | "checking" | "command" | "followUp" | null;

const activityKinds = new Set<StreamItem["kind"]>([
  "thought",
  "tool_call",
  "compaction",
  "todo_list",
]);
interface TurnActivity extends Pick<StreamItem, "kind" | "turnId"> {
  payload?: { source: string; data: { status: string; detail?: { type: string } } };
}
function runningShell({ kind, payload }: TurnActivity) {
  return (
    kind === "tool_call" &&
    payload?.source === "agent" &&
    payload.data.status === "running" &&
    payload.data.detail?.type === "shell"
  );
}

/** Describe only evidence belonging to this turn, not a guessed cause. */
export function getFirstResponseStatus(
  activeTurnId: string | null | undefined,
  items: readonly TurnActivity[],
): FirstResponseStatus {
  if (!activeTurnId) return null;
  let hasActivity = false;
  let answered = false;
  let followUp = false;
  let runningCommand = false;
  for (const item of items) {
    if (item.turnId !== activeTurnId) continue;
    if (item.kind === "user_message") {
      followUp ||= answered || hasActivity;
      answered = false;
      hasActivity = false;
    }
    if (item.kind === "assistant_message") answered = true;
    if (runningShell(item)) runningCommand = true;
    if (activityKinds.has(item.kind)) hasActivity = true;
  }
  if (answered) return null;
  if (runningCommand) return "command";
  if (followUp && !hasActivity) return "followUp";
  return hasActivity ? "checking" : "waiting";
}
