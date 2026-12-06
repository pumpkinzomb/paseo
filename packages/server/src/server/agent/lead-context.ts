import type { UsageReportEntry } from "@getpaseo/protocol/messages";
import { z } from "zod";

export const LeadContextNoteSchema = z
  .object({
    progress: z.string().trim().min(1).max(1800),
    nextStep: z.string().trim().min(1).max(600),
  })
  .strict();
export type LeadContextNote = z.infer<typeof LeadContextNoteSchema>;

export const LeadContextCheckpointSchema = LeadContextNoteSchema.extend({
  savedAt: z.iso.datetime(),
  sessionId: z.string().min(1),
}).strict();
export type LeadContextCheckpoint = z.infer<typeof LeadContextCheckpointSchema>;

export function summarizeLeadContext(usage?: {
  contextWindowUsedTokens?: number | null;
  contextWindowMaxTokens?: number | null;
}) {
  const used = usage?.contextWindowUsedTokens;
  const max = usage?.contextWindowMaxTokens;
  const usedTokens = typeof used === "number" && Number.isFinite(used) && used >= 0 ? used : null;
  const maxTokens = typeof max === "number" && Number.isFinite(max) && max > 0 ? max : null;
  return {
    usedTokens,
    maxTokens,
    remainingTokens:
      usedTokens === null || maxTokens === null ? null : Math.max(0, maxTokens - usedTokens),
    usedPct:
      usedTokens === null || maxTokens === null ? null : Math.round((usedTokens / maxTokens) * 100),
  };
}

export function summarizeLeadAccountUsage(reports: readonly UsageReportEntry[]) {
  // A cached percentage is not the current allowance once its window elapsed.
  const now = Date.now();
  const elapsed = (resetsAt?: string | null) => !!resetsAt && Date.parse(resetsAt) <= now;
  return reports.map(({ sourceId, fetchedAt, report }) => ({
    sourceId,
    fetchedAt,
    status: report.status,
    windows:
      report.status !== "available"
        ? []
        : report.windows.map((window) => ({
            id: window.id,
            label: window.label,
            usedPct: elapsed(window.resetsAt) ? null : (window.usedPct ?? null),
            remainingPct: elapsed(window.resetsAt) ? null : (window.remainingPct ?? null),
            resetsAt: window.resetsAt ?? null,
            resetElapsed: elapsed(window.resetsAt),
          })),
    balances:
      report.status !== "available"
        ? []
        : (report.balances ?? []).map((balance) => ({
            id: balance.id,
            label: balance.label,
            remaining: elapsed(balance.resetsAt) ? null : (balance.remaining ?? null),
            limit: balance.limit ?? null,
            unit: balance.unit,
            resetsAt: balance.resetsAt ?? null,
            resetElapsed: elapsed(balance.resetsAt),
          })),
  }));
}
