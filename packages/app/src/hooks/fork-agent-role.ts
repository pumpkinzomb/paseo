import { isIndependentLead } from "@getpaseo/protocol/project-lead-links";

/** Copy the presentation role only. Never copy any source label map, owner or authority. */
export function forkLeadRole(
  source: (Parameters<typeof isIndependentLead>[0] & { owner?: unknown }) | null | undefined,
): "lead" | undefined {
  return source && !source.owner && isIndependentLead(source) ? "lead" : undefined;
}

export function forkRoleLabels(role: "lead" | undefined): { labels?: Record<string, string> } {
  return role === "lead" ? { labels: { "paseo.role": "assistant" } } : {};
}
