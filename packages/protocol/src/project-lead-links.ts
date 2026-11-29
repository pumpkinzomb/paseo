/** Host-owned metadata on the coordinator. It is not a worker ownership label. */
export const PROJECT_LEAD_LINKS_KEY = "paseo.project-lead-links.v1";

export function readProjectLeadIds(value: unknown): string[] {
  return Array.isArray(value)
    ? [...new Set(value.filter((id): id is string => typeof id === "string" && id.length > 0))]
    : [];
}

export function isIndependentLead(record: {
  labels: Record<string, string>;
  archivedAt?: string | Date | null;
  internal?: boolean;
  background?: boolean;
  workspaceId?: string;
}): boolean {
  return Boolean(
    record.workspaceId &&
    record.labels["paseo.role"] === "assistant" &&
    !record.labels["paseo.parent-agent-id"] &&
    !record.internal &&
    !record.background &&
    !record.archivedAt,
  );
}
