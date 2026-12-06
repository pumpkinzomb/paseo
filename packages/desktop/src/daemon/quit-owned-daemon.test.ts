import { describe, expect, it } from "vitest";
import { matchesOwnedQuitDaemon } from "./quit-owned-daemon";

const daemon = {
  pid: 12345,
  startedAt: "2026-12-04T12:00:00.000Z",
  uid: 501,
  listen: "127.0.0.1:6768",
  serverId: "book-local",
};

describe("desktop-owned daemon quit identity", () => {
  it("accepts only a matching local supervisor recorded by the app", () => {
    expect(matchesOwnedQuitDaemon(daemon, { ...daemon }, 501)).toBe(true);
    expect(matchesOwnedQuitDaemon(daemon, null, 501)).toBe(false);
    expect(matchesOwnedQuitDaemon(daemon, daemon, 502)).toBe(false);
  });
  it.each([
    { pid: 456 },
    { uid: 502 },
    { startedAt: "2026-12-04T12:30:00.000Z" },
    { listen: "127.0.0.1:6767" },
    { serverId: "mini" },
  ])("does not stop a replaced or differently scoped instance: %j", (change) => {
    expect(matchesOwnedQuitDaemon(daemon, { ...daemon, ...change }, 501)).toBe(false);
  });
  it("accepts readiness publication only from the very same owned supervisor", () => {
    const starting = { ...daemon, listen: null, serverId: null };
    expect(matchesOwnedQuitDaemon(starting, daemon, 501)).toBe(false);
    expect(matchesOwnedQuitDaemon(starting, daemon, 501, true)).toBe(true);
    expect(matchesOwnedQuitDaemon(starting, { ...daemon, pid: 456 }, 501, true)).toBe(false);
    expect(matchesOwnedQuitDaemon(daemon, { ...daemon, serverId: "other" }, 501, true)).toBe(false);
  });
});
