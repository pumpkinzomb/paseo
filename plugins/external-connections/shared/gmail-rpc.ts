import { defineRpc } from "@getpaseo/plugin";
import { z } from "zod";

const agentId = z.uuid();
export const gmailGrants = z
  .array(
    z.object({
      agentId,
      pending: z.number().int().min(0).max(24),
      gap: z.boolean(),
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
  input: z.object({ agentId, allowed: z.boolean() }).strict(),
  output: z.object({ grants: gmailGrants }),
});
export type GmailAccess = z.output<typeof status>;
export type GmailGrant = z.output<typeof gmailGrants>[number];
