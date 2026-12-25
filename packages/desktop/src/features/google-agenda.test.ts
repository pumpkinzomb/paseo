import { expect, it } from "vitest";
import {
  primaryForNewAccount,
  writeEvent,
  calendars,
  schedule,
  options,
  digest,
  scopes,
  type Read,
} from "./google-agenda.js";
const a = {
  name: "home",
  credential: "",
  calendars: [
    { id: "shared@group", summary: "Team" },
    { id: "ignored", summary: "Other" },
  ],
};
it("selects only the new account primary and preserves choices on reauthentication", () => {
  const account = { ...a, name: "ignored" };
  expect(primaryForNewAccount(new Set(), account)).toBe(options(account)[1]?.id);
  expect(primaryForNewAccount(new Set(["ignored"]), account)).toBeUndefined();
  expect(primaryForNewAccount(new Set(), a)).toBeUndefined();
});
const b = { ...a, name: "work" };
const ids = [a, b].map((account) => options(account)[0]!.id);
const now = new Date("2026-03-10T09:00:00Z");
it("uses the primary account across list pages and skips free/busy only", async () => {
  const result = await calendars(async (_, params, scope) => {
    expect(scope).toBe(scopes[0]);
    return params.has("pageToken")
      ? { items: [{ id: "me", primary: true, summary: "Work", accessRole: "owner" }] }
      : {
          items: [{ id: "no", summary: "Private", accessRole: "freeBusyReader" }],
          nextPageToken: "second",
        };
  });
  expect(result).toEqual({
    name: "me",
    calendars: [{ id: "me", summary: "Work", writable: true }],
  });
});
it("keeps one account working when another expires and never requests unselected events", async () => {
  expect(ids[0]).not.toBe(ids[1]);
  const calls: string[] = [];
  const event = {
    id: "a",
    iCalUID: "uid",
    start: { dateTime: "2026-03-10T10:00:00Z" },
    end: { dateTime: "2026-03-10T11:00:00Z" },
  };
  const read: Read = async (path, params, scope) => {
    calls.push(path);
    expect(params.get("singleEvents")).toBe("true");
    expect(scope).toBe(scopes[1]);
    return {
      items: [
        event,
        { ...event, status: "cancelled" },
        { ...event, attendees: [{ self: true, responseStatus: "declined" }] },
        { id: "day", start: { date: "2026-03-11" }, end: { date: "2026-03-12" } },
      ],
    };
  };
  const result = await schedule(
    [a, b],
    ids,
    (account) =>
      account === a
        ? async () => {
            throw Error("offline");
          }
        : read,
    now,
  );
  expect(calls).toEqual(["calendars/shared%40group/events"]);
  expect(result.partial).toBe(true);
  expect(result.events).toHaveLength(2);
  expect(result.events[0]?.id).toBe(digest("uid\0" + Date.parse(event.start.dateTime)));
  expect(result.events[1]?.day).toBe("2026-03-11");
});

it("creates, updates and deletes only matching editable events with preconditions", async () => {
  const writable = { ...a, editing: true, calendars: [{ ...a.calendars[0]!, writable: true }] };
  const start = Date.now() + 3600000;
  const end = start + 3600000;
  const row = {
    id: "event123",
    etag: "revision",
    start: { dateTime: new Date(start).toISOString() },
    end: { dateTime: new Date(end).toISOString() },
  };
  const read: Read = async () => ({
    items: [
      row,
      { ...row, id: "meeting", attendees: [{ self: true }] },
      { ...row, id: "instance", recurringEventId: "parent" },
    ],
  });
  const feed = await schedule([writable], [ids[0]!], () => read);
  const version = feed.events[0]!.version!;
  expect(version).toHaveLength(64);
  expect(feed.events.filter((item) => item.version)).toHaveLength(1);
  const calls: RequestInit[] = [];
  const send = async (_: unknown, path: string, init: RequestInit) => {
    expect(path).toContain("calendars/shared%40group/events");
    calls.push(init);
  };
  const payload = { calendar: ids[0]!, title: "Meeting", start, end };
  await writeEvent([writable], { ...payload, action: "create" }, () => read, send);
  await writeEvent([writable], { ...payload, action: "update", version }, () => read, send);
  const remove = { action: "delete" as const, calendar: ids[0]!, version };
  await writeEvent([writable], remove, () => read, send);
  expect(calls.map((i) => i.method)).toEqual(["POST", "PATCH", "DELETE"]);
  expect(calls[1]?.headers).toEqual({ "If-Match": "revision" });
  expect(calls[2]?.body).toBeUndefined();
  row.etag = "changed";
  await expect(writeEvent([writable], remove, () => read, send)).rejects.toThrow("changed");
  await expect(writeEvent([a], remove, () => read, send)).rejects.toThrow("not editable");
  expect(calls).toHaveLength(3);
});
