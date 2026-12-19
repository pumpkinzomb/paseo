import { createHash } from "node:crypto";
import { z } from "zod";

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
  calendars: z.array(z.object({ id: z.string(), summary: z.string() })),
});
export type Account = z.infer<typeof accountSchema>;
const date = z.object({ dateTime: z.string().optional(), date: z.string().optional() });
const event = z.object({
  id: z.string(),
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
export function options(account: Account) {
  return account.calendars.map((c) => ({
    id: digest(account.name + "\0" + c.id),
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
      return { name, calendars: rows.map(({ id, summary }) => ({ id, summary })) };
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
export async function schedule(
  accounts: Account[],
  selected: string[],
  getRead: (account: Account) => Read,
  now = new Date(),
) {
  const end = new Date(now);
  end.setDate(end.getDate() + 7);
  const missing = new Set(selected);
  const events = [];
  let partial = false;
  const sources = accounts.flatMap((account) => {
    const read = getRead(account);
    return options(account).map(({ id }, index) => ({
      calendar: id,
      c: account.calendars[index]!,
      read,
    }));
  });
  for (const { calendar, c, read } of sources) {
    if (!missing.has(calendar)) continue;
    const params = new URLSearchParams({
      timeMin: now.toISOString(),
      timeMax: end.toISOString(),
      maxResults: "500",
      singleEvents: "true",
      orderBy: "startTime",
      fields:
        "nextPageToken,items(id,iCalUID,status,summary,start,end,attendees(self,responseStatus))",
    });
    try {
      const data = page.parse(
        await read("calendars/" + encodeURIComponent(c.id) + "/events", params, scopes[1]!),
      );
      missing.delete(calendar);
      if (data.nextPageToken) partial = true;
      for (const row of data.items) {
        if (
          row.status === "cancelled" ||
          row.attendees?.some((a) => a.self && a.responseStatus === "declined")
        )
          continue;
        const start = stamp(row.start),
          finish = stamp(row.end);
        if (!(finish > start && finish > now.getTime() && start < end.getTime())) continue;
        events.push({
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
