import { loginActive } from "../browser-webviews/passkeys.js";
import { automationChromeShare, chromeShare } from "../chrome-share.js";
import { updateActivity } from "../../dev-update/activity.js";
import { beginBrowserAutomation } from "../../dev-update/browser-guard.js";
import { ipcMain, nativeImage } from "electron";
import { BrowserAutomationExecuteRequestSchema } from "@getpaseo/protocol/browser-automation/rpc-schemas";
import type {
  BrowserAutomationConsoleLogEntry,
  BrowserAutomationDialogEvent,
} from "@getpaseo/protocol/browser-automation/rpc-schemas";
import type {
  AutomationExecutionContext,
  BrowserRegistry,
  TabContents,
  TabImage,
} from "./service.js";
import type { IsolatedKeyboardInputEvent } from "./trusted-input.js";
import { CdpSessionQueue } from "./cdp-session-queue.js";
import {
  dialogAcceptValue,
  handledDialogEvent,
  MAX_DIALOGS_PER_COMMAND,
  promptShimDrainScript,
  promptShimInstallScript,
  promptShimRestoreScript,
} from "./dialog-handling.js";
import {
  BrowserTabClosedError,
  captureBrowserPreview,
  executeAutomationCommand,
  hasPaintedPixels,
  withPixelCaptureTimeout,
} from "./service.js";
import {
  guardHostPointerFocus,
  type FocusGuardHostWebContents,
  type PointerFocusGuardResult,
} from "./focus-guard.js";
import { BrowserSnapshotEngine } from "./snapshot-engine.js";
import {
  listRegisteredPaseoBrowserIdsForWorkspace,
  getPaseoBrowserWebContentsForHostWindow,
  getWorkspaceActivePaseoBrowserIdForHostWindow,
  getPaseoBrowserScope,
  getPaseoBrowserWebviewRegistry,
  type BrowserWorkspaceScope,
} from "../browser-webviews/index.js";

import {
  readAgentBrowserScope,
  type AgentBrowserScope,
} from "../browser-webviews/agent-profile.js";

const MAX_CONSOLE_MESSAGES_PER_TAB = 200;
const consoleMessagesByContentsId = new Map<number, BrowserAutomationConsoleLogEntry[]>();
const cdpQueuesByContentsId = new Map<number, CdpSessionQueue>();
const dialogMonitorsByContentsId = new Map<number, DialogMonitor>();
const observedContentsIds = new Set<number>();

export interface IpcHandlerRegistry {
  handle(channel: string, listener: (event: unknown, ...args: unknown[]) => unknown): void;
}

interface SnapshotHostWebContents {
  readonly id: number;
  once(event: "destroyed", listener: () => void): void;
  send?(channel: string, payload: unknown): void;
}

export class HostSnapshotEngineRegistry {
  private readonly entries = new Map<
    number,
    { hostContents: SnapshotHostWebContents; snapshotEngine: BrowserSnapshotEngine }
  >();

  public get(hostContents: SnapshotHostWebContents): BrowserSnapshotEngine {
    const existing = this.entries.get(hostContents.id);
    if (existing) {
      return existing.snapshotEngine;
    }
    const snapshotEngine = new BrowserSnapshotEngine();
    const entry = { hostContents, snapshotEngine };
    this.entries.set(hostContents.id, entry);
    hostContents.once("destroyed", () => {
      if (this.entries.get(hostContents.id) === entry) {
        this.entries.delete(hostContents.id);
      }
    });
    return snapshotEngine;
  }
}

const hostSnapshotEngines = new HostSnapshotEngineRegistry();

interface WebContentsDebugger {
  isAttached(): boolean;
  attach(protocolVersion?: string): void;
  sendCommand(command: string, params?: Record<string, unknown>): Promise<unknown>;
  on?(
    event: "message",
    listener: (event: unknown, method: string, params?: Record<string, unknown>) => void,
  ): void;
  on?(event: "detach", listener: () => void): void;
}

interface ConsoleMessageEmitter {
  on(
    event: "console-message",
    listener: (
      event: unknown,
      level: unknown,
      message: unknown,
      line: unknown,
      sourceId: unknown,
    ) => void,
  ): void;
  once(event: "destroyed", listener: () => void): void;
  send?(channel: string, payload: unknown): void;
}

interface BrowserAutomationWebContents extends ConsoleMessageEmitter {
  removeListener(event: "destroyed", listener: () => void): void;
  readonly id: number;
  readonly debugger: WebContentsDebugger;
  getURL(): string;
  getTitle(): string;
  canGoBack(): boolean;
  canGoForward(): boolean;
  isLoading(): boolean;
  isDestroyed(): boolean;
  executeJavaScript(code: string): Promise<unknown>;
  loadURL(url: string): Promise<void>;
  goBack(): void;
  goForward(): void;
  reload(): void;
  capturePage?(): Promise<TabImage>;
  beginFrameSubscription(onlyDirty: boolean, callback: (image: TabImage) => void): void;
  endFrameSubscription(): void;
  invalidate(): void;
  getBackgroundThrottling(): boolean;
  setBackgroundThrottling(allowed: boolean): void;
  sendInputEvent(event: IsolatedKeyboardInputEvent): void;
  insertText(text: string): Promise<void>;
}

type PointerObserver = (point: { x: number; y: number; pressed: boolean }) => void;

const dispatchingMouseDown = new Map<number, { x: number; y: number; button: unknown }>();

export function consumeAutomatedBrowserMouseDown(
  contentsId: number,
  mouse: { x: number; y: number; button?: string },
): boolean {
  const expected = dispatchingMouseDown.get(contentsId);
  if (
    !expected ||
    !mouse.button ||
    expected.button !== mouse.button ||
    Math.abs(expected.x - mouse.x) >= 1 ||
    Math.abs(expected.y - mouse.y) >= 1
  )
    return false;
  dispatchingMouseDown.delete(contentsId);
  return true;
}

export function adaptWebContents(
  contents: BrowserAutomationWebContents,
  observerOrOptions?:
    | PointerObserver
    | {
        observePointer?: PointerObserver;
        guardPointerFocus?: () => Promise<PointerFocusGuardResult>;
      },
): TabContents {
  const options:
    | {
        observePointer?: PointerObserver;
        guardPointerFocus?: () => Promise<PointerFocusGuardResult>;
      }
    | undefined =
    typeof observerOrOptions === "function"
      ? { observePointer: observerOrOptions }
      : observerOrOptions;
  const observePointer = options?.observePointer;
  const contentsId = contents.id;
  observeConsoleMessages(contents, contentsId);
  const cdpQueue = getCdpQueue(contentsId);
  const dialogMonitor = getDialogMonitor(contents, contentsId, cdpQueue);
  return {
    id: contentsId,
    get chromeTab() {
      return automationChromeShare(contents);
    },
    loginActive: () => loginActive(contents),
    getURL: () => contents.getURL(),
    getTitle: () => contents.getTitle(),
    canGoBack: () => contents.canGoBack(),
    canGoForward: () => contents.canGoForward(),
    isLoading: () => contents.isLoading(),
    isDestroyed: () => contents.isDestroyed(),
    executeJavaScript: (code: string) => contents.executeJavaScript(code),
    loadURL: (url: string) => contents.loadURL(url),
    goBack: () => contents.goBack(),
    goForward: () => contents.goForward(),
    reload: () => contents.reload(),
    captureFrame: (signal) => captureViewportFrame(contents, signal),
    decodePng: (png) => nativeImage.createFromBuffer(Buffer.from(png)),
    capturePreviewFrame: () =>
      cdpQueue.runIfIdle(async () => {
        if (contents.isDestroyed()) return null;
        // The guest can have a compositor surface even when no new frame is
        // delivered to Electron's frame subscription while it is parked.
        if (!contents.debugger.isAttached()) contents.debugger.attach("1.3");
        let timeout: ReturnType<typeof setTimeout> | undefined;
        try {
          const result = (await Promise.race([
            contents.debugger.sendCommand("Page.captureScreenshot", {
              format: "jpeg",
              quality: 60,
              fromSurface: true,
              captureBeyondViewport: false,
            }),
            new Promise<null>((resolve) => {
              timeout = setTimeout(() => resolve(null), 250);
            }),
          ])) as { data?: string } | null;
          if (!result?.data || result.data.length > 4_194_304) return null;
          const image = nativeImage.createFromBuffer(Buffer.from(result.data, "base64"));
          return image.isEmpty() ? null : image;
        } finally {
          clearTimeout(timeout);
        }
      }),
    invalidate: () => contents.invalidate(),
    withFrameProduction: async (capture) => {
      const previous = contents.getBackgroundThrottling();
      contents.setBackgroundThrottling(false);
      try {
        return await capture();
      } finally {
        if (!contents.isDestroyed()) contents.setBackgroundThrottling(previous);
      }
    },
    sendInputEvent: (event) => contents.sendInputEvent(event),
    insertText: (text) => contents.insertText(text),
    ...(options?.guardPointerFocus ? { guardPointerFocus: options.guardPointerFocus } : {}),
    getConsoleMessages: () => consoleMessagesByContentsId.get(contentsId) ?? [],
    captureDialogs: (task) => dialogMonitor.capture(task),
    sendDebugCommand: (command: string, params?: Record<string, unknown>) =>
      cdpQueue.run(async () => {
        if (!contents.debugger.isAttached()) {
          contents.debugger.attach("1.3");
        }
        const expectedMouse =
          command === "Input.dispatchMouseEvent" &&
          params?.type === "mousePressed" &&
          typeof params.x === "number" &&
          typeof params.y === "number"
            ? { x: params.x, y: params.y, button: params.button }
            : null;
        if (expectedMouse) dispatchingMouseDown.set(contentsId, expectedMouse);
        let result: unknown;
        try {
          const pending = contents.debugger.sendCommand(command, params ?? {});
          result = await boundedCaptureCommand(command, pending);
        } finally {
          if (expectedMouse && dispatchingMouseDown.get(contentsId) === expectedMouse)
            dispatchingMouseDown.delete(contentsId);
        }
        if (
          observePointer &&
          command === "Input.dispatchMouseEvent" &&
          params &&
          (params.type === "mouseMoved" ||
            params.type === "mousePressed" ||
            params.type === "mouseReleased") &&
          typeof params.x === "number" &&
          typeof params.y === "number"
        ) {
          // Never let visual feedback alter the existing tool result.
          try {
            observePointer({ x: params.x, y: params.y, pressed: params.type === "mousePressed" });
          } catch {}
        }
        return result;
      }),
  };
}

// A stuck native copy must not accumulate additional requests on every retry.
const copying = new WeakSet<BrowserAutomationWebContents>();
async function copySurface(
  contents: BrowserAutomationWebContents,
  accept: (image: TabImage) => void,
) {
  if (!contents.capturePage || contents.isDestroyed() || copying.has(contents)) return;
  copying.add(contents);
  try {
    accept(await contents.capturePage());
  } catch {
    /* The live frame subscription is still active. */
  } finally {
    copying.delete(contents);
  }
}

function captureViewportFrame(
  contents: BrowserAutomationWebContents,
  signal: AbortSignal,
): Promise<TabImage> {
  signal.throwIfAborted();
  return new Promise((resolve, reject) => {
    let finished = false;
    let backup: ReturnType<typeof setTimeout> | undefined;
    const stop = () => {
      finished = true;
      clearTimeout(backup);
      signal.removeEventListener("abort", abort);
      contents.removeListener("destroyed", destroyed);
      if (!contents.isDestroyed()) contents.endFrameSubscription();
    };
    const abort = () => {
      stop();
      reject(signal.reason);
    };
    const destroyed = () => {
      stop();
      reject(new BrowserTabClosedError());
    };
    signal.addEventListener("abort", abort, { once: true });
    contents.once("destroyed", destroyed);
    try {
      const accept = (image: TabImage) => {
        if (finished || !hasPaintedPixels(image)) return;
        stop();
        resolve(image);
      };
      // Subscribe before requesting a repaint. Static guests may deliver
      // only one frame, or retain a drawable surface without any new frame.
      contents.beginFrameSubscription(false, accept);
      if (!finished) {
        backup = setTimeout(() => void copySurface(contents, accept), 350);
        contents.invalidate();
      }
    } catch (error) {
      stop();
      reject(error);
    }
  });
}

function getCdpQueue(contentsId: number): CdpSessionQueue {
  const existing = cdpQueuesByContentsId.get(contentsId);
  if (existing) {
    return existing;
  }
  const queue = new CdpSessionQueue();
  cdpQueuesByContentsId.set(contentsId, queue);
  return queue;
}

function observeConsoleMessages(contents: BrowserAutomationWebContents, contentsId: number): void {
  if (observedContentsIds.has(contentsId)) {
    return;
  }
  observedContentsIds.add(contentsId);
  contents.on("console-message", (_event, level, message, line, sourceId) => {
    const entry = normalizeConsoleMessage({ level, message, line, sourceId });
    const messages = consoleMessagesByContentsId.get(contentsId) ?? [];
    messages.push(entry);
    consoleMessagesByContentsId.set(contentsId, messages.slice(-MAX_CONSOLE_MESSAGES_PER_TAB));
  });
  contents.once("destroyed", () => {
    observedContentsIds.delete(contentsId);
    consoleMessagesByContentsId.delete(contentsId);
    cdpQueuesByContentsId.delete(contentsId);
    dialogMonitorsByContentsId.delete(contentsId);
  });
}

function getDialogMonitor(
  contents: BrowserAutomationWebContents,
  contentsId: number,
  cdpQueue: CdpSessionQueue,
): DialogMonitor {
  const existing = dialogMonitorsByContentsId.get(contentsId);
  if (existing) {
    return existing;
  }
  const monitor = new DialogMonitor(contents, contentsId, cdpQueue);
  dialogMonitorsByContentsId.set(contentsId, monitor);
  return monitor;
}

class DialogMonitor {
  private enabled = false;
  private listenerRegistered = false;
  private detachGeneration = 0;
  private readonly activeCollectors: DialogCollector[] = [];

  public constructor(
    private readonly contents: BrowserAutomationWebContents,
    private readonly contentsId: number,
    private readonly cdpQueue: CdpSessionQueue,
  ) {}

  public async capture<T>(
    task: () => Promise<T>,
  ): Promise<{ result: T; dialogs: BrowserAutomationDialogEvent[] }> {
    const collector: DialogCollector = { dialogs: [] };
    const setupDetachGeneration = this.detachGeneration;
    try {
      await this.enable();
      await this.installPromptShim();
    } catch (error) {
      if (this.contents.isDestroyed() || this.detachGeneration !== setupDetachGeneration) {
        throw error;
      }
      console.warn("[browser-automation] Dialog capture unavailable; running command without it", {
        contentsId: this.contentsId,
        error,
      });
      return { result: await task(), dialogs: [] };
    }
    this.activeCollectors.push(collector);
    try {
      const result = await task();
      this.recordPromptShimDialogs(await this.drainPromptShim());
      return { result, dialogs: collector.dialogs };
    } finally {
      const index = this.activeCollectors.indexOf(collector);
      if (index >= 0) {
        this.activeCollectors.splice(index, 1);
      }
      if (this.activeCollectors.length === 0) {
        await this.restorePromptShim();
      }
    }
  }

  private async enable(): Promise<void> {
    if (this.enabled) {
      return;
    }
    if (!this.contents.debugger.on) {
      return;
    }
    if (!this.listenerRegistered) {
      this.listenerRegistered = true;
      this.contents.debugger.on("message", (_event, method, params) => {
        if (method !== "Page.javascriptDialogOpening") {
          return;
        }
        if (this.activeCollectors.length === 0) {
          return;
        }
        void this.handleOpening(params ?? {});
      });
      this.contents.debugger.on("detach", () => {
        this.enabled = false;
        this.detachGeneration += 1;
      });
    }
    await this.sendDebugCommand("Page.enable");
    this.enabled = true;
  }

  private async handleOpening(params: Record<string, unknown>): Promise<void> {
    const event = handledDialogEvent(params);
    for (const collector of this.activeCollectors) {
      this.recordDialogs(collector, [event]);
    }
    await this.sendDialogResponseCommand("Page.handleJavaScriptDialog", {
      accept: dialogAcceptValue(event.type),
    });
  }

  private async installPromptShim(): Promise<void> {
    await this.sendDebugCommand("Runtime.evaluate", {
      expression: promptShimInstallScript(),
      returnByValue: true,
    });
  }

  private async drainPromptShim(): Promise<BrowserAutomationDialogEvent[]> {
    try {
      const result = (await this.sendDebugCommand("Runtime.evaluate", {
        expression: promptShimDrainScript(),
        returnByValue: true,
      })) as { result?: { value?: unknown } };
      return parsePromptShimDialogs(result.result?.value);
    } catch {
      return [];
    }
  }

  private async restorePromptShim(): Promise<void> {
    try {
      await this.sendDebugCommand("Runtime.evaluate", {
        expression: promptShimRestoreScript(),
        returnByValue: true,
      });
    } catch {
      // Navigation can destroy the execution context before cleanup runs; the next page has no shim.
    }
  }

  private recordDialogs(collector: DialogCollector, dialogs: BrowserAutomationDialogEvent[]): void {
    for (const dialog of dialogs) {
      if (collector.dialogs.length >= MAX_DIALOGS_PER_COMMAND) {
        return;
      }
      collector.dialogs.push(dialog);
    }
  }

  private recordPromptShimDialogs(dialogs: BrowserAutomationDialogEvent[]): void {
    for (const collector of this.activeCollectors) {
      this.recordDialogs(collector, dialogs);
    }
  }

  private async sendDebugCommand(
    command: string,
    params?: Record<string, unknown>,
  ): Promise<unknown> {
    return this.cdpQueue.run(async () => {
      if (!this.contents.debugger.isAttached()) {
        this.contents.debugger.attach("1.3");
      }
      return this.contents.debugger.sendCommand(command, params ?? {});
    });
  }

  private async sendDialogResponseCommand(
    command: string,
    params?: Record<string, unknown>,
  ): Promise<unknown> {
    // Dialogs can block the CDP command that opened them, so the unblocker must not wait behind
    // the per-tab command queue.
    if (!this.contents.debugger.isAttached()) {
      this.contents.debugger.attach("1.3");
    }
    return this.contents.debugger.sendCommand(command, params ?? {});
  }
}

interface DialogCollector {
  dialogs: BrowserAutomationDialogEvent[];
}

function parsePromptShimDialogs(value: unknown): BrowserAutomationDialogEvent[] {
  if (!Array.isArray(value)) {
    return [];
  }
  return value.flatMap((entry): BrowserAutomationDialogEvent[] => {
    if (!entry || typeof entry !== "object") {
      return [];
    }
    const record = entry as Record<string, unknown>;
    if (record.type !== "prompt" || record.action !== "dismissed") {
      return [];
    }
    return [
      {
        type: "prompt",
        message: typeof record.message === "string" ? record.message : "",
        ...(typeof record.defaultValue === "string" ? { defaultValue: record.defaultValue } : {}),
        action: "dismissed",
        timestamp: typeof record.timestamp === "number" ? record.timestamp : Date.now(),
      },
    ];
  });
}

function normalizeConsoleMessage(input: {
  level: unknown;
  message: unknown;
  line: unknown;
  sourceId: unknown;
}): BrowserAutomationConsoleLogEntry {
  return {
    level: typeof input.level === "string" ? input.level : String(input.level ?? "log"),
    message: typeof input.message === "string" ? input.message : String(input.message ?? ""),
    ...(typeof input.sourceId === "string" && input.sourceId.length > 0
      ? { source: input.sourceId }
      : {}),
    ...(typeof input.line === "number" ? { line: input.line } : {}),
    timestamp: Date.now(),
  };
}

function createRegistry(
  hostContents: FocusGuardHostWebContents,
  scope: AgentBrowserScope | undefined,
  observePointer?: (browserId: string, point: Parameters<PointerObserver>[0]) => void,
): BrowserRegistry {
  const hostWebContentsId = hostContents.id;
  const canAutomate = (browserId: string) =>
    getPaseoBrowserWebviewRegistry().canAutomate(hostWebContentsId, browserId, scope);
  return {
    listRegisteredBrowserIdsForWorkspace: (requestedScope) =>
      listRegisteredPaseoBrowserIdsForWorkspace(requestedScope).filter(canAutomate),
    getTabContents(browserId: string): TabContents | null {
      if (!canAutomate(browserId)) return null;
      const contents = getPaseoBrowserWebContentsForHostWindow(browserId, hostWebContentsId);
      if (!contents) {
        return null;
      }
      return adaptWebContents(contents, {
        ...(observePointer
          ? {
              observePointer: (point: Parameters<PointerObserver>[0]) =>
                observePointer(browserId, point),
            }
          : {}),
        guardPointerFocus: () =>
          guardHostPointerFocus({
            hostContents,
            browserId,
          }),
      });
    },
    getBrowserScope: (browserId) =>
      canAutomate(browserId) ? getPaseoBrowserScope(browserId) : null,
    getWorkspaceActiveBrowserId(requestedScope: BrowserWorkspaceScope): string | null {
      const id = getWorkspaceActivePaseoBrowserIdForHostWindow(requestedScope, hostWebContentsId);
      return id && canAutomate(id) ? id : null;
    },
  };
}

function parseAutomationExecutionContext(rawContext: unknown): AutomationExecutionContext | null {
  if (typeof rawContext !== "object" || rawContext === null || Array.isArray(rawContext)) {
    return null;
  }
  const record = rawContext as Record<string, unknown>;
  if (typeof record.serverId !== "string" || record.serverId.trim().length === 0) {
    return null;
  }
  if (
    record.uploadRoot !== null &&
    (typeof record.uploadRoot !== "string" || record.uploadRoot.trim().length === 0)
  ) {
    return null;
  }
  return {
    serverId: record.serverId.trim(),
    uploadRoot: typeof record.uploadRoot === "string" ? record.uploadRoot.trim() : null,
  };
}

function parseBrowserWorkspaceScope(rawScope: unknown): BrowserWorkspaceScope | null {
  if (typeof rawScope !== "object" || rawScope === null || Array.isArray(rawScope)) return null;
  const { serverId, workspaceId } = rawScope as Record<string, unknown>;
  if (
    typeof serverId !== "string" ||
    !serverId.trim() ||
    typeof workspaceId !== "string" ||
    !workspaceId.trim()
  )
    return null;
  return { serverId: serverId.trim(), workspaceId: workspaceId.trim() };
}

export function registerBrowserAutomationIpc(options?: {
  ipc?: IpcHandlerRegistry;
  isTrustedFrame?: (event: Electron.IpcMainInvokeEvent) => boolean;
}): void {
  const ipc = options?.ipc ?? ipcMain;

  ipc.handle(
    "paseo:browser:capture-chat-preview",
    async (event, browserId: unknown, rawScope: unknown) => {
      if (options?.isTrustedFrame && !options.isTrustedFrame(event as Electron.IpcMainInvokeEvent))
        return null;
      const scope = parseBrowserWorkspaceScope(rawScope);
      const registered = typeof browserId === "string" ? getPaseoBrowserScope(browserId) : null;
      const hostId = (event as { sender?: FocusGuardHostWebContents }).sender?.id;
      if (
        typeof hostId !== "number" ||
        typeof browserId !== "string" ||
        !browserId ||
        !scope ||
        registered?.serverId !== scope.serverId ||
        registered.workspaceId !== scope.workspaceId
      ) {
        return null;
      }
      const guest = getPaseoBrowserWebContentsForHostWindow(browserId, hostId);
      if (!guest || guest.isDestroyed()) return null;
      if (chromeShare(guest) || loginActive(guest)) return null;
      const url = guest.getURL();
      if (!/^https?:\/\//i.test(url)) return null;
      const frame = await captureBrowserPreview(adaptWebContents(guest));
      const targetChanged = () =>
        guest.isDestroyed() ||
        loginActive(guest) ||
        chromeShare(guest) ||
        guest.getURL() !== url ||
        getPaseoBrowserWebContentsForHostWindow(browserId, hostId) !== guest ||
        getPaseoBrowserScope(browserId)?.serverId !== scope.serverId ||
        getPaseoBrowserScope(browserId)?.workspaceId !== scope.workspaceId;
      if (!frame || targetChanged()) return null;
      const encodeThumbnail = () => {
        const size = frame.getSize();
        if (!size.width || !size.height) return null;
        const scale = Math.min(1, 480 / size.width, 320 / size.height);
        const thumbnail = nativeImage.createFromBuffer(Buffer.from(frame.toPNG())).resize({
          width: Math.max(1, Math.floor(size.width * scale)),
          height: Math.max(1, Math.floor(size.height * scale)),
        });
        const data = thumbnail.toJPEG(70).toString("base64");
        return data && data.length <= 524_240 ? `data:image/jpeg;base64,${data}` : null;
      };
      return encodeThumbnail();
    },
  );

  ipc.handle(
    "paseo:browser:execute-automation-command",
    async (event, rawRequest: unknown, rawContext: unknown) => {
      const hostContents = (event as { sender?: FocusGuardHostWebContents }).sender;
      const hostWebContentsId = hostContents?.id;
      if (
        !hostContents ||
        typeof hostWebContentsId !== "number" ||
        (options?.isTrustedFrame && !options.isTrustedFrame(event as Electron.IpcMainInvokeEvent))
      ) {
        return {
          requestId: readRequestId(rawRequest),
          ok: false as const,
          error: {
            code: "browser_unsupported" as const,
            message: "Browser automation requires a host window.",
          },
        };
      }
      const parsedContext = parseAutomationExecutionContext(rawContext);
      if (!parsedContext) {
        return {
          requestId: readRequestId(rawRequest),
          ok: false as const,
          error: {
            code: "browser_unsupported" as const,
            message: "Invalid automation execution context.",
            retryable: false,
          },
        };
      }
      const parsed = BrowserAutomationExecuteRequestSchema.safeParse(rawRequest);
      if (!parsed.success) {
        return {
          requestId: readRequestId(rawRequest),
          ok: false as const,
          error: {
            code: "browser_unsupported" as const,
            message: `Invalid automation request: ${parsed.error.message}`,
            retryable: false,
          },
        };
      }
      const { agentId, workspaceId, command, agentBrowserIsolation } = parsed.data;
      const scope =
        agentId && agentBrowserIsolation
          ? readAgentBrowserScope({ serverId: parsedContext.serverId, workspaceId, agentId })
          : null;
      if (agentBrowserIsolation && !scope)
        return {
          requestId: parsed.data.requestId,
          ok: false as const,
          error: {
            code: "browser_unsupported" as const,
            message: "Use the isolated agent browser on an updated desktop host.",
            retryable: false,
          },
        };
      const registry = createRegistry(
        hostContents,
        scope ?? undefined,
        agentId && workspaceId && ["click", "hover", "drag"].includes(command.command)
          ? (browserId, point) =>
              hostContents.send?.("paseo:event:browser-automation-pointer", {
                browserId,
                agentId,
                workspaceId,
                ...point,
              })
          : undefined,
      );
      return updateActivity.run("browser-automation", async () => {
        // Commands may execute arbitrary JS; never infer read-only from a snapshot label.
        const finish = beginBrowserAutomation();
        try {
          return await executeAutomationCommand(
            parsed.data,
            registry,
            scope ? { ...parsedContext, uploadRoot: null } : parsedContext,
            { snapshotEngine: hostSnapshotEngines.get(hostContents) },
          );
        } finally {
          finish();
        }
      });
    },
  );
}

function readRequestId(rawRequest: unknown): string {
  if (typeof rawRequest !== "object" || rawRequest === null || Array.isArray(rawRequest)) {
    return "unknown";
  }
  const requestId = (rawRequest as Record<string, unknown>).requestId;
  return typeof requestId === "string" && requestId.length > 0 ? requestId : "unknown";
}

function boundedCaptureCommand(command: string, pending: Promise<unknown>) {
  // Bound the command inside the queue. A timeout only in the caller
  // would leave dialog cleanup and subsequent commands stuck behind it.
  return command === "Page.captureScreenshot" || command === "Page.getLayoutMetrics"
    ? withPixelCaptureTimeout(
        pending,
        4500,
        "Chromium did not return a page image in time. Retry a viewport screenshot.",
      )
    : pending;
}
