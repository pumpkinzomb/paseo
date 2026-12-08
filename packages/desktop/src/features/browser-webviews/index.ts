import { isAgentBrowserId } from "@getpaseo/protocol/browser-automation/rpc-schemas";
import { agentBrowserPartition, type AgentBrowserScope } from "./agent-profile.js";
import { webContents as allWebContents, type WebContents } from "electron";
import { getBrowserPartition, parseBrowserPartition } from "../browser-partition.js";
import {
  BROWSER_NEW_TAB_REQUEST_EVENT,
  buildBrowserPopupWebPreferences,
  decideBrowserWindowOpenRequest,
  isAllowedBrowserWebviewUrl,
  PendingBrowserWindowOpenRequests,
} from "./window-open.js";
import { PaseoBrowserWebviewRegistry, type BrowserWorkspaceScope } from "./registry.js";

export {
  BROWSER_NEW_TAB_REQUEST_EVENT,
  buildBrowserPopupWebPreferences,
  decideBrowserWindowOpenRequest,
  PendingBrowserWindowOpenRequests,
};
export type { BrowserWorkspaceScope };

const browserRegistry = new PaseoBrowserWebviewRegistry();

interface BrowserWebContentsIdentity {
  readonly id: number;
  isDestroyed(): boolean;
}

interface RegisteredBrowserWebContents extends BrowserWebContentsIdentity {
  readonly hostWebContents: BrowserWebContentsIdentity | null;
  readonly session: object;
  once(event: "destroyed", listener: () => void): void;
}

interface AttachedBrowserRegistration extends BrowserWorkspaceScope {
  browserId: string;
  routingServerId?: string;
  webContentsId: number;
  agentScope?: AgentBrowserScope;
}

interface RegisterAttachedBrowserInput extends AttachedBrowserRegistration {
  sender: BrowserWebContentsIdentity;
  partition: string;
  sessionFromPartition(partition: string): object;
  isAllowedHostSession?: (session: object) => boolean;
  findWebContents(webContentsId: number): RegisteredBrowserWebContents | null;
}

export function isPaseoBrowserWebviewAttach(
  input: {
    src?: string;
    partition?: string;
    isAllowedHostPartition?: (partition: string) => boolean;
  },
  allowAgentPartition?: (partition: string | undefined) => boolean,
): boolean {
  if (!isAllowedBrowserWebviewUrl(input.src)) {
    return false;
  }
  if (allowAgentPartition?.(input.partition)) return true;
  const parsed = parseBrowserPartition(input.partition);
  if (!parsed || !input.partition) {
    return false;
  }
  // A host-routed partition attaches only once main bound its session to the host proxy.
  return parsed.route === "local" || (input.isAllowedHostPartition?.(input.partition) ?? false);
}

export function listRegisteredPaseoBrowserIds(): string[] {
  return browserRegistry.listBrowserIds();
}

export function getPaseoBrowserWebviewRegistry(): PaseoBrowserWebviewRegistry {
  return browserRegistry;
}

export function preparePaseoBrowserWebContents(contents: RegisteredBrowserWebContents): void {
  const webContentsId = contents.id;
  // Preserve Chromium throttling when the host window is hidden. Browser
  // residency and screenshot capture do not require a lifetime override.
  contents.once("destroyed", () => {
    browserRegistry.unregisterWebContents(webContentsId);
  });
}

function matchesAttachedBrowserPartition(
  input: RegisterAttachedBrowserInput,
  session: object,
  scope: BrowserWorkspaceScope,
): boolean {
  if (input.agentScope) {
    return (
      input.routingServerId === undefined &&
      input.agentScope.serverId === scope.serverId &&
      input.agentScope.workspaceId === scope.workspaceId &&
      input.partition === agentBrowserPartition(input.agentScope)
    );
  }
  const parsed = parseBrowserPartition(input.partition);
  if (!parsed) return false;
  if (parsed.route === "local") return input.routingServerId === undefined;
  // Ownership stays with the requesting workspace, not with the network route.
  // An explicit route only admits the actual prepared proxy session for that host.
  const routingServerId = input.routingServerId?.trim() ?? scope.serverId;
  return (
    Boolean(routingServerId) &&
    input.partition ===
      getBrowserPartition({ kind: "host", serverId: routingServerId }, parsed.profileSlug) &&
    (input.isAllowedHostSession?.(session) ?? false)
  );
}

export function registerAttachedPaseoBrowser(input: RegisterAttachedBrowserInput): boolean {
  const serverId = input.serverId.trim();
  const workspaceId = input.workspaceId.trim();
  const browserId = input.browserId.trim();
  if (!serverId || !workspaceId || !browserId) {
    return false;
  }
  if (isAgentBrowserId(browserId) !== Boolean(input.agentScope)) return false;
  const registeredScope = browserRegistry.getScope(browserId);
  if (
    registeredScope &&
    (registeredScope.serverId !== serverId || registeredScope.workspaceId !== workspaceId)
  )
    return false;
  const guest = input.findWebContents(input.webContentsId);
  if (!guest || guest.isDestroyed() || guest.hostWebContents !== input.sender) {
    return false;
  }
  if (!matchesAttachedBrowserPartition(input, guest.session, { serverId, workspaceId })) {
    return false;
  }
  if (guest.session !== input.sessionFromPartition(input.partition)) return false;

  browserRegistry.registerWebContents({
    webContentsId: input.webContentsId,
    browserId,
    hostWebContentsId: input.sender.id,
    agentScope: input.agentScope,
  });
  browserRegistry.registerWorkspace({
    browserId,
    serverId,
    workspaceId,
  });
  return true;
}

export function getPaseoBrowserIdForWebContents(
  contents: BrowserWebContentsIdentity | null,
): string | null {
  if (!contents || contents.isDestroyed()) {
    return null;
  }
  return browserRegistry.getBrowserIdForWebContents(contents.id);
}

export function unregisterPaseoBrowser(browserId: string): void {
  browserRegistry.unregisterBrowser(browserId);
}

export function unregisterPaseoBrowserFromHost(hostWebContentsId: number, browserId: string): void {
  browserRegistry.unregisterBrowserFromHost(hostWebContentsId, browserId);
}

export function unregisterPaseoBrowserHost(hostWebContentsId: number): void {
  browserRegistry.unregisterHostWebContents(hostWebContentsId);
}

export function getPaseoBrowserScope(browserId: string): BrowserWorkspaceScope | null {
  return browserRegistry.getScope(browserId);
}

export function listRegisteredPaseoBrowserIdsForWorkspace(scope: BrowserWorkspaceScope): string[] {
  return browserRegistry.listBrowserIdsForWorkspace(scope);
}

export function setWorkspaceActivePaseoBrowserId(input: {
  hostWebContentsId: number;
  serverId: string;
  workspaceId: string;
  browserId: string | null;
}): void {
  browserRegistry.setWorkspaceActiveBrowser(input);
}

export function getWorkspaceActivePaseoBrowserId(scope: BrowserWorkspaceScope): string | null {
  return browserRegistry.getMostRecentActiveBrowserIdForWorkspace(scope);
}

export function getWorkspaceActivePaseoBrowserIdForHostWindow(
  scope: BrowserWorkspaceScope,
  hostWebContentsId: number,
): string | null {
  return browserRegistry.getActiveBrowserIdForWorkspaceInHostWindow(hostWebContentsId, scope);
}

export function getPaseoBrowserWebContentsForHostWindow(
  browserId: string,
  hostWebContentsId: number,
): WebContents | null {
  const contentsId = browserRegistry.getWebContentsIdForBrowserInHostWindow(
    hostWebContentsId,
    browserId,
  );
  if (contentsId === null) {
    return null;
  }
  const contents = allWebContents.fromId(contentsId);
  if (contents && !contents.isDestroyed()) {
    return contents;
  }
  browserRegistry.unregisterWebContents(contentsId);
  return null;
}

export function getActivePaseoBrowserWebContentsForHostWindow(
  hostWebContentsId: number,
): WebContents | null {
  const browserId = browserRegistry.getActiveBrowserIdForHostWindow(hostWebContentsId);
  if (!browserId) {
    return null;
  }
  const contentsId = browserRegistry.getWebContentsIdForBrowserInHostWindow(
    hostWebContentsId,
    browserId,
  );
  if (contentsId === null) {
    return null;
  }
  const contents = allWebContents.fromId(contentsId);
  if (contents && !contents.isDestroyed()) {
    return contents;
  }
  browserRegistry.unregisterWebContents(contentsId);
  return null;
}

function preventUnsafeBrowserWebviewNavigation(
  event: { preventDefault: () => void },
  url: string | undefined,
): void {
  if (!isAllowedBrowserWebviewUrl(url)) {
    event.preventDefault();
  }
}

export function registerBrowserWebviewNavigationGuards(contents: WebContents): void {
  contents.on("will-navigate", (event) => {
    preventUnsafeBrowserWebviewNavigation(event, event.url);
  });
  contents.on("will-frame-navigate", (event) => {
    preventUnsafeBrowserWebviewNavigation(event, event.url);
  });
  contents.on("will-redirect", (event) => {
    preventUnsafeBrowserWebviewNavigation(event, event.url);
  });
}
