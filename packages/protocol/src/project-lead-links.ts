/** Outbound independent Leads created by this coordinator through a connected host. */
export const REMOTE_PROJECT_LEADS_KEY = "paseo.remote-project-leads.v1";

export interface RemoteProjectLead {
  serverId: string;
  agentId: string;
  workspaceId: string;
  title: string;
  reportBindingId?: string;
}

export function readRemoteProjectLeads(value: unknown): RemoteProjectLead[] {
  if (!Array.isArray(value)) return [];
  return value.flatMap((entry) => {
    if (!entry || typeof entry !== "object") return [];
    const { serverId, agentId, workspaceId, title, reportBindingId } = entry;
    return [serverId, agentId, workspaceId, title].every((field) =>
      typeof field === "string" && field.length > 0)
      ? [{ serverId, agentId, workspaceId, title, ...(typeof reportBindingId === "string" && /^[a-f0-9-]{32,64}$/u.test(reportBindingId) ? { reportBindingId } : {}) }]
      : [];
  });
}

/** Host-owned metadata on the coordinator. It is not a worker ownership label. */
export const PROJECT_LEAD_LINKS_KEY = "paseo.project-lead-links.v1";

export function readProjectLeadIds(value: unknown): string[] {
  return Array.isArray(value)
    ? [...new Set(value.filter((id): id is string => typeof id === "string" && id.length > 0))]
    : [];
}

/** Work assignment never changes whether a project conversation can coordinate work. */
export function isActiveProjectAgent(record: {
  workspaceId?: string;
  archivedAt?: string | Date | null;
  internal?: boolean;
  background?: boolean;
  owner?: unknown;
}): boolean {
  return Boolean(record.workspaceId && !record.owner && !record.internal &&
    !record.background && !record.archivedAt);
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

/** Walk only known outgoing links, including older malformed graphs without looping. */
export function reachesProjectLead(
  startId: string,
  targetId: string,
  linkedIds: (agentId: string) => readonly string[],
): boolean {
  const seen = new Set<string>();
  const pending = [startId];
  while (pending.length) {
    const id = pending.pop()!;
    if (id === targetId) return true;
    if (seen.has(id)) continue;
    seen.add(id);
    pending.push(...linkedIds(id));
  }
  return false;
}
