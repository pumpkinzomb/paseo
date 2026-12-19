import { findPaneById, useWorkspaceLayoutStore } from "@/stores/workspace-layout-store";
import { buildWorkspaceTabPersistenceKey } from "@/workspace-tabs/model";
import { openWorkspaceTargetAtLocation } from "@/workspace-tabs/open-beside";
import { revealWorkspaceTab } from "@/workspace-tabs/navigation";
import { getBrowserRecord } from "./store";
import { getResidentBrowserWebview } from "./resident-webviews";

// Use the actual layout, not the webview's active flag or its login profile.
export function browserTabPlacement(workspaceKey: string, browserId: string) {
  const state = useWorkspaceLayoutStore.getState();
  const layout = state.layoutByWorkspace[workspaceKey];
  if (!layout) return {};
  const tab = state
    .getWorkspaceTabs(workspaceKey)
    .find((t) => t.target.kind === "browser" && t.target.browserId === browserId);
  const dest = tab && state.getTabDestination(workspaceKey, tab.tabId);
  if (!dest) return { panel: "background" as const, shownBeside: false };
  if (dest.kind === "sheet") return { panel: "sheet" as const, shownBeside: false };
  const pane = findPaneById(layout.root, dest.paneId);
  if (!pane) return {};
  const right = dest.host === "explorer";
  const selectedInPanel = pane.focusedTabId === dest.tabId;
  const panelHidden = Boolean(pane.hidden || (right && state.layoutMode !== "split-panes"));
  return {
    panel: right ? ("right" as const) : ("main" as const),
    selectedInPanel,
    panelHidden,
    shownBeside: right && selectedInPanel && !panelHidden,
  };
}

export function browserIsBeside(workspaceKey: string, browserId: string) {
  return browserTabPlacement(workspaceKey, browserId).shownBeside === true;
}

export function showBrowserBeside(workspaceKey: string, browserId: string) {
  const store = useWorkspaceLayoutStore.getState();
  if (store.layoutMode !== "split-panes") return false;
  const existing = store
    .getWorkspaceTabs(workspaceKey)
    .find((tab) => tab.target.kind === "browser" && tab.target.browserId === browserId);
  const paneId = store.showExplorerSidebar(workspaceKey);
  if (!paneId) return false;
  if (existing) {
    const destination = store.getTabDestination(workspaceKey, existing.tabId);
    if (destination?.kind !== "pane") return false;
    if (destination.paneId !== paneId) store.moveTabToPane(workspaceKey, existing.tabId, paneId);
    store.selectTabInPane(workspaceKey, paneId, existing.tabId);
  } else {
    store.openTab({
      workspaceKey,
      target: { kind: "browser", browserId },
      intent: "reveal",
      placement: { mode: "pane", paneId },
    });
  }
  return browserIsBeside(workspaceKey, browserId);
}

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
    return Boolean(
      existing &&
      (showBrowserBeside(workspaceKey, browserId) ||
        revealWorkspaceTab(workspaceKey, existing.tabId)),
    );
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

  return (
    showBrowserBeside(workspaceKey, browserId) ||
    Boolean(openWorkspaceTargetAtLocation({ workspaceKey, target, location: "side" }))
  );
}
