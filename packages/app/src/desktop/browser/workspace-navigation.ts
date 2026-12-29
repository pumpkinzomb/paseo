import { findPaneById, useWorkspaceLayoutStore } from "@/stores/workspace-layout-store";
import { isAgentBrowserId } from "@getpaseo/protocol/browser-automation/rpc-schemas";

import { revealWorkspaceTab } from "@/workspace-tabs/navigation";
import { getBrowserRecord } from "./store";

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
  if (isAgentBrowserId(browserId) || getBrowserRecord(browserId)?.agentScopeKey) return false;
  return placeBeside(workspaceKey, browserId);
}

// Only the automation handler can reveal an already running, scope-checked agent guest.
export function showAgentGuestBeside(workspaceKey: string, browserId: string, scopeKey: string) {
  if (!isAgentBrowserId(browserId) || getBrowserRecord(browserId)?.agentScopeKey !== scopeKey)
    return false;
  return placeBeside(workspaceKey, browserId);
}

function placeBeside(workspaceKey: string, browserId: string) {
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
  if (!record || record.agentScopeKey || isAgentBrowserId(browserId)) return false;
  const layout = useWorkspaceLayoutStore.getState();

  const existing = layout
    .getWorkspaceTabs(workspaceKey)
    .find((tab) => tab.target.kind === "browser" && tab.target.browserId === browserId);

  return Boolean(
    existing &&
    (showBrowserBeside(workspaceKey, browserId) ||
      revealWorkspaceTab(workspaceKey, existing.tabId)),
  );
}
