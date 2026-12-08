import type { DaemonClient } from "@getpaseo/client/internal/daemon-client";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import React, { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { I18nextProvider } from "react-i18next";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { CoreRegistriesProvider } from "@/core-actions/testing";
import { i18n } from "@/i18n/i18next";
import { PaneFocusProvider, PaneProvider } from "@/panels/pane-context";
import { ensurePanelsRegistered } from "@/panels/register-panels";
import { pluginExecutionApprovals } from "@/plugins/execution-approval";
import { pluginRegistry } from "@/plugins/registry";
import { NewTabLauncherProvider } from "@/workspace-tabs/launcher";
import { newTabPanelRegistration } from "./new-tab-panel";

vi.mock("expo-router", () => ({
  useRouter: () => ({ push: vi.fn() }),
  useLocalSearchParams: () => ({}),
  usePathname: () => "/",
}));

vi.mock("@/desktop/browser/preview-hosts", () => ({
  browserPreviewHosts: () => [{ serverId: "mini-fixture", label: "macmini" }],
}));

vi.mock("@/avatar/assets", () => ({ sunnyAssets: {} }));

ensurePanelsRegistered();

const SERVER_ID = "new-tab-spacing-server";
const WORKSPACE_ID = "new-tab-spacing-workspace";
const TAB_ID = "tab-new";
const noop = () => undefined;

const fakeDaemon = {
  observeEvents: () => ({
    ready: Promise.resolve({ subscriptionId: "events" }),
    subscribe: () => () => undefined,
    release: async () => undefined,
  }),
} as unknown as DaemonClient;

const NewTabPanel = newTabPanelRegistration.component;

const PANE_FOCUS_VALUE = {
  isWorkspaceFocused: true,
  isPaneFocused: true,
  isInteractive: true,
  focusPane: noop,
};

const PANE_VALUE = {
  host: "main" as const,
  serverId: SERVER_ID,
  workspaceId: WORKSPACE_ID,
  tabId: TAB_ID,
  target: { kind: "new_tab" as const },
  openTab: noop,
  openPreferredTarget: noop,
  closeCurrentTab: noop,
  retargetCurrentTab: noop,
  setCurrentTabState: noop,
  openFileInWorkspace: noop,
  openImportSheet: noop,
};

const LAUNCHER_VALUE = {
  showChanges: true,
  showPullRequest: false,
  showBrowser: true,
  terminalDisabled: false,
  launch: noop,
};

const EXPLORER_PANE_VALUE = { ...PANE_VALUE, host: "explorer" as const };

function renderExplorer(root: Root, launcher: typeof LAUNCHER_VALUE) {
  act(() => {
    root.render(
      <QueryClientProvider client={new QueryClient()}>
        <I18nextProvider i18n={i18n}>
          <CoreRegistriesProvider>
            <PaneFocusProvider value={PANE_FOCUS_VALUE}>
              <PaneProvider value={EXPLORER_PANE_VALUE}>
                <NewTabLauncherProvider value={launcher}>
                  <NewTabPanel />
                </NewTabLauncherProvider>
              </PaneProvider>
            </PaneFocusProvider>
          </CoreRegistriesProvider>
        </I18nextProvider>
      </QueryClientProvider>,
    );
  });
}

describe("NewTabPanel spacing and plugin panel grouping", () => {
  let root: Root;
  let host: HTMLDivElement;

  beforeEach(() => {
    vi.stubGlobal("React", React);
    vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
    host = document.createElement("div");
    host.style.width = "1024px";
    host.style.height = "800px";
    host.style.display = "flex";
    document.body.appendChild(host);
    root = createRoot(host);

    pluginExecutionApprovals.setDecision(SERVER_ID, "launcher-plugin", "approved");
    pluginRegistry.installCatalog(
      SERVER_ID,
      [
        {
          id: "launcher-plugin",
          requirements: { paseo: ">=0.8.0" },
          clientBundle: `(function() {
            const Component = () => null;
            return { default: function(client) {
              client.addWorkspacePanel({
                id: "decision",
                title: "Decision",
                icon: "Scale",
                Component,
              });
              return function() {};
            }};
          })`,
        },
      ],
      { client: fakeDaemon, audio: { play: async () => 0 } },
    );
  });

  afterEach(() => {
    act(() => root.unmount());
    host.remove();
    pluginRegistry.removeHost(SERVER_ID);
    pluginExecutionApprovals.clearHost(SERVER_ID);
    vi.unstubAllGlobals();
  });

  it("keeps Files and Changes selectable in Explorer before Git status loads", () => {
    const launch = vi.fn();
    act(() => {
      root.render(
        <QueryClientProvider client={new QueryClient()}>
          <I18nextProvider i18n={i18n}>
            <CoreRegistriesProvider>
              <PaneFocusProvider value={PANE_FOCUS_VALUE}>
                <PaneProvider value={{ ...PANE_VALUE, host: "explorer" }}>
                  <NewTabLauncherProvider value={{ ...LAUNCHER_VALUE, showChanges: false, launch }}>
                    <NewTabPanel />
                  </NewTabLauncherProvider>
                </PaneProvider>
              </PaneFocusProvider>
            </CoreRegistriesProvider>
          </I18nextProvider>
        </QueryClientProvider>,
      );
    });
    const items = Array.from(
      host.querySelectorAll<HTMLElement>('[data-new-tab-launcher-row="true"]'),
    );
    expect(items.map((node) => node.dataset.testid)).toEqual(
      ["terminal", "files", "changes", "browser", "avatar"].map((id) => "workspace-new-tab-" + id),
    );
    act(() => items[1]?.click());
    act(() => items[2]?.click());
    expect(launch.mock.calls.map(([selection]) => selection)).toEqual([
      { kind: "target", target: { kind: "files" } },
      { kind: "target", target: { kind: "changes_tree" } },
    ]);
  });

  it("opens a selected remote host in the current Explorer slot and doesn't launch unknown hosts", () => {
    const launch = vi.fn();
    renderExplorer(root, { ...LAUNCHER_VALUE, launch });
    const input = host.querySelector<HTMLInputElement>(
      '[data-testid="workspace-explorer-new-tab-input"]',
    )!;
    const type = (value: string) =>
      act(() => {
        Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(
          input,
          value,
        );
        input.dispatchEvent(new Event("input", { bubbles: true }));
      });
    type("@unregistered:3170");
    expect(host.querySelector('[data-testid="workspace-explorer-new-tab-url-result"]')).toBeNull();
    expect(launch).not.toHaveBeenCalled();
    type("@macmini:3170");
    act(() =>
      host
        .querySelector<HTMLElement>('[data-testid="workspace-explorer-new-tab-url-result"]')!
        .click(),
    );
    expect(launch).toHaveBeenCalledWith(
      {
        kind: "browser",
        initialUrl: "http://localhost:3170/",
        routingMode: "host",
        routingServerId: "mini-fixture",
      },
      { kind: "replace", tabId: TAB_ID },
    );
    type("http://121.21.33.44:3000");
    act(() =>
      host
        .querySelector<HTMLElement>('[data-testid="workspace-explorer-new-tab-url-result"]')!
        .click(),
    );
    expect(launch).toHaveBeenLastCalledWith(
      { kind: "browser", initialUrl: "http://121.21.33.44:3000/", routingMode: "local" },
      { kind: "replace", tabId: TAB_ID },
    );
  });

  it("places plugin workspace panels right after built-in tabs and keeps rail and header gaps uniform", () => {
    const queryClient = new QueryClient();

    act(() => {
      root.render(
        <QueryClientProvider client={queryClient}>
          <I18nextProvider i18n={i18n}>
            <CoreRegistriesProvider>
              <PaneFocusProvider value={PANE_FOCUS_VALUE}>
                <PaneProvider value={PANE_VALUE}>
                  <NewTabLauncherProvider value={LAUNCHER_VALUE}>
                    <NewTabPanel />
                  </NewTabLauncherProvider>
                </PaneProvider>
              </PaneFocusProvider>
            </CoreRegistriesProvider>
          </I18nextProvider>
        </QueryClientProvider>,
      );
    });

    const renderedRowIds = Array.from(
      host.querySelectorAll('[data-new-tab-launcher-row="true"]'),
    ).map((node) => node.getAttribute("data-testid"));
    expect(renderedRowIds.slice(0, 5)).toEqual([
      "workspace-new-tab-agent",
      "workspace-new-tab-terminal",
      "workspace-new-tab-diff",
      "workspace-new-tab-browser",
      "workspace-new-tab-plugin:launcher-plugin:decision",
    ]);

    const box = (selector: string) => {
      const node = host.querySelector(selector);
      expect(node).not.toBeNull();
      return node!.getBoundingClientRect();
    };

    const agentBox = box('[data-testid="workspace-new-tab-agent"]');
    const terminalBox = box('[data-testid="workspace-new-tab-terminal"]');
    const browserBox = box('[data-testid="workspace-new-tab-browser"]');
    const decisionBox = box('[data-testid="workspace-new-tab-plugin:launcher-plugin:decision"]');
    const firstProfileBox = box('[data-testid="workspace-new-tab-terminal-profile:claude"]');
    const profileLabel = Array.from(host.querySelectorAll("*")).find(
      (node) => node.children.length === 0 && node.textContent === "Terminal profiles",
    );
    expect(profileLabel?.parentElement).toBeTruthy();
    const profileHeaderBox = profileLabel!.parentElement!.getBoundingClientRect();

    expect(Math.round(terminalBox.top - agentBox.bottom)).toBe(4);
    expect(Math.round(decisionBox.top - browserBox.bottom)).toBe(4);
    expect(Math.round(profileHeaderBox.top - decisionBox.bottom)).toBe(32);
    expect(Math.round(firstProfileBox.top - profileHeaderBox.bottom)).toBe(4);
  });
});
