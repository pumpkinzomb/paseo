import { collectAllTabs, useWorkspaceLayoutStore } from "@/stores/workspace-layout-store";
import { useBrowserStore } from "./store";
import { useWorkspaceBrowserStore } from "./workspace-store";
import { ensureResidentBrowserWebview } from "./resident-webviews";
import { watchRestoredManagedServicePage } from "./restore-managed-service-page";
import {
  holdInitialManagedNavigation,
  isLocalManagedProxyCandidate,
} from "./initial-managed-service-navigation";
import {
  isLegacyServiceAddress,
  watchRestoredLegacyServicePage,
} from "./restore-legacy-service-page";
import type { WorkspaceScriptPayload } from "@getpaseo/protocol/messages";

interface ManagedPageRestore {
  daemonPort: number;
  readScripts(workspaceId: string): Promise<readonly WorkspaceScriptPayload[]>;
}

function browserPreparation(input: {
  managed: ManagedPageRestore;
  browserId: string;
  workspaceId: string;
  url: string;
  cleanup: (() => void)[];
}): ((guest: HTMLElement) => boolean) | undefined {
  const { browserId, workspaceId, url, managed, cleanup } = input;
  const isCurrent = () => useBrowserStore.getState().browsersById[browserId]?.url === url;
  const readScripts = () => managed.readScripts(workspaceId);
  if (isLocalManagedProxyCandidate(url, managed.daemonPort)) {
    return (guest) => {
      const stopRetry = watchRestoredManagedServicePage({
        guest,
        initialUrl: url,
        isCurrent,
        readScripts,
      });
      cleanup.push(
        stopRetry,
        holdInitialManagedNavigation({
          guest,
          url,
          daemonPort: managed.daemonPort,
          isCurrent,
          readScripts,
          onManualNavigation: stopRetry,
        }),
      );
      return true;
    };
  }
  if (isLegacyServiceAddress(url)) {
    return (guest) => {
      cleanup.push(
        watchRestoredLegacyServicePage({
          guest,
          url,
          daemonPort: managed.daemonPort,
          isCurrent,
          readScripts,
          onCommitted: (committedUrl) => {
            if (isCurrent())
              useBrowserStore.getState().updateBrowser(browserId, { url: committedUrl });
          },
        }),
      );
      return false;
    };
  }
}

/** Restore saved open pages without navigating, focusing, or revealing their workspace. */
export function mountResidentBrowserPageRestore(
  serverId: string,
  ensure = ensureResidentBrowserWebview,
  managed?: ManagedPageRestore,
): () => void {
  let disposed = false;
  let restored = false;
  const disposeManagedRetries: (() => void)[] = [];
  const prefix = `${serverId}:`;
  const stores = [useBrowserStore, useWorkspaceBrowserStore, useWorkspaceLayoutStore];
  const restore = () => {
    if (disposed || restored || stores.some((store) => !store.persist.hasHydrated())) return;
    restored = true;
    const pages = new Map<string, string>();
    for (const [key, panel] of Object.entries(
      useWorkspaceBrowserStore.getState().panelsByWorkspace,
    )) {
      if (!key.startsWith(prefix)) continue;
      const workspaceId = key.slice(prefix.length);
      if (!workspaceId) continue;
      for (const id of panel.browserIds) pages.set(id, workspaceId);
    }
    for (const [key, layout] of Object.entries(
      useWorkspaceLayoutStore.getState().layoutByWorkspace,
    )) {
      if (!key.startsWith(prefix)) continue;
      const workspaceId = key.slice(prefix.length);
      if (!workspaceId) continue;
      for (const tab of collectAllTabs(layout.root)) {
        if (tab.target.kind === "browser") pages.set(tab.target.browserId, workspaceId);
      }
    }
    const browsers = useBrowserStore.getState().browsersById;
    for (const [browserId, workspaceId] of pages) {
      const browser = browsers[browserId];
      if (!browser) continue;
      try {
        // Existing visible/resident guests are reused without resetting their URL.
        const url = browser.url;
        const beforeAttach = managed
          ? browserPreparation({
              managed,
              browserId,
              workspaceId,
              url,
              cleanup: disposeManagedRetries,
            })
          : undefined;
        ensure({ browserId, workspaceId, url, ...(beforeAttach ? { beforeAttach } : {}) });
      } catch (error) {
        // One failed guest must not prevent other saved pages from restoring.
        console.warn("Failed to restore saved browser page", browserId, error);
      }
    }
  };
  const unsubscribers = stores.map((store) => store.persist.onFinishHydration(restore));
  restore();
  return () => {
    disposed = true;
    for (const dispose of disposeManagedRetries) dispose();
    for (const unsubscribe of unsubscribers) unsubscribe();
  };
}
