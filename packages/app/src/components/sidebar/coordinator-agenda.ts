import { recordedWork, type ActivityRecord } from "./coordinator-activity";
import { z } from "zod";
import type { DaemonClient } from "@getpaseo/client/internal/daemon-client";
import type { AssistantConversation } from "@getpaseo/protocol/messages";

export const agendaChanged = "neko-agenda-changed";
const id = z.string().regex(/^[0-9a-f]{64}$/);
const label = z.string().max(1000);
export const calendarList = z.object({
  status: z.literal("ready"),
  calendars: z.array(
    z.object({ id, name: label, account: label, writable: z.boolean().optional() }),
  ),
});
export const googleList = calendarList.extend({
  accounts: z.array(label),
  failed: z.array(label),
  addedPrimary: id.optional(),
});
const eventSchema = z.object({
  id,
  title: label,
  version: id.optional(),
  calendar: id,
  allDay: z.boolean(),
  start: z.number(),
  end: z.number(),
  day: z.string().regex(/^\d{4}-\d{2}-\d{2}$/),
});
export const calendarResult = z.object({
  status: z.literal("ready"),
  partial: z.boolean(),
  events: z.array(eventSchema).max(500),
});
export const agendaKey = (serverId: string, logicalId: string) =>
  JSON.stringify(["neko.agenda.v1", serverId, logicalId]);
export const agendaPrefs = z.object({
  news: z.boolean().optional(),
  mutedTopics: z.array(z.string().max(220)).max(40).optional(),
  likedTopics: z.array(z.string().max(220)).max(40).optional(),
  interests: z.string().max(240).optional(),
  overview: z.boolean().optional(),
  reminders: z.boolean().default(true),
  calendars: z.array(id).max(128),
  google: z.array(id).max(128).default([]),
  history: z.boolean(),
  reopened: z.array(z.string().max(360)).max(500).optional(),
  done: z.array(z.string().max(360)).max(500),
});
export type AgendaPrefs = z.infer<typeof agendaPrefs>;
// Only a missing record gets first-run defaults. Keep explicit opt-outs.
export function readAgendaPrefs(raw: string | null) {
  return agendaPrefs.parse(
    raw === null
      ? { history: true, overview: true, news: true, calendars: [], done: [] }
      : JSON.parse(raw),
  );
}

export type CalendarOption = z.infer<typeof calendarList>["calendars"][number];
type Event = z.infer<typeof eventSchema>;
export function organizeEvents(input: Event[], selection: string[], now: number) {
  const selected = new Set(selection);
  const unique = new Map<string, Event>();
  for (const event of input) {
    if (!selected.has(event.calendar) || event.end <= now || event.end <= event.start) continue;
    const previous = unique.get(event.id);
    if (!previous || (!previous.version && event.version)) unique.set(event.id, event);
  }
  const events = [...unique.values()].sort((a, b) => a.start - b.start);
  return events.map((event) => ({
    id: event.id,
    title: event.title,
    version: event.version,
    day: event.day,
    calendar: event.calendar,
    allDay: event.allDay,
    start: event.start,
    end: event.end,
    conflict:
      !event.allDay &&
      events.some(
        (other) =>
          !other.allDay && other !== event && other.start < event.end && event.start < other.end,
      ),
  }));
}

export interface Message {
  id: string;
  at: number;
  text: string;
  assistant: boolean;
}
export interface Commitment extends Message {
  due: string;
  topic: string;
}
export function dayKey(date: Date) {
  return [
    date.getFullYear(),
    String(date.getMonth() + 1).padStart(2, "0"),
    String(date.getDate()).padStart(2, "0"),
  ].join("-");
}
const explicit =
  /(?:^|\s)(?:(20\d\d)[./-]|(20\d\d)년\s*)?(\d{1,2})(?:월\s*|[./-])(\d{1,2})일?(?!\d)/u;
const relative = /오늘|내일|모레|\b(?:today|tomorrow|tonight)\b/iu;
function dateOf(text: string, at: number) {
  const date = new Date(at);
  const fixed = text.match(explicit);
  if (fixed) {
    const [, year, localYear, m, d] = fixed;
    const y = Number(year || localYear || date.getFullYear());
    const target = new Date(y, Number(m) - 1, Number(d));
    if (target.getDate() !== Number(d) || target.getMonth() !== Number(m) - 1) return null;
    if (!year && !localYear && date.getMonth() === 11 && target.getMonth() === 0)
      target.setFullYear(y + 1);
    return dayKey(target);
  }
  const when = text.match(relative)?.[0];
  if (!when) return null;
  let offset = 0;
  if (when === "모레") offset = 2;
  if (/내일|tomorrow/iu.test(when)) offset = 1;
  date.setDate(date.getDate() + offset);
  return dayKey(date);
}
const closed =
  /(?:완료(?:\s*처리해\s*줘|했어|함|됨|했다|했습니다|됐어|됐습니다|로\s*표시해\s*줘)?|취소(?:했어|함|됨|했다)?|끝났어|끝냈어|마쳤어|보냈어|처리했어|제출했어|회신했어|\b(?:done|completed|cancelled|canceled|already sent|submitted))\s*[.!。]*$/iu;
const cancelled = /취소|cancelled|canceled/iu;
const promised =
  /해야|까지|할게|할께|하겠습|드릴게|보낼게|약속했|마감|\b(?:i will|i’ll|i'll|i need to|i have to|due by|deadline)\b/iu;
const action =
  /약속|병원|진료|면접|일정|상담|자료|보고서|문서|회의|미팅|제출|공유|검토|회신|메일|발송|예약|확인|신청|준비|연락|전달|배포|업데이트|\b(?:send|submit|reply|review|report|slides|prepare|meeting|proposal|confirm|book|share|call|deploy)\b/iu;
const ignore =
  /[?\n\r？"“”<>]|https?:|@|비밀번호|계좌|토큰|암호|주소|카드번호|password|secret|token|key\s*[:=]|sk-|ghp_|\d{7,}|미정|가능하면|할까|안\s*했|못\s*했|하지\s*마|아직|(?:\bmaybe|\bif|\bmight|\bnot)\b/iu;
function topicOf(text: string) {
  return text
    .toLowerCase()
    .replace(explicit, " ")
    .replace(relative, " ")
    .replace(
      /까지|내가|제가|우리|오늘|이미|오전|오후|\d+시(?:\s*\d+분)?|(?:을|를|은|는|에|도)(?=\s)|\b(?:i|will|already|the|a|by|tomorrow|completed|canceled|cancelled)\b/gu,
      " ",
    )
    .replace(
      /(?:완료|취소|처리|마쳤|보냈|보낼|할게|했어|하겠|해야|드릴게|했습|할께|할래|했음).*$/u,
      "",
    )
    .replace(/[^\p{L}\p{N}]/gu, "");
}
export interface FinishedCommitment extends Commitment {
  closedBy?: string;
}
function matchClosed(tasks: Map<string, Commitment>, message: Message, done: Set<string>) {
  const text = message.text.trim();
  if (
    /안\s*끝|못\s*끝|미완료|안\s*완료|못\s*완료|예정|않|미처|아니|아님|before|pending/iu.test(text)
  )
    return;
  const when = dateOf(text, message.at);
  const topic = topicOf(
    text
      .replace(closed, "")
      .trim()
      .replace(/^(?:아까|방금|그)\s+/u, "")
      .replace(/[은는을를]$/u, ""),
  );
  if (topic.length < 2) return;
  const matches = [...tasks.values()].filter(
    (task) =>
      !done.has(task.id) &&
      (!when || task.due === when) &&
      (task.topic === topic || (!message.assistant && task.topic.endsWith(topic))),
  );
  return matches.length === 1 ? matches[0] : undefined;
}
export function commitments(
  input: Message[],
  done: string[],
  now: number,
  reopened: string[] = [],
) {
  return commitmentState(input, done, now, reopened).pending;
}
export function commitmentState(
  input: Message[],
  done: string[],
  now: number,
  reopened: string[] = [],
) {
  const completed = new Map<string, FinishedCommitment>();
  const ignored = new Set(reopened);
  const tasks = new Map<string, Commitment>();
  const earliest = new Date(now);
  earliest.setDate(earliest.getDate() - 3);
  const cutoff = dayKey(earliest);
  const dismissed = new Set(done);
  for (const message of [...input].sort((a, b) => a.at - b.at)) {
    const text = message.text.trim();
    if (!Number.isFinite(message.at) || message.at > now || text.length > 220 || ignore.test(text))
      continue;
    if (closed.test(text)) {
      const task = matchClosed(tasks, message, dismissed);
      if (task && !ignored.has(message.id)) {
        tasks.delete(task.topic);
        if (!cancelled.test(text)) completed.set(task.id, { ...task, closedBy: message.id });
      }
      continue;
    }
    if (!action.test(text)) continue;
    const topic = topicOf(text);
    if (topic.length < 2) continue;
    const due = dateOf(text, message.at);
    if (
      !due ||
      !(
        promised.test(text) ||
        /(?:알려줘|챙겨줘|리마인드|잊지마|remind me)/iu.test(text) ||
        (/(?:회의|미팅|예약|약속|meeting)/iu.test(text) && appointmentTime(text, due) !== undefined)
      )
    )
      continue;
    tasks.set(topic, { ...message, topic, due });
  }
  for (const task of tasks.values()) if (dismissed.has(task.id)) completed.set(task.id, task);
  return {
    pending: [...tasks.values()]
      .filter((task) => !dismissed.has(task.id) && task.due >= cutoff)
      .sort((a, b) => a.due.localeCompare(b.due)),
    completed: [...completed.values()]
      .filter((task) => task.due >= cutoff)
      .sort((a, b) => b.at - a.at),
  };
}

export function appointmentTime(text: string, day: string) {
  const match =
    /(?:^|\s)(오전|오후)?\s*(\d{1,2})(?::(\d{2})|시(?:\s*(\d{1,2})분|(\s*반))?)(?!\d)/u.exec(text);
  if (!match) return;
  let hour = Number(match[2]);
  const minute = Number(match[3] ?? match[4] ?? (match[5] ? 30 : 0));
  if (minute > 59 || hour > 23 || (match[1] && (hour < 1 || hour > 12))) return;
  if (match[1]) hour = (hour % 12) + (match[1] === "오후" ? 12 : 0);
  const when = new Date(day + "T00:00:00");
  when.setHours(hour, minute);
  if (when.getHours() === hour && dayKey(when) === day) return when.getTime();
}

export function relatedTasks(title: string, day: string, tasks: Commitment[]) {
  const terms = title.toLowerCase().match(/[\p{L}\p{N}]{2,}/gu) ?? [];
  const specific = terms.filter(
    (word) =>
      ![
        "미팅",
        "회의",
        "준비",
        "meeting",
        "sync",
        "review",
        "데일리",
        "주간",
        "daily",
        "team",
        "the",
      ].includes(word),
  );
  return tasks.filter(
    (task) => task.due === day && specific.some((word) => task.topic.includes(word)),
  );
}

export async function readCommitments(
  client: Pick<DaemonClient, "fetchAgentTimeline">,
  conversation: AssistantConversation,
) {
  const messages: Message[] = [];
  const work: ActivityRecord[] = [];
  const segments = conversation.segments.slice(-6);
  let partial = segments.length !== conversation.segments.length;
  for (const { agentId } of segments) {
    const page = await client.fetchAgentTimeline(agentId, {
      direction: "tail",
      limit: 240,
      storedOnly: true,
      timeout: 10000,
    });
    if (page.agentId !== agentId || page.staleCursor) throw Error("History unavailable");
    if (page.agent?.archivedAt) {
      if (agentId === conversation.activeAgentId) throw Error("History unavailable");
      partial = true;
      continue;
    }
    partial ||= !!(page.hasOlder || page.gap);
    work.push(...recordedWork(page.entries));
    for (const row of page.entries) {
      const { item } = row;
      if (item.type !== "user_message" && item.type !== "assistant_message") continue;
      if (item.source || item.text.trimStart().startsWith("/")) continue;
      messages.push({
        id: agentId + ":" + (item.messageId || page.epoch + ":" + row.seqStart),
        at: Date.parse(row.timestamp),
        text: item.text,
        assistant: item.type === "assistant_message",
      });
    }
  }
  return { messages, partial, work };
}
