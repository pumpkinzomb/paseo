import { collectAllTabs } from "@/stores/workspace-layout-actions";
import {
  selectIsExplorerSidebarVisible,
  useWorkspaceLayoutStore,
} from "@/stores/workspace-layout-store";
import { useWorkspaceBrowserStore } from "./workspace-store";
import { createWorkspaceBrowser, getBrowserRecord } from "./store";
import { getResidentBrowserWebview } from "./resident-webviews";
import { buildWorkspaceTabPersistenceKey } from "@/workspace-tabs/model";

export function revealWorkspaceBrowser(
  workspaceKey: string,
  options: { respectHidden?: boolean } = {},
): void {
  const layout = useWorkspaceLayoutStore.getState();
  const existing = layout.layoutByWorkspace[workspaceKey];
  if (
    options.respectHidden &&
    existing &&
    collectAllTabs(existing.root).some((tab) => tab.target.kind === "browser_workspace") &&
    !selectIsExplorerSidebarVisible(layout, workspaceKey)
  ) {
    return;
  }
  const paneId = layout.ensureExplorerSidebar(workspaceKey);
  if (!paneId) return;
  const tabId = layout.openTab({
    workspaceKey,
    target: { kind: "browser_workspace" },
    intent: "background",
    placement: { mode: "pane", paneId },
  });
  layout.showExplorerSidebar(workspaceKey);
  if (tabId)
    layout.selectTabInPane(workspaceKey, paneId, tabId, {
      requestFocus: false,
    });
}
export function openWorkspaceBrowserPage(workspaceKey: string, initialUrl?: string): string {
  const { browserId } = createWorkspaceBrowser({ initialUrl });
  const layout = useWorkspaceLayoutStore.getState();
  if (layout.layoutMode !== "split-panes") {
    layout.openTab({
      workspaceKey,
      target: { kind: "browser", browserId },
      intent: "reveal",
    });
    return browserId;
  }
  useWorkspaceBrowserStore.getState().openPage(workspaceKey, browserId);
  revealWorkspaceBrowser(workspaceKey);
  return browserId;
}

/** Reveal a resident page without allocating a new guest or navigating by URL. */
export function revealExistingWorkspaceBrowserPage(
  workspaceKey: string,
  browserId: string,
): boolean {
  const record = getBrowserRecord(browserId);
  if (!record) return false;
  if (record.agentScopeKey) {
    const [serverId, workspaceId] = JSON.parse(record.agentScopeKey) as [string, string, string];
    if (
      buildWorkspaceTabPersistenceKey({ serverId, workspaceId }) !== workspaceKey ||
      !getResidentBrowserWebview(browserId)
    )
      return false;
  }
  const layout = useWorkspaceLayoutStore.getState();
  if (layout.layoutMode === "split-panes" || record.agentScopeKey) {
    const store = useWorkspaceBrowserStore.getState();
    if (!store.panelsByWorkspace[workspaceKey]?.browserIds.includes(browserId)) {
      if (!record.agentScopeKey) return false;
      store.openPage(workspaceKey, browserId);
    }
    store.selectPage(workspaceKey, browserId);
    revealWorkspaceBrowser(workspaceKey);
    return true;
  }
  const existing = layout.layoutByWorkspace[workspaceKey];
  if (
    !existing ||
    !collectAllTabs(existing.root).some(
      (tab) => tab.target.kind === "browser" && tab.target.browserId === browserId,
    )
  )
    return false;
  return !!layout.openTab({
    workspaceKey,
    target: { kind: "browser", browserId },
    intent: "reveal",
  });
}
