import type { PersonalConnectionRequest, PersonalMethod } from "@getpaseo/protocol/personal-chat";
import { Platform } from "react-native";
import { getElectronHost } from "@/desktop/electron/host";
import type { BrowserKeyboardPolicy } from "@/keyboard";
import type { IdentityColorName } from "@/styles/identity-colors";
import type { HostTransportSpec } from "@getpaseo/protocol/host-target";
import type { PaseoInternalLinkTarget } from "@getpaseo/protocol/internal-link";
import type { SessionInboundMessage, SessionOutboundMessage } from "@getpaseo/protocol/messages";

type BrowserAutomationExecuteRequest = Extract<
  SessionOutboundMessage,
  { type: "browser.automation.execute.request" }
>;
type BrowserAutomationExecuteResponse = Extract<
  SessionInboundMessage,
  { type: "browser.automation.execute.response" }
>;

export type DesktopNotificationPermission = "granted" | "denied" | "default";
export type DesktopWindowChromeMode = "native-mac" | "custom-windows" | "custom-linux";

export interface DesktopDialogAskOptions {
  title?: string;
  okLabel?: string;
  cancelLabel?: string;
  kind?: "info" | "warning" | "error";
}

export interface DesktopDialogOpenOptions {
  title?: string;
  defaultPath?: string;
  directory?: boolean;
  createDirectory?: boolean;
  multiple?: boolean;
  filters?: Array<{
    name: string;
    extensions: string[];
  }>;
}

export interface DesktopDialogAskWithCheckboxOptions extends DesktopDialogAskOptions {
  checkboxLabel: string;
  checkboxChecked?: boolean;
}

export interface DesktopDialogAskWithCheckboxResult {
  confirmed: boolean;
  dontAskAgain: boolean;
}

export interface DesktopDialogBridge {
  beginDownload?: (name: string, size: number) => Promise<string | null>;
  writeDownload?: (id: string, position: number, bytes: Uint8Array) => Promise<void>;
  endDownload?: (id: string, commit: boolean) => Promise<void>;
  ask?: (message: string, options?: DesktopDialogAskOptions) => Promise<boolean>;
  askWithCheckbox?: (
    message: string,
    options: DesktopDialogAskWithCheckboxOptions,
  ) => Promise<DesktopDialogAskWithCheckboxResult>;
  open?: (options?: DesktopDialogOpenOptions) => Promise<string | string[] | null>;
}

export interface DesktopNotificationBridge {
  isSupported?: () => Promise<boolean>;
  sendNotification?: (
    payload: string | { title: string; body?: string; data?: Record<string, unknown> },
  ) => Promise<boolean>;
}

export interface DesktopOpenerBridge {
  openUrl?: (url: string) => Promise<void>;
  listAllowedProtocols?: () => Promise<string[]>;
  resetAllowedProtocols?: () => Promise<void>;
}

export interface DesktopEditorTargetDescriptor {
  id: string;
  label: string;
  kind: "editor" | "file-manager";
  icon: { kind: "image"; dataUrl: string } | { kind: "symbol"; name: "folder" | "terminal" };
}

export interface DesktopEditorOpenTargetInput {
  editorId: string;
  workspacePath: string;
  filePath?: string;
  line?: number;
  column?: number;
}

export interface DesktopEditorBridge {
  listTargets?: (input?: { workspacePath?: string }) => Promise<DesktopEditorTargetDescriptor[]>;
  openTarget?: (input: DesktopEditorOpenTargetInput) => Promise<void>;
  /** Opens a file with the application the operating system associates with it. */
  openDefaultApp?: (input: { path: string }) => Promise<void>;
}

export interface DesktopWebUtilsBridge {
  getPathForFile?: (file: File) => string;
}

export interface DesktopMenuBridge {
  showContextMenu?: (input?: { kind?: "terminal"; hasSelection?: boolean }) => Promise<void>;
  setCapturingShortcut?: (capturing: boolean) => Promise<void>;
  /** Answers an Edit menu command: whether an editor in the page took it. */
  reportEditCommand?: (requestId: string, handled: boolean) => Promise<void>;
}

export interface DesktopWindowChromeUpdate {
  pickerTheme?: {
    scheme: "light" | "dark";
    surface0: string;
    surface1: string;
    border: string;
    foreground: string;
    foregroundMuted: string;
    accent: string;
    accentBright: string;
    accentForeground: string;
  };
  backgroundColor?: string;
  trafficLightOffsetY?: number;
}

export interface DesktopWindowBridge {
  label?: string;
  minimize?: () => Promise<void>;
  close?: () => Promise<void>;
  toggleMaximize?: () => Promise<void>;
  isMaximized?: () => Promise<boolean>;
  setFullscreen?: (fullscreen: boolean) => Promise<void>;
  isFullscreen?: () => Promise<boolean>;
  updateChrome?: (update: DesktopWindowChromeUpdate) => Promise<void>;
  onResized?: <TEvent = unknown>(
    handler: (event: TEvent) => void,
  ) => Promise<() => void> | (() => void);
  setBadgeCount?: (count?: number) => Promise<void>;
  onDragDropEvent?: <TEvent = unknown>(
    handler: (event: TEvent) => void,
  ) => Promise<() => void> | (() => void);
}

export interface DesktopWindowModuleBridge {
  openNew?: (options?: { pendingOpenProjectPath?: string | null }) => Promise<void>;
  getCurrentWindow?: () => DesktopWindowBridge;
}

export interface DesktopEventsBridge {
  on?: (event: string, handler: (payload: unknown) => void) => Promise<() => void> | (() => void);
}

export interface DesktopAgentNavigationBridge {
  ready?: () => Promise<PaseoInternalLinkTarget | { serverId: string; agentId: string } | null>;
}

export type DesktopBrowserShortcutEvent =
  | { browserId?: string; action: "focus-url" }
  | { browserId: string; action: "new-tab" };

export interface DesktopBrowserNewTabRequestEvent {
  sourceBrowserId: string;
  url: string;
}

export interface DesktopAgentBrowserScope {
  networkMode?: "remote-loopback" | "remote-public";
  serverId: string;
  workspaceId: string;
  agentId: string;
}

export interface DesktopAttachedBrowserRegistration {
  partition: string;
  browserId: string;
  serverId: string;
  workspaceId: string;
  routingServerId?: string;
  webContentsId: number;
  agentScope?: DesktopAgentBrowserScope;
}

export interface RoutedBrowserProxyTarget {
  type: "routed";
  serverId: string;
  originServerId: string;
}
export type RoutedBrowserProxyEvent =
  | { kind: "open"; routeId: string; target: RoutedBrowserProxyTarget }
  | { kind: "send"; routeId: string; frameId: string; bytes: Uint8Array }
  | { kind: "close"; routeId: string };

export type RoutedBrowserProxyReply =
  | {
      kind: "ready";
      routeId: string;
      limits: {
        maxFramePayloadBytes: number;
        initialStreamWindowBytes: number;
        initialConnectionWindowBytes: number;
      };
    }
  | { kind: "data"; routeId: string; bytes: Uint8Array }
  | { kind: "ack"; routeId: string; frameId: string }
  | { kind: "close"; routeId: string };

export type DesktopBrowserProxyTarget =
  | RoutedBrowserProxyTarget
  | {
      type: "directTcp";
      endpoint: string;
      useTls?: boolean;
    }
  | {
      type: "remoteSsh";
      host: string;
      sshPort?: number;
      daemonPort?: number;
    }
  | {
      type: "relay";
      serverId: string;
      relayEndpoint: string;
      useTls?: boolean;
      daemonPublicKeyB64: string;
      minimumSecurityMode?: "protected";
    };

export interface DesktopBrowserProxyTicketRequestEvent {
  requestId: string;
  serverId: string;
}

export interface DesktopAutomationExecutionContext {
  serverId: string;
  uploadRoot: string | null;
}

export type BrowserProfileColor = IdentityColorName;

export interface BrowserProfileEntry {
  slug: string;
  name: string;
  color: BrowserProfileColor | null;
}

export interface BrowserProfileCatalogEntry {
  slug: string;
  name: string;
  color: BrowserProfileColor;
}

export type BrowserProfileMutationError = "duplicate" | "reserved" | "invalid" | "not_found" | "io";

export type BrowserProfileMutationResult =
  | { ok: true; profile: BrowserProfileCatalogEntry }
  | { ok: false; code: BrowserProfileMutationError };

export type BrowserProfileRemoveResult =
  | { ok: true }
  | { ok: false; code: "reserved" | "invalid" | "not_found" | "io" };

export type DesktopBrowserProxyStatus = "idle" | "connecting" | "ready" | "reconnecting" | "error";

export interface DesktopBrowserProxyStatusSnapshot {
  serverId: string;
  /** Profile slug -> partition, for every profile session bound to this host's proxy. */
  profilePartitions: Record<string, string>;
  status: DesktopBrowserProxyStatus;
  error: string | null;
  socksPort: number | null;
}

export interface DesktopBrowserProxyTicketRequestEvent {
  requestId: string;
  serverId: string;
}

export interface DesktopBrowserBridge {
  onChromeStarted?: (callback: (id: string) => void) => () => void;
  tabBrowsers?: () => Promise<string[]>;
  chromePanelKey?: (
    id: string,
    target: { frameId: string; key: string; ref?: string; value?: string },
  ) => Promise<ChromePanelReply>;
  chromePanelText?: (id: string, editor: string, value: string) => Promise<boolean | null>;
  chromePanelInput?: (
    id: string,
    point: { frameId: string; x: number; y: number; deltaY?: number },
  ) => Promise<ChromePanelReply>;
  chromeTab?: (
    id: string,
    action: "launch" | "start" | "stop" | "read" | "extension",
    target?: string,
    savedSite?: string,
  ) => Promise<{
    revision?: string;
    unchanged?: boolean;
    browserName?: string;
    frameId?: string;
    connectedSite?: string;
    controlled?: boolean;
    code?: string;
    image: string | null;
  } | null>;
  readonly profilePartition?: string;
  listProfiles?: () => Promise<BrowserProfileCatalogEntry[]>;
  createProfile?: (input: {
    name: string;
    color?: BrowserProfileColor;
  }) => Promise<BrowserProfileMutationResult>;
  renameProfile?: (input: {
    slug: string;
    name: string;
    color: BrowserProfileColor;
  }) => Promise<BrowserProfileMutationResult>;
  removeProfile?: (input: { slug: string }) => Promise<BrowserProfileRemoveResult>;
  setShortcutPolicy?: (input: BrowserKeyboardPolicy) => Promise<void>;
  prepareAgentProfile?: (scope: DesktopAgentBrowserScope) => Promise<string>;
  registerAttachedBrowser?: (input: DesktopAttachedBrowserRegistration) => Promise<void>;
  unregisterWorkspaceBrowser?: (browserId: string) => Promise<void>;
  setWorkspaceActiveBrowser?: (input: {
    serverId: string;
    workspaceId: string;
    browserId: string | null;
  }) => Promise<void>;
  focus?: (browserId: string) => Promise<boolean>;
  openDevTools?: (browserId: string) => Promise<unknown>;
  clearProfile?: (input?: {
    slug?: string;
    legacyBrowserIds?: string[];
    hostServerIds?: string[];
  }) => Promise<void>;
  ensureHostProxy?: (input: {
    serverId: string;
    target: HostTransportSpec | RoutedBrowserProxyTarget;
    profileSlug?: string;
    forceReconnect?: boolean;
  }) => Promise<DesktopBrowserProxyStatusSnapshot>;
  updateHostProxyTarget?: (input: {
    serverId: string;
    target: HostTransportSpec | RoutedBrowserProxyTarget;
  }) => Promise<void>;
  getHostProxyStatus?: (serverId: string) => Promise<DesktopBrowserProxyStatusSnapshot | null>;
  releaseHostProxy?: (serverId: string) => Promise<void>;
  replyToRoutedProxy?: (reply: RoutedBrowserProxyReply) => Promise<void>;
  deliverProxyTicket?: (input: {
    requestId: string;
    ticket?: string;
    error?: string;
  }) => Promise<void>;
  executeAutomationCommand?: (
    request: BrowserAutomationExecuteRequest,
    context: DesktopAutomationExecutionContext,
  ) => Promise<BrowserAutomationExecuteResponse["payload"]>;
  acknowledgeFocusGuard?: (input: { token: string; composing: boolean }) => void;
  /** Best-effort viewport thumbnail for a locally tracked agent-owned browser. */
  captureChatPreview?: (
    browserId: string,
    scope: { serverId: string; workspaceId: string },
  ) => Promise<string | null>;
  /** Capture a PNG screenshot of the guest viewport cropped to `rect`. */
  captureElement?: (
    browserId: string,
    rect: { x: number; y: number; width: number; height: number },
  ) => Promise<string | null>;
  /** Copy element text and/or an image to the system clipboard from main. */
  copyElement?: (payload: { text?: string; imageDataUrl?: string }) => Promise<boolean>;
}

export interface DesktopInvokeBridge {
  invoke?: (command: string, args?: Record<string, unknown>) => Promise<unknown>;
}

export type DesktopLocalUpdateRuntimeReason =
  | "runtime_busy"
  | "foreground_turn"
  | "approval_pending"
  | "codex_background_command";
export interface DesktopLocalUpdateStatus {
  failure?: {
    code: "blocked" | "failed" | "recovery_required";
    retryable: boolean;
    reason?: "transport_mismatch" | DesktopLocalUpdateRuntimeReason;
  };
  /** Native-verified daemon targeted by this update, never the selected remote host. */
  serverId?: string;
  currentVersion: string;
  phase: "idle" | "applying" | "waiting" | "failed";
  waitingFor?: DesktopLocalUpdateRuntimeReason;
  canCancel?: boolean;
  canApply: boolean;
  prepared?: { status: "prepared"; candidateRevision: string };
  candidate?: { version: string; token: string };
}
export interface DesktopLocalUpdateBridge {
  markRendererReady?(): Promise<void>;
  status(): Promise<DesktopLocalUpdateStatus>;
  request(token: string): Promise<void | { status: "canceled" | "superseded" }>;
  cancel?(): Promise<boolean>;
}
export interface MacAccessState {
  duet?: "ready" | "dialog" | "minimized" | "missing" | "paused" | "access" | "ambiguous";
  dot?: MacAccessState["duet"];
  screen: boolean;
  captureAvailable: boolean;
  accessibility: boolean;
  desktop: boolean;
  claude: boolean;
  requestId: string;
  dotGranted?: boolean;
  scope: "" | "mac" | "claude" | "dot";
}
export interface DesktopHostBridge {
  personalMethod?: (input: PersonalConnectionRequest) => Promise<PersonalMethod>;
  dotLink?: (input: {
    action: "status" | "disconnect" | "retry" | "pair" | "plugins";
  }) => Promise<"starting" | "offline" | "online" | "paired" | "off" | "error">;
  macControl?: (
    action:
      | "status"
      | "open-dot"
      | "open-duet"
      | "duet"
      | "open"
      | "screen"
      | "drag"
      | "allow"
      | "cancel"
      | "revoke-dot"
      | "revoke-claude"
      | "revoke",
    requestId?: string,
  ) => Promise<MacAccessState | undefined>;
  briefNews?: () => Promise<unknown>;
  googleCalendar?: (
    selection: "choose" | "add" | "add-edit" | { remove: string } | string[] | CalendarChange,
  ) => Promise<unknown>;
  calendarBrief?: (selection: "choose" | string[] | CalendarChange) => Promise<unknown>;
  localUpdate?: DesktopLocalUpdateBridge;
  usageAuth?: { start(sourceId: string): Promise<void> };
  platform?: string;
  clipboard?: { readImageForPaste(): Promise<string | null> };
  deviceName?: string;
  osVersion?: string;
  windowChromeMode?: string;
  browserHostLabel?: string;
  browserHostInstanceId?: string;
  invoke?: DesktopInvokeBridge["invoke"];
  attachments?: { invoke(command: string, args: Record<string, unknown>): Promise<unknown> };
  getPendingOpenProject?: () => Promise<string | null>;
  agentNavigation?: DesktopAgentNavigationBridge;
  events?: DesktopEventsBridge;
  window?: DesktopWindowModuleBridge;
  dialog?: DesktopDialogBridge;
  notification?: DesktopNotificationBridge;
  opener?: DesktopOpenerBridge;
  editor?: DesktopEditorBridge;
  webUtils?: DesktopWebUtilsBridge;
  menu?: DesktopMenuBridge;
  browser?: DesktopBrowserBridge;
}

declare global {
  interface Window {
    paseoDesktop?: DesktopHostBridge;
  }
}

export function getDesktopHost(): DesktopHostBridge | null {
  if (Platform.OS !== "web") {
    return null;
  }
  return getElectronHost();
}

export function isElectronRuntime(): boolean {
  return getDesktopHost() !== null;
}

export function isElectronRuntimeMac(): boolean {
  if (!isElectronRuntime()) {
    return false;
  }
  if (typeof navigator === "undefined") {
    return false;
  }
  const hostPlatform = getDesktopHost()?.platform?.toLowerCase();
  if (hostPlatform === "darwin" || hostPlatform === "mac" || hostPlatform === "macos") {
    return true;
  }
  const ua = navigator.userAgent;
  return ua.includes("Mac OS") || ua.includes("Macintosh");
}

export function getDesktopWindowChromeMode(): DesktopWindowChromeMode | null {
  const host = getDesktopHost();
  if (!host) return null;
  const mode = host.windowChromeMode;
  if (mode === "native-mac" || mode === "custom-windows" || mode === "custom-linux") {
    return mode;
  }
  // COMPAT(windowChromeMode): added in v0.5.3; remove after 2026-11-25.
  if (isElectronRuntimeMac()) return "native-mac";
  if (host.platform?.toLowerCase() === "linux") return "custom-linux";
  return "custom-windows";
}

type CalendarChange =
  | { action: "delete"; calendar: string; version: string }
  | ({ title: string; start: number; end: number; calendar: string } & (
      | { action: "create" }
      | { action: "update"; version: string }
    ));

export type ChromePanelReply =
  | boolean
  | string
  | null
  | { id: string; text: string; multiline: boolean; button: boolean };
