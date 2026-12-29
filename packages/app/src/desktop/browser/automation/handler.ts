import {
  browserIsBeside,
  browserTabPlacement,
  showBrowserBeside,
  showAgentGuestBeside,
  revealExistingWorkspaceBrowserPage,
} from "../workspace-navigation";
import { collectAllTabs, useWorkspaceLayoutStore } from "@/stores/workspace-layout-store";
import { publishChatBrowserPreview } from "@/browser-chat-preview/store";
import { clearBrowserAutomationPointer, showBrowserAutomationPointer } from "./pointer";
import { useSessionStore } from "@/stores/session-store";
import {
  BROWSER_AUTOMATION_COMMAND_NAMES,
  ISOLATED_AGENT_BROWSER_HOST_KIND,
  isAgentBrowserId,
} from "@getpaseo/protocol/browser-automation/rpc-schemas";
import type { DaemonClient } from "@getpaseo/client/internal/daemon-client";
import type { SessionInboundMessage, SessionOutboundMessage } from "@getpaseo/protocol/messages";
import {
  getDesktopHost,
  type DesktopAgentBrowserScope,
  type DesktopAutomationExecutionContext,
  type DesktopHostBridge,
} from "@/desktop/host";
import {
  ensureResidentBrowserWebview as ensureResidentBrowserWebviewDefault,
  repairMissingBrowserRegistrations,
  waitForGuestViewport,
  removeResidentBrowserWebview,
  resizeResidentBrowserWebview,
  getResidentBrowserWebview,
  withResidentBrowserPageActivity,
} from "@/desktop/browser/resident-webviews";
import { isLoopbackBrowserUrl } from "@/desktop/browser/proxy/internal/classify";
import {
  installBrowserProxyRendererBridge,
  prepareHostBrowserPartition as prepareHostBrowserPartitionDefault,
  readHostBrowserRouting as readHostBrowserRoutingDefault,
} from "@/desktop/browser/proxy";
import { installBrowserFocusGuardBridge } from "./focus-guard";
import {
  createFixedBrowserViewport,
  createWorkspaceBrowser,
  getBrowserRecord,
  useBrowserStore,
  waitForBrowserHydration,
} from "@/desktop/browser/store";
import { normalizeBrowserUrl } from "@/desktop/browser/store/state";
import { resolveExplicitHostAddress } from "@/desktop/browser/explicit-host-address";
import { browserPreviewHosts } from "@/desktop/browser/preview-hosts";
import { getHostRuntimeStore } from "@/runtime/host-runtime";
import type { PreviewHost } from "@/desktop/browser/explicit-host-address";
import { buildWorkspaceTabPersistenceKey } from "@/workspace-tabs/model";
import { removeWorkspaceBrowserPage } from "../workspace-store";

type BrowserAutomationExecuteRequest = Extract<
  SessionOutboundMessage,
  { type: "browser.automation.execute.request" }
>;
type BrowserAutomationExecuteResponse = Extract<
  SessionInboundMessage,
  { type: "browser.automation.execute.response" }
>;
type BrowserAutomationResponsePayload = BrowserAutomationExecuteResponse["payload"];
type BrowserAutomationFailurePayload = Extract<BrowserAutomationResponsePayload, { ok: false }>;
type BrowserAutomationErrorCode = BrowserAutomationFailurePayload["error"]["code"];
type BrowserHostRegistration = Parameters<DaemonClient["registerBrowserHost"]>[0];

interface BrowserAutomationClient {
  on(
    type: "browser.automation.execute.request",
    handler: (message: BrowserAutomationExecuteRequest) => void,
  ): () => void;
  sendBrowserAutomationExecuteResponse(response: BrowserAutomationExecuteResponse): void;
}

export interface BrowserAutomationHandlerOptions {
  client: BrowserAutomationClient;
  serverId?: string;
  getHost?: () => DesktopHostBridge | null;
  readPreviewHosts?: () => readonly PreviewHost[];
  ensureResidentBrowserWebview?: typeof ensureResidentBrowserWebviewDefault;
  readHostBrowserRouting?: typeof readHostBrowserRoutingDefault;
  prepareHostBrowserPartition?: typeof prepareHostBrowserPartitionDefault;
  registrationWaitTimeoutMs?: number;
  registrationPollIntervalMs?: number;
}

export function mountBrowserAutomationHandler(
  options: BrowserAutomationHandlerOptions,
): () => void {
  installBrowserProxyRendererBridge();
  installBrowserFocusGuardBridge();
  const getHost = options.getHost ?? getDesktopHost;
  const unsubscribe = options.client.on("browser.automation.execute.request", (request) => {
    void handleBrowserAutomationRequest({
      client: options.client,
      getHost,
      readPreviewHosts:
        options.readPreviewHosts ?? (() => browserPreviewHosts(getHostRuntimeStore().getHosts())),
      request,
      serverId: options.serverId,
      ensureResidentBrowserWebview:
        options.ensureResidentBrowserWebview ?? ensureResidentBrowserWebviewDefault,
      readHostBrowserRouting: options.readHostBrowserRouting ?? readHostBrowserRoutingDefault,
      prepareHostBrowserPartition:
        options.prepareHostBrowserPartition ?? prepareHostBrowserPartitionDefault,
      ...(options.registrationWaitTimeoutMs !== undefined
        ? { registrationWaitTimeoutMs: options.registrationWaitTimeoutMs }
        : {}),
      ...(options.registrationPollIntervalMs !== undefined
        ? { registrationPollIntervalMs: options.registrationPollIntervalMs }
        : {}),
    });
  });
  const cleanups: Array<() => void> = [];
  let disposed = false;
  const activePointers = new Map<
    string,
    {
      agentId: string;
      webview: HTMLElement;
      turnId: string | null;
      startedAt: number | undefined;
    }
  >();
  const findTurn = (agentId: string) => {
    const session = options.serverId && useSessionStore.getState().sessions[options.serverId];
    return session
      ? (session.agents.get(agentId) ?? session.agentDetails.get(agentId))?.turn
      : undefined;
  };
  const clearPointer = (browserId: string): void => {
    const active = activePointers.get(browserId);
    if (active) clearBrowserAutomationPointer(active.webview);
    activePointers.delete(browserId);
  };
  const observe = (name: string, handler: (event: unknown) => void) => {
    void Promise.resolve(getHost()?.events?.on?.(name, handler))
      .then((cleanup) => {
        if (disposed) cleanup?.();
        else if (cleanup) cleanups.push(cleanup);
        return;
      })
      .catch(() => {});
  };
  observe("browser-automation-pointer", (event) => {
    if (disposed || !options.serverId || typeof event !== "object" || !event) return;
    const point = event as Record<string, unknown>;
    if (
      typeof point.browserId !== "string" ||
      typeof point.agentId !== "string" ||
      typeof point.workspaceId !== "string" ||
      typeof point.x !== "number" ||
      typeof point.y !== "number"
    )
      return;
    const tab = agentBrowserTabs.get(point.browserId);
    const workspaceKey = buildWorkspaceTabPersistenceKey({
      serverId: options.serverId,
      workspaceId: point.workspaceId,
    });
    if (!tab || tab.workspaceKey !== workspaceKey || tab.agentId !== point.agentId) return;
    const turn = findTurn(point.agentId);
    const webview = getResidentBrowserWebview(point.browserId);
    if (!webview || turn?.phase !== "open" || turn.cancellationRequestId !== null) return;
    activePointers.set(point.browserId, {
      webview,
      agentId: point.agentId,
      turnId: turn.turnId,
      startedAt: turn.startedAt?.getTime(),
    });
    showBrowserAutomationPointer(webview, point.x, point.y, point.pressed === true);
  });
  observe("browser-manual-input", (event) => {
    if (disposed || typeof event !== "number") return;
    for (const [browserId, { webview }] of activePointers) {
      const guest = webview as HTMLElement & {
        getWebContentsId?: () => number;
      };
      try {
        if (guest.getWebContentsId?.() === event) clearPointer(browserId);
      } catch {
        // Detached guests cannot receive manual input.
      }
    }
  });
  const unsubscribeTurns = useSessionStore.subscribe(() => {
    for (const [browserId, active] of activePointers) {
      const turn = findTurn(active.agentId);
      if (
        turn?.phase !== "open" ||
        turn.cancellationRequestId !== null ||
        turn.turnId !== active.turnId ||
        turn.startedAt?.getTime() !== active.startedAt
      ) {
        clearPointer(browserId);
      }
    }
  });
  const unsubscribeTabs = useBrowserStore.subscribe((next, previous) => {
    for (const browserId of activePointers.keys()) {
      if (previous.browsersById[browserId] && !next.browsersById[browserId])
        clearPointer(browserId);
    }
  });
  return () => {
    disposed = true;
    unsubscribeTurns();
    unsubscribeTabs();
    for (const cleanup of cleanups) cleanup();
    for (const browserId of activePointers.keys()) clearPointer(browserId);
    unsubscribe();
  };
}

export function getDesktopBrowserHostRegistration(): BrowserHostRegistration | null {
  const desktop = getDesktopHost();
  if (typeof desktop?.browser?.executeAutomationCommand !== "function") return null;

  return {
    hostKind: desktop.browser.prepareAgentProfile
      ? ISOLATED_AGENT_BROWSER_HOST_KIND
      : "desktop app",
    label: desktop.browserHostLabel,
    instanceId: desktop.browserHostInstanceId,
    supportedCommands: [...BROWSER_AUTOMATION_COMMAND_NAMES],
    canOpenPreviews: true,
  };
}

export function mountBrowserAutomationDaemonClientHandler(
  client: DaemonClient,
  registration: BrowserHostRegistration,
  options?: { serverId?: string },
): () => void {
  const observation = client.registerBrowserHost(registration);
  const unmount = mountBrowserAutomationHandler({
    client: {
      on: (_type, handler) =>
        observation.subscribe({
          snapshot: () => {},
          update: (message) => {
            if (message.type === "browser.automation.execute.request") handler(message);
          },
        }),
      sendBrowserAutomationExecuteResponse: (response) =>
        client.sendBrowserAutomationExecuteResponse(response),
    },
    ...(options?.serverId ? { serverId: options.serverId } : {}),
  });
  return () => {
    unmount();
    void observation
      .release()
      .catch((error) => console.warn("Failed to release browser host", error));
  };
}

// Preserve the single response and scope check across each command branch.
// eslint-disable-next-line complexity
async function handleBrowserAutomationRequest(params: {
  client: BrowserAutomationHandlerOptions["client"];
  getHost: () => DesktopHostBridge | null;
  readPreviewHosts: () => readonly PreviewHost[];
  request: BrowserAutomationExecuteRequest;
  serverId?: string;
  ensureResidentBrowserWebview: typeof ensureResidentBrowserWebviewDefault;
  readHostBrowserRouting: typeof readHostBrowserRoutingDefault;
  prepareHostBrowserPartition: typeof prepareHostBrowserPartitionDefault;
  registrationWaitTimeoutMs?: number;
  registrationPollIntervalMs?: number;
}): Promise<void> {
  const {
    client,
    getHost,
    readPreviewHosts,
    request,
    serverId,
    ensureResidentBrowserWebview,
    readHostBrowserRouting,
    prepareHostBrowserPartition,
    registrationWaitTimeoutMs,
    registrationPollIntervalMs,
  } = params;
  const browserHost = getHost()?.browser;
  const executeAutomationCommand = browserHost?.executeAutomationCommand;
  const scope = resolveAgentBrowserScope(request, serverId);
  if (request.agentBrowserIsolation && (!scope || !browserHost?.prepareAgentProfile)) {
    client.sendBrowserAutomationExecuteResponse({
      type: "browser.automation.execute.response",
      payload: browserAutomationFailure({
        requestId: request.requestId,
        code: "browser_unsupported",
        message:
          "Agent browser isolation requires a connected and updated Neko Agent daemon and desktop app.",
      }),
    });
    return;
  }
  const browserId =
    "browserId" in request.command.args ? request.command.args.browserId : undefined;
  if (
    browserId &&
    (scope ? !canAccessBrowserRecord(browserId, scope) : isAgentBrowserId(browserId))
  ) {
    client.sendBrowserAutomationExecuteResponse({
      type: "browser.automation.execute.response",
      payload: browserAutomationFailure({
        requestId: request.requestId,
        code: "browser_tab_not_found",
        message: `No browser tab found for ID: ${browserId}`,
      }),
    });
    return;
  }

  if (request.command.command === "new_tab") {
    try {
      if (
        (request.command.args.previewAddress || request.command.args.chromeSite) &&
        request.agentBrowserIsolation
      ) {
        client.sendBrowserAutomationExecuteResponse({
          type: "browser.automation.execute.response",
          payload: browserAutomationFailure({
            requestId: request.requestId,
            code: "browser_denied",
            message: "A conversation preview cannot change the network of an isolated agent tab.",
          }),
        });
        return;
      }
      if (request.command.args.reading) {
        const payload = await showReading(request.requestId, scope, request.command.args.reading);
        client.sendBrowserAutomationExecuteResponse({
          type: "browser.automation.execute.response",
          payload,
        });
        return;
      }
      const tabParams = {
        request,
        browserHost,
        ensureResidentBrowserWebview,
        readHostBrowserRouting,
        prepareHostBrowserPartition,
        ...(registrationWaitTimeoutMs !== undefined ? { registrationWaitTimeoutMs } : {}),
        ...(registrationPollIntervalMs !== undefined ? { registrationPollIntervalMs } : {}),
      };
      let agentScope: DesktopAgentBrowserScope | undefined = scope ?? undefined;
      if (scope && readHostBrowserRouting(scope.serverId).kind === "remote") {
        const url = request.command.args.url;
        const loopback = isLoopbackBrowserUrl(normalizeBrowserUrl(url));
        const prepared = loopback ? await prepareHostBrowserPartition(scope.serverId) : null;
        if (prepared && (!prepared.ok || !prepared.isRemoteHost)) {
          client.sendBrowserAutomationExecuteResponse({
            type: "browser.automation.execute.response",
            payload: browserAutomationFailure({
              requestId: request.requestId,
              code: "browser_unsupported",
              message: prepared.ok ? "The remote browser route changed." : prepared.message,
            }),
          });
          return;
        }
        agentScope = {
          ...scope,
          networkMode: loopback ? "remote-loopback" : "remote-public",
        };
      }
      const payload = agentScope
        ? await openBrowserTabForRequest({ ...tabParams, scope: agentScope })
        : await openSharedBrowserTabForRequest({
            ...tabParams,
            serverId,
            readPreviewHosts,
          });
      if (payload.ok && payload.result.command === "new_tab") {
        trackAgentBrowserTab(
          request,
          serverId,
          payload.result.browserId,
          browserHost?.captureChatPreview,
        );
      }
      client.sendBrowserAutomationExecuteResponse({
        type: "browser.automation.execute.response",
        payload,
      });
    } catch (error) {
      client.sendBrowserAutomationExecuteResponse({
        type: "browser.automation.execute.response",
        payload: normalizeThrownBridgeError(request.requestId, error),
      });
    }
    return;
  }

  if (request.command.command === "resize") {
    client.sendBrowserAutomationExecuteResponse({
      type: "browser.automation.execute.response",
      payload: await resizeBrowserTabForRequest({
        request,
        serverId,
        scope,
      }).catch((error) => normalizeThrownBridgeError(request.requestId, error)),
    });
    return;
  }

  if (request.command.command === "close_tab") {
    try {
      client.sendBrowserAutomationExecuteResponse({
        type: "browser.automation.execute.response",
        payload: scope
          ? await closeBrowserTabForRequest({ request, scope, browserHost })
          : await closeSharedBrowserTabForRequest({
              request,
              serverId,
              browserHost,
            }),
      });
    } catch (error) {
      client.sendBrowserAutomationExecuteResponse({
        type: "browser.automation.execute.response",
        payload: normalizeThrownBridgeError(request.requestId, error),
      });
    }
    return;
  }

  if (
    scope &&
    request.command.command === "navigate" &&
    getBrowserRecord(request.command.args.browserId)?.agentNetworkMode === "remote-public" &&
    isLoopbackBrowserUrl(normalizeBrowserUrl(request.command.args.url))
  ) {
    client.sendBrowserAutomationExecuteResponse({
      type: "browser.automation.execute.response",
      payload: browserAutomationFailure({
        requestId: request.requestId,
        code: "browser_unsupported",
        message:
          "This isolated tab uses the public network. Call browser_new_tab with the localhost URL from the workspace on the machine running the service to use its existing Neko Agent host route.",
      }),
    });
    return;
  }

  if (!executeAutomationCommand) {
    client.sendBrowserAutomationExecuteResponse({
      type: "browser.automation.execute.response",
      payload: browserAutomationFailure({
        requestId: request.requestId,
        code: "browser_unsupported",
        message: "Browser automation is not available in this app runtime.",
      }),
    });
    return;
  }

  const payload = await forwardAutomationRequest({
    request,
    serverId,
    executeAutomationCommand,
    readHostBrowserRouting,
  });
  if (payload.ok && serverId && request.workspaceId) {
    const workspaceKey = buildWorkspaceTabPersistenceKey({
      serverId,
      workspaceId: request.workspaceId,
    });
    if (workspaceKey)
      payload.result = withBrowserPlacement(workspaceKey, request, payload.result, scope);
  }
  client.sendBrowserAutomationExecuteResponse({
    type: "browser.automation.execute.response",
    payload,
  });
  if (payload.ok) {
    queueMicrotask(() =>
      observeAgentBrowserResult(request, serverId, payload.result, browserHost?.captureChatPreview),
    );
  }
}

type BrowserSuccessResult = Extract<BrowserAutomationResponsePayload, { ok: true }>["result"];

function withBrowserPlacement(
  workspaceKey: string,
  request: BrowserAutomationExecuteRequest,
  result: BrowserSuccessResult,
  scope?: DesktopAgentBrowserScope,
): BrowserSuccessResult {
  if (result.command === "list_tabs") {
    return {
      ...result,
      tabs: result.tabs.map((tab) =>
        tab.workspaceId && tab.workspaceId !== request.workspaceId
          ? tab
          : { ...tab, ...browserTabPlacement(workspaceKey, tab.browserId) },
      ),
    };
  }
  if (
    result.command !== "snapshot" ||
    request.command.command !== "snapshot" ||
    result.browserId !== request.command.args.browserId
  )
    return result;
  if (
    request.command.args.showBeside &&
    useWorkspaceLayoutStore.getState().layoutMode === "split-panes"
  ) {
    if (scope) {
      if (getResidentBrowserWebview(result.browserId)?.isConnected) {
        showAgentGuestBeside(workspaceKey, result.browserId, browserPartitionKey(scope));
      }
    } else {
      revealExistingWorkspaceBrowserPage(workspaceKey, result.browserId);
    }
  }
  return {
    ...result,
    shownBeside: browserIsBeside(workspaceKey, result.browserId),
  };
}

function resolveWorkspaceUploadRoot(input: {
  serverId: string;
  workspaceId: string;
  readHostBrowserRouting: typeof readHostBrowserRoutingDefault;
}): string | null {
  if (input.readHostBrowserRouting(input.serverId).kind !== "local") {
    return null;
  }
  const directory = useSessionStore
    .getState()
    .sessions[input.serverId]?.workspaces.get(input.workspaceId)
    ?.workspaceDirectory?.trim();
  return directory || null;
}

async function forwardAutomationRequest(params: {
  request: BrowserAutomationExecuteRequest;
  serverId?: string;
  executeAutomationCommand: NonNullable<DesktopHostBridge["browser"]>["executeAutomationCommand"];
  readHostBrowserRouting: typeof readHostBrowserRoutingDefault;
}): Promise<BrowserAutomationResponsePayload> {
  const { request, serverId, executeAutomationCommand, readHostBrowserRouting } = params;
  const normalizedServerId = serverId?.trim();
  const normalizedWorkspaceId = request.workspaceId?.trim();
  if (!normalizedServerId || !normalizedWorkspaceId) {
    return browserAutomationFailure({
      requestId: request.requestId,
      code: "browser_denied",
      message: "Browser automation requires a server and workspace context.",
    });
  }
  if (!executeAutomationCommand) {
    return browserAutomationFailure({
      requestId: request.requestId,
      code: "browser_unsupported",
      message: "Browser automation is not available in this app runtime.",
    });
  }

  const uploadRoot = request.agentBrowserIsolation
    ? null
    : resolveWorkspaceUploadRoot({
        serverId: normalizedServerId,
        workspaceId: normalizedWorkspaceId,
        readHostBrowserRouting,
      });

  try {
    const run = () =>
      executeAutomationCommand(request, {
        serverId: normalizedServerId,
        uploadRoot,
      });
    const browserId =
      "browserId" in request.command.args ? request.command.args.browserId : undefined;
    const payload = browserId
      ? await withResidentBrowserPageActivity(
          {
            browserId,
            serverId: normalizedServerId,
            workspaceId: normalizedWorkspaceId,
          },
          run,
        )
      : await run();
    const normalized = normalizeBridgePayload(request.requestId, payload);
    if (
      request.command.command === "list_tabs" &&
      normalized.ok &&
      normalized.result.command === "list_tabs" &&
      (await repairMissingBrowserRegistrations({
        serverId: normalizedServerId,
        workspaceId: normalizedWorkspaceId,
        agentId: request.agentBrowserIsolation ? request.agentId : undefined,
        listed: new Set(normalized.result.tabs.map((t) => t.browserId)),
      }))
    ) {
      return normalizeBridgePayload(request.requestId, await run());
    }
    return normalized;
  } catch (error) {
    return normalizeThrownBridgeError(request.requestId, error);
  }
}

async function showReading(
  requestId: string,
  scope: DesktopAgentBrowserScope | undefined,
  reading: { id: string; origin: string; engine: string; text: string; truncated: boolean },
): Promise<BrowserAutomationResponsePayload> {
  const workspaceKey = scope && buildWorkspaceTabPersistenceKey(scope);
  if (!scope || !workspaceKey || useWorkspaceLayoutStore.getState().layoutMode !== "split-panes")
    return browserAutomationFailure({
      requestId,
      code: "browser_unsupported",
      message: "A scoped side panel is required.",
    });
  await waitForBrowserHydration();
  const agentScopeKey = browserPartitionKey(scope);
  const url = new URL(reading.origin).origin + "/";
  const state = useBrowserStore.getState();
  const existing = Object.values(state.browsersById).find(
    (record) => record.agentScopeKey === agentScopeKey && record.reading?.id === reading.id,
  );
  const { browserId } = existing ?? createWorkspaceBrowser({ initialUrl: url, agentScopeKey });
  if (!existing)
    state.updateBrowser(browserId, {
      reading,
      title: new URL(url).hostname + " · " + reading.engine,
    });
  const shownBeside = showAgentGuestBeside(workspaceKey, browserId, agentScopeKey);
  if (!shownBeside && !existing) state.removeBrowser(browserId);
  return {
    ok: true,
    requestId,
    result: { command: "new_tab", browserId, workspaceId: scope.workspaceId, url, shownBeside },
  };
}

function resolveAgentBrowserScope(
  request: BrowserAutomationExecuteRequest,
  serverId: string | undefined,
): DesktopAgentBrowserScope | undefined {
  if (!request.agentBrowserIsolation || !serverId || !request.workspaceId || !request.agentId)
    return undefined;
  return {
    serverId,
    workspaceId: request.workspaceId,
    agentId: request.agentId,
  };
}

const browserPartitionKey = (scope: DesktopAgentBrowserScope) =>
  JSON.stringify([scope.serverId, scope.workspaceId, scope.agentId]);

function canAccessBrowserRecord(browserId: string, scope: DesktopAgentBrowserScope) {
  return getBrowserRecord(browserId)?.agentScopeKey === browserPartitionKey(scope);
}

async function closeBrowserTabForRequest(params: {
  request: BrowserAutomationExecuteRequest;
  scope: DesktopAgentBrowserScope;
  browserHost: DesktopHostBridge["browser"] | undefined;
}): Promise<BrowserAutomationResponsePayload> {
  const { request, scope, browserHost } = params;
  const command = request.command as Extract<
    BrowserAutomationExecuteRequest["command"],
    { command: "close_tab" }
  >;
  const browserId = command.args.browserId;
  const workspaceKey = buildWorkspaceTabPersistenceKey(scope);
  if (!workspaceKey)
    return browserAutomationFailure({
      requestId: request.requestId,
      code: "browser_unsupported",
      message: "Cannot close a browser tab without a workspace context.",
    });
  await removeWorkspaceBrowserPage({ workspaceKey, browserId, browserHost });
  return {
    requestId: request.requestId,
    ok: true,
    result: { command: "close_tab", browserId },
  };
}

async function openBrowserTabForRequest(params: {
  request: BrowserAutomationExecuteRequest;
  browserHost: DesktopHostBridge["browser"] | undefined;
  scope: DesktopAgentBrowserScope;
  ensureResidentBrowserWebview: typeof ensureResidentBrowserWebviewDefault;
  registrationWaitTimeoutMs?: number;
  registrationPollIntervalMs?: number;
}): Promise<BrowserAutomationResponsePayload> {
  const {
    request,
    browserHost,
    scope,
    ensureResidentBrowserWebview,
    registrationWaitTimeoutMs,
    registrationPollIntervalMs,
  } = params;
  const command = request.command as Extract<
    BrowserAutomationExecuteRequest["command"],
    { command: "new_tab" }
  >;
  const workspaceKey = buildWorkspaceTabPersistenceKey(scope);
  const { workspaceId, serverId } = scope;
  const profile = await browserHost?.prepareAgentProfile?.(scope);
  if (
    !workspaceKey ||
    !profile ||
    !/^paseo-agent-browser-[a-f0-9]{64}$/.test(profile) ||
    !browserHost?.registerAttachedBrowser ||
    !browserHost.executeAutomationCommand
  ) {
    return browserAutomationFailure({
      requestId: request.requestId,
      code: "browser_unsupported",
      message: "Could not start the isolated agent browser.",
    });
  }

  await waitForBrowserHydration();
  const { browserId, url } = createWorkspaceBrowser({
    initialUrl: command.args.url ?? "https://example.com",
    agentScopeKey: browserPartitionKey(scope),
    agentNetworkMode: scope.networkMode,
  });
  const cleanup = () => removeWorkspaceBrowserPage({ workspaceKey, browserId, browserHost });
  let registered: boolean;
  try {
    const guest = ensureResidentBrowserWebview({
      browserId,
      serverId,
      workspaceId,
      url,
      keepGuestMounted: true,
      agentScope: scope,
      profileHost: {
        profilePartition: profile,
        registerAttachedBrowser: browserHost.registerAttachedBrowser,
      },
    });
    registered =
      Boolean(guest) &&
      (await waitForBrowserRegistration({
        request,
        browserId,
        serverId,
        workspaceId,
        executeAutomationCommand: (value, context) =>
          browserHost.executeAutomationCommand!(value, context),
        timeoutMs: registrationWaitTimeoutMs,
        pollIntervalMs: registrationPollIntervalMs,
      }));
  } catch (error) {
    await cleanup().catch(() => {});
    throw error;
  }
  if (!registered) {
    await cleanup().catch(() => {});
    return browserAutomationFailure({
      requestId: request.requestId,
      code: "browser_timeout",
      message: "The isolated tab did not register. Try browser_new_tab again.",
      retryable: true,
    });
  }
  return {
    requestId: request.requestId,
    ok: true,
    result: {
      command: "new_tab",
      browserId,
      workspaceId,
      url,
      shownBeside: false,
    },
  };
}

async function resizeBrowserTabForRequest(params: {
  request: BrowserAutomationExecuteRequest;
  serverId?: string;
  scope?: DesktopAgentBrowserScope;
}): Promise<BrowserAutomationResponsePayload> {
  const { request, serverId, scope } = params;
  const command = request.command as Extract<
    BrowserAutomationExecuteRequest["command"],
    { command: "resize" }
  >;
  const browserId = command.args.browserId;
  const normalizedServerId = serverId?.trim();
  const normalizedWorkspaceId = request.workspaceId?.trim();
  if (!normalizedServerId || !normalizedWorkspaceId) {
    return browserAutomationFailure({
      requestId: request.requestId,
      code: "browser_denied",
      message: "Cannot resize a browser tab without a workspace context.",
    });
  }

  if (
    scope
      ? !canAccessBrowserRecord(browserId, scope)
      : !findWorkspaceBrowserTab({
          serverId: normalizedServerId,
          workspaceId: normalizedWorkspaceId,
          browserId,
        }) || !getBrowserRecord(browserId)
  ) {
    return browserAutomationFailure({
      requestId: request.requestId,
      code: "browser_tab_not_found",
      message: `No browser tab found for ID: ${browserId}`,
    });
  }

  const dimensions = resizeResidentBrowserWebview({
    browserId,
    width: command.args.width,
    height: command.args.height,
  });
  if (!dimensions) {
    return browserAutomationFailure({
      requestId: request.requestId,
      code: "browser_tab_not_found",
      message: `No browser tab found for ID: ${browserId}`,
    });
  }
  useBrowserStore
    .getState()
    .setBrowserViewport(browserId, createFixedBrowserViewport(dimensions.width, dimensions.height));

  if (!(await waitForGuestViewport(browserId, dimensions))) {
    return browserAutomationFailure({
      requestId: request.requestId,
      code: "browser_timeout",
      message: "The browser page did not reach the requested viewport size.",
    });
  }

  return {
    requestId: request.requestId,
    ok: true,
    result: {
      command: "resize",
      browserId,
      width: dimensions.width,
      height: dimensions.height,
    },
  };
}

async function closeSharedBrowserTabForRequest(params: {
  request: BrowserAutomationExecuteRequest;
  serverId?: string;
  browserHost: DesktopHostBridge["browser"] | undefined;
}): Promise<BrowserAutomationResponsePayload> {
  const { request, serverId, browserHost } = params;
  const command = request.command as Extract<
    BrowserAutomationExecuteRequest["command"],
    { command: "close_tab" }
  >;
  const browserId = command.args.browserId;
  const workspaceId = request.workspaceId;
  const workspaceTab = serverId
    ? findWorkspaceBrowserTab({ serverId, workspaceId, browserId })
    : null;
  if (!workspaceTab && (!serverId || !workspaceId)) {
    return browserAutomationFailure({
      requestId: request.requestId,
      code: "browser_unsupported",
      message: "Cannot close a browser tab without a workspace context.",
    });
  }
  if (!workspaceTab || !getBrowserRecord(browserId)) {
    return browserAutomationFailure({
      requestId: request.requestId,
      code: "browser_tab_not_found",
      message: `No browser tab found for ID: ${browserId}`,
    });
  }

  await discardBrowserTab(workspaceTab.workspaceKey, workspaceTab.tabId, browserId, browserHost);

  return {
    requestId: request.requestId,
    ok: true,
    result: { command: "close_tab", browserId },
  };
}

async function discardBrowserTab(
  workspaceKey: string,
  tabId: string | null,
  browserId: string,
  browserHost: DesktopHostBridge["browser"] | undefined,
) {
  if (tabId) useWorkspaceLayoutStore.getState().closeTab(workspaceKey, tabId);
  useBrowserStore.getState().removeBrowser(browserId);
  removeResidentBrowserWebview(browserId);
  await browserHost?.unregisterWorkspaceBrowser?.(browserId);
}

function findWorkspaceBrowserTab(input: {
  serverId: string;
  workspaceId: string | undefined;
  browserId: string;
}): { workspaceKey: string; tabId: string } | null {
  if (!input.workspaceId) {
    return null;
  }
  const workspaceKey = buildWorkspaceTabPersistenceKey({
    serverId: input.serverId,
    workspaceId: input.workspaceId,
  });
  if (!workspaceKey) {
    return null;
  }
  const layout = useWorkspaceLayoutStore.getState().layoutByWorkspace[workspaceKey];
  const tab = layout
    ? collectAllTabs(layout.root).find((candidate) => {
        return (
          candidate.target.kind === "browser" && candidate.target.browserId === input.browserId
        );
      })
    : null;
  return tab ? { workspaceKey, tabId: tab.tabId } : null;
}

// Keep tab allocation, registration and cleanup in one transaction.
// eslint-disable-next-line complexity
async function openSharedBrowserTabForRequest(params: {
  request: BrowserAutomationExecuteRequest;
  serverId?: string;
  readPreviewHosts: () => readonly PreviewHost[];
  browserHost: DesktopHostBridge["browser"] | undefined;
  ensureResidentBrowserWebview: typeof ensureResidentBrowserWebviewDefault;
  readHostBrowserRouting: typeof readHostBrowserRoutingDefault;
  prepareHostBrowserPartition: typeof prepareHostBrowserPartitionDefault;
  registrationWaitTimeoutMs?: number;
  registrationPollIntervalMs?: number;
}): Promise<BrowserAutomationResponsePayload> {
  const {
    request,
    serverId,
    readPreviewHosts,
    browserHost,
    ensureResidentBrowserWebview,
    readHostBrowserRouting,
    prepareHostBrowserPartition,
    registrationWaitTimeoutMs,
    registrationPollIntervalMs,
  } = params;
  const command = request.command as Extract<
    BrowserAutomationExecuteRequest["command"],
    { command: "new_tab" }
  >;
  const workspaceId = request.workspaceId;
  if (!serverId || !workspaceId) {
    return browserAutomationFailure({
      requestId: request.requestId,
      code: "browser_unsupported",
      message: "Cannot create a browser tab without a workspace context.",
    });
  }

  const workspaceKey = buildWorkspaceTabPersistenceKey({
    serverId,
    workspaceId,
  });
  if (!workspaceKey) {
    return browserAutomationFailure({
      requestId: request.requestId,
      code: "browser_unsupported",
      message: "Cannot create a browser tab without a workspace context.",
    });
  }

  const previewAddress = command.args.previewAddress;
  const preview = previewAddress
    ? resolveExplicitHostAddress(previewAddress, readPreviewHosts())
    : null;
  if (preview && preview.kind !== "host") {
    return browserAutomationFailure({
      requestId: request.requestId,
      code: "browser_denied",
      message: {
        unknown: "No registered Neko host matches that preview address.",
        ambiguous:
          "Multiple registered Neko hosts match. Use the exact serverId from the linked Lead.",
        ordinary: "Use @host:port or @host followed by an HTTP(S) URL.",
        invalid: "Use @host:port or @host followed by an HTTP(S) URL.",
      }[preview.kind],
    });
  }
  const routingServerId = preview?.serverId ?? serverId;
  const chromeSite = command.args.chromeSite;
  const hostRouting = readHostBrowserRouting(routingServerId);
  if (
    chromeSite &&
    (!browserHost?.chromeTab ||
      !browserHost.executeAutomationCommand ||
      hostRouting.kind !== "local")
  ) {
    return browserAutomationFailure({
      requestId: request.requestId,
      code: "browser_unsupported",
      message:
        "Choose a local Neko desktop with Chrome tab sharing. No fallback browser was opened.",
    });
  }
  let targetPartition: string | undefined;
  let routingMode: "host" | "local" | undefined;
  if (hostRouting.kind === "remote") {
    const prepared = await prepareHostBrowserPartition(routingServerId);
    if (!prepared.ok) {
      return browserAutomationFailure({
        requestId: request.requestId,
        code: "browser_unsupported",
        message: prepared.message,
      });
    }
    targetPartition = prepared.partition;
    routingMode = "host";
  }

  await waitForBrowserHydration();
  const url = preview?.url ?? command.args.url ?? "about:blank";
  const { browserId, url: normalizedUrl } = createWorkspaceBrowser({
    initialUrl: url,
    routingMode,
    routingServerId: preview?.serverId,
  });
  const layout = useWorkspaceLayoutStore.getState();
  const beside =
    Boolean(chromeSite || preview || (request.agentId && command.args.url)) &&
    layout.layoutMode === "split-panes";
  const explorerPaneId = beside ? layout.ensureExplorerSidebar(workspaceKey) : null;
  const target = { kind: "browser" as const, browserId };
  const placement = explorerPaneId ? { mode: "pane" as const, paneId: explorerPaneId } : undefined;
  const tabId = layout.openTab({
    workspaceKey,
    target,
    intent: "background",
    placement,
  });

  if (browserHost?.executeAutomationCommand) {
    let registered = false;
    try {
      const guest = ensureResidentBrowserWebview({
        browserId,
        serverId,
        workspaceId,
        url: normalizedUrl,
        // The Chrome bridge is bound to the original guest WebContents.
        ...(chromeSite ? { keepGuestMounted: true } : {}),
        ...(targetPartition ? { partition: targetPartition } : {}),
        routingServerId: targetPartition ? preview?.serverId : undefined,
      });
      registered =
        Boolean(guest) &&
        (await waitForBrowserRegistration({
          request,
          browserId,
          serverId,
          workspaceId,
          executeAutomationCommand: (value, context) =>
            browserHost.executeAutomationCommand!(value, context),
          ...(registrationWaitTimeoutMs !== undefined
            ? { timeoutMs: registrationWaitTimeoutMs }
            : {}),
          ...(registrationPollIntervalMs !== undefined
            ? { pollIntervalMs: registrationPollIntervalMs }
            : {}),
        }));
    } finally {
      if (!registered) await discardBrowserTab(workspaceKey, tabId, browserId, browserHost);
    }
    if (!registered) {
      return browserAutomationFailure({
        requestId: request.requestId,
        code: "browser_timeout",
        message: `Timed out waiting for browser tab ${browserId} to register with the browser automation host. Try browser_new_tab again.`,
        retryable: true,
      });
    }
  }

  if (chromeSite) {
    const started = await browserHost
      ?.chromeTab?.(browserId, "launch", "Chrome", chromeSite)
      .catch(() => null);
    if (!started) {
      await discardBrowserTab(workspaceKey, tabId, browserId, browserHost);
      return browserAutomationFailure({
        requestId: request.requestId,
        code: "browser_unsupported",
        message:
          "Chrome could not start. Check Google Chrome installation and use the original public HTTPS site, not a sign-in provider.",
      });
    }
  }
  const shownBeside = beside && showBrowserBeside(workspaceKey, browserId);
  return {
    requestId: request.requestId,
    ok: true,
    result: {
      command: "new_tab",
      ...(chromeSite ? { chromeStatus: "awaiting_tab" as const } : {}),
      shownBeside,
      browserId,
      workspaceId,
      url: chromeSite ?? normalizedUrl,
    },
  };
}

async function waitForBrowserRegistration(params: {
  request: BrowserAutomationExecuteRequest;
  browserId: string;
  serverId: string;
  workspaceId: string;
  executeAutomationCommand: (
    request: BrowserAutomationExecuteRequest,
    context: DesktopAutomationExecutionContext,
  ) => Promise<BrowserAutomationResponsePayload>;
  timeoutMs?: number;
  pollIntervalMs?: number;
}): Promise<boolean> {
  const deadline = Date.now() + (params.timeoutMs ?? 5_000);
  while (Date.now() < deadline) {
    const payload = await params.executeAutomationCommand(
      {
        type: "browser.automation.execute.request",
        requestId: `${params.request.requestId}:list_tabs`,
        agentId: params.request.agentId,
        ...(params.request.agentBrowserIsolation ? { agentBrowserIsolation: true } : {}),
        cwd: params.request.cwd,
        workspaceId: params.workspaceId,
        command: { command: "list_tabs", args: {} },
      },
      {
        serverId: params.serverId,
        uploadRoot: null,
      },
    );
    if (payload.ok && payload.result.command === "list_tabs") {
      if (payload.result.tabs.some((tab) => tab.browserId === params.browserId)) {
        return true;
      }
    }
    await delay(params.pollIntervalMs ?? 100);
  }
  return false;
}

function delay(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function normalizeBridgePayload(
  requestId: string,
  payload: BrowserAutomationResponsePayload,
): BrowserAutomationResponsePayload {
  return { ...payload, requestId } as BrowserAutomationResponsePayload;
}

function normalizeThrownBridgeError(
  requestId: string,
  error: unknown,
): BrowserAutomationFailurePayload {
  const typed = readTypedBrowserAutomationError(error);
  if (typed) {
    return browserAutomationFailure({ requestId, ...typed });
  }

  const message = error instanceof Error ? error.message : String(error);
  if (message.includes("No handler registered")) {
    return browserAutomationFailure({
      requestId,
      code: "browser_unsupported",
      message: "Browser automation is not implemented by this app build yet.",
    });
  }

  return browserAutomationFailure({
    requestId,
    code: "browser_unknown_error",
    message: message || "Browser automation failed.",
  });
}

function readTypedBrowserAutomationError(value: unknown): {
  code: BrowserAutomationErrorCode;
  message: string;
  retryable?: boolean;
} | null {
  if (typeof value !== "object" || value === null || Array.isArray(value)) {
    return null;
  }
  const record = value as Record<string, unknown>;
  if (typeof record.code !== "string" || !record.code.startsWith("browser_")) {
    return null;
  }
  if (typeof record.message !== "string" || record.message.length === 0) {
    return null;
  }
  return {
    code: record.code as BrowserAutomationErrorCode,
    message: record.message,
    ...(typeof record.retryable === "boolean" ? { retryable: record.retryable } : {}),
  };
}

function browserAutomationFailure(params: {
  requestId: string;
  code: BrowserAutomationErrorCode;
  message: string;
  retryable?: boolean;
}): BrowserAutomationFailurePayload {
  return {
    requestId: params.requestId,
    ok: false,
    error: {
      code: params.code,
      message: params.message,
      retryable: params.retryable ?? false,
    },
  };
}

type BrowserPreviewCapture = NonNullable<
  NonNullable<DesktopHostBridge["browser"]>["captureChatPreview"]
>;
type BrowserResult = Extract<BrowserAutomationResponsePayload, { ok: true }>["result"];
interface AgentTab {
  workspaceId: string;
  hostname?: string;
  title?: string;
  pending?: boolean;
  serverId: string;
  agentId: string;
  workspaceKey: string;
  timer?: ReturnType<typeof setTimeout>;
  capturing?: boolean;
  refreshQueued?: boolean;
  frameEpoch?: number;
  lastCapture?: number;
}
const agentBrowserTabs = new Map<string, AgentTab>();
const latestPreviewTab = new Map<string, string>();
const panelPreviewActions = new Set([
  "snapshot",
  "screenshot",
  "wait",
  "new_tab",
  "navigate",
  "click",
  "back",
  "forward",
  "reload",
  "drag",
  "scroll",
]);
const navigationActions = new Set(["navigate", "back", "forward", "reload"]);
const scopeKey = (workspaceKey: string, agentId: string) => JSON.stringify([workspaceKey, agentId]);

useBrowserStore.subscribe((next, previous) => {
  for (const [browserId, tab] of agentBrowserTabs) {
    if (!previous.browsersById[browserId] || next.browsersById[browserId]) continue;
    clearTimeout(tab.timer);
    agentBrowserTabs.delete(browserId);
    const key = scopeKey(tab.workspaceKey, tab.agentId);
    if (latestPreviewTab.get(key) === browserId) latestPreviewTab.delete(key);
  }
});

function trackAgentBrowserTab(
  request: BrowserAutomationExecuteRequest,
  serverId: string | undefined,
  browserId: string,
  capture: BrowserPreviewCapture | undefined,
): void {
  if (!serverId || !request.workspaceId || !request.agentId || !getBrowserRecord(browserId)) return;
  const workspaceKey = buildWorkspaceTabPersistenceKey({
    serverId,
    workspaceId: request.workspaceId,
  });
  if (!workspaceKey) return;
  clearTimeout(agentBrowserTabs.get(browserId)?.timer);
  const tab: AgentTab = {
    serverId,
    workspaceKey,
    workspaceId: request.workspaceId,
    agentId: request.agentId,
    hostname: pageHost(getBrowserRecord(browserId)?.url),
    pending: Boolean(capture),
  };
  agentBrowserTabs.set(browserId, tab);
  activatePreview(tab, browserId);
  publishFrame(tab, browserId, null);
  scheduleAgentBrowserCapture(tab, browserId, capture);
}

function activatePreview(tab: AgentTab, browserId: string) {
  const key = scopeKey(tab.workspaceKey, tab.agentId);
  const previousId = latestPreviewTab.get(key);
  if (previousId && previousId !== browserId) {
    const previous = agentBrowserTabs.get(previousId);
    if (previous) {
      clearTimeout(previous.timer);
      previous.timer = undefined;
      previous.frameEpoch = (previous.frameEpoch ?? 0) + 1;
      if (previous.pending) {
        previous.pending = false;
        publishFrame(previous, previousId, null);
      }
    }
  }
  latestPreviewTab.set(key, browserId);
}

function pageHost(url?: string) {
  if (!url) return undefined;
  try {
    const parsed = new URL(url);
    if (parsed.protocol === "http:" || parsed.protocol === "https:") return parsed.host;
  } catch {
    // Internal or incomplete URLs don't belong in the card.
  }
  return undefined;
}

function publishFrame(tab: AgentTab, browserId: string, screenshotDataUrl: string | null) {
  const record = getBrowserRecord(browserId);
  const title = tab.title || record?.title;
  publishChatBrowserPreview({
    workspaceKey: tab.workspaceKey,
    agentId: tab.agentId,
    browserId,
    screenshotDataUrl,
    hostname: tab.hostname ?? pageHost(record?.url),
    title: title && !/^https?:\/\//i.test(title) ? title.trim().slice(0, 160) : undefined,
    pending: tab.pending,
  });
}

function observeAgentBrowserResult(
  request: BrowserAutomationExecuteRequest,
  serverId: string | undefined,
  result: BrowserResult,
  capture: BrowserPreviewCapture | undefined,
): void {
  if (!("browserId" in result) || !serverId || !request.workspaceId || !request.agentId) return;
  const browserId = result.browserId;
  const tab = agentBrowserTabs.get(browserId);
  const workspaceKey = buildWorkspaceTabPersistenceKey({
    serverId,
    workspaceId: request.workspaceId,
  });
  if (!tab || tab.agentId !== request.agentId || tab.workspaceKey !== workspaceKey) {
    // The renderer may have reloaded, or the user may have opened the page.
    // Bind the preview and pointer only after a successful read of the visible tab.
    if (
      !tab &&
      result.command === "snapshot" &&
      result.shownBeside === true &&
      request.command.command === "snapshot" &&
      request.command.args.browserId === browserId
    ) {
      trackAgentBrowserTab(request, serverId, browserId, capture);
    }
    return;
  }
  if (panelPreviewActions.has(result.command)) {
    const key = scopeKey(tab.workspaceKey, tab.agentId);
    const movedDocuments = navigationActions.has(result.command);
    if (movedDocuments) {
      tab.frameEpoch = (tab.frameEpoch ?? 0) + 1;
      tab.title = undefined;
      tab.hostname = result.command === "navigate" ? pageHost(result.url) : undefined;
    }
    if (result.command === "snapshot") {
      tab.title = result.title;
      tab.hostname = pageHost(result.url);
    }
    if (movedDocuments || latestPreviewTab.get(key) !== browserId) {
      activatePreview(tab, browserId);
      tab.pending = Boolean(capture);
      publishFrame(tab, browserId, null);
    }
    scheduleAgentBrowserCapture(tab, browserId, capture);
  }
}

// A newly registered guest may still be blank or busy serving a tool call.
// Retry on a bounded schedule, without polling a user's tab in the background.
const frameDelays = [250, 650, 1300, 2400];
function currentTab(tab: AgentTab, browserId: string) {
  return (
    agentBrowserTabs.get(browserId) === tab &&
    latestPreviewTab.get(scopeKey(tab.workspaceKey, tab.agentId)) === browserId &&
    !!getBrowserRecord(browserId)
  );
}

function scheduleAgentBrowserCapture(
  tab: AgentTab,
  browserId: string,
  capture: BrowserPreviewCapture | undefined,
  attempt = 0,
): void {
  if (!capture || !currentTab(tab, browserId)) return;
  if (tab.capturing) {
    tab.refreshQueued = true;
    return;
  }
  // Coalesce repeated snapshots without starving the next frame.
  if (tab.timer) return;
  const captureDelay = Math.max(frameDelays[attempt], (tab.lastCapture ?? 0) + 650 - Date.now());
  tab.timer = setTimeout(() => {
    tab.timer = undefined;
    if (currentTab(tab, browserId)) void updateFrame(tab, browserId, capture, attempt);
  }, captureDelay);
}

type PreviewGuest = HTMLElement & {
  isLoading?: () => boolean;
  getTitle?: () => string;
  getURL?: () => string;
};

function updatePageLabel(tab: AgentTab, guest: PreviewGuest) {
  try {
    const host = pageHost(guest.getURL?.());
    if (host) tab.hostname = host;
    const title = guest.getTitle?.().trim();
    if (title) tab.title = title;
  } catch {
    // Electron can detach the guest while the capture is being delivered.
  }
}

async function updateFrame(
  tab: AgentTab,
  browserId: string,
  capture: BrowserPreviewCapture,
  attempt: number,
) {
  const epoch = tab.frameEpoch;
  const scope = { serverId: tab.serverId, workspaceId: tab.workspaceId };
  tab.capturing = true;
  tab.lastCapture = Date.now();
  let frame: string | null = null;
  try {
    const guest = getResidentBrowserWebview(browserId) as PreviewGuest | null;
    // Wait for paint on slow starts. Long-running network requests shouldn't
    // prevent a usable viewport from being shown on the later attempts.
    if (guest && (attempt >= 2 || !guest.isLoading?.())) {
      frame = await withResidentBrowserPageActivity({ ...scope, browserId }, () =>
        capture(browserId, scope),
      );
      if (frame && epoch === tab.frameEpoch) updatePageLabel(tab, guest);
    }
  } catch {
    // A missing viewport never fails the agent's browser action.
  } finally {
    tab.capturing = false;
  }
  const queued = tab.refreshQueued;
  tab.refreshQueued = false;
  if (!currentTab(tab, browserId)) return;
  if (frame && tab.frameEpoch === epoch) {
    tab.pending = false;
    publishFrame(tab, browserId, frame);
  }
  if (queued) scheduleAgentBrowserCapture(tab, browserId, capture);
  else if (!frame && attempt + 1 < frameDelays.length)
    scheduleAgentBrowserCapture(tab, browserId, capture, attempt + 1);
  else if (!frame && tab.pending) {
    tab.pending = false;
    publishFrame(tab, browserId, null);
  }
}
