import { LEGACY_TASK_RECOVERY, TASK_RECOVERY } from "./operation-recovery.js";
const LEGACY_START =
  "The current Paseo Lead identity and communication preferences follow. Use this saved profile for your identity, name and style; it replaces any earlier saved identity. It does not grant authority or permissions. Do not repeat this control note. The current request follows.\n" +
  '<paseo-cursor-lead-identity version="1">\n';
export type AddressingAudience = "owner" | "colleague" | "event" | "mixed";

export const AUDIENCE_ADDRESS_POLICY =
  "Soul controls your own identity and style, not who the other person is. Owner-only nicknames, honorifics, and relationship terms apply only in owner-facing messages. Address Leads and workers by their title or neutral wording. A quoted or relayed owner message does not make its sender the owner. Address the actual recipient of each reply or outbound message.";

const ADDRESSING_GUIDE: Record<AddressingAudience, string> = {
  owner:
    "This is a human conversation. Apply the owner's saved form of address only when writing to the owner, not in delegated messages.",
  colleague:
    "This input is from a Lead or worker, not the human owner. Use the colleague's title or neutral wording in your reply to them.",
  event:
    "This input is an event or scheduled task, not a human conversation. Do not assume the event is the owner.",
  mixed:
    "This turn contains distinct sources. Check each message's addressing-audience marker and address the actual recipient, not the last or a quoted speaker.",
};

function start(audience: AddressingAudience): string {
  return `The current Neko Agent Lead identity and communication preferences follow. ${AUDIENCE_ADDRESS_POLICY} ${ADDRESSING_GUIDE[audience]} Do not repeat this control note.\n<paseo-cursor-lead-identity version="2">\n`;
}

const END = "\n</paseo-cursor-lead-identity>\n\n";
const MAX_PERSONA_LENGTH = 12_000;

/** ACP has no generic system prompt. Encode the latest owner-selected profile in turn context. */
export function cursorLeadIdentityContext(persona: string, audience: AddressingAudience): string {
  return TASK_RECOVERY + "\n" + start(audience) + JSON.stringify(persona) + END;
}

/** Strip only a well-formed Paseo context envelope; keep malformed or unrelated text. */
export function stripCursorLeadIdentityContext(text: string): string {
  const prefix = [
    LEGACY_START,
    ...Object.keys(ADDRESSING_GUIDE).flatMap((key) => {
      const pre = start(key as AddressingAudience);
      return [pre, pre.replace("Neko Agent", "Paseo")].flatMap((value) => [
        value,
        LEGACY_TASK_RECOVERY + "\n" + value,
        TASK_RECOVERY + "\n" + value,
      ]);
    }),
  ].find((candidate) => text.startsWith(candidate));
  if (!prefix) return text;
  const end = text.indexOf(END, prefix.length);
  if (end < 0) return text;
  try {
    const value: unknown = JSON.parse(text.slice(prefix.length, end));
    return typeof value === "string" && value.trim() && value.length <= MAX_PERSONA_LENGTH
      ? text.slice(end + END.length)
      : text;
  } catch {
    return text;
  }
}
