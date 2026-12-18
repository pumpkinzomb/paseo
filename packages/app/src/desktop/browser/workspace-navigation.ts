import { useWorkspaceLayoutStore } from "@/stores/workspace-layout-store";
import { buildWorkspaceTabPersistenceKey } from "@/workspace-tabs/model";
import { openWorkspaceTargetAtLocation } from "@/workspace-tabs/open-beside";
import { revealWorkspaceTab } from "@/workspace-tabs/navigation";
import { getBrowserRecord } from "./store";
import { getResidentBrowserWebview } from "./resident-webviews";

/** Reveal the exact existing guest through the normal workspace tab surface. */
export function revealExistingWorkspaceBrowserPage(
  workspaceKey: string,
  browserId: string,
): boolean {
  const record = getBrowserRecord(browserId);
  if (!record) return false;
  const layout = useWorkspaceLayoutStore.getState();
  const target = { kind: "browser", browserId } as const;
  const existing = layout
    .getWorkspaceTabs(workspaceKey)
    .find((tab) => tab.target.kind === "browser" && tab.target.browserId === browserId);

  if (!record.agentScopeKey) {
    return Boolean(existing && revealWorkspaceTab(workspaceKey, existing.tabId));
  }
  let scope: unknown;
  try {
    scope = JSON.parse(record.agentScopeKey);
  } catch {
    return false;
  }
  if (
    !Array.isArray(scope) ||
    scope.length !== 3 ||
    !scope.every((value) => typeof value === "string" && value.length > 0)
  )
    return false;
  const [serverId, workspaceId] = scope as [string, string, string];
  if (
    buildWorkspaceTabPersistenceKey({ serverId, workspaceId }) !== workspaceKey ||
    !getResidentBrowserWebview(browserId)
  )
    return false;

  // Preserve the chat focus if the user moved this guest into a manual split.
  const existingPlace = existing && layout.getTabDestination(workspaceKey, existing.tabId);
  if (existing && existingPlace?.kind === "pane" && existingPlace.host === "main") {
    layout.selectTabInPane(workspaceKey, existingPlace.paneId, existing.tabId);
    return true;
  }
  return Boolean(openWorkspaceTargetAtLocation({ workspaceKey, target, location: "side" }));
}
