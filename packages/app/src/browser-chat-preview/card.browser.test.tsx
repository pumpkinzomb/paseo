import React, { act } from "react";
import { createRoot } from "react-dom/client";
import { expect, it } from "vitest";
import { page } from "vitest/browser";
import { createWorkspaceBrowser, getBrowserRecord, useBrowserStore } from "@/desktop/browser/store";
import {
  ensureResidentBrowserWebview,
  getResidentBrowserWebview,
  removeResidentBrowserWebview,
} from "@/desktop/browser/resident-webviews";
import {
  collectAllPanes,
  findPaneById,
  collectAllTabs,
  stripEphemeralTabsFromLayout,
} from "@/stores/workspace-layout-actions";
import { useWorkspaceLayoutStore } from "@/stores/workspace-layout-store";
import { buildWorkspaceTabPersistenceKey } from "@/workspace-tabs/model";
import {
  showBrowserBeside,
  revealExistingWorkspaceBrowserPage,
} from "@/desktop/browser/workspace-navigation";
import { BrowserChatPreview } from "./card";
import { publishChatBrowserPreview, removeChatBrowserPreview } from "./store";

Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });

it.each([true, false])(
  "keeps private previews in chat and reveals only shared tabs (private=%s)",
  async (isolated) => {
    const workspaceKey = buildWorkspaceTabPersistenceKey({
      serverId: "preview-host",
      workspaceId: "preview-workspace",
    });
    const foreignKey = buildWorkspaceTabPersistenceKey({
      serverId: "foreign-host",
      workspaceId: "preview-workspace",
    });
    if (!workspaceKey || !foreignKey) throw new Error("Expected scoped test keys");
    const agentId = "preview-lead";
    const host = document.createElement("div");
    document.body.appendChild(host);
    const root = createRoot(host);
    const previousLayout = useWorkspaceLayoutStore.getState();
    const screenshotDataUrl =
      "data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+aIzwAAAAASUVORK5CYII=";
    const agentScope = { serverId: "preview-host", workspaceId: "preview-workspace", agentId };
    const { browserId } = createWorkspaceBrowser({
      initialUrl: "about:blank",
      agentScopeKey: isolated
        ? JSON.stringify([agentScope.serverId, agentScope.workspaceId, agentId])
        : undefined,
    });
    const guest = ensureResidentBrowserWebview({
      browserId,
      serverId: agentScope.serverId,
      workspaceId: agentScope.workspaceId,
      url: "about:blank",
      agentScope: isolated ? agentScope : undefined,
      keepGuestMounted: true,
      profileHost: {
        profilePartition: isolated ? "paseo-agent-browser-fixture" : "persist:paseo-browser",
        registerAttachedBrowser: async () => {},
      },
    });
    const tabs = () =>
      useWorkspaceLayoutStore
        .getState()
        .getWorkspaceTabs(workspaceKey)
        .filter((tab) => tab.target.kind === "browser" && tab.target.browserId === browserId);
    const render = (key: string, agent: string, id = browserId) =>
      act(() =>
        root.render(<BrowserChatPreview workspaceKey={key} agentId={agent} browserId={id} />),
      );
    try {
      useWorkspaceLayoutStore.getState().setLayoutMode("split-panes");
      const sidebar = useWorkspaceLayoutStore.getState().showExplorerSidebar(workspaceKey)!;
      expect(guest).not.toBeNull();
      publishChatBrowserPreview({
        workspaceKey,
        agentId,
        browserId,
        title: "Local test browser",
        hostname: "preview.example",
        screenshotDataUrl,
      });
      expect(tabs()).toHaveLength(0);
      await render(foreignKey, agentId);
      expect(host.querySelector("[data-testid=browser-chat-preview]")).toBeNull();
      await render(workspaceKey, "other-lead");
      expect(host.querySelector("[data-testid=browser-chat-preview]")).toBeNull();
      await render(workspaceKey, agentId, "different-browser-id");
      expect(host.querySelector("[data-testid=browser-chat-preview]")).toBeNull();
      await render(workspaceKey, agentId);
      const card = page.getByTestId("browser-chat-preview");
      await expect.element(card).toBeVisible();
      expect(host.textContent).toContain("preview.example");
      expect(host.textContent).toContain("Local test browser");
      const image = host.querySelector('[data-testid="browser-chat-preview-image"]')!;
      expect(image.getBoundingClientRect().width).toBeLessThanOrEqual(400);
      expect(image.getBoundingClientRect().height).toBeGreaterThan(0);
      await expect.element(page.getByTestId("browser-chat-preview-image")).toBeVisible();
      expect(tabs()).toHaveLength(0);
      if (isolated) {
        await expect.element(card).toBeDisabled();
        expect(showBrowserBeside(workspaceKey, browserId)).toBe(false);
        expect(revealExistingWorkspaceBrowserPage(workspaceKey, browserId)).toBe(false);
        expect(tabs()).toHaveLength(0);
        expect(getResidentBrowserWebview(browserId)).toBe(guest);
        return;
      }
      useWorkspaceLayoutStore
        .getState()
        .openTab({ workspaceKey, target: { kind: "browser", browserId }, intent: "background" });

      await act(() => card.click());
      expect(tabs()).toHaveLength(1);
      const checkPlacement = () => {
        const current = useWorkspaceLayoutStore.getState().layoutByWorkspace[workspaceKey]!;
        expect(collectAllPanes(current.root)).toHaveLength(2);
        expect(findPaneById(current.root, sidebar)?.hidden).not.toBe(true);
        expect(findPaneById(current.root, sidebar)?.focusedTabId).toBe(tabs()[0]!.tabId);
        expect(current.focusedPaneId).toBe("main");
      };
      checkPlacement();
      const tabId = tabs()[0]!.tabId;
      useWorkspaceLayoutStore.getState().moveTabToPane(workspaceKey, tabId, "main");
      expect(
        useWorkspaceLayoutStore.getState().getTabDestination(workspaceKey, tabId),
      ).toMatchObject({ host: "main" });
      await act(() => card.click());
      checkPlacement();
      expect(tabs().map((tab) => tab.tabId)).toEqual([tabId]);
      useWorkspaceLayoutStore.getState().hideExplorerSidebar(workspaceKey);
      const originalCard = host.querySelector("[data-testid=browser-chat-preview]");
      await act(() => {
        publishChatBrowserPreview({
          workspaceKey,
          agentId,
          browserId: "later-browser",
          title: "Later tab",
          screenshotDataUrl,
        });
      });
      expect(tabs()).toHaveLength(1);
      expect(host.querySelector("[data-testid=browser-chat-preview]")).toBe(originalCard);
      expect(originalCard?.textContent).toContain("Local test browser");
      await act(() => card.click());
      expect(tabs()).toHaveLength(1);
      checkPlacement();
      expect(getResidentBrowserWebview(browserId)).toBe(guest);
      const layout = useWorkspaceLayoutStore.getState().layoutByWorkspace[workspaceKey]!;
      const savedTabs = collectAllTabs(stripEphemeralTabsFromLayout(layout).root);
      expect(
        savedTabs.some(
          (tab) => tab.target.kind === "browser" && tab.target.browserId === browserId,
        ),
      ).toBe(true);
      expect(getBrowserRecord(browserId)?.url).toBe("about:blank");

      await act(() => {
        useWorkspaceLayoutStore.getState().closeTab(workspaceKey, tabs()[0]!.tabId);
        useBrowserStore.getState().removeBrowser(browserId);
      });
      await expect.element(card).toBeDisabled();
      expect(host.querySelector("[data-testid=browser-chat-preview-image]")).toBeNull();
      expect(getBrowserRecord(browserId)).toBeNull();
    } finally {
      await act(() => root.unmount());
      host.remove();
      removeChatBrowserPreview(workspaceKey, browserId);
      removeChatBrowserPreview(workspaceKey, "later-browser");
      useBrowserStore.getState().removeBrowser(browserId);
      removeResidentBrowserWebview(browserId);
      useWorkspaceLayoutStore.setState(previousLayout);
    }
  },
);
