import { z } from "zod";
import type { AgentPromptInput } from "./agent-sdk-types.js";

export const LEAD_OBJECTIVE_KEY = "paseo.agreedObjective";
const MAX_LENGTH = 2000;
const START =
  "Neko Agent's latest explicitly saved objective follows. A newer clear user direction supersedes it; an unavailable step or a different method does not change it. This context does not grant any permission. A null objective clears earlier saved objectives.\n" +
  '<paseo-agreed-objective version="1">\n';
const END = "\n</paseo-agreed-objective>\n\n";

const snapshot = z
  .object({
    revision: z.number().int().positive(),
    objective: z.string().min(1).max(MAX_LENGTH).nullable(),
  })
  .strict();
export type LeadObjective = z.infer<typeof snapshot>;
export type LeadObjectiveCommand =
  | { kind: "show" }
  | { kind: "set"; objective: string }
  | { kind: "clear" };

export function readLeadObjective(value: unknown): LeadObjective | null {
  return snapshot.safeParse(value).data ?? null;
}

export function parseLeadObjectiveCommand(text: string): LeadObjectiveCommand | undefined {
  const command = /^\/objective(?:\s+([\s\S]+))?$/u.exec(text.trim());
  if (!command) return undefined;
  const argument = command[1]?.trim();
  if (!argument) return { kind: "show" };
  if (argument === "clear") return { kind: "clear" };
  if (argument.length > MAX_LENGTH) throw new Error("Objective exceeds 2,000 characters.");
  return { kind: "set", objective: argument };
}

export function updateLeadObjective(
  current: LeadObjective | null,
  command: Exclude<LeadObjectiveCommand, { kind: "show" }>,
): LeadObjective {
  const objective = command.kind === "set" ? command.objective : null;
  return current?.objective === objective
    ? current
    : snapshot.parse({ revision: (current?.revision ?? 0) + 1, objective });
}

/** Turn context only. JSON encodes newlines so objective text cannot close the envelope. */
export function withLeadObjective(
  prompt: AgentPromptInput,
  objective: LeadObjective | null,
): AgentPromptInput {
  if (!objective) return prompt;
  const prefix = START + JSON.stringify(objective) + END;
  if (typeof prompt === "string") return prefix + prompt;
  const first = prompt.findIndex((block) => block.type === "text");
  return first < 0
    ? [{ type: "text", text: prefix }, ...prompt]
    : prompt.map((block, index) =>
        index === first && block.type === "text" ? { ...block, text: prefix + block.text } : block,
      );
}

export function stripLeadObjective(text: string): string {
  const prefix = [START, START.replace("Neko Agent", "Paseo")].find((value) =>
    text.startsWith(value),
  );
  if (!prefix) return text;
  const end = text.indexOf(END, prefix.length);
  if (end < 0) return text;
  try {
    if (!readLeadObjective(JSON.parse(text.slice(prefix.length, end)))) return text;
    return text.slice(end + END.length);
  } catch {
    return text;
  }
}
