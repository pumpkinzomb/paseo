import { z } from "zod";

export const ReportAddressIdSchema = z.string().trim().min(1).max(180);
export const LeadReportKindSchema = z.enum([
  "progress",
  "completed",
  "decision_required",
  "blocked",
]);
export const LeadReportSchema = z
  .object({
    reportId: z.uuid(),
    kind: LeadReportKindSchema,
    text: z.string().trim().min(1).max(4000),
    createdAt: z.iso.datetime(),
    // Stamped by the subordinate daemon; never supplied by an agent tool caller.
    sender: z.object({ agentId: ReportAddressIdSchema, title: z.string().max(240) }).strict().optional(),
  })
  .strict();
export type LeadReport = z.infer<typeof LeadReportSchema>;

export const LeadReportsSyncRequestSchema = z
  .object({
    type: z.literal("projectLead.reports.sync.request"),
    requestId: z.string(),
    bindingId: z.string().regex(/^[a-f0-9-]{32,64}$/u),
    coordinatorId: ReportAddressIdSchema,
    subordinateId: ReportAddressIdSchema,
    workspaceId: ReportAddressIdSchema,
    acknowledgedReportIds: z.array(z.uuid()).max(32),
    workerReports: z.literal(true).optional(),
  })
  .strict();
export type LeadReportsSyncRequest = z.infer<typeof LeadReportsSyncRequestSchema>;

export const LeadReportsSyncResponseSchema = z
  .object({
    type: z.literal("projectLead.reports.sync.response"),
    payload: z
      .object({
        requestId: z.string(),
        reports: z.array(LeadReportSchema).max(32),
      })
      .strict(),
  })
  .strict();
