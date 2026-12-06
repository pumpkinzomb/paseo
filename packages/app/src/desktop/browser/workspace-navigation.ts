import { useWorkspaceLayoutStore } from "@/stores/workspace-layout-store";
import { buildWorkspaceTabPersistenceKey } from "@/workspace-tabs/model";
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
  const existing = layout.getWorkspaceTabs(workspaceKey).find(
    (tab) => tab.target.kind === "browser" && tab.target.browserId === browserId,
  );

  if (!record.agentScopeKey) {
    return Boolean(existing && layout.openTab({ workspaceKey, target, intent: "reveal" }));
  }
  let scope: unknown;
  try {
    scope = JSON.parse(record.agentScopeKey);
  } catch {
    return false;
  }
  if (!Array.isArray(scope) || scope.length !== 3 ||
      !scope.every((value) => typeof value === "string" && value.length > 0)) return false;
  const [serverId, workspaceId] = scope as [string, string, string];
  if (buildWorkspaceTabPersistenceKey({ serverId, workspaceId }) !== workspaceKey ||
      !getResidentBrowserWebview(browserId)) return false;

  const existingPlace = existing && layout.getTabDestination(workspaceKey, existing.tabId);
  if (existing && existingPlace?.kind === "pane") {
    layout.selectTabInPane(workspaceKey, existingPlace.paneId, existing.tabId);
    return true;
  }
  const paneId =
    layout.layoutMode === "split-panes" ? layout.ensureSidePane(workspaceKey, { focus: false }) : null;
  if (!paneId) return Boolean(layout.openTab({ workspaceKey, target, intent: "reveal" }));
  const tabId = layout.openTab({
    workspaceKey,
    target,
    intent: "background",
    placement: { mode: "pane", paneId },
  });
  if (!tabId) return false;
  layout.selectTabInPane(workspaceKey, paneId, tabId);
  return true;
}
