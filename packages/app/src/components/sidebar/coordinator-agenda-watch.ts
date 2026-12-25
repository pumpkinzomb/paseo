import { dayMs, delivered, repeated, type Delivered } from "./coordinator-discovery";
import type { Overview } from "./coordinator-overview";
import { z } from "zod";
import { calendarResult, dayKey, organizeEvents, type AgendaPrefs } from "./coordinator-agenda";

const minute = 60_000;
export const watchState = z.object({
  checked: z.number(),
  discoveries: z.array(delivered).max(12).optional(),
  preferences: z.string().optional(),
  followUp: z.string().optional(),
  followAttempts: z.number().optional(),
  next: z.number(),
  morning: z.string(),
  attempts: z.number().optional(),
  sent: z.array(z.object({ id: z.string(), start: z.number() })),
  issues: z.array(z.enum(["mac", "google", "history", "notification", "overview"])),
});
export type WatchState = z.infer<typeof watchState>;
export interface Digest {
  incomplete?: WatchState["issues"];
  overview?: Overview;
  soon: number;
  today: number;
  tasks: number;
  morning: boolean;
}
type CalendarRead = (selection: string[]) => Promise<unknown>;
export interface Checks {
  overview?: (previous: Delivered[]) => Promise<Overview>;
  mac?: CalendarRead;
  google?: CalendarRead;
  due: (day: string) => Promise<{ count: number; appointments: WatchState["sent"] }>;
  current: () => Promise<boolean>;
  notify: (digest: Digest) => Promise<boolean>;
  save: (state: WatchState) => Promise<void>;
}
async function eventsFor(read: CalendarRead | undefined, ids: string[]) {
  if (!ids.length) return { events: [], partial: false };
  try {
    const data = calendarResult.parse(await read?.(ids));
    return data;
  } catch {
    return { events: [], partial: true };
  }
}
export function hasSources(prefs: AgendaPrefs) {
  return !!(
    prefs.calendars.length ||
    prefs.google.length ||
    prefs.history ||
    prefs.overview ||
    prefs.news
  );
}
function morningDue(now: Date, last?: WatchState) {
  return now.getHours() >= 8 && now.getHours() < 20 && last?.morning !== dayKey(now);
}
function attemptsToday(now: Date, last?: WatchState) {
  return last && dayKey(new Date(last.checked)) === dayKey(now) ? (last.attempts ?? 0) : 0;
}
function beginCheck(now: number, last?: WatchState) {
  const state: WatchState = {
    followUp: last?.followUp,
    followAttempts:
      last && dayKey(new Date(last.checked)) === dayKey(new Date(now))
        ? (last.followAttempts ?? 0)
        : 0,
    attempts: attemptsToday(new Date(now), last),
    checked: now,
    discoveries: last?.discoveries?.filter((d) => now - d.at < 30 * dayMs),
    next: now + 5 * minute,
    morning: last?.morning ?? "",
    sent: (last?.sent ?? []).filter((item) => item.start > now),
    issues: [],
  };
  return state;
}
function waiting(last: WatchState | undefined, now: number) {
  return last && last.checked <= now && last.next > now;
}
async function readCalendarEvents(
  prefs: AgendaPrefs,
  checks: Checks,
  state: WatchState,
  now: number,
) {
  const [local, cloud] = await Promise.all([
    eventsFor(checks.mac, prefs.calendars),
    eventsFor(checks.google, prefs.google),
  ]);
  if (local.partial) state.issues.push("mac");
  if (cloud.partial) state.issues.push("google");
  return organizeEvents(
    [...local.events, ...cloud.events],
    [...prefs.calendars, ...prefs.google],
    now,
  );
}
export async function checkAgenda(
  prefs: AgendaPrefs,
  last: WatchState | undefined,
  checks: Checks,
  now = Date.now(),
) {
  if (!prefs.reminders || !hasSources(prefs)) return;
  if (waiting(last, now)) return last;
  const date = new Date(now);
  const day = dayKey(date);
  const morning = morningDue(date, last) && attemptsToday(date, last) < 3;
  const state = beginCheck(now, last);
  const events = await readCalendarEvents(prefs, checks, state, now);
  const follow = followDue(prefs, state, date, day, morning);
  const due = prefs.history ? await dueCount(checks, state, day) : undefined;
  const soon = upcoming(events, due?.appointments ?? [], state, now);
  const today = events.filter((e) => e.day === day).length;
  const tasks = morning || follow ? (due?.count ?? 0) : 0;
  if (!(await checks.current())) return;
  const extra = morning ? await collectOverview(checks, state) : undefined;
  const digest: Digest = {
    morning: (morning && hasUpdates(today, tasks, extra)) || (follow && tasks > 0),
    today: follow ? 0 : today,
    tasks,
    soon: soon.length,
  };
  includeSources(state, digest, extra, morning);
  await sendDigest({ state, checks, digest, soon, day, follow, morning, hasHistory: !!due, date });
  await checks.save(state);
  return state;
}

function followDue(
  prefs: AgendaPrefs,
  state: WatchState,
  date: Date,
  day: string,
  morning: boolean,
) {
  return (
    prefs.history &&
    !morning &&
    state.morning === day &&
    date.getHours() >= 17 &&
    date.getHours() < 20 &&
    state.followUp !== day &&
    (state.followAttempts ?? 0) < 3
  );
}
function upcoming(
  events: ReturnType<typeof organizeEvents>,
  appointments: WatchState["sent"],
  state: WatchState,
  now: number,
) {
  return [...events.filter((e) => !e.allDay), ...appointments].filter(
    (e) =>
      e.start > now &&
      e.start <= now + 15 * minute &&
      !state.sent.some((item) => item.id === e.id && item.start === e.start),
  );
}
async function sendDigest({
  state,
  checks,
  digest,
  soon,
  day,
  follow,
  morning,
  hasHistory,
  date,
}: {
  state: WatchState;
  checks: Checks;
  digest: Digest;
  soon: WatchState["sent"];
  day: string;
  follow: boolean;
  morning: boolean;
  hasHistory: boolean;
  date: Date;
}) {
  const previousFollowUp = state.followUp;
  if (follow) state.followAttempts = (state.followAttempts ?? 0) + 1;
  if ((follow || (morning && date.getHours() >= 17)) && hasHistory) state.followUp = day;
  if (digest.morning || digest.soon) {
    const rejected = await deliver(state, checks, digest, soon, day);
    if (rejected) state.followUp = previousFollowUp;
  }
  if (morning && !state.issues.length) state.morning = day;
}
function includeSources(
  state: WatchState,
  digest: Digest,
  extra: Overview | undefined,
  morning: boolean,
) {
  if (extra) digest.overview = extra;
  if (state.issues.length) digest.incomplete = [...state.issues];
  if (morning) state.attempts = (state.attempts ?? 0) + 1;
}
async function dueCount(checks: Checks, state: WatchState, day: string) {
  if (!(await checks.current())) return;
  try {
    return await checks.due(day);
  } catch {
    state.issues.push("history");
    return;
  }
}
function hasUpdates(today: number, tasks: number, data?: Overview) {
  return !!(today || tasks || data?.mail || data?.news || data?.approvals || data?.running);
}
async function collectOverview(checks: Checks, state: WatchState) {
  if (!checks.overview) return;
  try {
    const previous = state.discoveries ?? [];
    const info = await checks.overview(previous);
    if (info.pick && repeated(info.pick.item, previous))
      return { ...info, pick: undefined, news: 0 };
    if (info.partial) state.issues.push("overview");
    return info;
  } catch {
    state.issues.push("overview");
    return;
  }
}
async function deliver(
  state: WatchState,
  checks: Checks,
  digest: Digest,
  soon: WatchState["sent"],
  day: string,
) {
  // Reserve before IPC. A crash after display must not replay the notification.
  const previous = state.morning;
  const before = state.discoveries;
  const pick = digest.overview?.pick;
  if (pick) state.discoveries = [{ ...pick, at: state.checked }, ...(before ?? [])].slice(0, 12);
  if (digest.morning) state.morning = day;
  const count = state.sent.length;
  for (const { id, start } of soon) state.sent.push({ id, start });
  await checks.save(state);
  const current = await checks.current().catch(() => false);
  if (!current) {
    state.discoveries = before;
    state.morning = previous;
    state.sent.length = count;
    state.next = 0;
    state.attempts = Math.max(0, (state.attempts ?? 0) - 1);
    state.issues.push("notification");
    return true;
  }
  try {
    if (await checks.notify(digest)) return false;
    state.discoveries = before;
    state.morning = previous;
    state.sent.length = count;
  } catch {
    // Delivery unknown. Keep the reservation.
    state.issues.push("notification");
    return false;
  }
  state.issues.push("notification");
  return true;
}
