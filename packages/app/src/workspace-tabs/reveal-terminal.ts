import { useWorkspaceLayoutStore, findPaneById } from "@/stores/workspace-layout-store";
import { buildWorkspaceTabPersistenceKey } from "./model";

export function revealTerminalBeside(serverId: string, workspaceId: string, terminalId: string) {
  const workspaceKey = buildWorkspaceTabPersistenceKey({ serverId, workspaceId });
  const store = useWorkspaceLayoutStore.getState();
  if (!workspaceKey || store.layoutMode !== "split-panes" || !store.layoutByWorkspace[workspaceKey])
    return false;
  const tab = store
    .getWorkspaceTabs(workspaceKey)
    .find((t) => t.target.kind === "terminal" && t.target.terminalId === terminalId);
  const dest = tab && store.getTabDestination(workspaceKey, tab.tabId);
  if (tab && dest?.kind !== "pane") return false;
  const paneId = store.showExplorerSidebar(workspaceKey);
  if (!paneId) return false;
  const id =
    tab?.tabId ??
    store.openTab({
      workspaceKey,
      target: { kind: "terminal", terminalId },
      intent: "reveal",
      placement: { mode: "pane", paneId },
    });
  if (!id) return false;
  if (dest?.kind === "pane" && dest.paneId !== paneId)
    store.moveTabToPane(workspaceKey, id, paneId);
  store.selectTabInPane(workspaceKey, paneId, id);
  const layout = useWorkspaceLayoutStore.getState().layoutByWorkspace[workspaceKey];
  const pane = layout && findPaneById(layout.root, paneId);
  return !!pane && !pane.hidden && pane.focusedTabId === id;
}
