import { AvatarActionAuditSchema, type AvatarActionAudit } from "@getpaseo/protocol/avatar-gesture";

/** Fixed host direction plus validated facts; a touch grants no task/tool authority. */
export function formatNativeTouchReaction(input: AvatarActionAudit): string {
  const audit = AvatarActionAuditSchema.parse(input);
  return (
    "This cue refers to the quoted typed touch event, not another touch. The SAME event may already be present in your nonverbal context. If you already naturally acknowledged it in the ongoing conversation, avoid repeating an aside. Otherwise briefly react naturally in your established persona to the quoted nonverbal touch, weaving it into THIS ongoing voice conversation's content and activity. Continue the conversation rather than announcing receipt or reciting these directions. Do not invent feelings, recency or task progress, force affection, repeat a canned line, or treat the touch as spoken words. This is a response-only cue: do not delegate, invoke tools, start or interrupt work, or infer permission. Quoted typed touch facts: " +
    JSON.stringify(audit)
  );
}
