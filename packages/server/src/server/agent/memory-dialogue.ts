import { memoryExcerpt } from "./memory-budget.js";

export interface DialogueCue {
  request: string;
  reply?: string;
  at: number;
  followup: boolean;
}

// Recency can break ties. It cannot veto older evidence.
export function recency(at: number, now: number) {
  return Number.isFinite(at) ? 1 / (1 + Math.max(0, now - at) / (30 * 86400000)) : 0;
}

export function ordinal(text: string) {
  const match = text.match(/([1-9])\s*번|([첫두세네])\s*번째/u);
  if (!match) return;
  return match[1] ? Number(match[1]) : "첫두세네".indexOf(match[2]) + 1;
}

export function selectedLine(reply: string, choice: number) {
  const lines = reply.split(/\n/u).map((line) => line.trim().replace(/^[-*# ]+/u, ""));
  const options = lines.flatMap((line) => {
    const m = line.match(/^([1-9])(?:번[.:)]?|[.):])\s*(.+)$/u);
    return m ? [{ number: Number(m[1]), text: m[2] }] : [];
  });
  if (options.length < 2 || !options.every((o, i) => o.number === i + 1)) return;
  return options[choice - 1]?.text;
}

// Local retrieval cues only. Never concatenate this into the user's message
// or use an assistant suggestion as a memory write or an authorization.
export function dialogueQuery(
  query: string,
  cues: DialogueCue[],
  fallback?: string,
  now = Date.now(),
) {
  const choice = ordinal(query);
  const candidates = cues.flatMap(({ request, reply, at, followup }, index) => {
    const selected = choice && reply ? selectedLine(reply, choice) : undefined;
    const text = [followup ? undefined : request, selected ?? reply].filter(Boolean).join("\n");
    if (!text) return [];
    const score =
      (selected ? 4 : 0) +
      (reply ? 1 : 0) +
      (followup ? 0 : 1) +
      1 / (index + 1) +
      recency(at, now);
    return [{ text, score, selected, index, followup }];
  });
  const ranked = candidates.sort((a, b) => b.score - a.score);
  const best = ranked[0];
  if (!best) return fallback ? query + "\n" + memoryExcerpt(fallback, 192) : query;
  // A chain of short replies may carry the result in one turn and the
  // task in another. Don't merge two unrelated substantive topics.
  const bridge =
    !best.selected &&
    ranked.find(
      (c) =>
        c.index !== best.index &&
        (best.followup ? !c.followup : c.followup && c.index < best.index),
    );
  return [query, memoryExcerpt(best.text, 192), bridge && memoryExcerpt(bridge.text, 96)]
    .filter(Boolean)
    .join("\n");
}
