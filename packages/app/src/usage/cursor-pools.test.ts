import { describe, expect, it } from "vitest";
import { readCursorPools } from "./cursor-pools";
import type { UsageReportEntry } from "./types";

function fixture(sourceId: string, report: UsageReportEntry["report"]): UsageReportEntry {
  return {
    id: "test",
    sourceId,
    sourceLabel: "Cursor",
    account: {},
    fetchedAt: "2026-01-01T00:00:00Z",
    report,
  };
}

describe("Cursor account pools", () => {
  it("shows reported pools in order, including zero, but does not derive an absent total", () => {
    const entry = fixture("cursor", {
      status: "available",
      windows: [
        { id: "third_party_usage", label: "Third Party", remainingPct: 16 },
        { id: "cursor_usage", label: "Cursor", usedPct: 0 },
        { id: "opus", label: "Opus", usedPct: 79 },
      ],
    });
    expect(readCursorPools(entry).map(({ id, used }) => [id, used])).toEqual([
      ["cursor_usage", 0],
      ["third_party_usage", 84],
    ]);
    expect(readCursorPools({ ...entry, sourceId: "other" })).toEqual([]);
  });

  it("does not infer any percentage from balance-only reports", () => {
    expect(
      readCursorPools(
        fixture("cursor", {
          status: "available",
          windows: [],
          balances: [{ id: "plan_usage", label: "Plan usage", used: 4, limit: 20, unit: "usd" }],
        }),
      ),
    ).toEqual([]);
  });
});
