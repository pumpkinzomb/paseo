import { it, expect } from "vitest";
import { parseHeadlines } from "./brief-news.js";
import { calendarEdit, calendarArgs } from "./calendar-brief.js";
it("never turns a missing selection into a permission prompt or all calendars", () => {
  for (const value of [
    null,
    undefined,
    [],
    ["choose"],
    ["--all"],
    "events",
    ["a".repeat(63)],
    Array(129).fill("b".repeat(64)),
  ])
    expect(() => calendarArgs(value)).toThrow();
  expect(calendarArgs("choose")).toEqual(["choose"]);
  const ids = ["a".repeat(64), "b".repeat(64)];
  expect(calendarArgs([...ids, ...ids])).toEqual(["events", ...ids]);
});

it("rejects reversed times, missing event versions and extra write fields", () => {
  const valid = {
    action: "create",
    calendar: "a".repeat(64),
    title: "Check",
    start: 100,
    end: 200,
  };
  expect(calendarEdit.safeParse(valid).success).toBe(true);
  for (const extra of [{ end: 80 }, { action: "update" }, { attendees: ["x"] }, { title: " " }])
    expect(calendarEdit.safeParse({ ...valid, ...extra }).success).toBe(false);
});
it("keeps only known news destinations", () => {
  const sample =
    "<item><title>AI</title><link>https://news.google.com/rss/articles/XYZ?oc=5</link></item>";
  expect(parseHeadlines(sample + sample.replace("news.google.com", "example.com"), 0)).toHaveLength(
    1,
  );
  expect(
    parseHeadlines(JSON.stringify({ hits: [{ title: "News", objectID: "123" }] }), 1)[0]?.url,
  ).toBe("https://news.ycombinator.com/item?id=123");
});
