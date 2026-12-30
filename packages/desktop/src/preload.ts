import { contextBridge, ipcRenderer, webUtils } from "electron";
import type { BrowserKeyboardPolicy } from "./features/browser-keyboard/index.js";
import type { PaseoInternalLinkTarget } from "@getpaseo/protocol/internal-link";
import type {
  BrowserProxyStatusSnapshot,
  BrowserProxyTarget,
} from "./features/browser-proxy/index.js";
import type { DesktopWindowChromeMode } from "./window/chrome.js";

// This preload runs in Electron's sandbox and is tsc-compiled (not bundled), so it MUST
// NOT emit any runtime module load other than "electron" — a require() of a local or
// third-party module throws and aborts the preload before exposeInMainWorld runs, leaving
// window.paseoDesktop undefined (the 0.1.108 regression, #2103). Keep this literal in sync
// with PASEO_BROWSER_PROFILE_PARTITION in features/browser-profile.ts; preload-sandbox.test.ts
// guards both the no-local-import rule and this drift. Type-only imports are fine (erased at emit).
const PASEO_BROWSER_PROFILE_PARTITION = "persist:paseo-browser";

type EventHandler = (payload: unknown) => void;

function readArgValue(prefix: string): string | undefined {
  return process.argv.find((argument) => argument.startsWith(prefix))?.slice(prefix.length);
}

function readWindowChromeMode(): DesktopWindowChromeMode {
  const prefix = "--paseo-window-chrome-mode=";
  const value = process.argv.find((argument) => argument.startsWith(prefix))?.slice(prefix.length);
  if (value === "native-mac" || value === "custom-windows" || value === "custom-linux") {
    return value;
  }
  // COMPAT(windowChromeMode): added in v0.5.3; remove after 2026-11-25.
  if (process.platform === "darwin") return "native-mac";
  return process.platform === "linux" ? "custom-linux" : "custom-windows";
}

interface AttachedBrowserRegistration {
  partition: string;
  browserId: string;
  serverId: string;
  workspaceId: string;
  routingServerId?: string;
  webContentsId: number;
  agentScope?: {
    serverId: string;
    workspaceId: string;
    agentId: string;
    networkMode?: "remote-loopback" | "remote-public";
  };
}

contextBridge.exposeInMainWorld("paseoDesktop", {
  localUpdate: {
    status: () => ipcRenderer.invoke("local-update:status"),
    markRendererReady: () => ipcRenderer.invoke("local-update:renderer-ready"),
    cancel: () => ipcRenderer.invoke("local-update:cancel"),
    request: (token: string) => {
      if (typeof token !== "string" || !/^[a-f0-9]{64}$/.test(token)) {
        return Promise.reject(new Error("Invalid local update token"));
      }
      return ipcRenderer.invoke("local-update:request", token);
    },
  },
  personalMethod: (input: unknown) => ipcRenderer.invoke("neko:personal-method", input),
  dotLink: (input: unknown) => ipcRenderer.invoke("neko:dot-link", input),
  briefNews: () => ipcRenderer.invoke("neko:brief:news"),
  googleCalendar: (
    selection: "choose" | "add" | "add-edit" | { remove: string } | string[] | CalendarChange,
  ) => ipcRenderer.invoke("neko:calendar:google", selection),
  calendarBrief: (selection: "choose" | string[] | CalendarChange) =>
    ipcRenderer.invoke("neko:calendar:brief", selection),
  usageAuth: {
    start: (sourceId: string) => ipcRenderer.invoke("paseo:usage:authenticate", sourceId),
  },
  macControl: (action: string, requestId?: string) =>
    ipcRenderer.invoke("neko:mac-control", action, requestId),
  platform: process.platform,
  clipboard: {
    readImageForPaste: () =>
      ipcRenderer.invoke("paseo:clipboard:readImageForPaste") as Promise<string | null>,
  },
  microphone: {
    getStatus: () => ipcRenderer.invoke("paseo:microphone:status") as Promise<string>,
    requestAccess: () => ipcRenderer.invoke("paseo:microphone:request") as Promise<string>,
  },
  deviceName: readArgValue("--paseo-device-name="),
  osVersion: readArgValue("--paseo-os-version="),
  windowChromeMode: readWindowChromeMode(),
  browserHostLabel: readArgValue("--paseo-browser-host-label="),
  browserHostInstanceId: readArgValue("--paseo-browser-host-instance-id="),
  invoke: (command: string, args?: Record<string, unknown>) =>
    ipcRenderer.invoke("paseo:invoke", command, args),
  attachments: {
    invoke: (command: string, args: Record<string, unknown>) =>
      ipcRenderer.invoke("paseo:attachments:invoke", command, args),
  },
  getPendingOpenProject: () =>
    ipcRenderer.invoke("paseo:get-pending-open-project") as Promise<string | null>,
  agentNavigation: {
    ready: () =>
      ipcRenderer.invoke("paseo:agent-navigation:ready") as Promise<PaseoInternalLinkTarget | null>,
  },
  events: {
    on: (event: string, handler: EventHandler): Promise<() => void> => {
      const listener = (_ipcEvent: Electron.IpcRendererEvent, payload: unknown) => {
        handler(payload);
      };
      ipcRenderer.on(`paseo:event:${event}`, listener);
      return Promise.resolve(() => {
        ipcRenderer.removeListener(`paseo:event:${event}`, listener);
      });
    },
  },
  window: {
    openNew: (options?: { pendingOpenProjectPath?: string | null }) =>
      ipcRenderer.invoke("paseo:window:openNew", options),
    getCurrentWindow: () => ({
      minimize: () => ipcRenderer.invoke("paseo:window:minimize"),
      close: () => ipcRenderer.invoke("paseo:window:close"),
      toggleMaximize: () => ipcRenderer.invoke("paseo:window:toggleMaximize"),
      isMaximized: () => ipcRenderer.invoke("paseo:window:isMaximized"),
      setFullscreen: (fullscreen: boolean) =>
        ipcRenderer.invoke("paseo:window:setFullscreen", fullscreen),
      isFullscreen: () => ipcRenderer.invoke("paseo:window:isFullscreen"),
      updateChrome: (update: {
        backgroundColor?: string;
        trafficLightOffsetY?: number;
        pickerTheme?: unknown;
      }) => ipcRenderer.invoke("paseo:window:updateChrome", update),
      onResized: (handler: EventHandler): (() => void) => {
        const listener = (_ipcEvent: Electron.IpcRendererEvent, payload: unknown) => {
          handler(payload);
        };
        ipcRenderer.on("paseo:window:resized", listener);
        return () => {
          ipcRenderer.removeListener("paseo:window:resized", listener);
        };
      },
      setBadgeCount: (count?: number) => ipcRenderer.invoke("paseo:window:setBadgeCount", count),
    }),
  },
  dialog: {
    beginDownload: (name: string, size: number) =>
      ipcRenderer.invoke("neko:download:open", name, size),
    writeDownload: (id: string, position: number, bytes: Uint8Array) =>
      ipcRenderer.invoke("neko:download:write", id, position, bytes),
    endDownload: (id: string, commit: boolean) =>
      ipcRenderer.invoke("neko:download:close", id, commit),
    ask: (message: string, options?: Record<string, unknown>) =>
      ipcRenderer.invoke("paseo:dialog:ask", message, options),
    askWithCheckbox: (message: string, options: Record<string, unknown>) =>
      ipcRenderer.invoke("paseo:dialog:askWithCheckbox", message, options),
    open: (options?: Record<string, unknown>) => ipcRenderer.invoke("paseo:dialog:open", options),
  },
  notification: {
    isSupported: () => ipcRenderer.invoke("paseo:notification:isSupported"),
    sendNotification: (payload: { title: string; body?: string; data?: Record<string, unknown> }) =>
      ipcRenderer.invoke("paseo:notification:send", payload),
  },
  opener: {
    openUrl: (url: string) => ipcRenderer.invoke("paseo:opener:openUrl", url),
    listAllowedProtocols: () =>
      ipcRenderer.invoke("paseo:opener:listAllowedProtocols") as Promise<string[]>,
    resetAllowedProtocols: () =>
      ipcRenderer.invoke("paseo:opener:resetAllowedProtocols") as Promise<void>,
  },
  editor: {
    listTargets: (input?: { workspacePath?: string }) =>
      ipcRenderer.invoke("paseo:editor:listTargets", input),
    openTarget: (input: {
      editorId: string;
      workspacePath: string;
      filePath?: string;
      line?: number;
      column?: number;
    }) => ipcRenderer.invoke("paseo:editor:openTarget", input),
    openDefaultApp: (input: { path: string }) =>
      ipcRenderer.invoke("paseo:editor:openDefaultApp", input),
  },
  webUtils: {
    getPathForFile: (file: File) => webUtils.getPathForFile(file),
  },
  menu: {
    showContextMenu: (input?: Record<string, unknown>) =>
      ipcRenderer.invoke("paseo:menu:showContextMenu", input),
    setCapturingShortcut: (capturing: boolean) =>
      ipcRenderer.invoke("paseo:menu:set-capturing-shortcut", capturing),
    reportEditCommand: (requestId: string, handled: boolean) =>
      ipcRenderer.invoke("paseo:menu:edit-command-handled", { requestId, handled }),
  },
  browser: {
    setShortcutPolicy: (input: BrowserKeyboardPolicy) =>
      ipcRenderer.invoke("paseo:browser:set-shortcut-policy", input),
    ...(process.platform === "darwin"
      ? {
          onChromeStarted: (callback: (id: string) => void) => {
            const listener = (_event: Electron.IpcRendererEvent, id: string) => callback(id);
            ipcRenderer.on("neko:chrome-started", listener);
            return () => {
              ipcRenderer.removeListener("neko:chrome-started", listener);
            };
          },
          tabBrowsers: () => ipcRenderer.invoke("neko:tab-browsers"),
          chromePanelKey: (id: string, target: unknown) =>
            ipcRenderer.invoke("neko:chrome-tab", id, "panelKey", target),
          chromePanelText: (id: string, editor: string, value: string) =>
            ipcRenderer.invoke("neko:chrome-tab", id, "panelText", { editor, value }),
          chromePanelInput: (
            id: string,
            point: { frameId: string; x: number; y: number; deltaY?: number },
          ) => ipcRenderer.invoke("neko:chrome-tab", id, "panel", point),
          chromeTab: (
            id: string,
            action: "launch" | "start" | "stop" | "read" | "extension",
            target?: string,
            savedSite?: string,
          ) => ipcRenderer.invoke("neko:chrome-tab", id, action, target, savedSite),
        }
      : {}),
    profilePartition: PASEO_BROWSER_PROFILE_PARTITION,
    listProfiles: () => ipcRenderer.invoke("paseo:browser:list-profiles"),
    createProfile: (input: unknown) => ipcRenderer.invoke("paseo:browser:create-profile", input),
    renameProfile: (input: unknown) => ipcRenderer.invoke("paseo:browser:rename-profile", input),
    removeProfile: (input: unknown) => ipcRenderer.invoke("paseo:browser:remove-profile", input),
    prepareAgentProfile: (input: NonNullable<AttachedBrowserRegistration["agentScope"]>) =>
      ipcRenderer.invoke("paseo:browser:prepare-agent-profile", input),
    registerAttachedBrowser: (input: AttachedBrowserRegistration) =>
      ipcRenderer.invoke("paseo:browser:register-attached", input),
    unregisterWorkspaceBrowser: (browserId: string) =>
      ipcRenderer.invoke("paseo:browser:unregister-workspace-browser", browserId),
    setWorkspaceActiveBrowser: (input: {
      serverId: string;
      workspaceId: string;
      browserId: string | null;
    }) => ipcRenderer.invoke("paseo:browser:set-workspace-active-browser", input),
    focus: (browserId: string) => ipcRenderer.invoke("paseo:browser:focus", browserId),
    openDevTools: (browserId: string) =>
      ipcRenderer.invoke("paseo:browser:open-devtools", browserId),
    clearProfile: (input?: {
      slug?: string;
      legacyBrowserIds?: string[];
      hostServerIds?: string[];
    }) => ipcRenderer.invoke("paseo:browser:clear-profile", input),
    ensureHostProxy: (input: {
      serverId: string;
      target: BrowserProxyTarget;
      profileSlug?: string;
      forceReconnect?: boolean;
    }) =>
      ipcRenderer.invoke(
        "paseo:browser-proxy:ensure-host",
        input,
      ) as Promise<BrowserProxyStatusSnapshot>,
    updateHostProxyTarget: (input: { serverId: string; target: BrowserProxyTarget }) =>
      ipcRenderer.invoke("paseo:browser-proxy:update-target", input),
    getHostProxyStatus: (serverId: string) =>
      ipcRenderer.invoke(
        "paseo:browser-proxy:get-status",
        serverId,
      ) as Promise<BrowserProxyStatusSnapshot | null>,
    releaseHostProxy: (serverId: string) =>
      ipcRenderer.invoke("paseo:browser-proxy:release-host", serverId),
    replyToRoutedProxy: (input: unknown) =>
      ipcRenderer.invoke("paseo:browser-proxy:route-reply", input),
    deliverProxyTicket: (input: { requestId: string; ticket?: string; error?: string }) =>
      ipcRenderer.invoke("paseo:browser-proxy:deliver-ticket", input),
    executeAutomationCommand: (
      request: Record<string, unknown>,
      context: { serverId: string; uploadRoot: string | null },
    ) => ipcRenderer.invoke("paseo:browser:execute-automation-command", request, context),
    captureChatPreview: (browserId: string, scope: { serverId: string; workspaceId: string }) =>
      ipcRenderer.invoke("paseo:browser:capture-chat-preview", browserId, scope),
    acknowledgeFocusGuard: (input: { token: string; composing: boolean }) =>
      ipcRenderer.send("paseo:browser:focus-guard-ready", input),
    captureElement: (
      browserId: string,
      rect: { x: number; y: number; width: number; height: number },
    ) => ipcRenderer.invoke("paseo:browser:capture-element", browserId, rect),
    copyElement: (payload: { text?: string; imageDataUrl?: string }) =>
      ipcRenderer.invoke("paseo:browser:copy-element", payload),
  },
});

type CalendarChange =
  | { action: "delete"; calendar: string; version: string }
  | ({ title: string; start: number; end: number; calendar: string } & (
      | { action: "create" }
      | { action: "update"; version: string }
    ));
