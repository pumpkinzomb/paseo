import { beforeEach, describe, expect, test, vi } from "vitest";
import type { SessionInboundMessage, SessionOutboundMessage } from "@getpaseo/protocol/messages";
import { createJSONStorage, type StateStorage } from "zustand/middleware";
import { mountBrowserAutomationHandler, type BrowserAutomationHandlerOptions } from "./handler";
import { getResidentBrowserWebview } from "../resident-webviews";
import { revealExistingWorkspaceBrowserPage } from "../workspace-navigation";
import { useWorkspaceBrowserStore } from "../workspace-store";
import type { DesktopHostBridge } from "@/desktop/host";
import { useBrowserStore } from "@/desktop/browser/store";
import { findPaneById } from "@/stores/workspace-layout-actions";
import { useWorkspaceLayoutStore } from "@/stores/workspace-layout-store";
import { buildWorkspaceTabPersistenceKey } from "@/workspace-tabs/model";

const residentGuests = vi.hoisted(() => new Map<string, HTMLElement>());
vi.mock(import("../resident-webviews"), async (original) => ({
  ...(await original()),
  getResidentBrowserWebview: (id: string) => residentGuests.get(id) ?? null,
  removeResidentBrowserWebview: (id: string) => {
    residentGuests.delete(id);
  },
}));

type BrowserAutomationExecuteRequest = Extract<
  SessionOutboundMessage,
  { type: "browser.automation.execute.request" }
>;
type BrowserAutomationExecuteResponse = Extract<
  SessionInboundMessage,
  { type: "browser.automation.execute.response" }
>;
type BrowserAutomationResponsePayload = BrowserAutomationExecuteResponse["payload"];

class FakeStateStorage implements StateStorage {
  private readonly values = new Map<string, string>();

  public getItem = (key: string): string | null => this.values.get(key) ?? null;

  public setItem = (key: string, value: string): void => {
    this.values.set(key, value);
  };

  public removeItem = (key: string): void => {
    this.values.delete(key);
  };

  public clear(): void {
    this.values.clear();
  }
}

class FakeDaemonClient {
  public readonly sentResponses: BrowserAutomationExecuteResponse[] = [];
  private handler: ((request: BrowserAutomationExecuteRequest) => void) | null = null;

  public on(
    type: "browser.automation.execute.request",
    handler: (request: BrowserAutomationExecuteRequest) => void,
  ): () => void {
    expect(type).toBe("browser.automation.execute.request");
    this.handler = handler;
    return () => {
      if (this.handler === handler) {
        this.handler = null;
      }
    };
  }

  public sendBrowserAutomationExecuteResponse(response: BrowserAutomationExecuteResponse): void {
    this.sentResponses.push(response);
  }

  public receive(nextRequest: BrowserAutomationExecuteRequest): void {
    this.handler?.(nextRequest);
  }

  public payloadAt(index: number): BrowserAutomationResponsePayload {
    const response = this.sentResponses[index];
    if (!response) {
      throw new Error(`Missing browser automation response at index ${index}`);
    }
    return response.payload;
  }
}

class FakeBrowserBridge {
  public readonly executedRequests: BrowserAutomationExecuteRequest[] = [];
  public readonly unregisteredWorkspaceBrowsers: string[] = [];
  public readonly activeWorkspaceBrowsers: Array<{
    browserId: string | null;
    workspaceId: string;
  }> = [];
  public response: BrowserAutomationResponsePayload | null = null;
  public thrownError: unknown = null;

  public readonly agentProfiles: unknown[] = [];
  public prepareAgentProfile = async (scope: unknown) => {
    this.agentProfiles.push(scope);
    return "paseo-agent-browser-" + "a".repeat(64);
  };
  public registerAttachedBrowser = async () => {};

  public executeAutomationCommand = async (
    request: BrowserAutomationExecuteRequest,
  ): Promise<BrowserAutomationResponsePayload> => {
    this.executedRequests.push(request);
    if (this.thrownError) {
      throw this.thrownError;
    }
    return this.response ?? currentListTabsPayload(request.requestId);
  };

  public unregisterWorkspaceBrowser = async (browserId: string): Promise<void> => {
    this.unregisteredWorkspaceBrowsers.push(browserId);
  };

  public setWorkspaceActiveBrowser = async (input: {
    browserId: string | null;
    workspaceId: string;
  }): Promise<void> => {
    this.activeWorkspaceBrowsers.push(input);
  };
}

class FakeResidentBrowser {
  public readonly ensuredWebviews: Array<{
    browserId: string;
    workspaceId: string;
    url: string;
    partition?: string;
  }> = [];

  public ensure = (input: {
    browserId: string;
    workspaceId: string;
    url: string;
    partition?: string;
  }): HTMLElement | null => {
    this.ensuredWebviews.push(input);
    const guest = {} as HTMLElement;
    residentGuests.set(input.browserId, guest);
    return guest;
  };
}

class BrowserAutomationHandlerHarness {
  public readonly client = new FakeDaemonClient();
  public readonly browser = new FakeBrowserBridge();
  public readonly resident = new FakeResidentBrowser();
  private unsubscribe: (() => void) | null = null;

  public mount(
    input: {
      serverId?: string;
      host?: DesktopHostBridge | null;
      readHostBrowserRouting?: BrowserAutomationHandlerOptions["readHostBrowserRouting"];
      prepareHostBrowserPartition?: BrowserAutomationHandlerOptions["prepareHostBrowserPartition"];
      registrationWaitTimeoutMs?: number;
      registrationPollIntervalMs?: number;
    } = {},
  ): void {
    this.unsubscribe = mountBrowserAutomationHandler({
      client: this.client,
      serverId: input.serverId ?? "server-1",
      getHost: () => (input.host === undefined ? { browser: this.browser } : input.host),
      ensureResidentBrowserWebview: this.resident.ensure,
      readHostBrowserRouting: input.readHostBrowserRouting ?? (() => ({ kind: "local" })),
      ...(input.prepareHostBrowserPartition
        ? { prepareHostBrowserPartition: input.prepareHostBrowserPartition }
        : {}),
      ...(input.registrationWaitTimeoutMs !== undefined
        ? { registrationWaitTimeoutMs: input.registrationWaitTimeoutMs }
        : {}),
      ...(input.registrationPollIntervalMs !== undefined
        ? { registrationPollIntervalMs: input.registrationPollIntervalMs }
        : {}),
    });
  }

  public unmount(): void {
    this.unsubscribe?.();
    this.unsubscribe = null;
  }

  public receive(request: BrowserAutomationExecuteRequest): void {
    this.client.receive(request);
  }
}

function browserAutomationRequest(): BrowserAutomationExecuteRequest {
  return {
    type: "browser.automation.execute.request",
    requestId: "req-1",
    agentId: "agent-1",
    workspaceId: "wks_workspace_a",
    agentBrowserIsolation: true,
    command: { command: "list_tabs", args: {} },
  };
}

function browserNewTabRequest(input?: { url?: string }): BrowserAutomationExecuteRequest {
  return {
    type: "browser.automation.execute.request",
    requestId: "req-new",
    agentId: "agent-1",
    agentBrowserIsolation: true,
    workspaceId: "wks_workspace_a",
    command: {
      command: "new_tab",
      args: { url: input?.url ?? "https://example.com" },
    },
  };
}

function browserResizeRequest(
  browserId: string,
  input: { workspaceId?: string } = {},
): BrowserAutomationExecuteRequest {
  return {
    type: "browser.automation.execute.request",
    requestId: "req-resize",
    agentId: "agent-1",
    agentBrowserIsolation: true,
    workspaceId: input.workspaceId ?? "wks_workspace_a",
    command: {
      command: "resize",
      args: { browserId, width: 1024, height: 768 },
    },
  };
}

function browserCloseTabRequest(browserId: string): BrowserAutomationExecuteRequest {
  return {
    type: "browser.automation.execute.request",
    requestId: "req-close-tab",
    agentId: "agent-1",
    agentBrowserIsolation: true,
    workspaceId: "wks_workspace_a",
    command: {
      command: "close_tab",
      args: { browserId },
    },
  };
}

function emptyListTabsPayload(requestId = "req-new:list_tabs"): BrowserAutomationResponsePayload {
  return {
    requestId,
    ok: true,
    result: {
      command: "list_tabs",
      tabs: [],
    },
  };
}

function currentListTabsPayload(requestId = "req-new:list_tabs"): BrowserAutomationResponsePayload {
  return {
    requestId,
    ok: true,
    result: {
      command: "list_tabs",
      tabs: currentBrowserTabs(),
    },
  };
}

function currentBrowserTabs() {
  return Object.values(useBrowserStore.getState().browsersById).map((browser) => ({
    browserId: browser.browserId,
    workspaceId: "wks_workspace_a",
    url: browser.url,
    title: browser.title,
    isActive: true,
    isLoading: false,
  }));
}

function newTabResultFrom(
  payload: BrowserAutomationResponsePayload,
  expectedUrl = "https://example.com",
) {
  expect(payload).toMatchObject({
    requestId: "req-new",
    ok: true,
    result: { command: "new_tab", workspaceId: "wks_workspace_a", url: expectedUrl },
  });
  if (!payload.ok || payload.result.command !== "new_tab") {
    throw new Error("Expected browser_new_tab success payload");
  }
  return payload.result;
}

function workspaceBrowserTabs(workspaceKey: string, browserId: string) {
  return useWorkspaceLayoutStore
    .getState()
    .getWorkspaceTabs(workspaceKey)
    .filter((tab) => tab.target.kind === "browser" && tab.target.browserId === browserId);
}

function flushAsyncWork(): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, 0));
}

function waitForRegistrationTimeout(): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, 20));
}

const browserAutomationStorage = new FakeStateStorage();
useBrowserStore.persist.setOptions({
  storage: createJSONStorage(() => browserAutomationStorage),
});
useWorkspaceLayoutStore.persist.setOptions({
  storage: createJSONStorage(() => browserAutomationStorage),
});

useWorkspaceBrowserStore.persist.setOptions({
  storage: createJSONStorage(() => browserAutomationStorage),
});

describe("mountBrowserAutomationHandler", () => {
  beforeEach(() => {
    browserAutomationStorage.clear();
    residentGuests.clear();
    useBrowserStore.setState({ browsersById: {} });
    useWorkspaceBrowserStore.setState({ panelsByWorkspace: {} });
    useWorkspaceLayoutStore.setState({
      layoutByWorkspace: {},
      sidePaneIdByWorkspace: {},
      layoutMode: "split-panes",
      focusRequest: null,
    });
  });

  test("browser_new_tab parks a page; explicit reveal opens the same page without moving focus", async () => {
    const browser = new BrowserAutomationHandlerHarness();
    const workspaceKey = buildWorkspaceTabPersistenceKey({
      serverId: "server-1",
      workspaceId: "wks_workspace_a",
    });
    if (!workspaceKey) {
      throw new Error("Expected workspace key");
    }
    const previousFocusedTabId = useWorkspaceLayoutStore.getState().openTab({
      workspaceKey: workspaceKey,
      target: { kind: "draft", draftId: "human-draft" },
      intent: "reveal",
    });
    const previousFocusRequest = useWorkspaceLayoutStore.getState().focusRequest;
    browser.mount({ serverId: "server-1" });

    browser.receive(browserNewTabRequest());
    await flushAsyncWork();

    const result = newTabResultFrom(browser.client.payloadAt(0));
    const openedTabs = workspaceBrowserTabs(workspaceKey, result.browserId);
    expect(
      findPaneById(
        useWorkspaceLayoutStore.getState().layoutByWorkspace[workspaceKey].root,
        "explorer",
      )?.hidden,
    ).toBe(true);
    expect(useWorkspaceBrowserStore.getState().panelsByWorkspace[workspaceKey]).toBeUndefined();
    const parked = getResidentBrowserWebview(result.browserId);
    expect(parked).not.toBeNull();
    expect(revealExistingWorkspaceBrowserPage("other-workspace", result.browserId)).toBe(false);
    expect(revealExistingWorkspaceBrowserPage(workspaceKey, result.browserId)).toBe(true);
    expect(getResidentBrowserWebview(result.browserId)).toBe(parked);
    expect(browserAutomationStorage.getItem("workspace-browser-store")).not.toContain(
      result.browserId,
    );
    expect(browserAutomationStorage.getItem("workspace-browser-panels")).not.toContain(
      result.browserId,
    );
    const layout = useWorkspaceLayoutStore.getState().layoutByWorkspace[workspaceKey];
    expect(openedTabs).toEqual([]);
    expect(useWorkspaceBrowserStore.getState().panelsByWorkspace[workspaceKey]).toEqual({
      browserIds: [result.browserId],
      activeBrowserId: result.browserId,
    });
    if (!layout) {
      throw new Error("Expected workspace layout");
    }
    expect(layout.root.kind).toBe("group");
    const sidebar = findPaneById(layout.root, "explorer");
    expect(sidebar?.hidden).not.toBe(true);
    expect(sidebar?.focusedTabId).toBe("browser_workspace");
    expect(sidebar?.tabIds.filter((id) => id === "browser_workspace")).toHaveLength(1);

    expect(findPaneById(layout.root, "main")).toEqual(
      expect.objectContaining({ focusedTabId: previousFocusedTabId }),
    );
    expect(useWorkspaceLayoutStore.getState().sidePaneIdByWorkspace[workspaceKey]).toBeUndefined();
    expect(layout.focusedPaneId).toBe("main");
    expect(useWorkspaceLayoutStore.getState().focusRequest).toEqual(previousFocusRequest);
    expect(browser.browser.activeWorkspaceBrowsers).toEqual([]);
    expect(browser.resident.ensuredWebviews).toEqual([
      expect.objectContaining({
        browserId: result.browserId,
        workspaceId: "wks_workspace_a",
        url: "https://example.com",
        keepGuestMounted: true,
        agentScope: { serverId: "server-1", workspaceId: "wks_workspace_a", agentId: "agent-1" },
        profileHost: expect.objectContaining({
          profilePartition: expect.stringMatching(/^paseo-agent-browser-/),
        }),
      }),
    ]);
    expect(browser.browser.executedRequests).toEqual([
      {
        type: "browser.automation.execute.request",
        requestId: "req-new:list_tabs",
        agentId: "agent-1",
        agentBrowserIsolation: true,
        workspaceId: "wks_workspace_a",
        command: { command: "list_tabs", args: {} },
      },
    ]);
  });

  test("hidden sidebar keeps processing commands and new pages without reopening", async () => {
    const browser = new BrowserAutomationHandlerHarness();
    const workspaceKey = buildWorkspaceTabPersistenceKey({
      serverId: "server-1",
      workspaceId: "wks_workspace_a",
    });
    if (!workspaceKey) throw new Error("Expected workspace key");
    useWorkspaceLayoutStore.getState().openTab({
      workspaceKey,
      target: { kind: "agent", agentId: "agent-1" },
      intent: "reveal",
    });
    browser.mount({ serverId: "server-1" });
    browser.receive(browserNewTabRequest());
    await flushAsyncWork();
    const first = newTabResultFrom(browser.client.payloadAt(0));
    expect(revealExistingWorkspaceBrowserPage(workspaceKey, first.browserId)).toBe(true);
    useWorkspaceLayoutStore.getState().hideExplorerSidebar(workspaceKey);
    browser.receive({
      ...browserNewTabRequest(),
      requestId: "hidden-snapshot",
      command: { command: "snapshot", args: { browserId: first.browserId } },
    });
    await flushAsyncWork();
    expect(
      findPaneById(
        useWorkspaceLayoutStore.getState().layoutByWorkspace[workspaceKey].root,
        "explorer",
      )?.hidden,
    ).toBe(true);
    browser.receive(browserNewTabRequest());
    await flushAsyncWork();
    expect(
      findPaneById(
        useWorkspaceLayoutStore.getState().layoutByWorkspace[workspaceKey].root,
        "explorer",
      )?.hidden,
    ).toBe(true);
    expect(
      useWorkspaceBrowserStore.getState().panelsByWorkspace[workspaceKey]?.browserIds,
    ).toHaveLength(1);
    expect(browser.browser.unregisteredWorkspaceBrowsers).toEqual([]);
    useWorkspaceLayoutStore.getState().showExplorerSidebar(workspaceKey);
    expect(
      findPaneById(
        useWorkspaceLayoutStore.getState().layoutByWorkspace[workspaceKey].root,
        "explorer",
      )?.hidden,
    ).not.toBe(true);
  });

  test("agent commands do not change the open browser page or focus while preserving the conversation", async () => {
    const browser = new BrowserAutomationHandlerHarness();
    const workspaceKey = buildWorkspaceTabPersistenceKey({
      serverId: "server-1",
      workspaceId: "wks_workspace_a",
    });
    if (!workspaceKey) throw new Error("Expected workspace key");
    const store = useWorkspaceLayoutStore.getState();
    const chatTabId = store.openTab({
      workspaceKey,
      target: { kind: "agent", agentId: "agent-1" },
      intent: "reveal",
    });
    const focusRequest = useWorkspaceLayoutStore.getState().focusRequest;
    browser.mount({ serverId: "server-1" });
    browser.receive(browserNewTabRequest());
    await flushAsyncWork();
    const first = newTabResultFrom(browser.client.payloadAt(0));
    browser.receive(browserNewTabRequest());
    await flushAsyncWork();
    const second = newTabResultFrom(browser.client.payloadAt(1));
    expect(revealExistingWorkspaceBrowserPage(workspaceKey, second.browserId)).toBe(true);
    expect(
      useWorkspaceBrowserStore.getState().panelsByWorkspace[workspaceKey]?.activeBrowserId,
    ).toBe(second.browserId);

    browser.receive({
      ...browserNewTabRequest(),
      requestId: "req-snapshot-first",
      command: { command: "snapshot", args: { browserId: first.browserId } },
    });
    await flushAsyncWork();
    const state = useWorkspaceLayoutStore.getState();
    const layout = state.layoutByWorkspace[workspaceKey];
    expect(state.sidePaneIdByWorkspace[workspaceKey]).toBeUndefined();
    expect(useWorkspaceBrowserStore.getState().panelsByWorkspace[workspaceKey]).toEqual({
      browserIds: [second.browserId],
      activeBrowserId: second.browserId,
    });
    expect(findPaneById(layout.root, "main")?.focusedTabId).toBe(chatTabId);
    expect(layout.focusedPaneId).toBe("main");
    expect(state.focusRequest).toEqual(focusRequest);
    expect(browser.resident.ensuredWebviews).toHaveLength(2);
    const sidebar = findPaneById(layout.root, "explorer");
    expect(sidebar?.tabIds.filter((id) => id === "browser_workspace")).toHaveLength(1);
    expect(sidebar?.focusedTabId).toBe("browser_workspace");

    browser.receive(browserCloseTabRequest(first.browserId));
    await flushAsyncWork();
    expect(useWorkspaceBrowserStore.getState().panelsByWorkspace[workspaceKey]).toEqual({
      browserIds: [second.browserId],
      activeBrowserId: second.browserId,
    });
    expect(browser.browser.unregisteredWorkspaceBrowsers).toEqual([first.browserId]);
    expect(revealExistingWorkspaceBrowserPage(workspaceKey, first.browserId)).toBe(false);
    expect(useBrowserStore.getState().browsersById[second.browserId]).toBeDefined();
  });

  test("agent cannot read or present a personal browser tab", async () => {
    const browser = new BrowserAutomationHandlerHarness();
    const workspaceKey = buildWorkspaceTabPersistenceKey({
      serverId: "server-1",
      workspaceId: "wks_workspace_a",
    });
    if (!workspaceKey) throw new Error("Expected workspace key");
    const browserId = useBrowserStore
      .getState()
      .createBrowser({ initialUrl: "https://example.com" });
    const store = useWorkspaceLayoutStore.getState();
    const chatTabId = store.openTab({
      workspaceKey,
      target: { kind: "agent", agentId: "agent-1" },
      intent: "reveal",
    });
    store.openTab({
      workspaceKey,
      target: { kind: "browser", browserId },
      intent: "background",
    });
    browser.mount({ serverId: "server-1" });
    browser.receive({
      ...browserNewTabRequest(),
      command: { command: "snapshot", args: { browserId } },
    });
    await flushAsyncWork();
    const state = useWorkspaceLayoutStore.getState();
    const layout = state.layoutByWorkspace[workspaceKey];
    expect(useWorkspaceBrowserStore.getState().panelsByWorkspace[workspaceKey]).toBeUndefined();
    expect(browser.client.payloadAt(0)).toMatchObject({
      ok: false,
      error: { code: "browser_tab_not_found" },
    });
    expect(browser.browser.executedRequests).toHaveLength(0);
    expect(findPaneById(layout.root, "main")?.focusedTabId).toBe(chatTabId);
    expect(layout.focusedPaneId).toBe("main");
    expect(workspaceBrowserTabs(workspaceKey, browserId)).toHaveLength(1);
    expect(browser.resident.ensuredWebviews).toEqual([]);
  });

  test.each(["compact", "single-pane"] as const)(
    "%s layouts keep browser automation in the background",
    async (layoutMode) => {
      useWorkspaceLayoutStore.setState({ layoutMode });
      const browser = new BrowserAutomationHandlerHarness();
      const workspaceKey = buildWorkspaceTabPersistenceKey({
        serverId: "server-1",
        workspaceId: "wks_workspace_a",
      });
      if (!workspaceKey) throw new Error("Expected workspace key");
      const chatTabId = useWorkspaceLayoutStore.getState().openTab({
        workspaceKey,
        target: { kind: "agent", agentId: "agent-1" },
        intent: "reveal",
      });
      browser.mount({ serverId: "server-1" });
      browser.receive(browserNewTabRequest());
      await flushAsyncWork();
      newTabResultFrom(browser.client.payloadAt(0));
      const state = useWorkspaceLayoutStore.getState();
      expect(state.sidePaneIdByWorkspace[workspaceKey]).toBeUndefined();
      expect(findPaneById(state.layoutByWorkspace[workspaceKey].root, "main")?.focusedTabId).toBe(
        chatTabId,
      );
    },
  );

  test("browser_new_tab returns a retryable timeout when the resident webview does not register", async () => {
    const browser = new BrowserAutomationHandlerHarness();
    browser.browser.response = emptyListTabsPayload();
    browser.mount({
      serverId: "server-1",
      registrationWaitTimeoutMs: 1,
      registrationPollIntervalMs: 1,
    });

    browser.receive(browserNewTabRequest());
    await waitForRegistrationTimeout();

    expect(browser.client.sentResponses).toEqual([
      {
        type: "browser.automation.execute.response",
        payload: {
          requestId: "req-new",
          ok: false,
          error: {
            code: "browser_timeout",
            message: expect.stringContaining("isolated tab did not register"),
            retryable: true,
          },
        },
      },
    ]);
    expect(browser.resident.ensuredWebviews).toEqual([
      expect.objectContaining({
        workspaceId: "wks_workspace_a",
        url: "https://example.com",
      }),
    ]);
  });

  test("browser_new_tab wraps registration bridge errors in a response", async () => {
    const browser = new BrowserAutomationHandlerHarness();
    browser.browser.thrownError = new Error("IPC registration check failed");
    browser.mount({ serverId: "server-1" });

    browser.receive(browserNewTabRequest());
    await flushAsyncWork();

    expect(browser.client.sentResponses).toEqual([
      {
        type: "browser.automation.execute.response",
        payload: {
          requestId: "req-new",
          ok: false,
          error: {
            code: "browser_unknown_error",
            message: "IPC registration check failed",
            retryable: false,
          },
        },
      },
    ]);
  });

  test("browser_resize updates resident webview dimensions", async () => {
    const browser = new BrowserAutomationHandlerHarness();
    browser.mount({ serverId: "server-1" });

    browser.receive(browserNewTabRequest());
    await flushAsyncWork();
    const result = newTabResultFrom(browser.client.payloadAt(0));

    browser.receive(browserResizeRequest(result.browserId));
    await flushAsyncWork();

    expect(browser.client.payloadAt(1)).toEqual({
      requestId: "req-resize",
      ok: true,
      result: {
        command: "resize",
        browserId: result.browserId,
        width: 1024,
        height: 768,
      },
    });
    expect(useBrowserStore.getState().browsersById[result.browserId]?.viewport).toEqual({
      mode: "fixed",
      width: 1024,
      height: 768,
    });
    expect(browser.browser.executedRequests).toHaveLength(1);
  });

  test("browser_resize returns not found for a tab outside the request workspace", async () => {
    const browser = new BrowserAutomationHandlerHarness();
    browser.mount({ serverId: "server-1" });

    browser.receive(browserNewTabRequest());
    await flushAsyncWork();
    const result = newTabResultFrom(browser.client.payloadAt(0));

    browser.receive(browserResizeRequest(result.browserId, { workspaceId: "wks_workspace_b" }));
    await flushAsyncWork();

    expect(browser.client.payloadAt(1)).toEqual({
      requestId: "req-resize",
      ok: false,
      error: {
        code: "browser_tab_not_found",
        message: `No browser tab found for ID: ${result.browserId}`,
        retryable: false,
      },
    });
  });

  test("browser_close_tab removes the workspace tab, browser record, resident webview, and registry entry", async () => {
    const browser = new BrowserAutomationHandlerHarness();
    const workspaceKey = buildWorkspaceTabPersistenceKey({
      serverId: "server-1",
      workspaceId: "wks_workspace_a",
    });
    if (!workspaceKey) {
      throw new Error("Expected workspace key");
    }
    browser.mount({ serverId: "server-1" });

    browser.receive(browserNewTabRequest());
    await flushAsyncWork();
    const result = newTabResultFrom(browser.client.payloadAt(0));

    browser.receive(browserCloseTabRequest(result.browserId));
    await flushAsyncWork();

    expect(browser.client.payloadAt(1)).toEqual({
      requestId: "req-close-tab",
      ok: true,
      result: { command: "close_tab", browserId: result.browserId },
    });
    expect(workspaceBrowserTabs(workspaceKey, result.browserId)).toEqual([]);
    expect(useWorkspaceBrowserStore.getState().panelsByWorkspace[workspaceKey]).toBeUndefined();
    expect(useBrowserStore.getState().browsersById[result.browserId]).toBeUndefined();
    expect(browser.browser.unregisteredWorkspaceBrowsers).toEqual([result.browserId]);
    expect(currentBrowserTabs()).toEqual([]);
  });

  test("browser_close_tab returns not found after the tab is gone", async () => {
    const browser = new BrowserAutomationHandlerHarness();
    browser.mount({ serverId: "server-1" });

    browser.receive(browserNewTabRequest());
    await flushAsyncWork();
    const result = newTabResultFrom(browser.client.payloadAt(0));

    browser.receive(browserCloseTabRequest(result.browserId));
    await flushAsyncWork();
    browser.receive(browserCloseTabRequest(result.browserId));
    await flushAsyncWork();

    expect(browser.client.payloadAt(2)).toEqual({
      requestId: "req-close-tab",
      ok: false,
      error: {
        code: "browser_tab_not_found",
        message: `No browser tab found for ID: ${result.browserId}`,
        retryable: false,
      },
    });
  });

  test("legacy scope stays shared; private tabs are never accessible through that lane", async () => {
    const browser = new BrowserAutomationHandlerHarness();
    const workspaceKey = "server-1:wks_workspace_a";
    browser.mount({ serverId: "server-1" });
    browser.receive({ ...browserNewTabRequest(), agentBrowserIsolation: undefined });
    await flushAsyncWork();
    const shared = newTabResultFrom(browser.client.payloadAt(0));
    expect(shared.browserId).not.toMatch(/^agent-browser-/);
    expect(browser.resident.ensuredWebviews[0]).not.toHaveProperty("profileHost");
    expect(
      useWorkspaceBrowserStore.getState().panelsByWorkspace[workspaceKey]?.browserIds,
    ).toContain(shared.browserId);

    browser.receive(browserNewTabRequest());
    await flushAsyncWork();
    const tab = newTabResultFrom(browser.client.payloadAt(1));
    expect(tab.browserId).toMatch(/^agent-browser-/);
    browser.receive({ ...browserCloseTabRequest(tab.browserId), agentBrowserIsolation: undefined });
    browser.receive({ ...browserCloseTabRequest(tab.browserId), agentId: "agent-2" });
    await flushAsyncWork();
    for (const index of [2, 3])
      expect(browser.client.payloadAt(index)).toMatchObject({
        ok: false,
        error: { code: "browser_tab_not_found" },
      });
    expect(browser.browser.unregisteredWorkspaceBrowsers).toHaveLength(0);

    residentGuests.delete(tab.browserId);
    expect(revealExistingWorkspaceBrowserPage(workspaceKey, tab.browserId)).toBe(false);
    expect(browser.resident.ensuredWebviews).toHaveLength(2);
  });

  test("non-new-tab requests send the desktop bridge response", async () => {
    const browser = new BrowserAutomationHandlerHarness();
    browser.browser.response = {
      requestId: "desktop-req",
      ok: true,
      result: { command: "list_tabs", tabs: [] },
    };
    browser.mount();
    const request = browserAutomationRequest();

    browser.receive(request);
    await flushAsyncWork();

    expect(browser.browser.executedRequests).toEqual([request]);
    expect(browser.client.sentResponses).toEqual([
      {
        type: "browser.automation.execute.response",
        payload: {
          requestId: "req-1",
          ok: true,
          result: { command: "list_tabs", tabs: [] },
        },
      },
    ]);
  });

  test("missing desktop bridge sends browser_unsupported", async () => {
    const browser = new BrowserAutomationHandlerHarness();
    browser.mount({ host: null });

    browser.receive(browserAutomationRequest());
    await flushAsyncWork();

    expect(browser.client.sentResponses).toEqual([
      {
        type: "browser.automation.execute.response",
        payload: {
          requestId: "req-1",
          ok: false,
          error: {
            code: "browser_unsupported",
            message:
              "Agent browser isolation requires a connected and updated Neko Agent daemon and desktop app.",
            retryable: false,
          },
        },
      },
    ]);
  });

  test("typed bridge errors become failure responses", async () => {
    const browser = new BrowserAutomationHandlerHarness();
    browser.browser.thrownError = {
      code: "browser_tab_not_found",
      message: "Browser tab browser-1 was not found.",
      retryable: false,
    };
    browser.mount();

    browser.receive(browserAutomationRequest());
    await flushAsyncWork();

    expect(browser.client.sentResponses).toEqual([
      {
        type: "browser.automation.execute.response",
        payload: {
          requestId: "req-1",
          ok: false,
          error: {
            code: "browser_tab_not_found",
            message: "Browser tab browser-1 was not found.",
            retryable: false,
          },
        },
      },
    ]);
  });

  test("unimplemented preload IPC reports browser_unsupported", async () => {
    const browser = new BrowserAutomationHandlerHarness();
    browser.browser.thrownError = new Error(
      'No handler registered for "paseo:browser:execute-automation-command"',
    );
    browser.mount();

    browser.receive(browserAutomationRequest());
    await flushAsyncWork();

    expect(browser.client.sentResponses).toEqual([
      {
        type: "browser.automation.execute.response",
        payload: {
          requestId: "req-1",
          ok: false,
          error: {
            code: "browser_unsupported",
            message: "Browser automation is not implemented by this app build yet.",
            retryable: false,
          },
        },
      },
    ]);
  });

  test("unsubscribe stops handling browser automation requests", async () => {
    const browser = new BrowserAutomationHandlerHarness();
    browser.mount();

    browser.unmount();
    browser.receive(browserAutomationRequest());
    await flushAsyncWork();

    expect(browser.browser.executedRequests).toEqual([]);
    expect(browser.client.sentResponses).toEqual([]);
  });

  test("remote agent browser_new_tab prepares an isolated profile over the host route", async () => {
    const browser = new BrowserAutomationHandlerHarness();
    const preparedServers: string[] = [];
    browser.mount({
      serverId: "remote-1",
      readHostBrowserRouting: () => ({
        kind: "remote",
        support: "supported",
        target: { type: "directTcp", endpoint: "10.0.0.5:6767" },
      }),
      prepareHostBrowserPartition: async (serverId) => {
        preparedServers.push(serverId);
        return {
          ok: true,
          partition: "persist:paseo-browser-host-0123456789abcdef",
          isRemoteHost: true,
        };
      },
    });

    browser.receive(browserNewTabRequest({ url: "http://localhost:5173" }));
    await flushAsyncWork();

    const result = newTabResultFrom(browser.client.payloadAt(0), "http://localhost:5173");
    expect(preparedServers).toEqual(["remote-1"]);
    expect(useBrowserStore.getState().browsersById[result.browserId]?.agentScopeKey).toBeDefined();
    expect(browser.browser.agentProfiles).toEqual([
      expect.objectContaining({ serverId: "remote-1", networkMode: "remote-loopback" }),
    ]);
    expect(browser.resident.ensuredWebviews).toEqual([
      {
        browserId: result.browserId,
        workspaceId: "wks_workspace_a",
        url: "http://localhost:5173",
        keepGuestMounted: true,
        agentScope: expect.objectContaining({
          serverId: "remote-1",
          networkMode: "remote-loopback",
        }),
        profileHost: expect.objectContaining({
          profilePartition: "paseo-agent-browser-" + "a".repeat(64),
        }),
      },
    ]);
  });

  test("remote public research keeps an independent profile without needing a tunnel", async () => {
    const browser = new BrowserAutomationHandlerHarness();
    browser.mount({
      serverId: "remote-offline",
      readHostBrowserRouting: () => ({ kind: "remote", support: "host_offline" }),
      prepareHostBrowserPartition: async () => {
        throw new Error("Unexpected tunnel request");
      },
    });
    browser.receive(browserNewTabRequest({ url: "https://example.com" }));
    await flushAsyncWork();
    newTabResultFrom(browser.client.payloadAt(0), "https://example.com");
    expect(browser.browser.agentProfiles).toEqual([
      expect.objectContaining({ serverId: "remote-offline", networkMode: "remote-public" }),
    ]);
  });

  test("tells an agent to reopen a remote localhost URL on its host route instead of navigating a public tab", async () => {
    const browser = new BrowserAutomationHandlerHarness();
    browser.mount({
      serverId: "remote-1",
      readHostBrowserRouting: () => ({ kind: "remote", support: "host_offline" }),
    });
    browser.receive(browserNewTabRequest());
    await flushAsyncWork();
    const tab = newTabResultFrom(browser.client.payloadAt(0), "https://example.com");
    const existingCalls = browser.browser.executedRequests.length;
    browser.receive({
      ...browserAutomationRequest(),
      requestId: "navigate-remote-localhost",
      command: {
        command: "navigate",
        args: { browserId: tab.browserId, url: "http://127.0.0.1:3140/live" },
      },
    });
    await flushAsyncWork();
    expect(browser.browser.executedRequests).toHaveLength(existingCalls);
    expect(browser.client.payloadAt(1)).toMatchObject({
      requestId: "navigate-remote-localhost",
      ok: false,
      error: { message: expect.stringContaining("Call browser_new_tab with the localhost URL") },
    });
  });

  test("remote agent browser_new_tab fails closed without creating a webview when host proxy cannot prepare", async () => {
    const browser = new BrowserAutomationHandlerHarness();
    browser.mount({
      serverId: "remote-old",
      readHostBrowserRouting: () => ({
        kind: "remote",
        support: "daemon_update_required",
      }),
      prepareHostBrowserPartition: async () => ({
        ok: false,
        reason: "daemon_update_required",
        message: "Update this host daemon to browse through the host proxy.",
      }),
    });

    browser.receive(browserNewTabRequest({ url: "http://localhost:5173" }));
    await flushAsyncWork();

    expect(browser.resident.ensuredWebviews).toEqual([]);
    expect(browser.client.payloadAt(0)).toEqual({
      requestId: "req-new",
      ok: false,
      error: {
        code: "browser_unsupported",
        message: "Update this host daemon to browse through the host proxy.",
        retryable: false,
      },
    });
  });
});
