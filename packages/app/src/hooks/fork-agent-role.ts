import { isIndependentLead } from "@getpaseo/protocol/project-lead-links";

export const coordinationRoleKey = "paseo.coordination-role";
export type ForkPresentationRole = "lead" | "coordination-lead";

export function isCoordinationLead(
  agent: Parameters<typeof isIndependentLead>[0] & {
    metadata?: Record<string, unknown>;
  },
) {
  if (!agent.workspaceId || agent.internal || agent.background || agent.archivedAt) return false;
  const saved = agent.metadata?.[coordinationRoleKey];
  if (saved === "lead" || saved === "worker") return saved === "lead";
  return isIndependentLead(agent);
}

/** Copy the role only. Promotion metadata is not an independent-Lead authorization label. */
export function forkLeadRole(
  source: (Parameters<typeof isCoordinationLead>[0] & { owner?: unknown }) | null | undefined,
): ForkPresentationRole | undefined {
  if (!source || source.owner || !isCoordinationLead(source)) return;
  return isIndependentLead(source) ? "lead" : "coordination-lead";
}

export function forkRoleLabels(role: ForkPresentationRole | undefined): {
  labels?: Record<string, string>;
} {
  return role === "lead" ? { labels: { "paseo.role": "assistant" } } : {};
}

export function forkRoleMetadata(
  role: ForkPresentationRole | undefined,
  metadata: Record<string, import("@getpaseo/protocol/agent-types").JsonValue> = {},
) {
  const next =
    role === "coordination-lead" ? { ...metadata, [coordinationRoleKey]: "lead" } : metadata;
  return Object.keys(next).length ? { metadata: next } : {};
}
