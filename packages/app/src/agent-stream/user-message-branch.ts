import type { UserMessageItem } from "@/types/stream";

export function getUserBranchBoundary(item: UserMessageItem, epoch: string | null) {
  const cursor = item.timelineCursor;
  const id = item.clientMessageId ?? item.messageId;
  if (
    !id?.trim() ||
    !cursor ||
    !epoch ||
    cursor.epoch !== epoch ||
    !Number.isSafeInteger(cursor.seq) ||
    cursor.seq < 0 ||
    item.sender ||
    item.avatarGesture ||
    item.avatarAction ||
    item.voiceCallId ||
    (item.source && item.source !== "user")
  )
    return undefined;
  return {
    boundaryMode: "before_user_message",
    boundaryMessageId: id,
    boundaryCursor: { epoch: cursor.epoch, seq: cursor.seq },
  } as const;
}

/** Replay the visible prompt, even if the failed reply never received a turn ID. */
export function getRerollBoundary(prompt: UserMessageItem, epoch: string | null) {
  if (!prompt.text.trim() || prompt.images?.length || prompt.attachments?.length) return undefined;
  return getUserBranchBoundary(prompt, epoch);
}

export function assertUserBranchBoundary(
  boundary: { boundaryMessageId: string; boundaryCursor: { epoch: string; seq: number } },
  payload: {
    boundaryMessageId?: string | null;
    boundaryCursor?: { epoch: string; seq: number } | null;
    itemCount?: number;
  },
) {
  if (
    payload.boundaryMessageId !== boundary.boundaryMessageId ||
    payload.boundaryCursor?.epoch !== boundary.boundaryCursor.epoch ||
    payload.boundaryCursor.seq !== boundary.boundaryCursor.seq ||
    !Number.isSafeInteger(payload.itemCount) ||
    payload.itemCount! < 0
  ) {
    throw new Error("The host did not confirm the exact conversation branch point.");
  }
}
