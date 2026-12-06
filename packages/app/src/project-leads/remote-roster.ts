import { isIndependentLead, type RemoteProjectLead } from "@getpaseo/protocol/project-lead-links";

type LeadRecord = Parameters<typeof isIndependentLead>[0] & { id: string; title?: string | null };

export function resolveRemoteLeadRosterRow(input: {
  link: RemoteProjectLead;
  connected: boolean;
  directoryReady: boolean;
  current: LeadRecord | undefined;
  lookup: LeadRecord | null | undefined;
  hostLabel?: string;
}) {
  const { link, current, lookup, hostLabel } = input;
  if (!input.connected) return { state: "offline" as const, title: link.title };
  if (!input.directoryReady) return { state: "checking" as const, title: link.title };
  const found = current ?? lookup;
  if (found === undefined) return { state: "checking" as const, title: link.title };
  if (
    found === null ||
    found.id !== link.agentId ||
    found.workspaceId !== link.workspaceId ||
    !isIndependentLead(found)
  ) {
    return { state: "missing" as const, title: link.title };
  }
  const title = found.title?.trim();
  if (!title) return { state: "ready" as const, title: link.title };
  const suffix = hostLabel?.trim();
  return {
    state: "ready" as const,
    title: suffix && !title.endsWith(` · ${suffix}`) ? `${title} · ${suffix}` : title,
  };
}
