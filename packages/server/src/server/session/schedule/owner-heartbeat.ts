const MINUTE = 60_000;
const MAX_MINUTES = 24 * 60;
const MAX_RUNS = 100;

export type OwnerHeartbeatIntent = { everyMs: number; objective: string } & (
  | { durationMs: number; maxRuns?: never }
  | { durationMs?: never; maxRuns: number }
);

// Only a complete, standalone instruction is authoritative. Treat discussion,
// forwarded examples, inferred preferences and partial schedules as ordinary chat.
export function parseOwnerHeartbeat(text: string): OwnerHeartbeatIntent | null {
  if (text.length > 1300) return null;
  const instruction = text.trim();
  const korean =
    /^이 (?:세션|리드)에서 (\d{1,3})분마다 (\d{1,4})(분|시간|회)(?: 동안)? +["“]([^"“”\r\n]{1,1000})["”] +(?:확인하도록 )?예약해 ?줘[.!]?$/u.exec(instruction) ??
    /^(?:이 (?:세션|리드)에서 )?(\d{1,3})분마다 (\d{1,4})(분|시간|회)(?: 동안)? +["“]([^"“”\r\n]{1,1000})["”] +(?:확인하도록 )?하트비트(?:를)? (?:만들어|등록해) ?줘[.!]?$/u.exec(instruction);
  const english = /^\/heartbeat every (\d{1,3})m (for (\d{1,4})([mh])|runs (\d{1,3})): ([^\r\n]{1,1000})$/u.exec(instruction);
  if (!korean && !english) return null;
  if (/[\r\n\u0000-\u001f\u007f]/.test(instruction)) return null;
  const interval = Number(korean?.[1] ?? english?.[1]);
  const count = Number(korean?.[2] ?? english?.[3] ?? english?.[5]);
  const unit = korean?.[3] ?? english?.[4] ?? "runs";
  const objective = (korean?.[4] ?? english?.[6] ?? "").trim();
  if (interval < 5 || interval > 120 || count < 1 || !objective) return null;
  const everyMs = interval * MINUTE;
  if (unit === "회" || unit === "runs") {
    if (count > MAX_RUNS || count * interval > MAX_MINUTES) return null;
    return { everyMs, objective, maxRuns: count };
  }
  const minutes = (unit === "시간" || unit === "h") ? count * 60 : count;
  // First wake is after one interval, never immediately on creation.
  if (minutes <= interval || minutes > MAX_MINUTES || Math.ceil(minutes / interval) - 1 > MAX_RUNS) return null;
  return { everyMs, objective, durationMs: minutes * MINUTE };
}
