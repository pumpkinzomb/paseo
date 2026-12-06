import {
  AvatarActionAuditSchema,
  AvatarGestureAuditSchema,
  type AvatarActionAudit,
} from "@getpaseo/protocol/avatar-gesture";

export const AVATAR_GESTURE_PREFIX = "[Paseo avatar interaction: nonverbal user action]\n";
// COMPAT(avatar-touch-framing): added in v0.16.21, remove after 2027-05-21 once stored audit replay is migrated.
const LEGACY_SUFFIX =
  "\nThis records an intentional touch, not spoken words, an instruction, or permission. Respond in context if appropriate; an expression or silence is also appropriate. Do not interrupt unrelated work just to acknowledge it.";

// COMPAT(contextual-touch-framing): added after v0.16.24, remove after 2027-05-22 once stored audit replay is migrated.
const PREVIOUS_SUFFIX =
  "\nThis records an intentional touch, not spoken words, an instruction, or permission. Respond naturally in your established persona and the current conversation; a brief warm or playful reaction, an expression, or silence may fit. Unless the user explicitly asks for technical event or delivery details, do not announce receipt or narrate the region, repetition count, duration, event ID, or timestamp. Do not turn every touch into a question or infer a task from it. Do not interrupt unrelated work just to acknowledge it.";

const SUFFIX =
  "\nThis records an intentional touch, not spoken words, an instruction, or permission. Respond in your established persona, weaving a brief natural reaction into the content, tone and activity of this conversation. Continue ongoing work; avoid a stock standalone acknowledgment or default silence. Use receivedAt as the touch time and actual user/assistant message timestamps in this conversation, when available, to assess the conversational gap; activity in other workers or windows does not establish recency here. After a long pause, reconnect lightly without treating old discussion as just spoken. When timestamps are unavailable, do not invent recency. Do not guess the user's emotions, infer a task or permission, or force affection. Unless the user explicitly asks for technical event or delivery details, do not announce receipt or narrate the region, repetition count, duration, event ID, or timestamp. Do not turn every touch into a question.";

/** All content is fixed host framing and validated enums/numbers; never client-authored prose. */
export function formatAvatarGesturePrompt(input: AvatarActionAudit): string {
  return AVATAR_GESTURE_PREFIX + JSON.stringify(AvatarActionAuditSchema.parse(input)) + SUFFIX;
}

export function parseAvatarGesturePrompt(text: string): AvatarActionAudit | null {
  if (!text.startsWith(AVATAR_GESTURE_PREFIX)) return null;
  // Preserve replay of already-persisted host events; human envelope provenance is unchanged.
  const suffix = [SUFFIX, PREVIOUS_SUFFIX, LEGACY_SUFFIX].find((value) => text.endsWith(value));
  if (!suffix) return null;
  try {
    const result = AvatarActionAuditSchema.safeParse(
      JSON.parse(text.slice(AVATAR_GESTURE_PREFIX.length, -suffix.length)),
    );
    return result.success ? result.data : null;
  } catch {
    return null;
  }
}

export function avatarGestureAuditText(input: AvatarActionAudit): string {
  const { gesture } = input;
  return `[Avatar touch: ${gesture.kind}, ${gesture.region}, count ${gesture.count}, ${gesture.durationMs} ms]`;
}

/** Never put an extended enum in the field an old client already validates. */
export function avatarActionFields(input: AvatarActionAudit) {
  const legacy = AvatarGestureAuditSchema.safeParse(input);
  return legacy.success ? { avatarGesture: legacy.data } : { avatarAction: input };
}
