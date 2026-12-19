// @vitest-environment jsdom

import { renderHook } from "@testing-library/react";
import { afterEach, describe, expect, it } from "vitest";
import { useWorkspaceLayoutStore } from "@/stores/workspace-layout-store";
import { collectAllTabs, findPaneById } from "@/stores/workspace-layout-actions";
import { createWorkspaceBrowser, getBrowserRecord, useBrowserStore } from "../store";
import { useDesktopBrowserNewTabRequests } from ".";

type DesktopEventHandler = (payload: unknown) => void;

// Mirrors packages/desktop/src/preload.ts: a listener is attached to ipcRenderer
// synchronously and the unsubscribe function resolves from a Promise.
function installFakeDesktopHost() {
  const activeListeners = new Set<DesktopEventHandler>();
  let peakListeners = 0;
  window.paseoDesktop = {
    events: {
      on: (_event: string, handler: DesktopEventHandler) => {
        activeListeners.add(handler);
        peakListeners = Math.max(peakListeners, activeListeners.size);
        return Promise.resolve(() => {
          activeListeners.delete(handler);
        });
      },
    },
  };
  return {
    emit(payload: unknown) {
      for (const handler of Array.from(activeListeners)) {
        handler(payload);
      }
    },
    listenerCount: () => activeListeners.size,
    peakListenerCount: () => peakListeners,
  };
}

const workspaceKey = "source";
const url = "https://studio.example/login";
const layouts = useWorkspaceLayoutStore;
const records = () => Object.values(useBrowserStore.getState().browsersById);

function openSource(agentScopeKey?: string) {
  const state = layouts.getState();
  state.setLayoutMode("split-panes");
  const paneId = state.showExplorerSidebar(workspaceKey)!;
  const { browserId } = createWorkspaceBrowser({
    initialUrl: "https://studio.example/approval",
    routingMode: "host",
    routingServerId: "server-1",
    profileSlug: "work",
    agentScopeKey,
  });
  const tabId = state.openTab({
    workspaceKey,
    target: { kind: "browser", browserId },
    intent: "background",
    placement: { mode: "pane", paneId },
  })!;
  return { paneId, browserId, tabId };
}

afterEach(async () => {
  layouts.setState(layouts.getInitialState(), true);
  useBrowserStore.setState({ browsersById: {} });
  delete window.paseoDesktop;
  await Promise.resolve();
});

describe("desktop browser new-tab requests", () => {
  it("opens once in the source sidebar with the same profile and route, even without a mounted workspace screen", () => {
    const host = installFakeDesktopHost();
    const view = renderHook(useDesktopBrowserNewTabRequests);
    const { paneId, browserId, tabId } = openSource();
    const original = getBrowserRecord(browserId);
    const layout = () => layouts.getState().layoutByWorkspace[workspaceKey]!;
    expect(paneId).toBeTruthy();
    expect(layout().focusedPaneId).not.toBe(paneId);
    host.emit({ sourceBrowserId: browserId, url });
    const pane = findPaneById(layout().root, paneId)!;
    expect(pane.tabIds).toHaveLength(2);
    expect(pane.tabIds).toContain(tabId);
    expect(pane.focusedTabId).not.toBe(tabId);
    const target = collectAllTabs(layout().root).find(
      (tab) => tab.tabId === pane.focusedTabId,
    )?.target;
    expect(target?.kind === "browser" && getBrowserRecord(target.browserId)).toMatchObject({
      url,
      profileSlug: "work",
      routingMode: "host",
      routingServerId: "server-1",
    });
    expect(getBrowserRecord(browserId)).toEqual(original);
    expect(host.peakListenerCount()).toBe(1);
    view.unmount();
  });

  it("ignores unsupported URLs, detached sources and private agent tabs", () => {
    const host = installFakeDesktopHost();
    const view = renderHook(useDesktopBrowserNewTabRequests);
    const { browserId } = openSource();
    const privateTab = openSource("agent");
    const detached = createWorkspaceBrowser();
    const before = records();
    host.emit({ sourceBrowserId: browserId, url: "file:///etc/passwd" });
    host.emit({ sourceBrowserId: privateTab.browserId, url });
    host.emit({ sourceBrowserId: detached.browserId, url });
    host.emit({ sourceBrowserId: "missing", url });
    expect(records()).toEqual(before);
    view.unmount();
  });

  it("does not duplicate requests during asynchronous desktop listener disposal", async () => {
    const host = installFakeDesktopHost();
    const { browserId } = openSource();
    renderHook(useDesktopBrowserNewTabRequests).unmount();
    const view = renderHook(useDesktopBrowserNewTabRequests);
    host.emit({ sourceBrowserId: browserId, url });
    expect(records()).toHaveLength(2);
    view.unmount();
    await Promise.resolve();
    expect(host.listenerCount()).toBe(0);
  });
});
