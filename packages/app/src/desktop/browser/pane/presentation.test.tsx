// @vitest-environment jsdom
import React from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { within } from "@testing-library/dom";
import { expect, it, vi } from "vitest";
import { i18n } from "@/i18n/i18next";
import { BrowserPane } from "./index.electron";

const fixture = vi.hoisted(() => ({
  agent: false,
  error: "",
  chrome: vi.fn(),
  url: "http://localhost/",
  actions: new Map<string, () => void>(),
}));
vi.mock("@/desktop/host", () => ({
  getDesktopWindowChromeMode: () => null,
  isElectronRuntime: () => true,
  isElectronRuntimeMac: () => false,
  getDesktopHost: () => ({ browser: { chromeTab: fixture.chrome } }),
}));
vi.mock("../profiles", () => ({
  DEFAULT_BROWSER_PROFILE_SLUG: "demo",
  useBrowserProfileCatalog: () => ({ data: [] }),
}));
vi.mock("./profile-selector.electron", () => ({ ProfileSelector: () => null }));
vi.mock("../proxy", () => ({
  useHostBrowserProxy: () => ({ kind: "ready", effectiveRoutingMode: "local" }),
}));
vi.mock("./use-chrome-reconnect", () => ({ useChromeReconnect: () => null }));
vi.mock("../resident-webviews", () => ({}));
vi.mock("./element-selector.electron", () => ({ createElementSelectorController: () => ({}) }));
vi.mock("@/desktop/browser/open-url-in-workspace", () => ({}));
vi.mock("@/attachments/service", () => ({}));
vi.mock("@/runtime/host-runtime", () => ({ getHostRuntimeStore: () => ({}) }));
vi.mock("@/stores/session-store", () => ({}));
vi.mock("@/components/ui/button", () => ({}));
vi.mock("@/utils/open-external-url", () => ({}));
vi.mock("@/components/ui/loading-spinner", () => ({ LoadingSpinner: () => null }));
vi.mock("@/desktop/browser/preview-hosts", () => ({}));
vi.mock("@/components/ui/text-input", () => ({
  EditingTextInput: ({
    accessibilityLabel,
    initialValue,
  }: {
    accessibilityLabel: string;
    initialValue: string;
  }) => <input aria-label={accessibilityLabel} value={initialValue} readOnly />,
}));
vi.mock("@/components/ui/dropdown-menu", () => ({
  DropdownMenu: ({ children }: { children: React.ReactNode }) => children,
  DropdownMenuContent: ({ children }: { children: React.ReactNode }) => children,
  DropdownMenuTrigger: ({ accessibilityLabel }: { accessibilityLabel: string }) => (
    <button type="button" aria-label={accessibilityLabel} />
  ),
  DropdownMenuLabel: () => null,
  DropdownMenuItem: ({
    children,
    onSelect,
  }: {
    children: React.ReactNode;
    onSelect: () => void;
  }) => {
    if (typeof children === "string") fixture.actions.set(children, onSelect);
    return null;
  },
  DropdownMenuSeparator: () => null,
}));
vi.mock("@/hosts/host-icon-glyph", () => ({}));
vi.mock("@/components/ui/form-field", () => ({}));
vi.mock("@/components/ui/alert", () => ({}));
vi.mock("@/components/ui/tooltip", () => ({
  Tooltip: ({ children }: { children: React.ReactNode }) => children,
  TooltipTrigger: ({ children }: { children: React.ReactNode }) => children,
  TooltipContent: () => null,
}));

vi.mock("@/attachments/workspace-attachments-store", () => ({
  useWorkspaceAttachments: () => [],
  useWorkspaceAttachmentsStore: () => undefined,
  buildWorkspaceAttachmentScopeKey: () => "demo",
}));
vi.mock("../automation/focus-guard", () => ({}));
vi.mock("@/contexts/toast-context", () => ({ useToast: () => ({}) }));
vi.mock("@/desktop/browser/store", () => ({
  normalizeWorkspaceBrowserUrl: (s: string) => s,
  RESPONSIVE_BROWSER_VIEWPORT: { mode: "responsive" },
  useBrowserStore: (select: (state: unknown) => unknown) =>
    select({
      browsersById: {
        demo: {
          url: fixture.url,
          agentScopeKey: fixture.agent ? "sample" : undefined,
          lastError: fixture.error,
        },
      },
    }),
}));

// Static render only. No guest, effect, navigation or real host is mounted.
it.each([
  { agent: true, error: "" },
  { agent: false, error: "" },
  { agent: true, error: "Local page disconnected" },
])("preserves toolbar and error presentation (agent=$agent, error=$error)", ({ agent, error }) => {
  fixture.agent = agent;
  fixture.error = error;
  const node = document.createElement("div");
  node.innerHTML = renderToStaticMarkup(
    <BrowserPane browserId="demo" serverId="sample" workspaceId="local" cwd={null} />,
  );
  const ui = within(node);
  expect(
    ui
      .getByRole("textbox", { name: i18n.t("workspace.browser.controls.browserUrl") })
      .getAttribute("value"),
  ).toBe("http://localhost/");
  expect(
    ui.queryAllByRole("button", { name: i18n.t("workspace.browser.controls.chromeShare") }),
  ).toHaveLength(agent ? 0 : 1);
  expect(node.querySelector("select,details,[role=combobox],webview")).toBeNull();
  expect(node.textContent?.includes("Local page disconnected")).toBe(Boolean(error));
  expect(fixture.chrome).not.toHaveBeenCalled();
});

it.each([true, false])(
  "separates new Chrome site launch from existing tab pairing (agent=$0)",
  (agent) => {
    fixture.actions.clear();
    fixture.agent = agent;
    fixture.error = "";
    fixture.url = "https://example.org/account?private=1";
    fixture.chrome.mockResolvedValue({ image: null });
    try {
      renderToStaticMarkup(
        <BrowserPane browserId="demo" serverId="sample" workspaceId="local" cwd={null} />,
      );
      const launch = fixture.actions.get(
        i18n.t("workspace.browser.controls.launchChromeHome", { site: "example.org" }),
      );
      const pair = fixture.actions.get("Chrome");
      expect(fixture.chrome).not.toHaveBeenCalled();
      if (agent) {
        expect(launch).toBeUndefined();
        expect(pair).toBeUndefined();
        return;
      }
      expect(launch).toBeDefined();
      expect(pair).toBeDefined();
      launch?.();
      pair?.();
      expect(fixture.chrome.mock.calls).toEqual([
        ["demo", "launch", "Chrome", "https://example.org/"],
        ["demo", "start", "Chrome", undefined],
      ]);
    } finally {
      fixture.url = "http://localhost/";
      fixture.chrome.mockReset();
      fixture.actions.clear();
    }
  },
);
