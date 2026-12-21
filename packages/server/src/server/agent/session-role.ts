import { isActiveProjectAgent, isIndependentLead } from "@getpaseo/protocol/project-lead-links";

export const sessionRights = {
  coordinator: { manage: true, personal: true },
  lead: { manage: true, personal: false },
  worker: { manage: false, personal: false },
} as const;
export type SessionRole = keyof typeof sessionRights;
type RecordView = Parameters<typeof isActiveProjectAgent>[0] & {
  labels?: Record<string, string>;
  metadata?: Record<string, unknown>;
};

// Stored classification for targeting and lifecycle operations, not authentication.
// Explicit handoffs take precedence over legacy parent and assistant labels.
export function sessionRole(record: RecordView): SessionRole {
  const role = record.metadata?.["paseo.coordination-role"];
  if (role === "worker") return "worker";
  if (record.labels?.["neko.coordinator"] === "true") return "coordinator";
  if (role === "lead") return "lead";
  if (role != null || !record.labels) return "worker";
  return isIndependentLead({ ...record, labels: record.labels }) ? "lead" : "worker";
}
export function managementRecord(record: RecordView) {
  return isActiveProjectAgent(record) && sessionRights[sessionRole(record)].manage;
}
