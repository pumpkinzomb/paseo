import { getDesktopHost, type DesktopHostBridge } from "@/desktop/host";
import { useWorkspaceLayoutStore } from "@/stores/workspace-layout-store";
import { useBrowserStore } from "./store";
import { removeResidentBrowserWebview } from "./resident-webviews";

export async function removeWorkspaceBrowserPage(input: {
  workspaceKey: string;
  browserId: string;
  browserHost?: DesktopHostBridge["browser"];
}): Promise<void> {
  const layout = useWorkspaceLayoutStore.getState();
  for (const tab of layout.getWorkspaceTabs(input.workspaceKey)) {
    if (tab.target.kind === "browser" && tab.target.browserId === input.browserId) {
      layout.closeTab(input.workspaceKey, tab.tabId);
    }
  }
  useBrowserStore.getState().removeBrowser(input.browserId);
  removeResidentBrowserWebview(input.browserId);
  await (input.browserHost ?? getDesktopHost()?.browser)?.unregisterWorkspaceBrowser?.(
    input.browserId,
  );
}
