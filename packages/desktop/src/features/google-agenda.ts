import { createHash } from "node:crypto";
import { z } from "zod";

import type { CalendarEdit } from "./calendar-brief.js";
export const editScope = "https://www.googleapis.com/auth/calendar.events";
export const scopes = [
  "https://www.googleapis.com/auth/calendar.calendarlist.readonly",
  "https://www.googleapis.com/auth/calendar.events.readonly",
];
export function digest(value: string) {
  return createHash("sha256").update(value).digest("hex");
}
export const accountSchema = z.object({
  name: z.string(),
  credential: z.string(),
  editing: z.boolean().optional(),
  calendars: z.array(
    z.object({ id: z.string(), summary: z.string(), writable: z.boolean().optional() }),
  ),
});
export type Account = z.infer<typeof accountSchema>;
const date = z.object({ dateTime: z.string().optional(), date: z.string().optional() });
const event = z.object({
  id: z.string(),
  etag: z.string().optional(),
  recurringEventId: z.string().optional(),
  eventType: z.string().optional(),
  locked: z.boolean().optional(),
  attendeesOmitted: z.boolean().optional(),
  iCalUID: z.string().optional(),
  status: z.string().optional(),
  summary: z.string().optional(),
  start: date.optional(),
  end: date.optional(),
  attendees: z
    .array(z.object({ self: z.boolean().optional(), responseStatus: z.string().optional() }))
    .optional(),
});
const list = z.object({
  items: z
    .array(
      z.object({
        id: z.string(),
        summary: z.string(),
        primary: z.boolean().optional(),
        accessRole: z.string(),
      }),
    )
    .default([]),
  nextPageToken: z.string().optional(),
});
const page = z.object({ items: z.array(event).default([]), nextPageToken: z.string().optional() });
export function primaryForNewAccount(previous: Set<string>, added: Account) {
  if (previous.has(added.name)) return;
  return options(added)[added.calendars.findIndex((c) => c.id === added.name)]?.id;
}
export function options(account: Account) {
  return account.calendars.map((c) => ({
    id: digest(account.name + "\0" + c.id),
    writable: !!(account.editing && c.writable),
    name: c.summary.slice(0, 500),
    account: account.name.slice(0, 500),
  }));
}
export type Read = (path: string, params: URLSearchParams, scope: string) => Promise<unknown>;
export async function calendars(read: Read) {
  const rows = [];
  const params = new URLSearchParams({
    maxResults: "250",
    fields: "nextPageToken,items(id,summary,primary,accessRole)",
  });
  for (let i = 0; i < 10; i++) {
    const data = list.parse(await read("users/me/calendarList", params, scopes[0]!));
    rows.push(...data.items.filter((c) => ["reader", "writer", "owner"].includes(c.accessRole)));
    if (!data.nextPageToken) {
      const name = rows.find((c) => c.primary)?.id;
      if (!name) throw Error("Primary calendar unavailable");
      return {
        name,
        calendars: rows.map(({ id, summary, accessRole }) => ({
          id,
          summary,
          writable: accessRole === "owner" || accessRole === "writer",
        })),
      };
    }
    params.set("pageToken", data.nextPageToken);
  }
  throw Error("Calendar list incomplete");
}
function stamp(value: z.infer<typeof date> | undefined) {
  return Date.parse(value?.dateTime ?? value?.date + "T00:00:00");
}
function localDay(d: Date) {
  return [
    d.getFullYear(),
    String(d.getMonth() + 1).padStart(2, "0"),
    String(d.getDate()).padStart(2, "0"),
  ].join("-");
}
function declined(row: z.infer<typeof event>) {
  return (
    row.status === "cancelled" ||
    row.attendees?.some((a) => a.self && a.responseStatus === "declined")
  );
}
export async function schedule(
  accounts: Account[],
  selected: string[],
  getRead: (account: Account) => Read,
  now = new Date(),
  resolveVersion?: (version: string, id: string, etag: string) => void,
) {
  const end = new Date(now);
  end.setDate(end.getDate() + 7);
  const missing = new Set(selected);
  const events = [];
  let partial = false;
  const sources = accounts.flatMap((account) => {
    const read = getRead(account);
    return options(account).map(({ id, writable }, index) => ({
      writable,
      calendar: id,
      c: account.calendars[index]!,
      read,
    }));
  });
  for (const { calendar, c, read, writable } of sources) {
    if (!missing.has(calendar)) continue;
    const params = new URLSearchParams({
      timeMin: now.toISOString(),
      timeMax: end.toISOString(),
      maxResults: "500",
      singleEvents: "true",
      orderBy: "startTime",
      fields:
        "nextPageToken,items(id,etag,recurringEventId,eventType,locked,attendeesOmitted,iCalUID,status,summary,start,end,attendees(self,responseStatus))",
    });
    try {
      const data = page.parse(
        await read("calendars/" + encodeURIComponent(c.id) + "/events", params, scopes[1]!),
      );
      missing.delete(calendar);
      if (data.nextPageToken) partial = true;
      for (const row of data.items) {
        if (declined(row)) continue;
        const start = stamp(row.start),
          finish = stamp(row.end);
        if (!(finish > start && finish > now.getTime() && start < end.getTime())) continue;
        const version = writable ? editVersion(calendar, row) : undefined;
        if (version) resolveVersion?.(version, row.id, row.etag!);
        events.push({
          version,
          calendar,
          id: digest((row.iCalUID || calendar + row.id) + "\0" + start),
          title: (row.summary ?? "").slice(0, 500),
          start,
          end: finish,
          allDay: !!row.start?.date,
          day: localDay(new Date(start)),
        });
      }
    } catch {
      partial = true;
    }
  }
  events.sort((a, b) => a.start - b.start);
  return {
    status: "ready",
    events: events.slice(0, 500),
    partial: partial || missing.size > 0 || events.length > 500,
  };
}

function editVersion(calendar: string, row: z.infer<typeof event>) {
  if (
    !row.etag ||
    row.recurringEventId ||
    row.locked ||
    row.attendeesOmitted ||
    row.attendees?.length ||
    row.start?.date ||
    (row.eventType && row.eventType !== "default")
  )
    return;
  return digest(JSON.stringify([calendar, row.id, row.etag]));
}
export async function writeEvent(
  accounts: Account[],
  change: CalendarEdit,
  reader: (account: Account) => Read,
  send: (account: Account, route: string, init: RequestInit) => Promise<void>,
) {
  for (const account of accounts) {
    const index = options(account).findIndex((c) => c.id === change.calendar && c.writable);
    if (index < 0) continue;
    const path = "calendars/" + encodeURIComponent(account.calendars[index]!.id) + "/events";
    const body =
      change.action === "delete"
        ? undefined
        : JSON.stringify({
            summary: change.title,
            start: { dateTime: new Date(change.start).toISOString() },
            end: { dateTime: new Date(change.end).toISOString() },
          });
    if (change.action === "create") return send(account, path, { method: "POST", body });
    const matches: { id: string; etag: string }[] = [];
    await schedule([account], [change.calendar], reader, new Date(), (version, id, etag) => {
      if (version === change.version && /^[a-zA-Z0-9_-]+$/.test(id)) matches.push({ id, etag });
    });
    if (matches.length !== 1) throw Error("Event changed");
    const match = matches[0]!;
    return send(account, path + "/" + match.id, {
      method: change.action === "delete" ? "DELETE" : "PATCH",
      body,
      headers: { "If-Match": match.etag },
    });
  }
  throw Error("Calendar not editable");
}
