import { describe, expect, test } from "vitest";
import {
  LeadContextNoteSchema,
  summarizeLeadAccountUsage,
  summarizeLeadContext,
} from "./lead-context.js";

describe("lead context telemetry", () => {
  test("separates measured remaining context from missing data", () => {
    expect(summarizeLeadContext()).toEqual({
      maxTokens: null,
      usedTokens: null,
      remainingTokens: null,
      usedPct: null,
    });
    expect(
      summarizeLeadContext({ contextWindowUsedTokens: 80, contextWindowMaxTokens: 100 }),
    ).toMatchObject({ remainingTokens: 20, usedPct: 80 });
    expect(
      summarizeLeadContext({ contextWindowUsedTokens: 0, contextWindowMaxTokens: 100 }),
    ).toMatchObject({ remainingTokens: 100, usedPct: 0 });
  });

  test("reports independent quota windows without leaking account labels or provider details", () => {
    const fetchedAt = "2026-11-25T15:00:00.000Z";
    const resetsAt = new Date(Date.now() + 60_000).toISOString();
    const result = summarizeLeadAccountUsage([
      {
        id: "private-account-id",
        account: { label: "private login" },
        sourceId: "codex",
        sourceLabel: "Code subscription",
        fetchedAt,
        report: {
          status: "available",
          windows: [
            { id: "short", label: "Short", remainingPct: 0, resetsAt },
            { id: "week", label: "Week", remainingPct: 42 },
          ],
        },
      },
    ]);
    expect(result[0]).toMatchObject({
      sourceId: "codex",
      fetchedAt,
      windows: [
        { remainingPct: 0, resetsAt },
        { remainingPct: 42, resetsAt: null },
      ],
    });
    expect(JSON.stringify(result)).not.toContain("private");
  });

  test("marks utilization unknown if the cached reset already elapsed", () => {
    const resetsAt = "2000-01-01T00:00:00.000Z";
    const [report] = summarizeLeadAccountUsage([
      {
        id: "a",
        account: {},
        sourceId: "codex",
        sourceLabel: "Codex",
        fetchedAt: resetsAt,
        report: {
          status: "available",
          windows: [{ id: "w", label: "Weekly", remainingPct: 0, resetsAt }],
        },
      },
    ]);
    expect(report?.windows[0]).toMatchObject({ remainingPct: null, resetElapsed: true, resetsAt });
  });

  test("bounds the checkpoint and rejects unexpected input", () => {
    expect(
      LeadContextNoteSchema.safeParse({ progress: "a".repeat(1801), nextStep: "go" }).success,
    ).toBe(false);
    expect(
      LeadContextNoteSchema.safeParse({ progress: "done", nextStep: "go", agentId: "another" })
        .success,
    ).toBe(false);
  });
});
