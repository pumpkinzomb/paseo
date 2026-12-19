import { it, expect } from "vitest";
import { calendarArgs } from "./calendar-brief.js";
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
