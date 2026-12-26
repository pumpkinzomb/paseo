import type { DaemonClient } from "@getpaseo/client/internal/daemon-client";

type Row = Awaited<ReturnType<DaemonClient["fetchAgentTimeline"]>>["entries"][number];
export interface ActivityRecord {
  title: string;
  detail: string;
  at: number;
  state: "finished" | "ongoing" | "recent";
}

// A turn ending doesn't prove the work finished. Prefer a short outcome supplied
// by the coordinator, otherwise show the provider's last recorded plan state.
function clean(value: string) {
  return value
    .replace(/\[([^\]]+)\]\([^)]+\)/gu, "$1")
    .replace(/[*`]+/gu, "")
    .replace(/\s+/gu, " ")
    .trim();
}
function parseReport(text: string, at: number): ActivityRecord | undefined {
  const first = text.trim().split("\n", 1)[0].trim();
  const match = /^(✓|✅|◐)\s*\*\*([^*]{2,90})\*\*\s*[—–·-]\s*(.{2,})$/u.exec(first);
  if (!match) return;
  const title = clean(match[2]);
  const detail = clean(match[3]);
  if (!title || !detail) return;
  return { title, detail, at, state: match[1] === "◐" ? "ongoing" : "finished" };
}

interface Turn {
  plan?: ActivityRecord[];
  report?: ActivityRecord;
  note?: string;
  usedTool?: boolean;
  summary?: ActivityRecord;
}
function taskState(task: { status?: string; completed: boolean }): ActivityRecord["state"] {
  if (task.status === "completed" || (!task.status && task.completed)) return "finished";
  return task.status === "in_progress" ? "ongoing" : "recent";
}
function update(turn: Turn, row: Row) {
  const at = Date.parse(row.timestamp);
  if (!Number.isFinite(at)) return;
  const { item } = row;
  if (item.type === "tool_call") {
    turn.report = undefined;
    turn.note = undefined;
    turn.usedTool = true;
    turn.summary = undefined;
  }
  if (item.type === "todo") {
    turn.plan = item.items
      .map(
        (task): ActivityRecord => ({
          title: clean(task.text),
          detail: clean(task.activeForm ?? ""),
          at,
          state: taskState(task),
        }),
      )
      .filter((task) => task.title);
    turn.note = undefined;
    turn.report = undefined;
  }
  if (item.type === "assistant_message" && !item.source) {
    const outcome = parseReport(item.text, at);
    if (outcome) turn.report = outcome;
    const first = item.text.trim().split("\n", 1)[0];
    const heading = /^(?:#{1,4}\s+|\*\*)([^*\n]{3,70})(?:\*\*|$)(.*)$/u.exec(first);
    if (turn.usedTool && heading) {
      const detail = clean(
        heading[2].replace(/^\s*[—–·:-]\s*/u, "") ||
          item.text
            .trim()
            .split("\n")
            .slice(1)
            .find((line) => line.trim()) ||
          "",
      );
      if (detail && !(item.text.trim().split("\n")[1] ?? "").startsWith("```"))
        turn.summary = {
          title: clean(heading[1]),
          detail: detail.slice(0, 180),
          at,
          state: "recent",
        };
    }
    if (first && !first.startsWith("```")) turn.note = clean(first).slice(0, 180);
  }
}

export function recordedWork(rows: Row[]) {
  const turns = new Map<string, Turn>();
  let fallback = "start";
  for (const row of rows) {
    if (row.item.type === "user_message") fallback = String(row.seqStart);
    const key = row.turnId ?? fallback;
    const turn = turns.get(key) ?? {};
    update(turn, row);
    turns.set(key, turn);
  }
  return [...turns.values()].flatMap(({ report, plan, note, summary }) => {
    if (report) return [report];
    if (!plan?.length) return summary ? [summary] : [];
    return plan.map((step, i) => {
      let detail = "";
      if (step.state === "ongoing" && step.detail !== step.title) detail = step.detail;
      if (i === plan.length - 1 && step.state === "finished" && note) detail = note;
      return { ...step, detail };
    });
  });
}

export function activityGroups(records: ActivityRecord[], excluded: string[]) {
  const key = (s: string) => clean(s).normalize("NFKC").toLowerCase();
  const seen = new Set(excluded.map(key));
  const groups: {
    ongoing: ActivityRecord[];
    recent: ActivityRecord[];
    finished: ActivityRecord[];
  } = { ongoing: [], recent: [], finished: [] };
  for (const item of records.toReversed().sort((a, b) => b.at - a.at)) {
    const id = key(item.title);
    if (!id || seen.has(id)) continue;
    seen.add(id);
    if (groups[item.state].length < 8) groups[item.state].push(item);
  }
  return groups;
}
