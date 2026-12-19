import { findPaneById, useWorkspaceLayoutStore } from "@/stores/workspace-layout-store";
import { buildWorkspaceTabPersistenceKey } from "@/workspace-tabs/model";
import { openWorkspaceTargetAtLocation } from "@/workspace-tabs/open-beside";
import { revealWorkspaceTab } from "@/workspace-tabs/navigation";
import { getBrowserRecord } from "./store";
import { getResidentBrowserWebview } from "./resident-webviews";

export function browserIsBeside(workspaceKey: string, browserId: string) {
  const state = useWorkspaceLayoutStore.getState();
  const paneId = state.explorerSidebarPaneIdByWorkspace[workspaceKey];
  const layout = state.layoutByWorkspace[workspaceKey];
  if (!layout || !paneId || state.layoutMode !== "split-panes") return false;
  const pane = findPaneById(layout.root, paneId);
  return Boolean(
    pane &&
    !pane.hidden &&
    state
      .getWorkspaceTabs(workspaceKey)
      .some(
        (tab) =>
          tab.tabId === pane.focusedTabId &&
          tab.target.kind === "browser" &&
          tab.target.browserId === browserId,
      ),
  );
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
