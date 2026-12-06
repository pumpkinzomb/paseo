import { defineRpc } from "@getpaseo/plugin";
import { z } from "zod";

const agentId = z.uuid();
const phrase = z.string().trim().min(2).max(40).regex(/^[^\p{Cc}\p{Cf}]+$/u);
const recommendations = z.object({
  topics: z.array(phrase).max(3),
  muted: z.array(phrase).max(3),
}).strict().refine(
  (value) => new TextEncoder().encode(JSON.stringify(value)).length <= 300,
  "Gmail recommendation preferences are too long"
);
export const gmailWakeOptions = z
  .object({
    digest: z
      .object({
        time: z.string().regex(/^(?:[01]\d|2[0-3]):[0-5]\d$/),
        timezone: z
          .string()
          .min(1)
          .max(48)
          .refine((value) => {
            try {
              new Intl.DateTimeFormat("en", { timeZone: value });
              return true;
            } catch {
              return false;
            }
          }),
      })
      .strict()
      .nullable(),
    reviewNew: z.boolean().optional(),
    recommendations: recommendations.optional(),
    urgentLabel: z
      .string()
      .trim()
      .min(1)
      .max(64)
      .regex(/^[^\p{Cc}\p{Cf}]+$/u)
      .nullable(),
  })
  .strict();
export type GmailWakeOptions = z.output<typeof gmailWakeOptions>;
export type GmailWakeEvent = {
  agentId: string;
  kind: "digest" | "urgent";
  eventId: string;
};
export const gmailGrants = z
  .array(
    z.object({
      agentId,
      pending: z.number().int().min(0).max(24),
      gap: z.boolean(),
      wake: gmailWakeOptions.extend({ uncertain: z.boolean() }).optional(),
    })
  )
  .max(8);
const status = z.object({
  state: z.enum(["inactive", "watching", "check-failed"]),
  grants: gmailGrants,
});
export const gmailAccessRpc = defineRpc({
  name: "google.gmail.access",
  input: z.object({}).strict(),
  output: status,
});
export const gmailChangeRpc = defineRpc({
  name: "google.gmail.change",
  input: z
    .object({
      agentId,
      allowed: z.boolean(),
      wake: gmailWakeOptions.optional(),
    })
    .strict()
    .refine((value) => value.allowed || value.wake === undefined),
  output: z.object({ grants: gmailGrants }),
});
export const gmailDiagnosticRpc = defineRpc({
  name: "google.gmail.diagnose",
  input: z.object({ agentId, verify: z.boolean().optional() }).strict(),
  output: z
    .object({
      stage: z.enum([
        "setup-required",
        "accounts-busy",
        "not-connected",
        "google-scope-missing",
        "feature-disabled",
        "agent-inactive",
        "agent-not-granted",
        "agent-not-open",
        "tool-blocked",
        "reload-needed",
        "ready",
        "unavailable",
      ]),
      route: z.enum(["none", "paseo-tool", "google-mcp", "both"]),
      verification: z.enum([
        "not-run",
        "passed",
        "reconnect-needed",
        "api-unavailable",
        "failed",
      ]),
    })
    .strict(),
});
export type GmailDiagnostic = z.output<typeof gmailDiagnosticRpc.output>;
export type GmailAccess = z.output<typeof status>;
export function gmailAutoReviewEnabled(wake?: GmailWakeOptions): boolean {
  return Boolean(wake?.digest || wake?.reviewNew || wake?.urgentLabel);
}
export type GmailGrant = z.output<typeof gmailGrants>[number];
