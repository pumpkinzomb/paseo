import * as resident from "@/desktop/browser/resident-webviews";
import * as preview from "@/browser-chat-preview/store";
import { beforeEach, describe, expect, test, vi } from "vitest";
import type { SessionInboundMessage, SessionOutboundMessage } from "@getpaseo/protocol/messages";
import { createJSONStorage, type StateStorage } from "zustand/middleware";
import { mountBrowserAutomationHandler, type BrowserAutomationHandlerOptions } from "./handler";
import type { DesktopAutomationExecutionContext, DesktopHostBridge } from "@/desktop/host";
import { useBrowserStore } from "@/desktop/browser/store";
import { useSessionStore } from "@/stores/session-store";
import { findPaneById } from "@/stores/workspace-layout-actions";
import { useWorkspaceLayoutStore } from "@/stores/workspace-layout-store";
import { buildWorkspaceTabPersistenceKey } from "@/workspace-tabs/model";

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
  public captureChatPreview?: (
    id: string,
    scope: { serverId: string; workspaceId: string },
  ) => Promise<string | null>;
  public readonly executedRequests: BrowserAutomationExecuteRequest[] = [];
  public readonly executedContexts: DesktopAutomationExecutionContext[] = [];
  public readonly unregisteredWorkspaceBrowsers: string[] = [];
  public readonly activeWorkspaceBrowsers: Array<{
    browserId: string | null;
    serverId: string;
    workspaceId: string;
  }> = [];
  public readonly agentProfiles: unknown[] = [];
  public prepareAgentProfile = async (scope: unknown) => {
    this.agentProfiles.push(scope);
    return "paseo-agent-browser-" + "a".repeat(64);
  };
  public registerAttachedBrowser = async () => {};
  public response: BrowserAutomationResponsePayload | null = null;
  public thrownError: unknown = null;

  public executeAutomationCommand = async (
    request: BrowserAutomationExecuteRequest,
    context: DesktopAutomationExecutionContext,
  ): Promise<BrowserAutomationResponsePayload> => {
    this.executedRequests.push(request);
    this.executedContexts.push(context);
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
    serverId: string;
    workspaceId: string;
  }): Promise<void> => {
    this.activeWorkspaceBrowsers.push(input);
  };
}

class FakeResidentBrowser {
  public readonly ensuredWebviews: Array<{
    browserId: string;
    serverId: string;
    workspaceId: string;
    url: string;
    partition?: string;
  }> = [];

  public ensure = (input: {
    browserId: string;
    serverId: string;
    workspaceId: string;
    url: string;
    partition?: string;
  }): HTMLElement | null => {
    this.ensuredWebviews.push(input);
    return {} as HTMLElement;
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
      readPreviewHosts?: BrowserAutomationHandlerOptions["readPreviewHosts"];
      readHostBrowserRouting?: BrowserAutomationHandlerOptions["readHostBrowserRouting"] | null;
      prepareHostBrowserPartition?: BrowserAutomationHandlerOptions["prepareHostBrowserPartition"];
      registrationWaitTimeoutMs?: number;
      registrationPollIntervalMs?: number;
    } = {},
  ): void {
    const readHostBrowserRouting =
      input.readHostBrowserRouting === null
        ? undefined
        : (input.readHostBrowserRouting ?? (() => ({ kind: "local" as const })));
    this.unsubscribe = mountBrowserAutomationHandler({
      client: this.client,
      ...(input.serverId ? { serverId: input.serverId } : {}),
      getHost: () => (input.host === undefined ? { browser: this.browser } : input.host),
      ensureResidentBrowserWebview: this.resident.ensure,
      readPreviewHosts: input.readPreviewHosts,
      ...(readHostBrowserRouting ? { readHostBrowserRouting } : {}),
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

function browserAutomationRequest(input?: {
  workspaceId?: string;
}): BrowserAutomationExecuteRequest {
  const workspaceId = input && "workspaceId" in input ? input.workspaceId : "wks_workspace_a";
  return {
    type: "browser.automation.execute.request",
    requestId: "req-1",
    ...(workspaceId ? { workspaceId } : {}),
    command: { command: "list_tabs", args: {} },
  };
}

function browserNewTabRequest(input?: { url?: string }): BrowserAutomationExecuteRequest {
  return {
    type: "browser.automation.execute.request",
    requestId: "req-new",
    agentId: "agent-1",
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
  requestId = "req-new",
) {
  expect(payload).toMatchObject({
    requestId,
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

describe("mountBrowserAutomationHandler", () => {
  beforeEach(async () => {
    await useBrowserStore.persist.rehydrate();
    browserAutomationStorage.clear();
    useBrowserStore.setState({ browsersById: {} });
    useWorkspaceLayoutStore.setState({ layoutByWorkspace: {} });
    useSessionStore.setState({ sessions: {} });
  });

  test("a busy first capture retries, then snapshot refreshes the same local thumbnail", async () => {
    const browser = new BrowserAutomationHandlerHarness();
    const publish = vi.spyOn(preview, "publishChatBrowserPreview");
    const guest = vi
      .spyOn(resident, "getResidentBrowserWebview")
      .mockReturnValue({} as HTMLElement);
    const frame = "data:image/jpeg;base64,YWJj";
    const capture = vi
      .fn<NonNullable<FakeBrowserBridge["captureChatPreview"]>>()
      .mockResolvedValueOnce(null)
      .mockResolvedValue(frame);
    browser.browser.captureChatPreview = capture;
    vi.useFakeTimers();
    try {
      browser.mount({ serverId: "server-1" });
      browser.receive(browserNewTabRequest());
      await vi.advanceTimersByTimeAsync(10);
      const { browserId } = newTabResultFrom(browser.client.payloadAt(0));
      expect(capture).not.toHaveBeenCalled();
      await vi.advanceTimersByTimeAsync(1000);
      expect(capture).toHaveBeenCalledTimes(2);
      expect(capture).toHaveBeenLastCalledWith(browserId, {
        serverId: "server-1",
        workspaceId: "wks_workspace_a",
      });
      expect(publish).toHaveBeenLastCalledWith(
        expect.objectContaining({ browserId, hostname: "example.com", screenshotDataUrl: frame }),
      );
      browser.browser.response = {
        requestId: "snap",
        ok: true,
        result: {
          command: "snapshot",
          browserId,
          title: "YouTube Studio",
          url: "https://studio.youtube.com/path?private=1",
          format: "aria-yaml",
          snapshot: "",
          truncated: false,
          stats: { nodeCount: 0, refCount: 0, textLength: 0 },
        },
      };
      browser.receive({
        ...browserNewTabRequest(),
        requestId: "snap",
        command: { command: "snapshot", args: { browserId } },
      });
      await vi.advanceTimersByTimeAsync(1000);
      expect(capture).toHaveBeenCalledTimes(3);
      expect(publish).toHaveBeenLastCalledWith(
        expect.objectContaining({
          browserId,
          title: "YouTube Studio",
          hostname: "studio.youtube.com",
          screenshotDataUrl: frame,
        }),
      );
      expect(JSON.stringify(publish.mock.calls)).not.toContain("private=1");
      browser.receive({
        ...browserNewTabRequest(),
        agentId: "other",
        requestId: "snap",
        command: { command: "snapshot", args: { browserId } },
      });
      await vi.advanceTimersByTimeAsync(3000);
      expect(capture).toHaveBeenCalledTimes(3);
    } finally {
      browser.unmount();
      publish.mockRestore();
      guest.mockRestore();
      vi.useRealTimers();
    }
  });

  test("waits for page paint and labels the preview with the redirected site", async () => {
    const browser = new BrowserAutomationHandlerHarness();
    const publish = vi.spyOn(preview, "publishChatBrowserPreview");
    const webview = Object.assign({} as HTMLElement, {
      isLoading: vi.fn().mockReturnValueOnce(true).mockReturnValue(false),
      getURL: () => "https://studio.example.com/videos?v=123",
      getTitle: () => "Studio",
    });
    const guest = vi.spyOn(resident, "getResidentBrowserWebview").mockReturnValue(webview);
    const capture = vi.fn(async () => "data:image/jpeg;base64,YWJj");
    browser.browser.captureChatPreview = capture;
    vi.useFakeTimers();
    try {
      browser.mount({ serverId: "server-1" });
      browser.receive(browserNewTabRequest());
      await vi.advanceTimersByTimeAsync(500);
      expect(capture).not.toHaveBeenCalled();
      await vi.advanceTimersByTimeAsync(1000);
      expect(capture).toHaveBeenCalledTimes(1);
      expect(publish).toHaveBeenLastCalledWith(
        expect.objectContaining({
          title: "Studio",
          hostname: "studio.example.com",
          pending: false,
        }),
      );
    } finally {
      browser.unmount();
      publish.mockRestore();
      guest.mockRestore();
      vi.useRealTimers();
    }
  });

  test("opening a second tab stops the first tab's pending indicator and capture", async () => {
    const browser = new BrowserAutomationHandlerHarness();
    const publish = vi.spyOn(preview, "publishChatBrowserPreview");
    const guest = vi
      .spyOn(resident, "getResidentBrowserWebview")
      .mockReturnValue({} as HTMLElement);
    const capture = vi.fn(async () => "data:image/jpeg;base64,YWJj");
    browser.browser.captureChatPreview = capture;
    vi.useFakeTimers();
    try {
      browser.mount({ serverId: "server-1" });
      browser.receive(browserNewTabRequest());
      await vi.advanceTimersByTimeAsync(10);
      const first = newTabResultFrom(browser.client.payloadAt(0));
      browser.receive(browserNewTabRequest());
      await vi.advanceTimersByTimeAsync(1000);
      const second = newTabResultFrom(browser.client.payloadAt(1));
      expect(capture).toHaveBeenCalledExactlyOnceWith(second.browserId, {
        serverId: "server-1",
        workspaceId: "wks_workspace_a",
      });
      expect(publish).toHaveBeenCalledWith(
        expect.objectContaining({
          browserId: first.browserId,
          pending: false,
          screenshotDataUrl: null,
        }),
      );
    } finally {
      browser.unmount();
      publish.mockRestore();
      guest.mockRestore();
      vi.useRealTimers();
    }
  });

  test("missing preview frames stop retrying and closing the tab cancels pending work", async () => {
    const browser = new BrowserAutomationHandlerHarness();
    const publish = vi.spyOn(preview, "publishChatBrowserPreview");
    const guest = vi
      .spyOn(resident, "getResidentBrowserWebview")
      .mockReturnValue({} as HTMLElement);
    const capture = vi.fn(async () => null);
    browser.browser.captureChatPreview = capture;
    vi.useFakeTimers();
    try {
      browser.mount({ serverId: "server-1" });
      browser.receive(browserNewTabRequest());
      await vi.advanceTimersByTimeAsync(12000);
      expect(capture).toHaveBeenCalledTimes(4);
      expect(publish).toHaveBeenLastCalledWith(
        expect.objectContaining({ pending: false, screenshotDataUrl: null }),
      );
      browser.receive(browserNewTabRequest());
      await vi.advanceTimersByTimeAsync(300);
      const { browserId } = newTabResultFrom(browser.client.payloadAt(1));
      useBrowserStore.getState().removeBrowser(browserId);
      await vi.advanceTimersByTimeAsync(12000);
      expect(capture).toHaveBeenCalledTimes(5);
    } finally {
      browser.unmount();
      publish.mockRestore();
      guest.mockRestore();
      vi.useRealTimers();
    }
  });

  test("reveals an existing terminal on the right without duplicating it or opening a browser", async () => {
    const { revealTerminalBeside } = await import("@/workspace-tabs/reveal-terminal");
    const workspaceKey = buildWorkspaceTabPersistenceKey({
      serverId: "server-1",
      workspaceId: "wks_workspace_a",
    })!;
    const layout = useWorkspaceLayoutStore.getState();
    layout.openTab({ workspaceKey, target: { kind: "draft", draftId: "chat" }, intent: "reveal" });
    layout.openTab({
      workspaceKey,
      target: { kind: "terminal", terminalId: "t1" },
      intent: "reveal",
    });
    expect(revealTerminalBeside("server-1", "wrong", "t1")).toBe(false);
    for (const id of ["t1", "t1", "t2"])
      expect(revealTerminalBeside("server-1", "wks_workspace_a", id)).toBe(true);
    const terminals = layout
      .getWorkspaceTabs(workspaceKey)
      .filter((t) => t.target.kind === "terminal");
    expect(terminals).toHaveLength(2);
    for (const tab of terminals)
      expect(layout.getTabDestination(workspaceKey, tab.tabId)).toMatchObject({ host: "explorer" });
  });

  test.each([true, false])(
    "Chrome launches the target site with pairing and rolls back failed starts (%s)",
    async (available) => {
      const h = new BrowserAutomationHandlerHarness();
      const chromeTab = vi.fn(async () => (available ? { image: null } : null));
      Object.assign(h.browser, { chromeTab });
      h.mount({ serverId: "server-1" });
      h.receive({
        ...browserNewTabRequest(),
        command: { command: "new_tab", args: { chromeSite: "https://example.org/" } },
      });
      await vi.waitFor(() => expect(h.client.sentResponses).toHaveLength(1));
      expect(h.resident.ensuredWebviews[0]).toMatchObject({
        url: "about:blank",
        keepGuestMounted: true,
      });
      expect(chromeTab).toHaveBeenCalledWith(
        expect.any(String),
        "launch",
        "Chrome",
        "https://example.org/",
      );
      expect(h.client.payloadAt(0)).toMatchObject(
        available
          ? { ok: true, result: { chromeStatus: "awaiting_tab", url: "https://example.org/" } }
          : { ok: false },
      );
      expect(h.browser.unregisteredWorkspaceBrowsers).toHaveLength(available ? 0 : 1);
      h.unmount();
    },
  );

  test("Chrome never opens from an isolated request", async () => {
    const h = new BrowserAutomationHandlerHarness();
    const chromeTab = vi.fn();
    Object.assign(h.browser, { chromeTab });
    h.mount({ serverId: "server-1" });
    h.receive({
      ...browserNewTabRequest(),
      agentBrowserIsolation: true,
      command: { command: "new_tab", args: { chromeSite: "https://example.org/" } },
    });
    await vi.waitFor(() => expect(h.client.sentResponses).toHaveLength(1));
    expect(h.client.payloadAt(0)).toMatchObject({ ok: false });
    expect(chromeTab).not.toHaveBeenCalled();
    expect(h.resident.ensuredWebviews).toHaveLength(0);
    h.unmount();
  });
  test("browser_new_tab creates a workspace browser tab without stealing focus", async () => {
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
    browser.mount({ serverId: "server-1" });

    browser.receive(browserNewTabRequest());
    await vi.waitFor(() => expect(browser.client.sentResponses).toHaveLength(1));

    const result = newTabResultFrom(browser.client.payloadAt(0));
    const openedTabs = workspaceBrowserTabs(workspaceKey, result.browserId);
    const layout = useWorkspaceLayoutStore.getState().layoutByWorkspace[workspaceKey];
    expect(openedTabs).toEqual([
      expect.objectContaining({
        target: { kind: "browser", browserId: result.browserId },
      }),
    ]);
    expect(result.shownBeside).toBe(true);
    const sidebar =
      useWorkspaceLayoutStore.getState().explorerSidebarPaneIdByWorkspace[workspaceKey]!;
    expect(findPaneById(layout!.root, sidebar)?.focusedTabId).toBe(openedTabs[0]?.tabId);
    expect(findPaneById(layout!.root, sidebar)?.hidden).not.toBe(true);
    if (!layout) {
      throw new Error("Expected workspace layout");
    }
    expect(layout.root.kind).toBe("group");
    expect(findPaneById(layout.root, "main")).toEqual(
      expect.objectContaining({ focusedTabId: previousFocusedTabId }),
    );
    expect(openedTabs[0]?.tabId).not.toBe(previousFocusedTabId);
    expect(browser.browser.activeWorkspaceBrowsers).toEqual([]);
    expect(browser.resident.ensuredWebviews).toEqual([
      {
        browserId: result.browserId,
        serverId: "server-1",
        workspaceId: "wks_workspace_a",
        url: "https://example.com",
      },
    ]);
    expect(browser.browser.executedRequests).toEqual([
      {
        type: "browser.automation.execute.request",
        requestId: "req-new:list_tabs",
        agentId: "agent-1",
        workspaceId: "wks_workspace_a",
        command: { command: "list_tabs", args: {} },
      },
    ]);
  });

  test("only explicit showBeside moves a shared Google login tab back without another page load", async () => {
    const browser = new BrowserAutomationHandlerHarness();
    const workspaceKey = buildWorkspaceTabPersistenceKey({
      serverId: "server-1",
      workspaceId: "wks_workspace_a",
    })!;
    const store = useWorkspaceLayoutStore.getState();
    store.openTab({ workspaceKey, target: { kind: "draft", draftId: "chat" }, intent: "reveal" });
    browser.mount({ serverId: "server-1" });
    const url = "https://console.cloud.google.com/projectselector2/home/dashboard";
    browser.receive(browserNewTabRequest({ url }));
    await vi.waitFor(() => expect(browser.client.sentResponses).toHaveLength(1));
    const { browserId } = newTabResultFrom(browser.client.payloadAt(0), url);
    const original = workspaceBrowserTabs(workspaceKey, browserId)[0]!;
    store.moveTabToPane(workspaceKey, original.tabId, "main");
    browser.browser.response = {
      requestId: "snap",
      ok: true,
      result: {
        command: "snapshot",
        browserId,
        title: "Sign in",
        url: "https://accounts.google.com/",
        format: "aria-yaml",
        snapshot: "",
        truncated: false,
        stats: { nodeCount: 0, refCount: 0, textLength: 0 },
      },
    };
    for (const showBeside of [false, true]) {
      browser.receive({
        ...browserNewTabRequest(),
        requestId: "snap-" + showBeside,
        command: { command: "snapshot", args: { browserId, showBeside } },
      });
      const i = showBeside ? 2 : 1;
      await vi.waitFor(() => expect(browser.client.sentResponses).toHaveLength(i + 1));
      expect(browser.client.payloadAt(i)).toMatchObject({
        ok: true,
        result: { shownBeside: showBeside },
      });
      expect(store.getTabDestination(workspaceKey, original.tabId)).toMatchObject({
        host: showBeside ? "explorer" : "main",
      });
    }
    expect(workspaceBrowserTabs(workspaceKey, browserId)).toHaveLength(1);
    expect(browser.resident.ensuredWebviews).toHaveLength(1);
    browser.unmount();
  });

  test("reveals one text panel without creating a live webview", async () => {
    const browser = new BrowserAutomationHandlerHarness();
    const workspaceKey = buildWorkspaceTabPersistenceKey({
      serverId: "server-1",
      workspaceId: "wks_workspace_a",
    })!;
    const store = useWorkspaceLayoutStore.getState();
    store.openTab({ workspaceKey, target: { kind: "draft", draftId: "chat" }, intent: "reveal" });
    browser.mount({ serverId: "server-1" });

    const reading = {
      id: crypto.randomUUID(),
      origin: "https://example.org/",
      text: "원문",
      truncated: false,
      engine: "obscura" as const,
    };
    let first = "";
    for (const index of [0, 1]) {
      const requestId = crypto.randomUUID();
      browser.receive({
        ...browserNewTabRequest(),
        requestId,
        agentBrowserIsolation: true,
        command: { command: "new_tab", args: { reading } },
      });
      await vi.waitFor(() => expect(browser.client.sentResponses).toHaveLength(index + 1));
      const payload = browser.client.payloadAt(index);
      expect(payload).toMatchObject({ ok: true, result: { shownBeside: true } });
      const { browserId } = newTabResultFrom(payload, reading.origin, requestId);
      if (index === 0) first = browserId;
      expect(browserId).toBe(first);
      expect(workspaceBrowserTabs(workspaceKey, browserId)).toHaveLength(1);
    }
    expect(browser.resident.ensuredWebviews).toHaveLength(0);
  });
  test("explicit reveal reuses a live agent tab and keeps its scope", async () => {
    const browser = new BrowserAutomationHandlerHarness();
    const workspaceKey = buildWorkspaceTabPersistenceKey({
      serverId: "server-1",
      workspaceId: "wks_workspace_a",
    })!;
    const store = useWorkspaceLayoutStore.getState();
    store.openTab({ workspaceKey, target: { kind: "draft", draftId: "chat" }, intent: "reveal" });
    browser.mount({ serverId: "server-1" });
    const url = "https://console.cloud.google.com/projectselector2/home/dashboard";
    browser.receive({ ...browserNewTabRequest({ url }), agentBrowserIsolation: true });
    await vi.waitFor(() => expect(browser.client.sentResponses).toHaveLength(1));
    const { browserId } = newTabResultFrom(browser.client.payloadAt(0), url);
    expect(workspaceBrowserTabs(workspaceKey, browserId)).toHaveLength(0);
    browser.browser.response = {
      requestId: "snap",
      ok: true,
      result: {
        command: "snapshot",
        browserId,
        title: "Sign in",
        url: "https://accounts.google.com/",
        format: "aria-yaml",
        snapshot: "",
        truncated: false,
        stats: { nodeCount: 0, refCount: 0, textLength: 0 },
      },
    };
    const live = vi.spyOn(resident, "getResidentBrowserWebview").mockReturnValue(null);
    try {
      for (const [index, agentId, showBeside, shown] of [
        [1, "agent-1", true, false],
        [2, "other", true, false],
        [3, "agent-1", false, false],
        [4, "agent-1", true, true],
        [5, "agent-1", true, true],
      ] as const) {
        if (index === 2) live.mockReturnValue({ isConnected: true } as HTMLElement);
        browser.receive({
          ...browserNewTabRequest(),
          agentId,
          agentBrowserIsolation: true,
          requestId: "snap-" + index,
          command: { command: "snapshot", args: { browserId, showBeside } },
        });
        await vi.waitFor(() => expect(browser.client.sentResponses).toHaveLength(index + 1));
        expect(browser.client.payloadAt(index)).toMatchObject(
          agentId === "other" ? { ok: false } : { ok: true, result: { shownBeside: shown } },
        );
        expect(workspaceBrowserTabs(workspaceKey, browserId)).toHaveLength(shown ? 1 : 0);
      }
      expect(browser.resident.ensuredWebviews).toHaveLength(1);
      expect(useBrowserStore.getState().browsersById[browserId]?.agentScopeKey).toBeDefined();
    } finally {
      live.mockRestore();
      browser.unmount();
    }
  });

  test("list distinguishes same-site tabs, manual moves and a hidden right panel without revealing it", async () => {
    const browser = new BrowserAutomationHandlerHarness();
    const workspaceKey = buildWorkspaceTabPersistenceKey({
      serverId: "server-1",
      workspaceId: "wks_workspace_a",
    })!;
    const store = useWorkspaceLayoutStore.getState();
    store.openTab({ workspaceKey, target: { kind: "draft", draftId: "chat" }, intent: "reveal" });
    browser.mount({ serverId: "server-1" });
    const ids: string[] = [];
    for (const i of [0, 1]) {
      browser.receive(browserNewTabRequest());
      await vi.waitFor(() => expect(browser.client.sentResponses).toHaveLength(i + 1));
      ids.push(newTabResultFrom(browser.client.payloadAt(i)).browserId);
    }
    browser.browser.response = {
      requestId: "list",
      ok: true,
      result: {
        command: "list_tabs",
        tabs: ids.map((browserId) => ({
          browserId,
          title: "Neko Studio",
          url: "https://example.com",
          isActive: false,
          isLoading: false,
        })),
      },
    };
    const list = async () => {
      const i = browser.client.sentResponses.length;
      browser.receive(browserAutomationRequest());
      await vi.waitFor(() => expect(browser.client.sentResponses).toHaveLength(i + 1));
      return browser.client.payloadAt(i);
    };
    expect(await list()).toMatchObject({
      result: {
        tabs: [
          { panel: "right", selectedInPanel: false, shownBeside: false },
          { panel: "right", selectedInPanel: true, shownBeside: true },
        ],
      },
    });
    store.moveTabToPane(
      workspaceKey,
      workspaceBrowserTabs(workspaceKey, ids[0]!)[0]!.tabId,
      "main",
    );
    store.hideExplorerSidebar(workspaceKey);
    expect(await list()).toMatchObject({
      result: {
        tabs: [
          { panel: "main", shownBeside: false },
          { panel: "right", panelHidden: true, shownBeside: false },
        ],
      },
    });
    browser.unmount();
  });

  test("a linked Lead preview uses its host partition and stays beside the requesting chat", async () => {
    const browser = new BrowserAutomationHandlerHarness();
    const displayServerId = "macbook";
    const workspaceId = "wks_workspace_a";
    const workspaceKey = buildWorkspaceTabPersistenceKey({
      serverId: displayServerId,
      workspaceId,
    })!;
    const chatTab = useWorkspaceLayoutStore.getState().openTab({
      workspaceKey,
      target: { kind: "draft", draftId: "human-draft" },
      intent: "reveal",
    });
    const prepareHost = vi.fn(async () => ({
      ok: true as const,
      isRemoteHost: true,
      partition: "persist:paseo-browser-host-test-mini",
    }));
    browser.mount({
      serverId: displayServerId,
      readPreviewHosts: () => [{ serverId: "mini", label: "Mac Mini" }],
      readHostBrowserRouting: (id) =>
        id === "mini"
          ? { kind: "remote", support: "supported", target: "tcp://10.0.0.5:6767" }
          : { kind: "local" },
      prepareHostBrowserPartition: prepareHost,
    });
    browser.receive({
      ...browserNewTabRequest(),
      command: { command: "new_tab", args: { previewAddress: "@mini http://localhost:3170/" } },
    });
    await vi.waitFor(() => expect(browser.client.sentResponses).toHaveLength(1));
    const tab = newTabResultFrom(browser.client.payloadAt(0), "http://localhost:3170/");
    expect(prepareHost).toHaveBeenCalledExactlyOnceWith("mini");
    expect(browser.resident.ensuredWebviews[0]).toMatchObject({
      browserId: tab.browserId,
      serverId: displayServerId,
      workspaceId,
      partition: "persist:paseo-browser-host-test-mini",
      routingServerId: "mini",
      url: "http://localhost:3170/",
    });
    expect(useBrowserStore.getState().browsersById[tab.browserId]).toMatchObject({
      routingServerId: "mini",
      routingMode: "host",
    });
    const state = useWorkspaceLayoutStore.getState();
    const layout = state.layoutByWorkspace[workspaceKey]!;
    expect(findPaneById(layout.root, "main")?.focusedTabId).toBe(chatTab);
    const explorer = findPaneById(
      layout.root,
      state.explorerSidebarPaneIdByWorkspace[workspaceKey]!,
    );
    expect(explorer?.hidden).not.toBe(true);
    const [opened] = workspaceBrowserTabs(workspaceKey, tab.browserId);
    expect(opened?.tabId).toBeDefined();
    expect(explorer?.focusedTabId).toBe(opened?.tabId);
    browser.unmount();
  });

  test.each(["unknown", "offline"])(
    "preview %s never opens through the requesting host instead",
    async (state) => {
      const browser = new BrowserAutomationHandlerHarness();
      browser.mount({
        serverId: "macbook",
        readPreviewHosts: () =>
          state === "unknown" ? [] : [{ serverId: "mini", label: "Mac Mini" }],
        readHostBrowserRouting: () => ({ kind: "remote", support: "host_offline" }),
        prepareHostBrowserPartition: async () => ({
          ok: false,
          reason: "host_offline",
          message: "Mini is offline.",
        }),
      });
      browser.receive({
        ...browserNewTabRequest(),
        command: { command: "new_tab", args: { previewAddress: "@mini:3170" } },
      });
      await vi.waitFor(() => expect(browser.client.sentResponses).toHaveLength(1));
      expect(browser.client.payloadAt(0)).toMatchObject({ ok: false });
      expect(browser.resident.ensuredWebviews).toEqual([]);
      expect(useBrowserStore.getState().browsersById).toEqual({});
      browser.unmount();
    },
  );

  test("no-URL agent tab opens blank in the default profile", async () => {
    const browser = new BrowserAutomationHandlerHarness();
    browser.mount({ serverId: "server-1" });
    browser.receive({
      ...browserNewTabRequest(),
      command: { command: "new_tab", args: {} },
    });
    await vi.waitFor(() => expect(browser.client.sentResponses).toHaveLength(1));
    expect(browser.resident.ensuredWebviews[0]).toMatchObject({
      url: "about:blank",
    });
    expect(Object.values(useBrowserStore.getState().browsersById)[0]).toMatchObject({
      profileSlug: "default",
    });
  });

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
            message: expect.stringContaining("Timed out waiting for browser tab"),
            retryable: true,
          },
        },
      },
    ]);
    const failedId = browser.resident.ensuredWebviews[0].browserId;
    expect(browser.browser.unregisteredWorkspaceBrowsers).toEqual([failedId]);
    expect(workspaceBrowserTabs("server-1:wks_workspace_a", failedId)).toEqual([]);
    expect(currentBrowserTabs()).toEqual([]);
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
    await vi.waitFor(() => expect(browser.client.sentResponses).toHaveLength(1));

    expect(currentBrowserTabs()).toEqual([]);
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
    await vi.waitFor(() => expect(browser.client.sentResponses).toHaveLength(1));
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
    await vi.waitFor(() => expect(browser.client.sentResponses).toHaveLength(1));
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
    await vi.waitFor(() => expect(browser.client.sentResponses).toHaveLength(1));
    const result = newTabResultFrom(browser.client.payloadAt(0));

    browser.receive(browserCloseTabRequest(result.browserId));
    await flushAsyncWork();

    expect(browser.client.payloadAt(1)).toEqual({
      requestId: "req-close-tab",
      ok: true,
      result: { command: "close_tab", browserId: result.browserId },
    });
    expect(workspaceBrowserTabs(workspaceKey, result.browserId)).toEqual([]);
    expect(useBrowserStore.getState().browsersById[result.browserId]).toBeUndefined();
    expect(browser.browser.unregisteredWorkspaceBrowsers).toEqual([result.browserId]);
    expect(currentBrowserTabs()).toEqual([]);
  });

  test("browser_close_tab returns not found after the tab is gone", async () => {
    const browser = new BrowserAutomationHandlerHarness();
    browser.mount({ serverId: "server-1" });

    browser.receive(browserNewTabRequest());
    await vi.waitFor(() => expect(browser.client.sentResponses).toHaveLength(1));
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

  test("non-new-tab requests send the desktop bridge response", async () => {
    const browser = new BrowserAutomationHandlerHarness();
    browser.browser.response = {
      requestId: "desktop-req",
      ok: true,
      result: { command: "list_tabs", tabs: [] },
    };
    browser.mount({ serverId: "server-1" });
    const request = browserAutomationRequest();

    browser.receive(request);
    await flushAsyncWork();

    expect(browser.browser.executedRequests).toEqual([request]);
    expect(browser.browser.executedContexts).toEqual([{ serverId: "server-1", uploadRoot: null }]);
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
    browser.mount({ serverId: "server-1", host: null });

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
            message: "Browser automation is not available in this app runtime.",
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
    browser.mount({ serverId: "server-1" });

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
    browser.mount({ serverId: "server-1" });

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
    browser.mount({ serverId: "server-1" });

    browser.unmount();
    browser.receive(browserAutomationRequest());
    await flushAsyncWork();

    expect(browser.browser.executedRequests).toEqual([]);
    expect(browser.client.sentResponses).toEqual([]);
  });

  test("remote agent browser_new_tab prepares the host proxy partition and sets routingMode to host", async () => {
    const browser = new BrowserAutomationHandlerHarness();
    const preparedServers: string[] = [];
    browser.mount({
      serverId: "remote-1",
      readHostBrowserRouting: () => ({
        kind: "remote",
        support: "supported",
        target: "tcp://10.0.0.5:6767",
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
    expect(useBrowserStore.getState().browsersById[result.browserId]?.routingMode).toBe("host");
    expect(browser.resident.ensuredWebviews).toEqual([
      {
        browserId: result.browserId,
        serverId: "remote-1",
        workspaceId: "wks_workspace_a",
        url: "http://localhost:5173",
        partition: "persist:paseo-browser-host-0123456789abcdef",
      },
    ]);
  });

  test("browser_resize fails closed when workspaceId is omitted", async () => {
    const browser = new BrowserAutomationHandlerHarness();
    browser.mount({ serverId: "server-1" });

    browser.receive(browserNewTabRequest());
    await vi.waitFor(() => expect(browser.client.sentResponses).toHaveLength(1));
    const result = newTabResultFrom(browser.client.payloadAt(0));

    browser.receive({
      type: "browser.automation.execute.request",
      requestId: "req-resize-no-ws",
      agentId: "agent-1",
      command: {
        command: "resize",
        args: { browserId: result.browserId, width: 800, height: 600 },
      },
    });
    await flushAsyncWork();

    expect(browser.client.payloadAt(1)).toEqual({
      requestId: "req-resize-no-ws",
      ok: false,
      error: {
        code: "browser_denied",
        message: expect.stringMatching(/workspace/i),
        retryable: false,
      },
    });
    expect(useBrowserStore.getState().browsersById[result.browserId]?.viewport).toEqual({
      mode: "responsive",
    });
  });

  test("forwarded commands fail closed when workspaceId is omitted", async () => {
    const browser = new BrowserAutomationHandlerHarness();
    browser.mount({ serverId: "server-1" });

    browser.receive(browserAutomationRequest({ workspaceId: "" }));
    await flushAsyncWork();

    expect(browser.browser.executedRequests).toEqual([]);
    expect(browser.client.payloadAt(0)).toEqual({
      requestId: "req-1",
      ok: false,
      error: {
        code: "browser_denied",
        message: expect.stringMatching(/workspace/i),
        retryable: false,
      },
    });
  });

  test("passes uploadRoot from session-store for local hosts and null for remote hosts", async () => {
    const store = useSessionStore.getState();
    store.initializeSession("local-1", null);
    store.mergeWorkspaces("local-1", [
      {
        id: "wks_workspace_a",
        projectId: "proj-1",
        projectDisplayName: "Project",
        projectRootPath: "/Users/dev/project",
        workspaceDirectory: "/Users/dev/project",
        projectKind: "git",
        workspaceKind: "directory",
        name: "Project",
        title: "Project",
        status: "done",
        statusEnteredAt: null,
        createdAt: null,
        lastUserMessageAt: null,
        archivingAt: null,
        diffStat: null,
        scripts: [],
      },
    ]);
    store.initializeSession("remote-1", null);
    store.mergeWorkspaces("remote-1", [
      {
        id: "wks_workspace_a",
        projectId: "proj-2",
        projectDisplayName: "Remote Project",
        projectRootPath: "/home/remote/project",
        workspaceDirectory: "/home/remote/project",
        projectKind: "git",
        workspaceKind: "directory",
        name: "Remote Project",
        title: "Remote Project",
        status: "done",
        statusEnteredAt: null,
        createdAt: null,
        lastUserMessageAt: null,
        archivingAt: null,
        diffStat: null,
        scripts: [],
      },
    ]);

    const uploadRequest: BrowserAutomationExecuteRequest = {
      type: "browser.automation.execute.request",
      requestId: "req-upload",
      workspaceId: "wks_workspace_a",
      cwd: "/Users/dev/project",
      command: {
        command: "upload",
        args: {
          browserId: "11111111-1111-4111-8111-111111111111",
          ref: "@e1",
          filePaths: ["a.txt"],
        },
      },
    };

    const localHarness = new BrowserAutomationHandlerHarness();
    localHarness.mount({
      serverId: "local-1",
      readHostBrowserRouting: () => ({ kind: "local" }),
    });
    localHarness.receive(uploadRequest);
    await flushAsyncWork();
    expect(localHarness.browser.executedContexts).toEqual([
      { serverId: "local-1", uploadRoot: "/Users/dev/project" },
    ]);

    const remoteHarness = new BrowserAutomationHandlerHarness();
    remoteHarness.mount({
      serverId: "remote-1",
      readHostBrowserRouting: () => ({
        kind: "remote",
        support: "supported",
        target: "tcp://10.0.0.5:6767",
      }),
    });
    remoteHarness.receive(uploadRequest);
    await flushAsyncWork();
    expect(remoteHarness.browser.executedContexts).toEqual([
      { serverId: "remote-1", uploadRoot: null },
    ]);
  });

  test("browser_new_tab on an unhydrated host fails closed without opening a local webview", async () => {
    const browser = new BrowserAutomationHandlerHarness();
    browser.mount({
      serverId: "unhydrated-host-id",
      readHostBrowserRouting: null,
    });

    browser.receive(browserNewTabRequest({ url: "http://localhost:5173" }));
    await flushAsyncWork();

    expect(browser.resident.ensuredWebviews).toEqual([]);
    expect(browser.client.payloadAt(0)).toMatchObject({
      requestId: "req-new",
      ok: false,
      error: {
        code: "browser_unsupported",
      },
    });
  });

  test("remote agent browser_new_tab prepares an isolated profile over the host route", async () => {
    const browser = new BrowserAutomationHandlerHarness();
    const preparedServers: string[] = [];
    browser.mount({
      serverId: "remote-1",
      readHostBrowserRouting: () => ({
        kind: "remote",
        support: "supported",
        target: "tcp://10.0.0.5:6767",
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

    browser.receive({
      ...browserNewTabRequest({ url: "http://localhost:5173" }),
      agentBrowserIsolation: true,
    });
    await flushAsyncWork();

    const result = newTabResultFrom(browser.client.payloadAt(0), "http://localhost:5173");
    expect(preparedServers).toEqual(["remote-1"]);
    expect(result.shownBeside).toBe(false);
    const workspaceKey = buildWorkspaceTabPersistenceKey({
      serverId: "remote-1",
      workspaceId: "wks_workspace_a",
    })!;
    expect(workspaceBrowserTabs(workspaceKey, result.browserId)).toHaveLength(0);
    expect(useBrowserStore.getState().browsersById[result.browserId]?.agentScopeKey).toBeDefined();
    expect(browser.browser.agentProfiles).toEqual([
      expect.objectContaining({ serverId: "remote-1", networkMode: "remote-loopback" }),
    ]);
    expect(browser.resident.ensuredWebviews).toEqual([
      {
        browserId: result.browserId,
        serverId: "remote-1",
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
    browser.receive({
      ...browserNewTabRequest({ url: "https://example.com" }),
      agentBrowserIsolation: true,
    });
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
    browser.receive({ ...browserNewTabRequest(), agentBrowserIsolation: true });
    await flushAsyncWork();
    const tab = newTabResultFrom(browser.client.payloadAt(0), "https://example.com");
    const existingCalls = browser.browser.executedRequests.length;
    browser.receive({
      ...browserAutomationRequest(),
      agentId: "agent-1",
      workspaceId: "wks_workspace_a",
      agentBrowserIsolation: true,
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
