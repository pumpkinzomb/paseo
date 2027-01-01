import type { SidebarWorkspaceEntry } from "@/hooks/use-sidebar-workspaces-list";

type WorkspaceScript = SidebarWorkspaceEntry["scripts"][number];

export interface WorkspaceServiceSummary {
  name: string;
  health: WorkspaceScript["health"];
  workspaceKey?: string;
  total?: number;
  errors?: number;
}

export function runningServices(scripts: SidebarWorkspaceEntry["scripts"]) {
  return scripts
    .filter((s) => s.lifecycle === "running" && (s.type ?? "service") === "service")
    .sort((a, b) => Number(b.health === "unhealthy") - Number(a.health === "unhealthy"));
}

export function selectWorkspaceServiceSummary(
  scripts: SidebarWorkspaceEntry["scripts"],
  workspaceKey?: string,
): WorkspaceServiceSummary | null {
  const services = runningServices(scripts);
  const first = services[0];
  if (!first) return null;
  return {
    name: first.scriptName,
    health: first.health,
    workspaceKey,
    ...(services.length > 1
      ? { total: services.length, errors: services.filter((s) => s.health === "unhealthy").length }
      : {}),
  };
}

export function serviceRows(entries: Iterable<SidebarWorkspaceEntry>, scope: string | null) {
  return Array.from(entries)
    .filter((w) => scope === null || w.workspaceKey === scope)
    .flatMap((workspace) =>
      runningServices(workspace.scripts).map((script) => ({ workspace, script })),
    )
    .sort(
      (a, b) => Number(b.script.health === "unhealthy") - Number(a.script.health === "unhealthy"),
    );
}

/**
 * The accessible name for a service, as a key both the meta row and the row's own accessibility
 * label read. Health is the whole difference between them, so it is decided once here rather than
 * at each call site.
 */
export function workspaceServiceLabelKey(summary: WorkspaceServiceSummary): string {
  return summary.health === "unhealthy"
    ? "sidebar.workspace.status.serviceUnhealthy"
    : "sidebar.workspace.status.serviceRunning";
}
