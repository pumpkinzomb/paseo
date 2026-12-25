import type { AgentSnapshotPayload } from "@getpaseo/protocol/messages";

export type CloseoutSnapshot = Partial<
  Pick<AgentSnapshotPayload, "status" | "archivedAt" | "workspaceId">
>;

// An observation is a point-in-time hint, never evidence of workspace retirement.
export function workerCloseout(snapshot?: CloseoutSnapshot | null) {
  let archive = "unknown";
  if (snapshot?.archivedAt === null) archive = "not archived";
  else if (snapshot?.archivedAt) archive = "archived";
  return [
    "Turn ended. Session at observation: " +
      (snapshot?.status ?? "unknown") +
      ", archive: " +
      archive +
      ". Workspace retirement: unverified" +
      (snapshot?.workspaceId ? " (" + JSON.stringify(snapshot.workspaceId) + ")" : "") +
      ".",
    "Verify the result and recheck this exact host and session. For your finished disposable worker with no pending work or immediate follow-up, archive_agent and verify archivedAt before reporting. Otherwise keep it and state the reason and next checkpoint. Check task completion and workspace retirement separately. Never archive a Lead, a coordinator, or a watched peer based on this notice.",
  ].join(" ");
}

export function appendWorkerCloseout(
  sections: string[],
  notice: {
    reason: string;
    snapshot?: CloseoutSnapshot | null;
    pendingWork?: readonly unknown[];
    followLimit?: boolean;
  },
) {
  if (
    (notice.reason === "finished" || notice.reason === "was closed") &&
    !notice.pendingWork?.length &&
    !notice.followLimit
  )
    sections.push(workerCloseout(notice.snapshot));
}
