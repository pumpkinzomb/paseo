import { chromeShare, startChromeShare } from "./features/chrome-share.js";
import { personalPreference } from "@getpaseo/protocol/personal-preferences";
import { getPaseoHome } from "./daemon/daemon-manager.js";
import { COMPATIBLE_DESKTOP_PROFILE, PRODUCT_DISPLAY_NAME } from "./product-brand.js";
import { recoverInterruptedArchiveRetirement } from "@getpaseo/server/daemon-control";
import { createLiveInstalledUpdateCoordinator } from "./local-update/installed-update-coordinator.js";
import { openInstalledRendererUpdates } from "./local-update/installed-renderer-update.js";
import { registerLocalUpdateIpc } from "./local-update/ipc.js";
import { isTrustedLocalUpdateSender } from "./local-update/trusted-sender.js";
import { startResourceMonitor } from "./features/resource-monitor.js";
import { dotLink, disposeDot } from "./features/dot-link.js";
import { briefNews } from "./features/brief-news.js";
import { googleCalendar } from "./features/google-calendar.js";
import { calendarBrief } from "./features/calendar-brief.js";
import { createUsageAuthenticator } from "./features/usage-auth.js";
import { updateActivity } from "./dev-update/activity.js";
import { createDevUpdateHandoff } from "./dev-update/handoff.js";
import { inheritSupervisedLoginShellEnv } from "./dev-update/environment.js";
import { installBrowserUpdateGuard, observeBrowserForUpdate } from "./dev-update/browser-guard.js";
import { registerMicrophonePermissionHandlers } from "./features/microphone-permissions.js";
import { protectConsoleStreams } from "./diagnostics/console-streams.js";
protectConsoleStreams();

process.emitWarning = (() => {}) as typeof process.emitWarning;

import log from "electron-log/main";

import { inheritLoginShellEnv } from "./login-shell-env.js";

import { createBrowserProfileCatalog } from "./features/browser-profile-catalog.js";
import path from "node:path";
import { randomBytes, randomUUID } from "node:crypto";
import os, { hostname } from "node:os";
import { pathToFileURL } from "node:url";
import { existsSync, readFileSync } from "node:fs";
import { execFile } from "node:child_process";
import { promisify as macControlAsync } from "node:util";
import {
  app,
  dialog,
  autoUpdater as electronAutoUpdater,
  BrowserWindow,
  ClipboardItem,
  clipboard,
  Menu,
  ipcMain,
  nativeImage,
  net,
  protocol,
  screen,
  session,
  shell,
  webContents,
} from "electron";
import { registerDaemonManager } from "./daemon/daemon-manager.js";
import { defaultDesktopAttachmentManager as desktopAttachments } from "./features/attachments.js";
import { parsePassthroughCliArgsFromArgv, runPassthroughCli } from "./daemon/cli/passthrough.js";
import { closeAllTransportSessions, registerTransportWindow } from "./daemon/local-transport.js";
import { armMacFinalQuitWatchdog } from "./daemon/macos-final-quit.js";
import {
  createSystemOutputMuteController,
  registerOutputMuteWindow,
} from "./features/output-mute/index.js";
import {
  applyDesktopWindowChromeMode,
  registerWindowManager,
  getMainWindowChromeOptions,
  getWindowBackgroundColor,
  resolveSystemWindowTheme,
  resolveWindowBounds,
  setupWindowResizeEvents,
  setupWindowStatePersistence,
  setupDefaultContextMenu,
  buildStandardContextMenuItems,
} from "./window/window-manager.js";
import { setupDarwinCompositorWatchdog } from "./window/compositor-watchdog/index.js";
import { reloadWhenRendererExits } from "./window/renderer-recovery.js";
import { showWindowWhenReady } from "./window/show-when-ready.js";
import { resolveDesktopWindowChromeMode, windowChromeModeArgument } from "./window/chrome.js";
import { browserBundle, installedTabBrowsers } from "./features/chrome-targets.js";
import {
  enableDevicePasskeys,
  registerPasskeyPicker,
} from "./features/browser-webviews/webauthn.js";
import { connectionRoot, watchPasskeyChallenge } from "./features/browser-webviews/passkeys.js";
import { registerDialogHandlers, showExternalProtocolPrompt } from "./features/dialogs.js";
import { createExternalProtocolPolicy } from "./features/external-protocol-policy.js";
import {
  registerNotificationHandlers,
  ensureNotificationCenterRegistration,
} from "./features/notifications.js";
import { createExternalUrlOpener } from "./features/opener.js";
import { createBrowserCaptureService } from "./features/browser-capture.js";
import { registerEditorTargetHandlers } from "./features/editor-targets/ipc.js";
import { resolveAppIconPath } from "./features/stamped-icon.js";
import { setupApplicationMenu } from "./features/menu.js";
import { readScreenshotForPaste } from "./features/clipboard-image-paste.js";
import { registerDownloads } from "./features/download-ipc.js";
import { registerAttachmentIpc } from "./features/attachment-ipc.js";
import {
  BROWSER_NEW_TAB_REQUEST_EVENT,
  buildBrowserPopupWebPreferences,
  decideBrowserWindowOpenRequest,
  getPaseoBrowserIdForWebContents,
  getPaseoBrowserWebContentsForHostWindow,
  getPaseoBrowserWebviewRegistry,
  listRegisteredPaseoBrowserIds,
  isPaseoBrowserWebviewAttach,
  preparePaseoBrowserWebContents,
  PendingBrowserWindowOpenRequests,
  registerBrowserWebviewNavigationGuards,
  unregisterPaseoBrowserFromHost,
  registerAttachedPaseoBrowser,
  setWorkspaceActivePaseoBrowserId,
  unregisterPaseoBrowserHost,
} from "./features/browser-webviews/index.js";
import { isNamedBrowserProfileSlug, parseBrowserPartition } from "./features/browser-partition.js";
import {
  clearPaseoBrowserProfile,
  deleteBrowserProfilePartitionDirectories,
  getLegacyPaseoBrowserProfileSession,
  getPaseoBrowserProfileSessions,
  listBrowserPartitionDirectories,
  listPaseoBrowserProfileGuests,
  pruneOrphanedBrowserProfilePartitions,
  prepareChromiumBrowserProfile,
  readHostBrowserProxyPartitions,
  readLegacyPaseoBrowserIds,
} from "./features/browser-profile.js";
import {
  extractOrigin,
  installAppSessionPermissions,
  installBrowserWebviewSessionPermissions,
  resolveAppTrustedOrigin,
} from "./features/session-permissions.js";
import {
  AgentBrowserProfileGrants,
  agentBrowserPartition,
  readAgentBrowserScope,
  type AgentBrowserScope,
} from "./features/browser-webviews/agent-profile.js";
import {
  applyProxiedWebContentsPolicy,
  createElectronBrowserProxyController,
} from "./features/browser-proxy/index.js";
import { parseOpenProjectPathFromArgv } from "./open-project-routing.js";
import { detectDevWorktreeName } from "./dev-worktree.js";
import {
  createDesktopWindowOwner,
  type DesktopWindowOwner,
  type OwnedDesktopWindow,
} from "./window/desktop-window-owner.js";
import { getDesktopSettingsStore } from "./settings/desktop-settings-electron.js";
import { clampWindowStateToWorkAreas, createWindowStateStore } from "./settings/window-state.js";
import {
  isDesktopManagedDaemonRunningSync,
  initializeRegisteredDaemonConnection,
  stopOwnedDaemonWhenQuitting,
} from "./daemon/daemon-manager.js";
import {
  createQuitLifecycle,
  registerExternalQuitSignals,
  stopDesktopManagedDaemonOnQuitIfNeeded,
} from "./daemon/quit-lifecycle.js";
import { checkDesktopStartup, runDesktopStartup } from "./desktop-startup.js";
import { openStartupRecoveryWindow } from "./window/startup-recovery-window.js";
import {
  consumeAutomatedBrowserMouseDown,
  registerBrowserAutomationIpc,
} from "./features/browser-automation/ipc.js";
import { BrowserKeyboard } from "./features/browser-keyboard/index.js";
import { installAppUpdateOnQuit, startAppUpdatePacing } from "./features/auto-updater.js";
import {
  buildInternalLinkRoute,
  parseInternalLink,
  type PaseoInternalLinkTarget,
} from "@getpaseo/protocol/internal-link";
import { InternalNavigationInbox, parseInternalLinkFromArgv } from "./agent-navigation.js";

let pendingOpenProjectPath = parseOpenProjectPathFromArgv({
  argv: process.argv,
  isDefaultApp: process.defaultApp,
});
let pendingInternalNavigation = parseInternalLinkFromArgv(process.argv);
const hasPendingGuiLaunchRequest = Boolean(pendingOpenProjectPath || pendingInternalNavigation);
const passthroughCliArgs = hasPendingGuiLaunchRequest
  ? null
  : parsePassthroughCliArgsFromArgv(process.argv);

// Electron console logs can write to stdout, which belongs to the CLI in passthrough mode.
log.transports.console.level = passthroughCliArgs === null ? "info" : false;
log.initialize({ spyRendererConsole: true });

const DEV_SERVER_URL = process.env.EXPO_DEV_URL ?? "http://localhost:8081";
const APP_SCHEME = "paseo";
const PASEO_DEBUG = process.env.PASEO_DEBUG === "1";
const DISABLE_SINGLE_INSTANCE_LOCK = process.env.PASEO_DISABLE_SINGLE_INSTANCE_LOCK === "1";
const APP_NAME = process.env.PASEO_TEST_APP_NAME?.trim() || PRODUCT_DISPLAY_NAME;
const DESKTOP_WINDOW_CHROME_MODE = resolveDesktopWindowChromeMode({
  platform: process.platform,
  override: process.env.PASEO_DESKTOP_WINDOW_CONTROLS,
  isPackaged: app.isPackaged,
});
const UPDATE_QUIT_DEADLINE_MS = 5_000;
const pendingBrowserWindowOpenRequests = new PendingBrowserWindowOpenRequests();
const internalNavigationInbox = new InternalNavigationInbox<PaseoInternalLinkTarget>();
const outputMute = createSystemOutputMuteController({
  platform: process.platform,
  info: (message, details) => log.info(message, details),
  warn: (message, details) => log.warn(message, details),
});

// A second-instance launch can arrive before the packaged protocol handler,
// IPC handlers, and first window exist. Wait for full bootstrap, not just
// app.whenReady(), before delivering navigation to the renderer.
let resolveBootstrapComplete: () => void;
const bootstrapComplete = new Promise<void>((resolve) => {
  resolveBootstrapComplete = resolve;
});
let bootstrapIsComplete = false;
let initialRendererLoaded = false;
// The upstream renderer changed its persistence owners. Do not advertise an
// open-window checkpoint until each canonical owner has been integrated.
const devUpdateHandoff = createDevUpdateHandoff({
  isPackaged: app.isPackaged,
  directory: process.env.PASEO_DEV_UPDATE_CONTROL_DIR,
  generation: process.env.PASEO_DEV_UPDATE_GENERATION,
  windowCount: () => BrowserWindow.getAllWindows().length,
  webContentsCount: () => webContents.getAllWebContents().length,
  quit: () => app.quit(),
  onError: (error) => log.error("[dev-update] handoff failed", error),
});
if (!app.isPackaged && process.env.PASEO_DEV_UPDATE_CONTROL_DIR) installBrowserUpdateGuard();

// Electron normally derives userData from the product name. Keep the
// existing profile (session credentials, hosts and drafts) under its old path.
if (!process.env.PASEO_ELECTRON_USER_DATA_DIR?.trim() && !process.env.PASEO_TEST_APP_NAME?.trim()) {
  app.setPath("userData", path.join(app.getPath("appData"), COMPATIBLE_DESKTOP_PROFILE));
}
app.setName(APP_NAME);
try {
  if (enableDevicePasskeys(app)) log.info("[desktop] device-bound WebAuthn enabled");
} catch {
  log.warn("[desktop] device-bound WebAuthn unavailable, using browser sign-in");
}
log.info("[desktop] app startup", {
  version: app.getVersion(),
  platform: process.platform,
  arch: process.arch,
  isPackaged: app.isPackaged,
});

const agentBrowserGrants = new AgentBrowserProfileGrants();
const agentBrowserSessions = new WeakSet<object>();

interface AttachedBrowserInput {
  partition: string;
  browserId: string;
  serverId: string;
  workspaceId: string;
  routingServerId?: string;
  webContentsId: number;
  agentScope?: AgentBrowserScope;
}

// Keep workspace, route and guest validation at the same IPC boundary.
// eslint-disable-next-line complexity
function readAttachedBrowserInput(input: unknown): AttachedBrowserInput | null {
  if (typeof input !== "object" || input === null || Array.isArray(input)) {
    return null;
  }
  const record = input as Record<string, unknown>;
  const partition = record.partition;
  if (typeof partition !== "string") return null;
  if (typeof record.browserId !== "string" || record.browserId.trim().length === 0) {
    return null;
  }
  if (typeof record.serverId !== "string" || record.serverId.trim().length === 0) {
    return null;
  }
  if (typeof record.workspaceId !== "string" || record.workspaceId.trim().length === 0) {
    return null;
  }
  if (
    typeof record.webContentsId !== "number" ||
    !Number.isInteger(record.webContentsId) ||
    record.webContentsId <= 0
  ) {
    return null;
  }
  const agentScope =
    record.agentScope === undefined ? undefined : readAgentBrowserScope(record.agentScope);
  if (agentScope === null) return null;
  const routingServerId = record.routingServerId;
  if (
    routingServerId !== undefined &&
    (agentScope ||
      typeof routingServerId !== "string" ||
      routingServerId.trim().length === 0 ||
      routingServerId.length > 256)
  )
    return null;
  if (
    agentScope
      ? agentScope.serverId !== record.serverId.trim() ||
        agentScope.workspaceId !== record.workspaceId.trim() ||
        partition !== agentBrowserPartition(agentScope)
      : parseBrowserPartition(partition) === null
  )
    return null;
  return {
    partition,
    browserId: record.browserId.trim(),
    serverId: record.serverId.trim(),
    workspaceId: record.workspaceId.trim(),
    webContentsId: record.webContentsId,
    ...(typeof routingServerId === "string" ? { routingServerId: routingServerId.trim() } : {}),
    ...(agentScope ? { agentScope } : {}),
  };
}

function readActiveBrowserInput(
  input: unknown,
): { serverId: string; workspaceId: string; browserId: string | null } | null {
  if (typeof input !== "object" || input === null || Array.isArray(input)) {
    return null;
  }
  const record = input as Record<string, unknown>;
  if (typeof record.serverId !== "string" || record.serverId.trim().length === 0) {
    return null;
  }
  if (typeof record.workspaceId !== "string" || record.workspaceId.trim().length === 0) {
    return null;
  }
  const browserId = typeof record.browserId === "string" ? record.browserId.trim() : null;
  return {
    serverId: record.serverId.trim(),
    workspaceId: record.workspaceId.trim(),
    browserId: browserId || null,
  };
}

const browserKeyboard = new BrowserKeyboard(getPaseoBrowserWebviewRegistry());
browserKeyboard.registerIpc();
const browserProxy = createElectronBrowserProxyController();

function showBrowserWebviewContextMenu(
  win: BrowserWindow,
  contents: Electron.WebContents,
  params: Electron.ContextMenuParams,
): void {
  const menu = Menu.buildFromTemplate([
    ...buildStandardContextMenuItems(contents, params, {
      httpOnlyLinks: true,
      onOpenLink: (url) => {
        void externalUrlOpener.open(url, { parentWindow: win }).catch((error) => {
          log.warn("[browser-webview] failed to open context menu link", error);
        });
      },
    }),
    ...(app.isPackaged
      ? []
      : [
          { type: "separator" as const },
          {
            label: "Inspect Element",
            click: () => {
              log.info("[browser-devtools] inspect-element.request", {
                webContentsId: contents.id,
                browserId: getPaseoBrowserIdForWebContents(contents),
                x: params.x,
                y: params.y,
                isDevToolsOpened: contents.isDevToolsOpened(),
              });
              contents.openDevTools({ mode: "detach" });
              contents.inspectElement(params.x, params.y);
              log.info("[browser-devtools] inspect-element.done", {
                webContentsId: contents.id,
                isDevToolsOpened: contents.isDevToolsOpened(),
              });
            },
          },
        ]),
  ]);
  menu.popup({ window: win });
}

function getBrowserPopupWindowOptions(
  mainWindow: BrowserWindow,
  openerSession: Electron.Session,
): Electron.BrowserWindowConstructorOptions {
  return {
    parent: mainWindow,
    show: !backgroundDevTest,
    focusable: !backgroundDevTest,
    autoHideMenuBar: true,
    webPreferences: buildBrowserPopupWebPreferences(openerSession),
  };
}
function installBrowserWindowOpenHandler(input: {
  contents: Electron.WebContents;
  sourceContents: Electron.WebContents;
  mainWindow: BrowserWindow;
}): void {
  const { contents, sourceContents, mainWindow } = input;
  if (
    !backgroundDevTest &&
    !agentBrowserSessions.has(sourceContents.session) &&
    !browserProxy.manager.isProxiedSession(sourceContents.session)
  ) {
    registerPasskeyPicker(
      contents,
      {
        window: BrowserWindow.fromWebContents(contents) ?? mainWindow,
        source: sourceContents,
        korean: app.getLocale().startsWith("ko"),
        ask: (win, opts) => dialog.showMessageBox(win, opts),
      },
      (frame) => webContents.fromFrame(frame),
    );
  }
  if (process.platform === "darwin" && !backgroundDevTest) {
    watchPasskeyChallenge({
      contents,
      sourceContents,
      owner: BrowserWindow.fromWebContents(contents) ?? mainWindow,
      korean: app.getLocale().startsWith("ko"),
      ask: (win, opts) => dialog.showMessageBox(win, opts),
      open: (root) => shell.openExternal(root),
      ...(!agentBrowserSessions.has(sourceContents.session) &&
      !browserProxy.manager.isProxiedSession(sourceContents.session)
        ? {
            tabBrowsers: () => installedTabBrowsers(os.homedir(), existsSync),
            connectChrome: async (root: string, target?: string) => {
              const id = getPaseoBrowserIdForWebContents(sourceContents);
              if (
                !id ||
                mainWindow.isDestroyed() ||
                getPaseoBrowserWebContentsForHostWindow(id, mainWindow.webContents.id) !==
                  sourceContents ||
                !getPaseoBrowserWebviewRegistry().canAutomate(mainWindow.webContents.id, id)
              )
                return;
              await connectChromeTab(mainWindow.webContents, sourceContents, root, target);
              if (!mainWindow.isDestroyed()) mainWindow.webContents.send("neko:chrome-started", id);
            },
          }
        : {}),
    });
  }

  contents.setWindowOpenHandler(({ url, disposition, frameName, features, postBody }) => {
    const decision = decideBrowserWindowOpenRequest({
      url,
      disposition,
      frameName,
      features,
      hasPostBody: postBody !== undefined && postBody !== null,
    });

    if (decision.kind === "deny") {
      return { action: "deny" };
    }
    if (decision.kind === "popup") {
      return {
        action: "allow",
        overrideBrowserWindowOptions: getBrowserPopupWindowOptions(mainWindow, contents.session),
      };
    }

    const sourceBrowserId = getPaseoBrowserIdForWebContents(sourceContents);
    if (sourceBrowserId) {
      mainWindow.webContents.send(BROWSER_NEW_TAB_REQUEST_EVENT, {
        sourceBrowserId,
        url: decision.url,
      });
    } else {
      pendingBrowserWindowOpenRequests.add(sourceContents.id, decision.url);
    }
    return { action: "deny" };
  });

  contents.on("did-create-window", (popupWindow) => {
    const popupContents = popupWindow.webContents;
    applyProxiedWebContentsPolicy(popupContents, browserProxy.manager);
    registerBrowserWebviewNavigationGuards(popupContents);
    popupContents.on("context-menu", (_event, params) => {
      showBrowserWebviewContextMenu(popupWindow, popupContents, params);
    });
    installBrowserWindowOpenHandler({
      contents: popupContents,
      sourceContents,
      mainWindow,
    });
  });
}

// In dev mode, detect git worktrees and isolate each instance so multiple
// Electron windows can run side-by-side (separate userData = separate lock).
let devWorktreeName: string | null = null;
const forcedUserDataDir = process.env.PASEO_ELECTRON_USER_DATA_DIR?.trim();
const backgroundDevTest = !app.isPackaged && process.env.PASEO_ELECTRON_TEST_BACKGROUND === "1";
if (backgroundDevTest) {
  if (!forcedUserDataDir) throw new Error("Background Electron tests require isolated userData");
  if (process.platform === "darwin") {
    app.once("ready", () => app.setActivationPolicy("accessory"));
  }
}
if (forcedUserDataDir) {
  app.setPath("userData", forcedUserDataDir);
  log.info("[dev-user-data] forced userData dir:", forcedUserDataDir);
} else if (!app.isPackaged) {
  devWorktreeName = detectDevWorktreeName();
  if (devWorktreeName) {
    app.setPath("userData", path.join(app.getPath("appData"), `Paseo-${devWorktreeName}`));
    log.info("[worktree] isolated userData for worktree:", devWorktreeName);
  }
}

// Allow users to pass Chromium flags via PASEO_ELECTRON_FLAGS for debugging
// rendering issues (e.g. "--disable-gpu --ozone-platform=x11").
// Must run before app.whenReady().
const electronFlags = process.env.PASEO_ELECTRON_FLAGS?.trim();
if (electronFlags) {
  for (const token of electronFlags.split(/\s+/)) {
    const [key, ...rest] = token.replace(/^--/, "").split("=");
    app.commandLine.appendSwitch(key, rest.join("=") || undefined);
  }
  log.info("[electron-flags]", electronFlags);
}

if (process.platform === "linux") {
  // Keep the desktop/dock identity independent of the wrapped Electron filename.
  app.setDesktopName("Paseo.desktop");
  if (!app.commandLine.hasSwitch("class")) app.commandLine.appendSwitch("class", "Paseo");
  log.info("[linux-sandbox]", {
    enabled: !app.commandLine.hasSwitch("no-sandbox"),
    reason: process.env.PASEO_DESKTOP_SANDBOX_REASON ?? "Chromium default",
  });
}

const APP_TRUSTED_ORIGIN = resolveAppTrustedOrigin({
  isPackaged: app.isPackaged,
  appScheme: APP_SCHEME,
  devServerUrl: DEV_SERVER_URL,
});
const externalProtocolPolicy = createExternalProtocolPolicy({
  userDataPath: app.getPath("userData"),
  prompt: showExternalProtocolPrompt,
  onStorageError: (error) => {
    log.warn("[external-protocol] failed to read or persist allowed protocols", error);
  },
});
const externalUrlOpener = createExternalUrlOpener({
  openExternal: shell.openExternal,
  openInternal: (target, options) =>
    desktopWindowOwner.openOrFocusNavigation(target, {
      preferredWindow: options?.parentWindow ? ownedDesktopWindow(options.parentWindow) : null,
    }),
  policy: externalProtocolPolicy,
  trustedOrigin: APP_TRUSTED_ORIGIN,
});

// Each window pulls its own pending open-project path on mount, keyed by
// webContents id, so deep-linked windows (second-instance launches, the
// in-app "Open in new window" action) land on the right project without
// racing a global.
let desktopWindowOwner: DesktopWindowOwner<PaseoInternalLinkTarget>;

if (PASEO_DEBUG) {
  log.info("[open-project] argv:", process.argv);
  log.info("[open-project] isDefaultApp:", process.defaultApp);
  log.info("[open-project] pendingOpenProjectPath:", pendingOpenProjectPath);
}

// The renderer pulls the pending path on mount via IPC — this avoids
// a race where the push event arrives before React registers its listener.
ipcMain.handle("paseo:get-pending-open-project", (event) => {
  const webContentsId = event.sender.id;
  const result = desktopWindowOwner.takePendingProject(webContentsId);
  log.info("[open-project] renderer requested pending path:", {
    webContentsId,
    pendingPath: result,
  });
  return result;
});

ipcMain.handle("paseo:agent-navigation:ready", (event) => {
  return internalNavigationInbox.windowReady(event.sender.id);
});

const profileCatalog = createBrowserProfileCatalog(app.getPath("userData"));
ipcMain.handle("paseo:browser:list-profiles", () => profileCatalog.list());
ipcMain.handle("paseo:browser:create-profile", (_event, input: unknown) =>
  profileCatalog.create(input),
);
ipcMain.handle("paseo:browser:rename-profile", (_event, input: unknown) =>
  profileCatalog.rename(input),
);
ipcMain.handle("paseo:browser:remove-profile", async (_event, input: unknown) => {
  const slug =
    typeof input === "object" && input !== null && !Array.isArray(input)
      ? (input as { slug?: unknown }).slug
      : undefined;
  if (typeof slug !== "string") {
    return { ok: false, code: "invalid" } as const;
  }
  if (slug === "default") {
    return { ok: false, code: "reserved" } as const;
  }
  if (!isNamedBrowserProfileSlug(slug)) {
    return { ok: false, code: "invalid" } as const;
  }
  const removed = await profileCatalog.remove({ slug });
  if (!removed.ok) {
    return removed;
  }
  const userData = app.getPath("userData");
  // The profile's sessions on the local route and on every host route.
  const profileSessions = getPaseoBrowserProfileSessions(
    session,
    await listBrowserPartitionDirectories(userData),
    { slug, hostPartitions: browserProxy.manager.listKnownPartitions() },
  );
  browserProxy.manager.releaseProfile(slug);
  const openGuests = listPaseoBrowserProfileGuests({
    profileSessions,
    webContents: webContents.getAllWebContents(),
  });
  for (const guest of openGuests) {
    getPaseoBrowserWebviewRegistry().unregisterWebContents(guest.id);
    try {
      guest.close({ waitForBeforeUnload: false });
    } catch (error) {
      log.warn("[browser-profile] failed to close guest on profile removal", {
        slug,
        webContentsId: guest.id,
        error,
      });
    }
  }
  try {
    await clearPaseoBrowserProfile({
      profileSessions,
      listGuests: () => [],
      logReloadError: () => {},
    });
    for (const profileSession of profileSessions) {
      profileSession.flushStorageData();
    }
  } catch (error) {
    log.warn("[browser-profile] failed to clear session before deleting partition", {
      slug,
      error,
    });
  }
  try {
    await deleteBrowserProfilePartitionDirectories(userData, slug);
  } catch (error) {
    log.warn("[browser-profile] failed to delete profile partition directory", {
      slug,
      error,
    });
  }
  return { ok: true } as const;
});

ipcMain.handle("paseo:browser:prepare-agent-profile", async (event, value: unknown) => {
  const scope = readAgentBrowserScope(value);
  if (!scope || !isTrustedAppFrame(event)) throw new Error("Invalid agent browser profile request");
  const partition = agentBrowserPartition(scope);
  if (scope.networkMode === "remote-loopback") {
    await browserProxy.manager.configureAgentProfile(scope.serverId, partition);
  }
  agentBrowserGrants.grant(event.sender.id, scope);
  const profile = session.fromPartition(partition);
  if (!agentBrowserSessions.has(profile)) {
    if (scope.networkMode === "remote-public") {
      // Public research on remote workspaces uses a different profile from
      // tunneled localhost tabs. A link, redirect, or subresource must not
      // accidentally send that tab to the desktop's localhost.
      profile.webRequest.onBeforeRequest((details, callback) => {
        let cancel = true;
        try {
          const host = new URL(details.url).hostname.toLowerCase().replace(/\.$/, "");
          cancel =
            host === "localhost" ||
            host.endsWith(".localhost") ||
            host === "[::1]" ||
            host.startsWith("[::ffff:7f") ||
            host.startsWith("127.");
        } catch {}
        callback({ cancel });
      });
    }
    profile.setPermissionRequestHandler((_contents, _permission, callback) => callback(false));
    profile.setPermissionCheckHandler(() => false);
    profile.on("will-download", (download) => download.preventDefault());
    agentBrowserSessions.add(profile);
  }
  return partition;
});

ipcMain.handle("paseo:browser:register-attached", (event, rawInput: unknown) => {
  const input = readAttachedBrowserInput(rawInput);
  if (!input || !isTrustedAppFrame(event)) {
    throw new Error("Invalid attached browser registration");
  }
  const partition = input.agentScope && agentBrowserPartition(input.agentScope);
  if (partition && !agentBrowserGrants.allows(event.sender.id, partition))
    throw new Error("Agent browser profile was not prepared in this window");
  const registered = registerAttachedPaseoBrowser({
    ...input,
    sender: event.sender,
    partition: partition ?? input.partition,
    sessionFromPartition: (candidate) => session.fromPartition(candidate),
    isAllowedHostSession: (candidate) => browserProxy.manager.isProxiedSession(candidate),
    findWebContents: (webContentsId) => webContents.fromId(webContentsId) ?? null,
  });
  if (!registered) {
    throw new Error("Attached browser registration was rejected");
  }
  const guest = webContents.fromId(input.webContentsId);
  if (!guest) {
    throw new Error("Attached browser guest disappeared after registration");
  }
  browserKeyboard.attach({ contents: guest, hostContents: event.sender });
  log.info("[browser-webview] registered", {
    browserId: input.browserId,
    webContentsId: input.webContentsId,
    registeredBrowserIds: listRegisteredPaseoBrowserIds(),
  });
  for (const url of pendingBrowserWindowOpenRequests.take(input.webContentsId)) {
    event.sender.send(BROWSER_NEW_TAB_REQUEST_EVENT, {
      sourceBrowserId: input.browserId,
      url,
    });
  }
});

ipcMain.handle("paseo:browser:unregister-workspace-browser", async (event, browserId: unknown) => {
  if (typeof browserId === "string" && browserId.trim().length > 0) {
    const normalizedBrowserId = browserId.trim();
    const hasOtherHost = getPaseoBrowserWebviewRegistry().hasBrowserInOtherHostWindow(
      event.sender.id,
      normalizedBrowserId,
    );
    const oldGuest = getPaseoBrowserWebContentsForHostWindow(normalizedBrowserId, event.sender.id);
    if (oldGuest) chromeShare(oldGuest)?.stop();
    unregisterPaseoBrowserFromHost(event.sender.id, normalizedBrowserId);
    // COMPAT(browserProfile): added in v0.1.108; remove after 2027-01-15.
    const legacyProfile = hasOtherHost
      ? null
      : getLegacyPaseoBrowserProfileSession(
          session,
          normalizedBrowserId,
          await listBrowserPartitionDirectories(app.getPath("userData")),
        );
    if (legacyProfile) {
      try {
        await clearPaseoBrowserProfile({
          profileSessions: [legacyProfile],
          listGuests: () => [],
          logReloadError: () => {},
        });
      } catch (error) {
        log.warn("[browser-profile] failed to clear legacy tab profile", {
          browserId: normalizedBrowserId,
          error,
        });
      }
    }
  }
});

ipcMain.handle("paseo:browser:set-workspace-active-browser", (event, rawInput: unknown) => {
  const input = readActiveBrowserInput(rawInput);
  if (input && isTrustedAppFrame(event)) {
    setWorkspaceActivePaseoBrowserId({ ...input, hostWebContentsId: event.sender.id });
  }
});

ipcMain.handle("neko:tab-browsers", (event) =>
  process.platform === "darwin" && isTrustedAppFrame(event)
    ? installedTabBrowsers(os.homedir(), existsSync)
    : [],
);
function validChromeLaunch(target: unknown, site: unknown) {
  return target === "Chrome" && typeof site === "string";
}
// Capture the initiating window, never the focused or most recently updated window.
const pickerThemes = new WeakMap<Electron.WebContents, unknown>();
async function connectChromeTab(
  host: Electron.WebContents,
  guest: Electron.WebContents,
  site: string,
  target: unknown = "Chrome",
  launchSite = false,
) {
  const bundle = browserBundle(target);
  await startChromeShare(
    guest,
    site,
    app.getLocale().startsWith("ko"),
    async (url, destination) => {
      await macControlAsync(execFile)(
        "/usr/bin/open",
        ["-b", bundle, url, ...(destination ? [destination] : [])],
        {
          timeout: 8000,
        },
      );
    },
    launchSite,
    pickerThemes.get(host),
  );
  const tab = chromeShare(guest);
  if (tab && !tab.browserName && typeof target === "string") tab.browserName = target;
}
function chromePanelAction(
  sharedTab: NonNullable<ReturnType<typeof chromeShare>>,
  action: unknown,
  target: unknown,
) {
  const frame = sharedTab.frame();
  if (action === "panelKey")
    return frame && sharedTab.control ? sharedTab.control.panelKey(target) : false;
  if (
    action === "panelText" &&
    frame &&
    sharedTab.control &&
    typeof target === "object" &&
    target
  ) {
    const { editor, value } = target as { editor: unknown; value: unknown };
    return sharedTab.control.panelText(editor, value);
  }
  if (action === "panelText") return false;
  if (action === "panel") {
    if (!frame || !sharedTab.control || !sharedTab.frameId || typeof target !== "object" || !target)
      return false;
    const { frameId, x, y, deltaY } = target as {
      frameId: string;
      x: number;
      y: number;
      deltaY?: number;
    };
    if (typeof frameId !== "string" || !/^[a-f0-9-]{36}$/.test(frameId)) return false;
    // The display may trail capture by a frame. The selected document checks its own short-lived frame IDs.
    return sharedTab.control.panel(frameId, x, y, deltaY);
  }
  return panelFrame(sharedTab, action, target);
}
function panelFrame(
  sharedTab: NonNullable<ReturnType<typeof chromeShare>>,
  action: unknown,
  target: unknown,
) {
  const frame = sharedTab.frame();
  const unchanged =
    !!frame && !!sharedTab.revision && action === "read" && target === sharedTab.revision;
  return {
    revision: frame ? sharedTab.revision : undefined,
    unchanged,
    browserName: sharedTab.browserName,
    frameId: frame ? sharedTab.frameId : undefined,
    code: sharedTab.code,
    controlled: Boolean(sharedTab.control),
    connectedSite: frame && sharedTab.control ? sharedTab.connectedSite : undefined,
    image: frame && !unchanged ? "data:image/png;base64," + frame.dataBase64 : null,
  };
}
ipcMain.handle(
  "neko:chrome-tab",
  async (event, browserId: unknown, action: unknown, target?: unknown, savedSite?: unknown) => {
    if (process.platform !== "darwin" || typeof browserId !== "string" || !isTrustedAppFrame(event))
      return null;
    const guest = getPaseoBrowserWebContentsForHostWindow(browserId, event.sender.id);
    if (
      !guest ||
      guest.isDestroyed() ||
      agentBrowserSessions.has(guest.session) ||
      browserProxy.manager.isProxiedSession(guest.session) ||
      !getPaseoBrowserWebviewRegistry().canAutomate(event.sender.id, browserId)
    )
      return null;
    if (action === "extension") {
      const folder = app.isPackaged
        ? path.join(process.resourcesPath, "chrome-bridge")
        : path.join(__dirname, "../chrome-bridge");
      await shell.openPath(folder);
      return null;
    }
    if (action === "stop") {
      chromeShare(guest)?.stop();
      return null;
    }
    if (action === "start" || action === "launch") {
      if (action === "launch" && !validChromeLaunch(target, savedSite)) return null;
      const root = connectionRoot(guest, savedSite);
      if (root === null) return null;
      await connectChromeTab(event.sender, guest, root, target, action === "launch");
      if (!event.sender.isDestroyed()) event.sender.send("neko:chrome-started", browserId);
    }
    const sharedTab = chromeShare(guest);
    if (!sharedTab) return null;
    return chromePanelAction(sharedTab, action, target);
  },
);
ipcMain.handle("paseo:browser:focus", (event, browserId: unknown): boolean => {
  if (typeof browserId !== "string" || browserId.trim().length === 0) {
    return false;
  }
  const contents = getPaseoBrowserWebContentsForHostWindow(browserId, event.sender.id);
  if (!contents) {
    return false;
  }
  contents.focus();
  return true;
});

ipcMain.handle("paseo:browser:open-devtools", (event, browserId: unknown) => {
  if (typeof browserId !== "string" || browserId.trim().length === 0) {
    const result = {
      ok: false,
      reason: "invalid-browser-id",
      browserId,
      registeredBrowserIds: listRegisteredPaseoBrowserIds(),
    };
    log.warn("[browser-devtools] open-devtools.invalid", result);
    return result;
  }
  const contents = getPaseoBrowserWebContentsForHostWindow(browserId, event.sender.id);
  if (!contents) {
    const result = {
      ok: false,
      reason: "browser-webcontents-not-found",
      browserId,
      registeredBrowserIds: listRegisteredPaseoBrowserIds(),
    };
    log.warn("[browser-devtools] open-devtools.not-found", result);
    return result;
  }
  log.info("[browser-devtools] open-devtools.request", {
    browserId,
    webContentsId: contents.id,
    isDestroyed: contents.isDestroyed(),
    isDevToolsOpened: contents.isDevToolsOpened(),
    registeredBrowserIds: listRegisteredPaseoBrowserIds(),
  });
  contents.openDevTools({ mode: "detach" });
  const result = {
    ok: true,
    reason: "opened",
    browserId,
    webContentsId: contents.id,
    isDevToolsOpened: contents.isDevToolsOpened(),
  };
  log.info("[browser-devtools] open-devtools.done", result);
  return result;
});

ipcMain.handle("paseo:browser:clear-profile", async (_event, rawInput?: unknown) => {
  const options =
    typeof rawInput === "object" && rawInput !== null && !Array.isArray(rawInput)
      ? (rawInput as { slug?: unknown; legacyBrowserIds?: unknown; hostServerIds?: unknown })
      : undefined;
  const slug = typeof options?.slug === "string" ? options.slug : undefined;
  const directories = await listBrowserPartitionDirectories(app.getPath("userData"));
  const legacyDirectories = readLegacyPaseoBrowserIds(options?.legacyBrowserIds).map(
    (browserId) => `paseo-browser-${browserId}`,
  );
  const allDirectories = [...new Set([...directories, ...legacyDirectories])];
  // Host partitions on disk arrive through `directories`.
  const hostPartitions = [
    ...browserProxy.manager.listKnownPartitions(),
    ...readHostBrowserProxyPartitions(options?.hostServerIds),
  ];
  const liveSessions = webContents
    .getAllWebContents()
    .filter(
      (contents) =>
        getPaseoBrowserIdForWebContents(contents) !== null &&
        !agentBrowserSessions.has(contents.session),
    )
    .map((contents) => contents.session);
  const profileSessions = getPaseoBrowserProfileSessions(session, allDirectories, {
    hostPartitions,
    liveSessions,
    slug,
  });
  await updateActivity.run("browser-profile-change", () =>
    clearPaseoBrowserProfile({
      profileSessions,
      listGuests: () =>
        listPaseoBrowserProfileGuests({
          profileSessions,
          webContents: webContents.getAllWebContents(),
        }),
      logReloadError: (webContentsId, error) => {
        log.warn("[browser-profile] failed to reload guest", { webContentsId, error });
      },
    }),
  );
});

const browserCapture = createBrowserCaptureService<Electron.NativeImage>({
  findGuest: getPaseoBrowserWebContentsForHostWindow,
  decodeImage: (dataUrl) => nativeImage.createFromDataURL(dataUrl),
  clipboard: {
    write: async ({ text, image }) => {
      const items: Record<string, string | Blob> = {};
      if (text) items["text/plain"] = text;
      if (image) {
        const png = image.toPNG();
        const bytes = new Uint8Array(png.byteLength);
        bytes.set(png);
        items["image/png"] = new Blob([bytes], { type: "image/png" });
      }
      await clipboard.write([new ClipboardItem(items)]);
    },
  },
  warn: (event, details) => log.warn(`[browser-capture] ${event}`, details),
});

ipcMain.handle("paseo:browser:capture-element", (event, browserId: unknown, rect: unknown) =>
  browserCapture.capture({ browserId, hostWebContentsId: event.sender.id, rect }),
);

ipcMain.handle("paseo:browser:copy-element", (_event, payload: unknown) =>
  browserCapture.copy(payload),
);

protocol.registerSchemesAsPrivileged([
  {
    scheme: APP_SCHEME,
    privileges: { standard: true, secure: true, supportFetchAPI: true },
  },
]);

// ---------------------------------------------------------------------------
// Window creation
// ---------------------------------------------------------------------------

function getPreloadPath(): string {
  return path.join(__dirname, "preload.js");
}

function getBrowserKeyboardPreloadPath(): string {
  return path.join(__dirname, "features", "browser-keyboard", "guest-preload.js");
}

function getAppDistDir(): string {
  if (app.isPackaged) {
    return path.join(process.resourcesPath, "app-dist");
  }

  return path.resolve(__dirname, "../../app/dist");
}

function getWindowIconCandidates(): string[] {
  if (app.isPackaged) {
    if (process.platform === "win32") {
      return [
        path.join(process.resourcesPath, "icon.ico"),
        path.join(process.resourcesPath, "icon.png"),
      ];
    }
    return [path.join(process.resourcesPath, "icon.png")];
  }
  if (process.platform === "win32") {
    return [
      path.resolve(__dirname, "../assets/neko-agent/icon.ico"),
      path.resolve(__dirname, "../assets/neko-agent/icon.png"),
    ];
  }
  return [path.resolve(__dirname, "../assets/neko-agent/icon.png")];
}

function getWindowIconPath(): string | null {
  const candidates = getWindowIconCandidates();
  return candidates.find((candidate) => existsSync(candidate)) ?? null;
}

function getDevBuildLabel(): string | null {
  if (app.isPackaged) {
    return null;
  }
  return process.env.EXPO_PUBLIC_PASEO_DEV_BUILD_LABEL?.trim() || null;
}

let cachedEffectiveIconPath: string | null = null;

async function getEffectiveAppIconPath(): Promise<string | null> {
  if (cachedEffectiveIconPath !== null) {
    return cachedEffectiveIconPath;
  }
  const baseIconPath = getWindowIconPath();
  if (app.isPackaged || !baseIconPath) {
    cachedEffectiveIconPath = baseIconPath;
    return baseIconPath;
  }
  const devLabel = getDevBuildLabel();
  cachedEffectiveIconPath = await resolveAppIconPath({
    isPackaged: false,
    baseIconPath,
    devLabel,
    cacheDir: app.getPath("userData"),
  });
  return cachedEffectiveIconPath;
}

async function applyAppIcon(): Promise<void> {
  // Packaged apps keep the bundle icon and its macOS system appearance.
  if (app.isPackaged || process.platform !== "darwin") {
    return;
  }

  const iconPath = await getEffectiveAppIconPath();
  if (!iconPath) {
    return;
  }

  const icon = nativeImage.createFromPath(iconPath);
  if (icon.isEmpty()) {
    return;
  }

  app.dock?.setIcon(icon);
}

// Work areas with the primary display first, so window-state clamping treats
// it as the fallback. getAllDisplays() order is not guaranteed to lead with it.
function getWorkAreasPrimaryFirst(): Electron.Rectangle[] {
  const primary = screen.getPrimaryDisplay();
  const others = screen.getAllDisplays().filter((display) => display.id !== primary.id);
  return [primary, ...others].map((display) => display.workArea);
}

function resolveDesktopOsVersion(): string | undefined {
  if (process.platform === "linux") {
    try {
      const content = readFileSync("/etc/os-release", "utf8");
      const match = content.match(/^PRETTY_NAME=(?:"([^"\n]+)"|'([^'\n]+)'|([^\n]+))$/m);
      const prettyName = (match?.[1] ?? match?.[2] ?? match?.[3] ?? "").trim();
      if (prettyName) {
        return prettyName.slice(0, 48);
      }
    } catch {
      // Fall through to Electron's process.getSystemVersion() when /etc/os-release is unavailable.
    }
  }
  const systemVersion =
    typeof process.getSystemVersion === "function" ? process.getSystemVersion().trim() : "";
  return systemVersion ? systemVersion.slice(0, 48) : undefined;
}

const browserHostComputerName =
  hostname()
    .replace(/\.local$/i, "")
    .trim()
    .slice(0, 120) || "Desktop";
const desktopOsVersion = resolveDesktopOsVersion();
const browserHostSessionCode = randomBytes(3).toString("hex").toUpperCase();
let browserHostWindowNumber = 0;
// Register only BrowserWindows created with the app's restricted preload.
// This registry is not a grant to browser guests or navigated external origins.
const localUpdateWindowIds = new Set<number>();

function isTrustedAppFrame(event: Electron.IpcMainInvokeEvent): boolean {
  const sender = event.sender;
  if (!localUpdateWindowIds.has(sender.id) || sender.isDestroyed()) return false;
  if (isTrustedLocalUpdateSender(event, sender)) return true;
  // Development loads the explicitly configured dev server instead of paseo://app.
  if (app.isPackaged || !event.senderFrame || sender.mainFrame !== event.senderFrame) return false;
  try {
    return new URL(event.senderFrame.url).origin === new URL(DEV_SERVER_URL).origin;
  } catch {
    return false;
  }
}

async function createWindow(...args: Parameters<typeof createWindowImpl>): Promise<BrowserWindow> {
  const finish = devUpdateHandoff.beginWindowCreation();
  try {
    return await createWindowImpl(...args);
  } finally {
    finish();
  }
}

// Window construction also owns the lifetime of its webview registrations.
// eslint-disable-next-line complexity
async function createWindowImpl(
  options: {
    initialRoute?: string | null;
    restoreWindowState?: boolean;
    onCreated?: (webContentsId: number) => void;
    onClosed?: (webContentsId: number) => void;
  } = {},
): Promise<BrowserWindow> {
  const iconPath = await getEffectiveAppIconPath();
  const systemTheme = resolveSystemWindowTheme();

  // Only the first window of a session restores and persists saved geometry.
  // Additional windows (⌘N, second-instance, "Open in new window") open at the
  // default size and let the OS cascade them, so they neither stack on top of
  // the restored window nor fight over the single window-state store.
  const restoreWindowState = options.restoreWindowState ?? false;
  const windowStateStore = restoreWindowState
    ? createWindowStateStore({ userDataPath: app.getPath("userData") })
    : null;
  const savedWindowState = windowStateStore ? await windowStateStore.load() : null;
  const restoredWindowState = savedWindowState
    ? clampWindowStateToWorkAreas(savedWindowState, getWorkAreasPrimaryFirst())
    : null;

  const title = devWorktreeName ? `${APP_NAME} (${devWorktreeName})` : APP_NAME;
  const browserHostLabel = `${browserHostComputerName} · Window ${++browserHostWindowNumber} (${browserHostSessionCode})`;
  const mainWindow = new BrowserWindow({
    title,
    ...resolveWindowBounds(restoredWindowState),
    show: false,
    focusable: !backgroundDevTest,
    backgroundColor: getWindowBackgroundColor(systemTheme),
    ...(iconPath ? { icon: iconPath } : {}),
    ...getMainWindowChromeOptions({
      mode: DESKTOP_WINDOW_CHROME_MODE,
    }),
    webPreferences: {
      preload: getPreloadPath(),
      additionalArguments: [
        windowChromeModeArgument(DESKTOP_WINDOW_CHROME_MODE),
        `--paseo-device-name=${browserHostComputerName}`,
        ...(desktopOsVersion ? [`--paseo-os-version=${desktopOsVersion}`] : []),
        `--paseo-browser-host-label=${browserHostLabel}`,
        `--paseo-browser-host-instance-id=${randomUUID()}`,
      ],
      contextIsolation: true,
      nodeIntegration: false,
      webviewTag: true,
    },
  });
  applyDesktopWindowChromeMode({ win: mainWindow, mode: DESKTOP_WINDOW_CHROME_MODE });

  if (restoreWindowState) {
    mainWindow.webContents.once("did-finish-load", () => {
      initialRendererLoaded = true;
      if (bootstrapIsComplete) devUpdateHandoff.markStarted();
    });
  }
  const webContentsId = mainWindow.webContents.id;
  localUpdateWindowIds.add(webContentsId);
  desktopAttachments.registerWindow(webContentsId);
  registerTransportWindow(mainWindow.webContents);
  registerOutputMuteWindow(mainWindow.webContents, outputMute);
  options.onCreated?.(webContentsId);
  mainWindow.webContents.on("did-start-navigation", (_event, url, isSameDocument, isMainFrame) => {
    if (
      isMainFrame &&
      !isSameDocument &&
      APP_TRUSTED_ORIGIN !== null &&
      extractOrigin(url) === APP_TRUSTED_ORIGIN
    ) {
      internalNavigationInbox.windowLoading(webContentsId);
      desktopAttachments.windowLoading(webContentsId);
    }
  });
  mainWindow.webContents.once("destroyed", () => {
    desktopAttachments.unregisterWindow(webContentsId);
  });
  mainWindow.on("closed", () => {
    localUpdateWindowIds.delete(webContentsId);
    options.onClosed?.(webContentsId);
    internalNavigationInbox.removeWindow(webContentsId);
    unregisterPaseoBrowserHost(webContentsId);
    browserKeyboard.detachHost(webContentsId);
  });

  if (devWorktreeName) {
    app.dock?.setBadge(devWorktreeName);
  }

  if (!backgroundDevTest && restoredWindowState?.isMaximized) {
    mainWindow.maximize();
  }

  setupDarwinCompositorWatchdog(mainWindow);
  reloadWhenRendererExits(mainWindow);
  setupWindowResizeEvents(mainWindow);
  if (windowStateStore) {
    setupWindowStatePersistence(mainWindow, windowStateStore);
  }
  setupDefaultContextMenu(mainWindow, {
    onOpenLink: (url) => {
      void externalUrlOpener.open(url, { parentWindow: mainWindow }).catch((error) => {
        log.warn("[window] failed to open context menu link", error);
      });
    },
  });
  mainWindow.webContents.on("will-navigate", (event, url) => {
    externalUrlOpener.handleWillNavigate(
      event,
      url,
      (error) => {
        log.warn("[window] failed to open navigation link", error);
      },
      { parentWindow: mainWindow },
    );
  });
  mainWindow.webContents.on("will-frame-navigate", (event) => {
    if (event.isMainFrame) {
      return;
    }
    try {
      const frameProtocol = new URL(event.url).protocol.toLowerCase();
      if (frameProtocol === `${APP_SCHEME}:` || frameProtocol === "file:") {
        event.preventDefault();
      }
    } catch {
      event.preventDefault();
    }
  });
  mainWindow.webContents.setWindowOpenHandler((details) =>
    externalUrlOpener.handleWindowOpen(
      details,
      (error) => {
        log.warn("[window] failed to open external link", error);
      },
      { parentWindow: mainWindow },
    ),
  );
  const browserHostId = mainWindow.webContents.id;
  mainWindow.webContents.once("destroyed", () => agentBrowserGrants.drop(browserHostId));
  mainWindow.webContents.on("will-attach-webview", (event, webPreferences, params) => {
    const allowAgentPartition = (partition: string | undefined) =>
      agentBrowserGrants.allows(browserHostId, partition);
    if (
      !isPaseoBrowserWebviewAttach(
        {
          src: params.src,
          partition: params.partition,
          isAllowedHostPartition: (candidate) =>
            browserProxy.manager.isAllowedHostPartition(candidate),
        },
        allowAgentPartition,
      )
    ) {
      event.preventDefault();
      return;
    }
    if (params.partition) {
      const browserSession = session.fromPartition(params.partition);
      if (!allowAgentPartition(params.partition)) {
        installBrowserWebviewSessionPermissions(browserSession);
      }
      params.useragent = prepareChromiumBrowserProfile(browserSession);
    }
    webPreferences.nodeIntegration = false;
    if (allowAgentPartition(params.partition))
      webPreferences.autoplayPolicy = "user-gesture-required";
    // The sandboxed keyboard preload must run in every frame so focused iframes keep
    // the same page-first shortcut boundary. Node integration remains disabled.
    webPreferences.nodeIntegrationInSubFrames = true;
    webPreferences.nodeIntegrationInWorker = false;
    webPreferences.contextIsolation = true;
    webPreferences.sandbox = true;
    webPreferences.webSecurity = true;
    webPreferences.webviewTag = false;
    webPreferences.allowRunningInsecureContent = false;
    delete webPreferences.preload;
    delete params.preload;
    delete (webPreferences as { preloadURL?: string }).preloadURL;
    delete (params as { preloadURL?: string }).preloadURL;
    webPreferences.preload = getBrowserKeyboardPreloadPath();
  });
  mainWindow.webContents.on("did-attach-webview", (_event, contents) => {
    applyProxiedWebContentsPolicy(contents, browserProxy.manager);
    preparePaseoBrowserWebContents(contents);
    observeBrowserForUpdate(contents);
    // Electron also publishes CDP mouse-down here. Consume the exact in-flight
    // automation echo before forwarding a human takeover signal.
    contents.on("before-mouse-event", (_mouseEvent, mouse) => {
      if (
        mouse.type === "mouseDown" &&
        !consumeAutomatedBrowserMouseDown(contents.id, mouse) &&
        !mainWindow.webContents.isDestroyed()
      ) {
        mainWindow.webContents.send("paseo:event:browser-manual-input", contents.id);
      }
    });
    contents.once("destroyed", () => {
      chromeShare(contents)?.stop();
      pendingBrowserWindowOpenRequests.delete(contents.id);
    });
    if (agentBrowserSessions.has(contents.session)) {
      contents.setAudioMuted(true);
      contents.setWindowOpenHandler(() => ({ action: "deny" }));
    } else {
      installBrowserWindowOpenHandler({ contents, sourceContents: contents, mainWindow });
    }
    contents.on("context-menu", (_contextMenuEvent, params) => {
      showBrowserWebviewContextMenu(mainWindow, contents, params);
    });
    registerBrowserWebviewNavigationGuards(contents);
  });

  if (!backgroundDevTest) {
    showWindowWhenReady(mainWindow, {
      showOnLoad: process.platform === "linux",
      ...(process.platform === "darwin" ? { fallbackDelayMs: 800 } : {}),
    });
  }

  if (!app.isPackaged) {
    const { loadReactDevTools } = await import("./features/react-devtools.js");
    await loadReactDevTools();
    const initialUrl = options.initialRoute
      ? new URL(options.initialRoute, `${DEV_SERVER_URL}/`).toString()
      : DEV_SERVER_URL;
    await mainWindow.loadURL(initialUrl);
    return mainWindow;
  }

  await mainWindow.loadURL(`${APP_SCHEME}://app${options.initialRoute ?? "/"}`);
  return mainWindow;
}

function ownedDesktopWindow(win: BrowserWindow): OwnedDesktopWindow<PaseoInternalLinkTarget> {
  return {
    webContentsId: win.webContents.id,
    isDestroyed: () => win.isDestroyed(),
    isVisible: () => win.isVisible(),
    isMinimized: () => win.isMinimized(),
    restore: () => {
      if (!backgroundDevTest) win.restore();
    },
    show: () => {
      if (!backgroundDevTest) win.show();
    },
    focus: () => {
      if (!backgroundDevTest) win.focus();
    },
    sendNavigation: (target) => win.webContents.send("paseo:event:open-agent", target),
  };
}

desktopWindowOwner = createDesktopWindowOwner<PaseoInternalLinkTarget>({
  async create(input) {
    const win = await createWindow({
      initialRoute: input.initialRoute,
      restoreWindowState: input.restoreWindowState,
      onCreated: input.onCreated,
      onClosed: input.onClosed,
    });
    return ownedDesktopWindow(win);
  },
  windows: () =>
    BrowserWindow.getAllWindows()
      .filter((win) => localUpdateWindowIds.has(win.webContents.id))
      .map(ownedDesktopWindow),
  focusedWindow: () => {
    const win = BrowserWindow.getFocusedWindow();
    if (!win || !localUpdateWindowIds.has(win.webContents.id)) return null;
    return ownedDesktopWindow(win);
  },
  navigationRoute: buildInternalLinkRoute,
  deliverNavigation: (webContentsId, target) =>
    internalNavigationInbox.deliverOrQueue(webContentsId, target),
});

// ---------------------------------------------------------------------------
// App lifecycle
// ---------------------------------------------------------------------------

function receiveInternalDeepLink(input: string): void {
  const target = parseInternalLink(input);
  if (!target) {
    return;
  }

  if (bootstrapIsComplete) {
    void desktopWindowOwner
      .openOrFocusNavigation(target)
      .catch((error) => log.error("[window] failed to route internal link", error));
    return;
  }

  pendingInternalNavigation = target;
  void bootstrapComplete.then(() => {
    if (pendingInternalNavigation !== target) {
      return undefined;
    }
    pendingInternalNavigation = null;
    void desktopWindowOwner
      .openOrFocusNavigation(target)
      .catch((error) => log.error("[window] failed to route queued internal link", error));
    return undefined;
  });
}

// A URL is only a wake-up signal. The bundled helper verifies a matching live,
// authorized capture request before asking macOS for anything.
let pendingScreenPrompt = false;
async function handleCaptureAccess(id: string) {
  if (!app.isPackaged || process.platform !== "darwin" || pendingScreenPrompt) return;
  pendingScreenPrompt = true;
  try {
    await bootstrapComplete;
    const file = path.resolve(path.dirname(process.execPath), "../Helpers/paseo-window-assist");
    const { stdout } = await macControlAsync(execFile)(
      file,
      ["--mac-access", "request-screen", id],
      {
        encoding: "utf8",
        timeout: 75000,
        maxBuffer: 4096,
      },
    );
    if (JSON.parse(stdout).openScreenSettings === true) await openScreenSettings();
  } catch {
    log.warn("[mac-control] Screen permission helper unavailable");
  } finally {
    pendingScreenPrompt = false;
  }
}
function openScreenSettings() {
  return shell.openExternal(
    "x-apple.systempreferences:com.apple.preference.security?Privacy_ScreenCapture",
  );
}

app.on("open-url", (event, url) => {
  event.preventDefault();
  const match = /^paseo:\/\/capture-access\/([a-f0-9-]{36})$/i.exec(url);
  if (match) {
    void handleCaptureAccess(match[1]!);
    return;
  }
  receiveInternalDeepLink(url);
});

function setupSingleInstanceLock(): boolean {
  if (DISABLE_SINGLE_INSTANCE_LOCK) {
    log.info("[single-instance] disabled by PASEO_DISABLE_SINGLE_INSTANCE_LOCK");
    return true;
  }

  const gotLock = app.requestSingleInstanceLock();
  if (!gotLock) {
    // The owner handles the launch. This process owns neither the daemon nor updates.
    app.exit(0);
    return false;
  }

  app.on("second-instance", (_event, commandLine) => {
    if (quitLifecycle.isQuitting()) {
      quitLifecycle.queueRelaunchAfterQuit();
      return;
    }
    const internalTarget = parseInternalLinkFromArgv(commandLine);
    if (internalTarget) {
      void bootstrapComplete
        .then(() => desktopWindowOwner.openOrFocusNavigation(internalTarget))
        .catch((error) =>
          log.error("[window] failed to route second-instance internal link", error),
        );
      return;
    }

    log.info("[open-project] second-instance commandLine:", commandLine);
    const openProjectPath = parseOpenProjectPathFromArgv({
      argv: commandLine,
      isDefaultApp: false,
    });
    log.info("[open-project] second-instance openProjectPath:", openProjectPath);
    // Relaunching the app (CLI `paseo [path]`, double-click, etc.) opens a new
    // window rather than focusing the existing one. Wait for bootstrap (not just
    // app.whenReady) so the protocol + IPC handlers exist before the window loads.
    void bootstrapComplete
      .then(() => desktopWindowOwner.openAdditional({ pendingProjectPath: openProjectPath }))
      .catch((error) => {
        log.error("[window] failed to create window from second-instance", error);
      });
  });

  return true;
}

async function runCliPassthroughIfRequested(): Promise<boolean> {
  if (!passthroughCliArgs) {
    return false;
  }

  try {
    const exitCode = await runPassthroughCli(passthroughCliArgs);
    app.exit(exitCode);
  } catch (error) {
    const message = error instanceof Error ? (error.stack ?? error.message) : String(error);
    process.stderr.write(`${message}\n`);
    app.exit(1);
  }

  return true;
}

async function bindLocalRendererUpdateSocket(
  rendererUpdate: Awaited<ReturnType<typeof openInstalledRendererUpdates>>,
  fullUpdateDriver: Parameters<NonNullable<typeof rendererUpdate>["startRequestSocket"]>[0],
): Promise<void> {
  if (!rendererUpdate || DISABLE_SINGLE_INSTANCE_LOCK) return;
  try {
    const dispose = await rendererUpdate.startRequestSocket(fullUpdateDriver);
    if (dispose) app.once("will-quit", dispose);
  } catch (error) {
    log.warn("[renderer-update] local request socket unavailable", error);
  }
}

async function bootstrap(): Promise<void> {
  if (!setupSingleInstanceLock()) {
    return;
  }
  // A verified stopped update must resume before the normal connection-only
  // registration probe. Only the single owning app process may run this phase.
  const startup = await checkDesktopStartup(async () => {
    if (app.isPackaged) await recoverInterruptedArchiveRetirement(os.homedir());
    const installedUpdate = await createLiveInstalledUpdateCoordinator();
    await installedUpdate?.resumeIfPending();
    return installedUpdate;
  }, initializeRegisteredDaemonConnection);
  if (!startup.ok) {
    log.error("[desktop] startup needs recovery", startup.issue, startup.cause);
    if (backgroundDevTest) throw new Error(`Background desktop startup failed: ${startup.issue}`);
    await openStartupRecoveryWindow(startup.issue);
    return;
  }
  const installedUpdate = startup.update;
  installedUpdate?.onServerConnected?.();

  await app.whenReady();
  const stopResourceMonitor = startResourceMonitor(
    () => app.getAppMetrics(),
    (detail) => {
      const surfaces = webContents
        .getAllWebContents()
        .filter((item) => !item.isDestroyed() && item.getOSProcessId() === detail.pid)
        .map((item) => item.getType());
      log.info("[desktop] sustained process load", { ...detail, surfaces });
    },
  );
  app.once("will-quit", stopResourceMonitor);
  installAppSessionPermissions(session.defaultSession, {
    trustedOrigin: APP_TRUSTED_ORIGIN,
    externalProtocolPolicy,
    resolveParentWindow: (contents) => BrowserWindow.fromWebContents(contents),
  });
  try {
    const profiles = await profileCatalog.list();
    await pruneOrphanedBrowserProfilePartitions(
      app.getPath("userData"),
      new Set(profiles.map((entry) => entry.slug)),
    );
  } catch (error) {
    log.warn("[browser-profile] failed to prune orphaned profile partitions on startup", error);
  }
  void startAppUpdatePacing();

  const rendererUpdate = await openInstalledRendererUpdates({
    requestUiRelaunch: () => quitLifecycle.requestRendererUpdateRelaunch(() => app.quit()),
  }).catch((error: unknown) => {
    log.warn("[renderer-update] using bundled UI", error);
    return null;
  });
  const appDistDir = rendererUpdate?.selected.directory ?? getAppDistDir();
  if (rendererUpdate?.selected.isTrial) {
    const retryWithPrevious = setTimeout(() => {
      quitLifecycle.requestRendererUpdateRelaunch(() => app.quit());
    }, 30_000);
    retryWithPrevious.unref();
    ipcMain.handle("local-update:renderer-ready", async (event) => {
      if (
        !isTrustedLocalUpdateSender(event, event.sender) ||
        !localUpdateWindowIds.has(event.sender.id)
      )
        return;
      if (await rendererUpdate.selected.markReady()) {
        clearTimeout(retryWithPrevious);
        ipcMain.removeHandler("local-update:renderer-ready");
      }
    });
    app.once("will-quit", () => clearTimeout(retryWithPrevious));
  }
  protocol.handle(APP_SCHEME, (request) => {
    const { hostname: requestHost, pathname, search, hash } = new URL(request.url);
    if (requestHost.toLowerCase() !== "app") {
      return new Response("Not found", { status: 404 });
    }
    const decodedPath = decodeURIComponent(pathname);

    // Chromium can occasionally request the exported entrypoint directly.
    // Canonicalize it back to the route URL so Expo Router sees `/`, not `/index.html`.
    if (decodedPath.endsWith("/index.html")) {
      const normalizedPath = decodedPath.slice(0, -"/index.html".length) || "/";
      return Response.redirect(`${APP_SCHEME}://app${normalizedPath}${search}${hash}`, 307);
    }

    const filePath = path.join(appDistDir, decodedPath);
    const relativePath = path.relative(appDistDir, filePath);

    if (relativePath.startsWith("..") || path.isAbsolute(relativePath)) {
      return new Response("Not found", { status: 404 });
    }

    // SPA fallback: serve index.html for routes without a file extension
    if (!relativePath || !path.extname(relativePath)) {
      return net.fetch(pathToFileURL(path.join(appDistDir, "index.html")).toString());
    }

    return net.fetch(pathToFileURL(filePath).toString());
  });

  await applyAppIcon();
  setupApplicationMenu({
    onNewWindow: () => {
      void desktopWindowOwner.openAdditional().catch((error) => {
        log.error("[window] failed to create window from menu", error);
      });
    },
  });
  ensureNotificationCenterRegistration();
  registerDaemonManager({
    attachments: desktopAttachments,
    outputMute,
    isTrustedAttachmentFrame: isTrustedAppFrame,
  });
  registerAttachmentIpc(isTrustedAppFrame, desktopAttachments);
  registerDownloads(isTrustedAppFrame);
  // No local approval manifest means no update capability or button.
  // Exact signed/approved updates alone use the scoped handoff coordinator;
  // ordinary registered daemon controls remain connection-only.
  const fullUpdateDriver = installedUpdate?.driver ?? {
    readStatus: async () => ({ currentVersion: app.getVersion(), phase: "idle" as const }),
    requestUpdate: async () => {
      throw new Error("Coordinated installed daemon update capability is not provisioned");
    },
  };
  const disposeLocalUpdate = registerLocalUpdateIpc({
    ipcMain,
    isTrustedSender: (event) => {
      const sender = (event as Electron.IpcMainInvokeEvent | null)?.sender;
      return Boolean(
        sender && localUpdateWindowIds.has(sender.id) && isTrustedLocalUpdateSender(event, sender),
      );
    },
    productionReady: installedUpdate !== null || rendererUpdate !== null,
    driver: rendererUpdate?.wrapDriver(fullUpdateDriver) ?? fullUpdateDriver,
  });
  app.once("will-quit", disposeLocalUpdate);
  void bindLocalRendererUpdateSocket(rendererUpdate, fullUpdateDriver);
  registerWindowManager({
    mode: DESKTOP_WINDOW_CHROME_MODE,
    onPickerTheme(event, theme) {
      if (isTrustedAppFrame(event)) pickerThemes.set(event.sender, theme);
    },
  });
  registerDialogHandlers();
  registerNotificationHandlers();
  registerMicrophonePermissionHandlers();
  ipcMain.handle("neko:personal-method", (event, input) => {
    if (process.platform !== "darwin" || !app.isPackaged || !isTrustedAppFrame(event))
      throw Error("Requires the local Mac app");
    return personalPreference(getPaseoHome(), input);
  });
  ipcMain.handle("neko:dot-link", (event, input: unknown) => {
    if (!app.isPackaged || !isTrustedAppFrame(event)) throw Error("Local desktop required");
    return dotLink(input);
  });
  app.once("will-quit", disposeDot);
  if (app.isPackaged) void dotLink({ action: "retry" });
  ipcMain.handle("neko:mac-control", async (event, action: unknown, requestId: unknown) => {
    if (process.platform !== "darwin" || !app.isPackaged || !isTrustedAppFrame(event))
      throw Error("Requires the local Mac app");
    if (action === "screen") {
      await openScreenSettings();
      return;
    }
    if (action === "open") {
      await shell.openExternal(
        "x-apple.systempreferences:com.apple.preference.security?Privacy_Accessibility",
      );
      return;
    }
    if (action === "drag") {
      const file = path.resolve(path.dirname(process.execPath), "../..");
      if (!file.endsWith(".app")) throw Error("Invalid app bundle");
      const icon = await app.getFileIcon(file, { size: "normal" });
      if (isTrustedAppFrame(event)) event.sender.startDrag({ file, icon });
      return;
    }
    if (
      typeof action !== "string" ||
      ![
        "open-dot",
        "open-duet",
        "duet",
        "status",
        "revoke",
        "revoke-dot",
        "revoke-claude",
        "allow",
        "cancel",
      ].includes(action)
    )
      throw Error("Invalid access operation");
    const args = ["--mac-access", action];
    if (action === "allow" || action === "cancel") {
      if (typeof requestId !== "string" || !/^[a-f0-9-]{36}$/i.test(requestId))
        throw Error("Invalid request");
      args.push(requestId);
    }
    const file = path.resolve(path.dirname(process.execPath), "../Helpers/paseo-window-assist");
    const { stdout } = await macControlAsync(execFile)(file, args, {
      encoding: "utf8",
      timeout: 8000,
      maxBuffer: 4096,
    });
    const result = JSON.parse(stdout);
    if (result.error) throw Error("Mac control unavailable");
    return result;
  });
  ipcMain.handle("neko:brief:news", (event) => {
    if (!isTrustedAppFrame(event)) throw Error("Untrusted window");
    return briefNews();
  });
  ipcMain.handle("neko:calendar:google", (event, selection: unknown) => {
    if (
      !["darwin", "win32"].includes(process.platform) ||
      !app.isPackaged ||
      !isTrustedAppFrame(event)
    )
      throw new Error(`Calendar requires a trusted ${PRODUCT_DISPLAY_NAME} window.`);
    return googleCalendar(selection);
  });
  ipcMain.handle("neko:calendar:brief", (event, selection: unknown) => {
    if (process.platform !== "darwin" || !app.isPackaged || !isTrustedAppFrame(event))
      throw new Error(`Calendar requires a trusted ${PRODUCT_DISPLAY_NAME} window.`);
    return calendarBrief(selection);
  });
  ipcMain.handle("paseo:opener:openUrl", async (event, value: unknown) => {
    await externalUrlOpener.open(value, {
      parentWindow: BrowserWindow.fromWebContents(event.sender),
    });
  });
  ipcMain.handle("paseo:opener:listAllowedProtocols", () =>
    externalProtocolPolicy.listAllowedProtocols(),
  );
  ipcMain.handle("paseo:opener:resetAllowedProtocols", () =>
    externalProtocolPolicy.resetAllowedProtocols(),
  );
  const authenticateUsage = createUsageAuthenticator();
  ipcMain.handle("paseo:usage:authenticate", (event, sourceId: unknown) => {
    const owner = BrowserWindow.fromWebContents(event.sender);
    if (!owner || !isTrustedAppFrame(event)) {
      throw new Error(`Authentication must start from the ${PRODUCT_DISPLAY_NAME} window.`);
    }
    return authenticateUsage(sourceId);
  });
  ipcMain.handle("paseo:clipboard:readImageForPaste", async (event) => {
    const sender = event.sender;
    const canRead = () =>
      process.platform === "darwin" &&
      isTrustedAppFrame(event) &&
      BrowserWindow.fromWebContents(sender)?.isFocused() === true &&
      sender.isFocused();

    return readScreenshotForPaste({ canRead, readClipboard: () => clipboard.read() });
  });
  registerEditorTargetHandlers();
  registerBrowserAutomationIpc({ isTrustedFrame: isTrustedAppFrame });
  browserProxy.registerIpc();

  // In-app "Open in new window": opens a window that lands on the given project
  // via the same open-project flow as a CLI launch (no move, no ownership).
  ipcMain.handle("paseo:window:openNew", async (_event, options?: unknown) => {
    const pendingPath =
      options && typeof options === "object" && "pendingOpenProjectPath" in options
        ? (options as { pendingOpenProjectPath?: unknown }).pendingOpenProjectPath
        : null;
    await desktopWindowOwner.openAdditional({
      pendingProjectPath: typeof pendingPath === "string" ? pendingPath : null,
    });
  });

  // The first window of the session restores and persists saved geometry.
  const initialInternalNavigation = pendingInternalNavigation;
  pendingInternalNavigation = null;
  await desktopWindowOwner.openPrimary({
    initialRoute: initialInternalNavigation
      ? buildInternalLinkRoute(initialInternalNavigation)
      : null,
    pendingProjectPath: pendingOpenProjectPath,
  });
  pendingOpenProjectPath = null;

  // Protocol + IPC handlers and the first window now exist: release any
  // second-instance launches that arrived during cold start.
  devUpdateHandoff.start();
  bootstrapIsComplete = true;
  if (initialRendererLoaded) devUpdateHandoff.markStarted();
  resolveBootstrapComplete();

  if (pendingInternalNavigation) {
    const target = pendingInternalNavigation;
    pendingInternalNavigation = null;
    await desktopWindowOwner.openOrFocusNavigation(target);
  }

  app.on("activate", () => {
    if (backgroundDevTest) return;
    if (quitLifecycle.isQuitting()) {
      quitLifecycle.queueRelaunchAfterQuit();
      return;
    }
    void desktopWindowOwner.restoreWhenActivated().catch((error) => {
      console.error("Failed to restore a desktop window after activation", error);
    });
  });
}

void runDesktopStartup({
  hasPendingGuiLaunchRequest,
  runCliPassthroughIfRequested,
  inheritLoginShellEnv: () =>
    inheritSupervisedLoginShellEnv({
      env: process.env,
      isPackaged: app.isPackaged,
      inherit: inheritLoginShellEnv,
    }),
  bootstrapGui: bootstrap,
}).catch((error) => {
  const message = error instanceof Error ? (error.stack ?? error.message) : String(error);
  process.stderr.write(`${message}\n`);
  process.exit(1);
});

function showDaemonShutdownDialog(): void {
  for (const win of BrowserWindow.getAllWindows()) {
    win.webContents.send("paseo:event:quitting", {});
  }
}

const quitLifecycle = createQuitLifecycle({
  app,
  closeTransportSessions: () => {
    closeAllTransportSessions();
    return browserProxy.dispose();
  },
  relaunchApp: () => app.relaunch({ args: [] }),
  onQuitAccepted: () => {
    for (const window of BrowserWindow.getAllWindows()) {
      if (!window.isDestroyed()) window.hide();
    }
  },
  onFinalQuit: () => {
    app.once("quit", () =>
      armMacFinalQuitWatchdog({
        onError: (error) => log.warn("[desktop] Could not watch native quit completion", error),
      }),
    );
  },
  onTransportCloseError: (error) => {
    log.warn("[desktop] failed to clean up app resources or relaunch on quit", error);
  },
  isDevUpdateCommitted: devUpdateHandoff.isCommitted,
  restoreOutputMute: () => outputMute.restoreAll(),
  stopDesktopManagedDaemonIfNeeded: () =>
    stopDesktopManagedDaemonOnQuitIfNeeded({
      settingsStore: getDesktopSettingsStore(),
      isDesktopManagedDaemonRunning: isDesktopManagedDaemonRunningSync,
      stopDaemon: stopOwnedDaemonWhenQuitting,
      showShutdownFeedback: showDaemonShutdownDialog,
    }),
  installAppUpdateOnQuit: async (signal) => {
    let releaseChannel: "stable" | "nightly" = "stable";
    try {
      releaseChannel = (await getDesktopSettingsStore().get()).releaseChannel;
    } catch (error) {
      log.warn(
        "[auto-updater] Failed to read desktop settings on quit, defaulting to stable:",
        error,
      );
    }
    return installAppUpdateOnQuit({
      currentVersion: app.getVersion(),
      releaseChannel,
      signal,
    });
  },
  createUpdateDeadlineSignal: () => AbortSignal.timeout(UPDATE_QUIT_DEADLINE_MS),
  onStopError: (error) => {
    log.error("[desktop daemon] failed to stop managed daemon on quit", error);
  },
  onUpdateError: (error) => {
    log.error("[auto-updater] failed to validate downloaded update on quit", error);
  },
});

// electron-updater forwards this event through Electron's built-in autoUpdater.
electronAutoUpdater.on("before-quit-for-update", () => {
  log.info("[auto-updater] before-quit-for-update", { currentVersion: app.getVersion() });
  quitLifecycle.handleBeforeQuitForUpdate();
});
app.on("before-quit", () => devUpdateHandoff.dispose());
app.on("before-quit", quitLifecycle.handleBeforeQuit);
registerExternalQuitSignals({ signals: process, quit: () => app.quit() });

app.on("window-all-closed", () => {
  if (process.platform !== "darwin") {
    app.quit();
  }
});
