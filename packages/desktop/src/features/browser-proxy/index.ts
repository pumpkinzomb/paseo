import { createRoutedWireBroker } from "./internal/routed-wire.js";
import { randomUUID } from "node:crypto";
import { BrowserWindow, ipcMain, session as electronSession, type WebContents } from "electron";
import log from "electron-log/main";
import {
  createBrowserProxyManager,
  type BrowserProxyManager,
  type BrowserProxyStatus,
  type BrowserProxyStatusSnapshot,
} from "./internal/proxy-manager.js";
import { parseBrowserProxyTarget } from "./internal/target.js";
import {
  openTunnelWireConnection,
  isRoutedBrowserTarget,
  type BrowserProxyTarget,
  type LocalCredentialReader,
} from "./internal/tunnel-transport.js";

export {
  type BrowserProxyTarget,
  createBrowserProxyManager,
  parseBrowserProxyTarget,
  type BrowserProxyManager,
  type BrowserProxyStatus,
  type BrowserProxyStatusSnapshot,
};

const TICKET_REQUEST_TIMEOUT_MS = 10_000;
export const BROWSER_PROXY_STATUS_EVENT = "paseo:event:browser-proxy-status";
export const BROWSER_PROXY_TICKET_REQUEST_EVENT = "paseo:event:browser-proxy-ticket-request";

interface PendingTicketRequest {
  readonly serverId: string;
  readonly expectedResponders: number;
  failures: number;
  lastError: string | null;
  resolve: (ticket: string) => void;
  reject: (error: Error) => void;
  timer: ReturnType<typeof setTimeout>;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

export function createElectronBrowserProxyController(deps: {
  /** Authenticates routed tunnels whose origin is the desktop-managed local daemon. */
  readLocalCredential: LocalCredentialReader;
}): {
  manager: BrowserProxyManager;
  registerIpc: () => void;
  dispose: () => Promise<void>;
} {
  const routeOwners = new Map<string, WebContents>();
  const routed = createRoutedWireBroker((contents, event) => contents.send("paseo:event:browser-proxy-route", event));
  const pendingTicketRequests = new Map<string, PendingTicketRequest>();

  const requestTicketFromRenderer = (serverId: string): Promise<string> => {
    const windows = BrowserWindow.getAllWindows().filter((win) => !win.isDestroyed());
    if (windows.length === 0) {
      return Promise.reject(new Error("No desktop window is available to mint a tunnel ticket"));
    }

    const requestId = randomUUID();
    return new Promise<string>((resolve, reject) => {
      const timer = setTimeout(() => {
        const pending = pendingTicketRequests.get(requestId);
        if (!pending) return;
        pendingTicketRequests.delete(requestId);
        reject(new Error(pending.lastError ?? "Timed out requesting network tunnel ticket"));
      }, TICKET_REQUEST_TIMEOUT_MS);
      timer.unref?.();

      pendingTicketRequests.set(requestId, {
        serverId,
        expectedResponders: windows.length,
        failures: 0,
        lastError: null,
        resolve,
        reject,
        timer,
      });

      for (const win of windows) {
        try {
          win.webContents.send(BROWSER_PROXY_TICKET_REQUEST_EVENT, { requestId, serverId });
        } catch {
          // Ignore destroyed windows
        }
      }
    });
  };

  const broadcastStatus = (status: BrowserProxyStatusSnapshot): void => {
    for (const win of BrowserWindow.getAllWindows()) {
      if (win.isDestroyed()) continue;
      try {
        win.webContents.send(BROWSER_PROXY_STATUS_EVENT, status);
      } catch {
        // Ignore destroyed renderer
      }
    }
  };

  const manager = createBrowserProxyManager({
    requestTicket: requestTicketFromRenderer,
    openRoutedWire: (target) => {
      const owner = routeOwners.get(target.serverId);
      if (!owner || owner.isDestroyed()) return Promise.reject(new Error("No window owns the remote browser route"));
      return routed.open(owner, target);
    },
    openTunnelWire: (input) =>
      openTunnelWireConnection({ ...input, localCredential: deps.readLocalCredential }),
    getSessionForPartition: (partition) => electronSession.fromPartition(partition),
    onStatusChange: broadcastStatus,
    log: {
      info: (message, details) => log.info(message, details),
      warn: (message, details) => log.warn(message, details),
    },
  });

  const registerIpc = (): void => {
    ipcMain.handle("paseo:browser-proxy:route-reply", routed.accept);
    ipcMain.handle("paseo:browser-proxy:ensure-host", async (event, rawInput: unknown) => {
      if (!event.senderFrame || event.senderFrame !== event.sender.mainFrame)
        throw new Error("Browser proxy requires a trusted main frame");
      if (!isRecord(rawInput) || typeof rawInput.serverId !== "string") {
        throw new Error("Invalid browser proxy ensure input");
      }
      const target = parseBrowserProxyTarget(rawInput.target);
      if (!target) {
        throw new Error("Invalid browser proxy target");
      }
      if (rawInput.profileSlug !== undefined && typeof rawInput.profileSlug !== "string") {
        throw new Error("Invalid browser proxy profile");
      }
      if (isRoutedBrowserTarget(target)) {
        if (rawInput.serverId !== target.serverId) throw new Error("Mismatched browser target");
        const owner = routeOwners.get(target.serverId);
        if (owner && !owner.isDestroyed() && owner !== event.sender)
          throw new Error("The browser route belongs to another window");
        if (owner !== event.sender) {
          routeOwners.set(target.serverId, event.sender);
          event.sender.once("destroyed", () => {
            if (routeOwners.get(target.serverId) === event.sender) routeOwners.delete(target.serverId);
          });
        }
      }
      return await manager.ensureHostProxy({
        serverId: rawInput.serverId,
        target,
        ...(rawInput.profileSlug !== undefined ? { profileSlug: rawInput.profileSlug } : {}),
        forceReconnect: rawInput.forceReconnect === true,
      });
    });

    ipcMain.handle("paseo:browser-proxy:update-target", (event, rawInput: unknown) => {
      if (!event.senderFrame || event.senderFrame !== event.sender.mainFrame) return;
      if (!isRecord(rawInput) || typeof rawInput.serverId !== "string") {
        return;
      }
      const target = parseBrowserProxyTarget(rawInput.target);
      if (!target) {
        return;
      }
      if (isRoutedBrowserTarget(target) && (rawInput.serverId !== target.serverId || routeOwners.get(target.serverId) !== event.sender)) return;
      manager.updateHostProxyTarget({ serverId: rawInput.serverId, target });
    });

    ipcMain.handle("paseo:browser-proxy:get-status", (_event, serverId: unknown) => {
      if (typeof serverId !== "string" || serverId.trim().length === 0) {
        return null;
      }
      return manager.getHostProxyStatus(serverId);
    });

    ipcMain.handle("paseo:browser-proxy:release-host", async (_event, serverId: unknown) => {
      if (typeof serverId !== "string" || serverId.trim().length === 0) {
        return;
      }
      await manager.releaseHostProxy(serverId);
    });

    ipcMain.handle("paseo:browser-proxy:deliver-ticket", (_event, rawInput: unknown) => {
      if (!isRecord(rawInput) || typeof rawInput.requestId !== "string") {
        return;
      }
      const pending = pendingTicketRequests.get(rawInput.requestId);
      if (!pending) {
        return;
      }
      if (typeof rawInput.ticket === "string" && rawInput.ticket.trim().length > 0) {
        clearTimeout(pending.timer);
        pendingTicketRequests.delete(rawInput.requestId);
        pending.resolve(rawInput.ticket.trim());
        return;
      }
      pending.failures += 1;
      if (typeof rawInput.error === "string" && rawInput.error.trim().length > 0) {
        pending.lastError = rawInput.error.trim();
      }
      if (pending.failures >= pending.expectedResponders) {
        clearTimeout(pending.timer);
        pendingTicketRequests.delete(rawInput.requestId);
        pending.reject(new Error(pending.lastError ?? "Unable to mint network tunnel ticket"));
      }
    });
  };

  const dispose = async (): Promise<void> => {
    for (const [requestId, pending] of pendingTicketRequests) {
      clearTimeout(pending.timer);
      pendingTicketRequests.delete(requestId);
      pending.reject(new Error("Browser proxy shutting down"));
    }
    pendingTicketRequests.clear();
    routed.dispose();
    routeOwners.clear();
    await manager.disposeAll();
  };

  return { manager, registerIpc, dispose };
}

export function applyProxiedWebContentsPolicy(
  contents: Pick<WebContents, "session" | "setWebRTCIPHandlingPolicy">,
  manager: Pick<BrowserProxyManager, "isProxiedSession">,
): void {
  if (manager.isProxiedSession(contents.session)) {
    contents.setWebRTCIPHandlingPolicy("disable_non_proxied_udp");
  }
}
