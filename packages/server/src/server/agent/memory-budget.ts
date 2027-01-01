import { countTokens } from "gpt-tokenizer/encoding/o200k_base";

import type { SessionRole } from "./session-role.js";

// Working handoff evidence only. Durable notes have a separate recall budget.
export const HANDOFF_TURN_TOKENS = 4096;

const policy = {
  worker: { weight: 1, maximum: 8000 },
  lead: { weight: 2, maximum: 16000 },
  coordinator: { weight: 3, maximum: 32000 },
} satisfies Record<SessionRole, { weight: number; maximum: number }>;

// Shared local accounting unit across providers. Never send memories to a counting API.
export function memoryTokenBudget(contextWindow?: number | null, role: SessionRole = "worker") {
  const { weight, maximum } = policy[role];
  if (!contextWindow || contextWindow <= 0 || !Number.isFinite(contextWindow)) return 1024 * weight;
  return Math.min(
    maximum,
    Math.max(512, Math.floor((contextWindow * weight) / 64)),
    Math.floor(contextWindow / 8),
  );
}

export const memoryJSON = (value: unknown) => JSON.stringify(value).replace(/</gu, "\\u003c");
export const memoryTokens = (text: string) => countTokens(text);
export const itemTokens = (value: unknown) => memoryTokens(memoryJSON(value) + ",");

// Keep the goal and final constraints together. Slice by code point so a clipped
// emoji cannot become a lone surrogate. Account for JSON quoting and the gap.
export function memoryExcerpt(text: string, limit: number) {
  if (itemTokens(text) <= limit) return text;
  const points = Array.from(text);
  let low = 0,
    high = points.length - 1;
  let best = "";
  while (low <= high) {
    const size = Math.floor((low + high) / 2);
    const prefix = Math.ceil(size / 2);
    const candidate =
      points.slice(0, prefix).join("") +
      " […] " +
      points.slice(points.length - (size - prefix)).join("");
    if (itemTokens(candidate) > limit) high = size - 1;
    else {
      best = candidate;
      low = size + 1;
    }
  }
  return best;
}
