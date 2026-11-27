import { expect, it } from "vitest";
import { UsageReportSchema } from "./messages.js";

it("preserves the native credential refresh hint across the usage protocol", () => {
  const report = {
    status: "unavailable",
    problem: {
      kind: "expired",
      expiresAt: "2026-11-27T00:07:00.000Z",
      refreshedBy: "claude",
      refreshAvailable: true,
    },
  };
  expect(UsageReportSchema.parse(report)).toEqual(report);
  const { refreshAvailable: _optional, ...legacyProblem } = report.problem;
  expect(UsageReportSchema.parse({ ...report, problem: legacyProblem })).toEqual({
    ...report,
    problem: legacyProblem,
  });
});
