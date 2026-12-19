import { expect, it } from "vitest";
import { getFirstResponseStatus } from "./first-response-wait";

it("does not mistake old activity or a new user message for a first response", () => {
  expect(
    getFirstResponseStatus("active", [
      { turnId: "old", kind: "tool_call" },
      { turnId: "active", kind: "user_message" },
      { turnId: "active", kind: "notification" },
    ]),
  ).toBe("waiting");
  expect(getFirstResponseStatus(null, [])).toBeNull();
});

it.each(["tool_call", "thought", "todo_list", "compaction"] as const)(
  "shows checking while this turn has %s but no answer",
  (kind) => {
    expect(getFirstResponseStatus("active", [{ turnId: "active", kind }])).toBe("checking");
  },
);

it("stops showing the pre-reply status after the assistant starts its answer", () => {
  expect(
    getFirstResponseStatus("active", [
      { turnId: "active", kind: "tool_call" },
      { turnId: "active", kind: "assistant_message" },
    ]),
  ).toBeNull();
});

it("restarts status for follow-ups sent while an earlier shell call blocks the same turn", () => {
  const user = { turnId: "active", kind: "user_message" } as const;
  const reply = { turnId: "active", kind: "assistant_message" } as const;
  const shell = {
    turnId: "active",
    kind: "tool_call",
    payload: { source: "agent", data: { status: "running", detail: { type: "shell" } } },
  } as const;
  expect(getFirstResponseStatus("active", [user, reply, shell, user, user, user])).toBe("command");
  expect(getFirstResponseStatus("active", [user, reply, { ...shell, turnId: "older" }, user])).toBe(
    "followUp",
  );
  expect(getFirstResponseStatus("active", [user, reply, shell, user, reply])).toBeNull();
  expect(
    getFirstResponseStatus("active", [user, reply, user, { turnId: "active", kind: "thought" }]),
  ).toBe("checking");
});
