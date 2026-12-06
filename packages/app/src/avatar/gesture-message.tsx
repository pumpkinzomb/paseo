import { useTranslation } from "react-i18next";
import type { AvatarActionAudit } from "@getpaseo/protocol/avatar-gesture";
import { avatarActionLabel } from "./activity";
import { Notification } from "@/components/message";

/** A nonverbal action row, without user-text edit/retry or spoken-transcript attribution. */
export function AvatarGestureMessage({ input }: { input: AvatarActionAudit }) {
  const { t } = useTranslation();
  const key = avatarActionLabel(input.gesture);
  return <Notification level="info" message={t(key, { count: input.gesture.count })} />;
}
