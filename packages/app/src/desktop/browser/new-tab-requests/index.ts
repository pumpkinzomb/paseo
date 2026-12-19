import { useEffect } from "react";
import { getDesktopHost, type DesktopBrowserNewTabRequestEvent } from "@/desktop/host";
import { isAgentBrowserId } from "@getpaseo/protocol/browser-automation/rpc-schemas";
import { collectAllTabs, findPaneContainingTab } from "@/stores/workspace-layout-actions";
import { useWorkspaceLayoutStore } from "@/stores/workspace-layout-store";
import { createWorkspaceBrowser, getBrowserRecord, useBrowserStore } from "../store";
import { getIsElectron } from "@/constants/platform";

export type BrowserNewTabRequest = DesktopBrowserNewTabRequestEvent;

const BROWSER_NEW_TAB_REQUEST_EVENT = "browser-new-tab-request";

function isAllowedBrowserNewTabUrl(value: string): boolean {
  try {
    const parsed = new URL(value);
    return (
      parsed.protocol === "http:" || parsed.protocol === "https:" || parsed.href === "about:blank"
    );
  } catch {
    return false;
  }
}

function readDesktopBrowserNewTabRequest(payload: unknown): BrowserNewTabRequest | null {
  if (!payload || typeof payload !== "object") {
    return null;
  }
  const candidate = payload as Partial<BrowserNewTabRequest>;
  if (typeof candidate.sourceBrowserId !== "string" || !candidate.sourceBrowserId.trim()) {
    return null;
  }
  if (typeof candidate.url !== "string" || !isAllowedBrowserNewTabUrl(candidate.url)) {
    return null;
  }
  return {
    sourceBrowserId: candidate.sourceBrowserId,
    url: candidate.url,
  };
}

// Resident webviews outlive workspace screens. Resolve ownership at event time,
// including when the workspace deck has evicted the source screen.
function findSource(browserId: string) {
  const { layoutByWorkspace, sheetsByWorkspace } = useWorkspaceLayoutStore.getState();
  for (const [workspaceKey, layout] of Object.entries(layoutByWorkspace)) {
    const tab = collectAllTabs(layout.root).find(
      ({ target }) => target.kind === "browser" && target.browserId === browserId,
    );
    if (!tab) continue;
    const pane = findPaneContainingTab(layout.root, tab.tabId);
    if (pane) return { workspaceKey, parentTabId: tab.tabId, paneId: pane.id };
  }
  for (const [workspaceKey, sheets] of Object.entries(sheetsByWorkspace)) {
    const sheet = sheets.find(
      ({ tab: { target } }) => target.kind === "browser" && target.browserId === browserId,
    );
    if (sheet) return { workspaceKey, parentTabId: sheet.tab.tabId, paneId: null };
  }
  return null;
}

function openRequestedTab(payload: unknown): void {
  const request = readDesktopBrowserNewTabRequest(payload);
  if (!request || isAgentBrowserId(request.sourceBrowserId)) return;
  const record = getBrowserRecord(request.sourceBrowserId);
  if (!record || record.agentScopeKey) return;
  const source = findSource(request.sourceBrowserId);
  if (!source) return;
  const { browserId } = createWorkspaceBrowser({
    initialUrl: request.url,
    profileSlug: record.profileSlug,
    routingServerId: record.routingServerId,
    routingMode: record.routingMode,
  });
  // Explorer deliberately keeps keyboard focus in the conversation pane.
  const tabId = useWorkspaceLayoutStore.getState().openTab({
    workspaceKey: source.workspaceKey,
    target: { kind: "browser", browserId },
    intent: "new",
    parentTabId: source.parentTabId,
    ...(source.paneId ? { placement: { mode: "pane", paneId: source.paneId } } : {}),
  });
  if (!tabId) useBrowserStore.getState().removeBrowser(browserId);
}

export function useDesktopBrowserNewTabRequests(): void {
  useEffect(() => {
    if (!getIsElectron()) return;
    // The preload attaches synchronously but resolves its disposer asynchronously.
    let active = true;
    const subscription = getDesktopHost()?.events?.on?.(
      BROWSER_NEW_TAB_REQUEST_EVENT,
      (payload) => {
        if (active) openRequestedTab(payload);
      },
    );
    if (!subscription) return;
    return () => {
      active = false;
      void Promise.resolve(subscription).then((dispose) => dispose());
    };
  }, []);
}
