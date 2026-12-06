import type { AvatarActionAudit } from "@getpaseo/protocol/avatar-gesture";
import type { StreamItem } from "@/types/stream";

export const AVATAR_ACTIVITY_LIMIT = 12;
/** Only host-authored typed audit entries. No text parsing, local tap echo, or model inference. */
export function avatarActivity(items: readonly StreamItem[]): AvatarActionAudit[] {
  const byId = new Map<string, AvatarActionAudit>();
  for (const item of items) {
    if (item.kind !== "user_message") continue;
    const audit = item.avatarAction ?? item.avatarGesture;
    if (audit) byId.set(audit.eventId, audit);
  }
  return [...byId.values()]
    .sort((a, b) => b.receivedAt - a.receivedAt)
    .slice(0, AVATAR_ACTIVITY_LIMIT);
}

/** Merge the bounded history/head audit windows without rescanning message text/history. */
export function mergeAvatarActivity(
  ...groups: readonly AvatarActionAudit[][]
): AvatarActionAudit[] {
  const byId = new Map<string, AvatarActionAudit>();
  for (const entries of groups) for (const audit of entries) byId.set(audit.eventId, audit);
  return [...byId.values()]
    .sort((a, b) => b.receivedAt - a.receivedAt)
    .slice(0, AVATAR_ACTIVITY_LIMIT);
}

export function avatarActionLabel(action: AvatarActionAudit["gesture"]): string {
  if (action.kind === "head_pat") return "avatar.gestureHeadPat";
  if (action.kind === "head_stroke") return "avatar.gestureHead";
  if (action.kind === "shoulder_stroke")
    return action.region === "left_shoulder"
      ? "avatar.gestureLeftShoulder"
      : "avatar.gestureRightShoulder";
  if (action.kind === "cheek_stroke")
    return action.region === "left_cheek"
      ? "avatar.gestureLeftCheekStroke"
      : "avatar.gestureRightCheekStroke";
  return action.region === "left_cheek" ? "avatar.gestureLeftCheek" : "avatar.gestureRightCheek";
}
