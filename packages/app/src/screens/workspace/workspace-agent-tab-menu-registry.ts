import { useCallback, useLayoutEffect, useSyncExternalStore } from "react";
import type { WorkspaceTabMenuEntry } from "./workspace-tab-menu";

interface Address {
  serverId: string;
  workspaceId: string;
  paneId?: string;
  agentId?: string;
}

interface MenuSource {
  tabId: string;
  entries: readonly WorkspaceTabMenuEntry[];
}

const menus = new Map<string, Set<MenuSource>>();
const listeners = new Map<string, Set<() => void>>();

function addressKey({ serverId, workspaceId, paneId, agentId }: Address): string | null {
  if (!serverId || !workspaceId || !paneId || !agentId) return null;
  return JSON.stringify([serverId, workspaceId, paneId, agentId]);
}

function signal(key: string) {
  for (const notify of listeners.get(key) ?? []) notify();
}

function currentMenu(key: string | null): MenuSource | null {
  const options = key ? menus.get(key) : undefined;
  // A duplicate from a stale/mounting route is not authority to act on either one.
  if (options?.size !== 1) return null;
  return options.values().next().value ?? null;
}

export function usePublishDesktopAgentTabMenu({
  serverId,
  workspaceId,
  paneId,
  agentId,
  tabId,
  entries,
}: Address & MenuSource) {
  const key = addressKey({ serverId, workspaceId, paneId, agentId });
  useLayoutEffect(() => {
    if (!key) return;
    const source = { tabId, entries };
    const options = menus.get(key) ?? new Set<MenuSource>();
    options.add(source);
    menus.set(key, options);
    signal(key);
    return () => {
      options.delete(source);
      if (!options.size) menus.delete(key);
      signal(key);
    };
  }, [key, tabId, entries]);
}

export function useDesktopAgentTabMenu(address: Address) {
  const key = addressKey(address);
  const subscribe = useCallback(
    (notify: () => void) => {
      if (!key) return () => {};
      const subscriptions = listeners.get(key) ?? new Set<() => void>();
      subscriptions.add(notify);
      listeners.set(key, subscriptions);
      return () => {
        subscriptions.delete(notify);
        if (!subscriptions.size) listeners.delete(key);
      };
    },
    [key],
  );
  const getSnapshot = useCallback(() => currentMenu(key), [key]);
  const menu = useSyncExternalStore(subscribe, getSnapshot, () => null);
  return menu && { menu, getSnapshot };
}
