import type { TFunction } from "i18next";
import type { SidebarWorkspaceEntry } from "@/hooks/use-sidebar-workspaces-list";
import type { WorkspaceTitleSource } from "@/hooks/use-settings";
import { getStatusBucketLabel } from "@/hooks/sidebar-status-view-model";

export function resolveSidebarWorkspacePrimaryLabel(input: {
  workspace: Pick<SidebarWorkspaceEntry, "name" | "currentBranch"> & {
    projectName?: string | null;
  };
  leadingProjectName?: string | null;
  summaryProjectName?: string | null;
  workspaceTitleSource: WorkspaceTitleSource;
}): string {
  if (input.summaryProjectName?.trim()) return input.summaryProjectName;
  if (input.workspaceTitleSource === "branch") {
    return input.workspace.currentBranch ?? input.workspace.name;
  }
  // The project is already shown in the group header or the row metadata.
  // Only shorten the rendered title; retain the stored name and branch labels.
  const project = (input.leadingProjectName ?? input.workspace.projectName)?.trim();
  const name = input.workspace.name;
  if (!project) return name;
  const separator = name.indexOf(" · ");
  if (separator < 1) return name;
  const prefix = name.slice(0, separator);
  if (prefix !== project && !(project === "Neko Agent" && prefix === "Neko")) return name;
  return name.slice(separator + 3).trim() || name;
}

export function resolveSidebarWorkspaceAccessibilityLabel(input: {
  workspace: Pick<SidebarWorkspaceEntry, "name" | "currentBranch" | "statusBucket">;
  workspaceTitleSource: WorkspaceTitleSource;
  leadingProjectName?: string | null;
  hostBadgeLabel?: string | null;
  pullRequestLabel?: string | null;
  serviceLabel?: string | null;
  t: TFunction;
}): string {
  return [
    input.leadingProjectName,
    resolveSidebarWorkspacePrimaryLabel(input),
    input.hostBadgeLabel,
    input.pullRequestLabel,
    input.serviceLabel,
    input.workspace.statusBucket === "done"
      ? null
      : getStatusBucketLabel(input.workspace.statusBucket, input.t),
  ]
    .filter((label): label is string => Boolean(label))
    .join(", ");
}
