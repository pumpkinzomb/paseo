import type { SidebarProjectEntry } from "@/hooks/sidebar-workspaces-view-model";

type LeadProjectHost = SidebarProjectEntry["hosts"][number];

/** The project header selects a host, never the currently open room. */
export function resolveSidebarProjectLeadTarget(
  project: Pick<SidebarProjectEntry, "hosts">,
  selection: { serverId: string } | null,
): LeadProjectHost | null {
  return (
    project.hosts.find((host) => host.serverId === selection?.serverId) ?? project.hosts[0] ?? null
  );
}
