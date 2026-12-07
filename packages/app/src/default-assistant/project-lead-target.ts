import type {
  SidebarProjectEntry,
  SidebarWorkspacePlacement,
} from "@/hooks/sidebar-workspaces-view-model";
import type { ActiveWorkspaceSelection } from "@/stores/navigation-active-workspace-store";

/** Never fall back to the host's unrelated default assistant workspace. */
export function resolveSidebarProjectLeadTarget(
  project: Pick<SidebarProjectEntry, "viewKey" | "hosts" | "workspaces">,
  selection: Pick<ActiveWorkspaceSelection, "serverId" | "workspaceId"> | null,
): SidebarWorkspacePlacement | null {
  const candidates = project.workspaces.filter(
    (workspace) => workspace.projectViewKey === project.viewKey && !workspace.background,
  );
  const active = candidates.find(
    (workspace) =>
      workspace.serverId === selection?.serverId && workspace.workspaceId === selection.workspaceId,
  );
  if (active) return active;
  const onSelectedHost = candidates.filter(
    (workspace) => workspace.serverId === selection?.serverId,
  );
  const pool = onSelectedHost.length > 0 ? onSelectedHost : candidates;
  const roots = new Map(project.hosts.map((host) => [host.serverId, host.iconWorkingDir]));
  const root = pool.find(
    (workspace) =>
      Boolean(workspace.workspaceDirectory) &&
      workspace.workspaceDirectory === roots.get(workspace.serverId),
  );
  return root ?? pool[0] ?? null;
}
