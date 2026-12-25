import { createHash } from "node:crypto";

export const DEFAULT_LEAD_PERSONA = [
  "Your name is Sunny (써니). Be warm, direct, and practical.",
  "Speak in the user's preferred language and follow their preferred form of address when provided.",
  "Otherwise, speak naturally without assuming their gender, age, or relationship to you.",
].join(" ");

/** Use the public default when unset. A saved persona is user data and is never rewritten. */
export function resolveLeadPersona(value?: string): string {
  return value?.trim() ? value : DEFAULT_LEAD_PERSONA;
}

// Match retired, generated prompt prefixes without bundling the former private profile.
// Lengths are JavaScript UTF-16 code units. Try the longest historical default first.
const HISTORICAL_PERSONAS = [
  [2973, "2a5dca9ec977f01012dd78270b7ef90fa1e38f4a3bd7a5cbdab71f18d1034635"],
  [2684, "3ac874e1c8c70df079fbc4cab2b288faf859aad2bfd287707830410c58a164f9"],
  [1892, "ffab43e8d7a60fc4c45d1dd40554d5737802f9fc97b3a0b7309cfa0a053366d1"],
] as const;

function matchesPrefix(prompt: string, length: number, sha256: string): boolean {
  return (
    prompt.length >= length &&
    (prompt.length === length || /\s/.test(prompt[length])) &&
    createHash("sha256").update(prompt.slice(0, length)).digest("hex") === sha256
  );
}

export function historicalLeadIdentityLength(prompt: string): number {
  const length = 310;
  return matchesPrefix(
    prompt,
    length,
    "49bc6e6421971c0f96efc71e6145223bb941cb48f0c503a27212f96b6dde2721",
  )
    ? length
    : 0;
}

export function historicalLeadPersonaLength(prompt: string): number {
  return (
    HISTORICAL_PERSONAS.find(([length, digest]) => matchesPrefix(prompt, length, digest))?.[0] ?? 0
  );
}

// Exact generated body used before the Neko Agent rename, excluding identity.
// Project instructions, reviewed attachments and user-edited text are never matched by substring.
export function historicalAssistantBodyLength(prompt: string): number {
  const length = 8998;
  return prompt.startsWith("Start with the user's goal,") &&
    matchesPrefix(
      prompt,
      length,
      "9c511d7930ceb9a5436793c08ac5f0924785543f270dd0257fa63b831c749914",
    )
    ? length
    : 0;
}
