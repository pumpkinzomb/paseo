import React, { act } from "react";
import { createRoot } from "react-dom/client";
import { expect, it } from "vitest";
import { page } from "vitest/browser";
import { createWorkspaceBrowser, getBrowserRecord, useBrowserStore } from "@/desktop/browser/store";
import { useWorkspaceBrowserStore } from "@/desktop/browser/workspace-store";
import {
  selectIsExplorerSidebarVisible,
  useWorkspaceLayoutStore,
} from "@/stores/workspace-layout-store";
import { buildWorkspaceTabPersistenceKey } from "@/workspace-tabs/model";
import { BrowserChatPreview } from "./card";
import { publishChatBrowserPreview, removeChatBrowserPreview } from "./store";

Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });

it("shows a live preview only in the owning chat and opens the existing background tab once", async () => {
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
  const previousWorkspaceBrowser = useWorkspaceBrowserStore.getState();
  const screenshotDataUrl =
    "data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+aIzwAAAAASUVORK5CYII=";
  const { browserId } = createWorkspaceBrowser({ initialUrl: "about:blank" });
  const isVisible = () =>
    selectIsExplorerSidebarVisible(useWorkspaceLayoutStore.getState(), workspaceKey);
  const render = (key: string, agent: string, id = browserId) =>
    act(() =>
      root.render(<BrowserChatPreview workspaceKey={key} agentId={agent} browserId={id} />),
    );
  try {
    useWorkspaceLayoutStore.getState().setLayoutMode("split-panes");
    useWorkspaceBrowserStore.getState().openPage(workspaceKey, browserId, { background: true });
    publishChatBrowserPreview({
      workspaceKey,
      agentId,
      browserId,
      title: "Local test browser",
      screenshotDataUrl,
    });
    expect(isVisible()).toBe(false);
    await render(foreignKey, agentId);
    expect(host.querySelector("[data-testid=browser-chat-preview]")).toBeNull();
    await render(workspaceKey, "other-lead");
    expect(host.querySelector("[data-testid=browser-chat-preview]")).toBeNull();
    await render(workspaceKey, agentId, "different-browser-id");
    expect(host.querySelector("[data-testid=browser-chat-preview]")).toBeNull();
    await render(workspaceKey, agentId);
    const card = page.getByTestId("browser-chat-preview");
    await expect.element(card).toBeVisible();
    await expect.element(page.getByTestId("browser-chat-preview-image")).toBeVisible();
    expect(isVisible()).toBe(false);

    await act(() => card.click());
    expect(isVisible()).toBe(true);
    const originalCard = host.querySelector("[data-testid=browser-chat-preview]");
    await act(() => {
      useWorkspaceLayoutStore.getState().hideExplorerSidebar(workspaceKey);
      publishChatBrowserPreview({
        workspaceKey,
        agentId,
        browserId: "later-browser",
        title: "Later tab",
        screenshotDataUrl,
      });
    });
    expect(isVisible()).toBe(false);
    expect(host.querySelector("[data-testid=browser-chat-preview]")).toBe(originalCard);
    expect(originalCard?.textContent).toContain("Local test browser");
    await act(() => card.click());
    expect(isVisible()).toBe(true);
    expect(useWorkspaceBrowserStore.getState().panelsByWorkspace[workspaceKey]).toEqual({
      browserIds: [browserId],
      activeBrowserId: browserId,
    });
    expect(getBrowserRecord(browserId)?.url).toBe("about:blank");

    await act(() => {
      useWorkspaceBrowserStore.getState().closePage(workspaceKey, browserId);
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
    useWorkspaceBrowserStore.setState(previousWorkspaceBrowser);
    useWorkspaceLayoutStore.setState(previousLayout);
  }
});
