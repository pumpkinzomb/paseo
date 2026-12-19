import { expect, it } from "vitest";
import { calendars, schedule, options, digest, scopes, type Read } from "./google-agenda.js";
const a = {
  name: "home",
  credential: "",
  calendars: [
    { id: "shared@group", summary: "Team" },
    { id: "ignored", summary: "Other" },
  ],
};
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
  expect(result).toEqual({ name: "me", calendars: [{ id: "me", summary: "Work" }] });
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
