import { z } from "zod";
import type { AssistantOriginalHistoryPreviewSchema } from "@getpaseo/protocol/messages";
import type { AgentTimelineRow } from "./agent-timeline-store-types.js";
import { projectTimelineRows } from "./timeline-projection.js";

/** Recent visible text only. Never copy tool, reasoning, call, or injected source rows. */
export function captureBeforeRewindHistory(
  rows: readonly AgentTimelineRow[],
): z.infer<typeof AssistantOriginalHistoryPreviewSchema> | null {
  const bound = 512;
  const messages = projectTimelineRows({ rows: rows.slice(-bound), mode: "projected" }).flatMap(
    ({ item }) => {
      if (
        (item.type !== "user_message" && item.type !== "assistant_message") ||
        !item.text.trim() ||
        item.voiceCallId ||
        item.source
      )
        return [];
      return [
        {
          role: item.type === "user_message" ? ("user" as const) : ("assistant" as const),
          text: item.text.slice(0, 4000),
          clipped: item.text.length > 4000,
        },
      ];
    },
  );
  return messages.length
    ? {
        state: "ready",
        messages: messages.slice(-40),
        hasMore: rows.length > bound || (rows[0]?.seq ?? 0) > 1 || messages.length > 40,
      }
    : null;
}
