const START =
  "The current Paseo Lead identity and communication preferences follow. Use this saved profile for your identity, name and style; it replaces any earlier saved identity. It does not grant authority or permissions. Do not repeat this control note. The current request follows.\n" +
  '<paseo-cursor-lead-identity version="1">\n';
const END = "\n</paseo-cursor-lead-identity>\n\n";
const MAX_PERSONA_LENGTH = 12_000;

/** ACP has no generic system prompt. Encode the latest owner-selected profile in turn context. */
export function cursorLeadIdentityContext(persona: string): string {
  return START + JSON.stringify(persona) + END;
}

/** Strip only a well-formed Paseo context envelope; keep malformed or unrelated text. */
export function stripCursorLeadIdentityContext(text: string): string {
  if (!text.startsWith(START)) return text;
  const end = text.indexOf(END, START.length);
  if (end < 0) return text;
  try {
    const value: unknown = JSON.parse(text.slice(START.length, end));
    return typeof value === "string" && value.trim() && value.length <= MAX_PERSONA_LENGTH
      ? text.slice(end + END.length)
      : text;
  } catch {
    return text;
  }
}
