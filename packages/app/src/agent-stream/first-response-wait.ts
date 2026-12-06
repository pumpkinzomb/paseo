import type { StreamItem } from "@/types/stream";

export const FIRST_RESPONSE_WAIT_THRESHOLD_MS = 4_000;
export type FirstResponseStatus = "waiting" | "checking" | null;

/** Describe only evidence belonging to this turn, not a guessed cause. */
export function getFirstResponseStatus(
  activeTurnId: string | null | undefined,
  items: readonly Pick<StreamItem, "kind" | "turnId">[],
): FirstResponseStatus {
  if (!activeTurnId) return null;
  let hasActivity = false;
  for (const item of items) {
    if (item.turnId !== activeTurnId) continue;
    if (item.kind === "assistant_message") return null;
    if (item.kind === "thought" || item.kind === "tool_call" ||
        item.kind === "compaction" || item.kind === "todo_list") hasActivity = true;
  }
  return hasActivity ? "checking" : "waiting";
}
