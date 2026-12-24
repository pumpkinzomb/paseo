import { createHash, randomUUID } from "node:crypto";
import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { z } from "zod";
import { writePrivateFileAtomic } from "../../private-files.js";

const text = z.string().trim().min(1).max(480);
const kind = z.enum(["visual", "behavior", "source", "other"]);
const brief = z.strictObject({
  goal: text,
  baseline: text.describe(
    "Actual existing code, screen, document or data inspected, including paths.",
  ),
  references: z
    .array(text)
    .min(1)
    .max(6)
    .describe(
      "Relevant prior work or external references and what to adopt. Never include secrets.",
    ),
  direction: text.describe("Decision, constraints and relevant user preferences."),
  visualAssets: text
    .optional()
    .describe("For visual work: inspected components, images and assets to reuse or create."),
  criteria: z
    .array(z.strictObject({ kind, expected: text }))
    .min(1)
    .max(8),
});
const finding = z.strictObject({
  index: z.number().int().min(1).max(8),
  status: z.enum(["passed", "failed", "unverified"]),
  evidence: text.describe(
    "Concrete observation, artifact or reason verification is still missing.",
  ),
  renderedView: text
    .optional()
    .describe(
      "For visual passes: inspected screenshot or rendered page with viewport and observed result.",
    ),
});
const findings = z.array(finding).min(1).max(8);
const id = z.string().regex(/^[a-f0-9]{64}$/);
export const workReviewInput = z.strictObject({
  action: z.enum(["prepare", "read", "verify"]),
  id: id.optional(),
  brief: brief.optional(),
  findings: findings.optional(),
});
const saved = z.strictObject({
  id,
  brief,
  findings: findings.optional(),
  updatedAt: z.iso.datetime(),
});
export const workReviewOutput = {
  id,
  brief,
  findings: findings.optional(),
  updatedAt: z.iso.datetime(),
  state: z.enum(["planned", "needs_revision", "verified"]),
  pending: z.array(z.number()),
  workerBrief: z.string(),
};
type WorkBrief = z.infer<typeof brief>;
function digest(value: string) {
  return createHash("sha256").update(value).digest("hex");
}
function validatePlan(plan: WorkBrief) {
  const checks = plan.criteria;
  if (new Set(checks.map((c) => c.expected)).size !== checks.length)
    throw Error("Use distinct acceptance criteria");
  if (Boolean(plan.visualAssets) !== checks.some((c) => c.kind === "visual"))
    throw Error("Pair visual assets with at least one rendered visual check");
}
function validateResults(plan: WorkBrief, results: z.infer<typeof findings>) {
  const indices = new Set(results.map((r) => r.index));
  if (
    results.length !== plan.criteria.length ||
    indices.size !== results.length ||
    Math.max(...indices) > results.length
  )
    throw Error("Report each original criterion exactly once, using unverified for missing checks");
  for (const r of results) {
    if (r.status === "passed" && plan.criteria[r.index - 1].kind === "visual" && !r.renderedView)
      throw Error("Inspect the rendered result before passing a visual criterion");
  }
}
function describe(record: z.infer<typeof saved>) {
  const { brief: plan, findings: checks } = record;
  const pending = plan.criteria
    .map((_, i) => i + 1)
    .filter((i) => !checks?.some((r) => r.index === i && r.status === "passed"));
  const workerBrief = [
    plan.goal,
    plan.baseline,
    ...plan.references,
    plan.direction,
    plan.visualAssets,
    ...plan.criteria.map((c, i) => i + 1 + ". " + c.expected),
  ]
    .filter(Boolean)
    .join("\n");
  let state = "planned";
  if (checks) state = pending.length ? "needs_revision" : "verified";
  return {
    ...record,
    pending,
    workerBrief,
    state,
  };
}

// Scope discovery to the logical lead. A known ID can be handed to a successor
// on this host. A changed goal or acceptance criterion always yields a new ID.
export async function workReview(home: string, anchor: string, raw: unknown) {
  const input = workReviewInput.parse(raw);
  const root = join(home, "work-reviews-v1");
  const latest = join(root, "sessions", digest(anchor) + ".json");
  if (input.action === "prepare") {
    if (!input.brief || input.id || input.findings) throw Error("Prepare with a brief only");
    validatePlan(input.brief);
    const key = digest(JSON.stringify([anchor, input.brief, randomUUID()]));
    const path = join(root, "plans", key + ".json");
    const record = { id: key, brief: input.brief, updatedAt: new Date().toISOString() };
    await writePrivateFileAtomic(path, JSON.stringify(record));
    await writePrivateFileAtomic(latest, JSON.stringify(key));
    return describe(record);
  }
  if (input.brief) throw Error("Prepare a new plan to change criteria");
  if (input.action === "verify" && (!input.id || !input.findings))
    throw Error("Verify requires the original ID and findings");
  const key = input.id ?? id.parse(JSON.parse(await readFile(latest, "utf8")));
  const path = join(root, "plans", key + ".json");
  const record = saved.parse(JSON.parse(await readFile(path, "utf8")));
  if (record.id !== key) throw Error("Work review mismatch");
  if (input.action === "read") return describe(record);
  const results = findings.parse(input.findings);
  validateResults(record.brief, results);
  const next = { ...record, findings: results, updatedAt: new Date().toISOString() };
  await writePrivateFileAtomic(path, JSON.stringify(next));
  return describe(next);
}
