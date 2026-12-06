import type { WorkspaceDescriptor } from "@/stores/session-store";
import {
  processTimelineResponse,
  type ProcessTimelineResponseInput,
  type TimelineCursor,
} from "@/timeline/session-stream-reducers";
import type { StreamItem } from "@/types/stream";

export function chooseArchivedSession(
  session:
    | { workspaces?: ReadonlyMap<string, Pick<WorkspaceDescriptor, "archivedSubSessions">> }
    | undefined,
  input: { parentWorkspaceId: string; workspaceId: string; agentId: string },
) {
  if (!input.parentWorkspaceId || !input.workspaceId || !input.agentId) return undefined;
  return session?.workspaces
    ?.get(input.parentWorkspaceId)
    ?.archivedSubSessions?.find(
      (entry) => entry.workspaceId === input.workspaceId && entry.agentId === input.agentId,
    );
}

export interface StoredHistoryPage {
  items: StreamItem[];
  cursor: TimelineCursor | undefined;
  hasOlder: boolean;
}

/** Reuse the normal retirement and page rules without writing to the live timeline store. */
export function mergeStoredHistoryPage(
  previous: StoredHistoryPage | undefined,
  payload: ProcessTimelineResponseInput["payload"],
): StoredHistoryPage {
  const result = processTimelineResponse({
    payload,
    currentTail: previous?.items ?? [],
    currentHead: [],
    currentCursor: previous?.cursor,
    isInitializing: false,
    hasActiveInitDeferred: false,
    initRequestDirection: "tail",
    sendingClientMessageIds: [],
  });
  if (result.error) throw new Error(result.error);
  if (result.commit === "discard") {
    if (!previous) throw new Error("The stored history page could not be read.");
    return previous;
  }
  return {
    items: result.tail,
    cursor: result.cursor ?? undefined,
    hasOlder:
      result.older === "unchanged" ? (previous?.hasOlder ?? false) : result.older === "available",
  };
}
