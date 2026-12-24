import { test, expect, onTestFinished } from "vitest";
import { createTempDir, removeTempDir } from "../../../test-utils/temp-dir.js";
import { workReview } from "./work-review.js";
const brief = {
  goal: "Login page",
  baseline: "Inspected existing Form.tsx and tokens",
  direction: "Reuse theme",
  references: ["Login.tsx: use existing fields"],
  visualAssets: "Existing brand image",
  criteria: [
    { kind: "visual", expected: "Logo visible on mobile" },
    { kind: "behavior", expected: "Enter submits" },
  ],
};
async function setup() {
  const home = await createTempDir("work-review-");
  onTestFinished(() => removeTempDir(home));
  return (input: unknown, anchor = "logical") => workReview(home, anchor, input);
}
test("retains original criteria through handoff and reports failed and unverified work", async () => {
  const run = await setup();
  const { id, workerBrief } = await run({ action: "prepare", brief });
  expect(workerBrief).toContain("Logo visible");
  expect((await run({ action: "read" })).id).toBe(id);
  const first = {
    index: 1,
    status: "passed",
    evidence: "Screenshot 1",
    renderedView: "390px login view shows full logo",
  };
  const second = { index: 2, status: "unverified", evidence: "Waiting for service" };
  expect((await run({ action: "verify", id, findings: [first, second] })).pending).toEqual([2]);
  expect((await run({ action: "read", id }, "successor")).state).toBe("needs_revision");
  expect(
    (
      await run(
        {
          action: "verify",
          id,
          findings: [first, { ...second, status: "passed", evidence: "Enter created the session" }],
        },
        "successor",
      )
    ).state,
  ).toBe("verified");
  expect((await run({ action: "prepare", brief: { ...brief, goal: "New request" } })).state).toBe(
    "planned",
  );
  expect((await run({ action: "read", id })).brief).toEqual(brief);
});
test("rejects missing design inputs, duplicate checks, skipped criteria and visual passes without rendered evidence", async () => {
  const run = await setup();
  await expect(
    run({ action: "prepare", brief: { ...brief, visualAssets: undefined } }),
  ).rejects.toThrow("visual");
  const { id } = await run({ action: "prepare", brief });
  const one = { index: 1, status: "passed", evidence: "Code compiles" };
  for (const findings of [[one], [one, one], [one, { ...one, index: 2 }]]) {
    await expect(run({ action: "verify", id, findings })).rejects.toThrow();
  }
  expect((await run({ action: "read", id })).state).toBe("planned");
});
