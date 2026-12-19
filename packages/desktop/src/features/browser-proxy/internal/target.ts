import { isRoutedBrowserTarget, type BrowserProxyTarget } from "./tunnel-transport.js";
import { parseHostTarget } from "@getpaseo/protocol/host-target";

/** Two targets are equal when they dial the same daemon with the same credentials. */
export function targetsEqual(left: BrowserProxyTarget, right: BrowserProxyTarget): boolean {
  return targetIdentity(left) === targetIdentity(right);
}

function targetIdentity(target: BrowserProxyTarget): string {
  if (isRoutedBrowserTarget(target))
    return JSON.stringify(["routed", target.originServerId, target.serverId]);
  if (typeof target === "string") return JSON.stringify([target]);
  return JSON.stringify([
    target.via,
    target.serverId,
    target.originServerId ?? null,
    target.originPassword ?? null,
  ]);
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function readConnection(value: unknown): string | null {
  if (typeof value !== "string") return null;
  try {
    parseHostTarget(value);
    return value.trim();
  } catch {
    return null;
  }
}

/** Validates a target received over IPC from the renderer. */
export function parseBrowserProxyTarget(raw: unknown): BrowserProxyTarget | null {
  if (!isRecord(raw)) return readConnection(raw);
  if (raw.type === "routed") {
    const serverId = typeof raw.serverId === "string" ? raw.serverId.trim() : "";
    const originServerId = typeof raw.originServerId === "string" ? raw.originServerId.trim() : "";
    return serverId && originServerId && serverId !== originServerId
      ? { type: "routed", serverId, originServerId }
      : null;
  }
  const via = readConnection(raw.via);
  const serverId = typeof raw.serverId === "string" ? raw.serverId.trim() : "";
  if (!via || !serverId) return null;
  const originServerId =
    typeof raw.originServerId === "string" && raw.originServerId.trim().length > 0
      ? raw.originServerId.trim()
      : null;
  // Daemon passwords are compared verbatim, so surrounding whitespace is significant.
  const originPassword =
    typeof raw.originPassword === "string" && raw.originPassword.length > 0
      ? raw.originPassword
      : null;
  return {
    via,
    serverId,
    ...(originServerId ? { originServerId } : {}),
    ...(originPassword ? { originPassword } : {}),
  };
}
