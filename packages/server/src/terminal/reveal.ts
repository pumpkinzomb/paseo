import type { TerminalManager } from "./terminal-manager.js";

type Listener = (workspaceId: string, terminalId: string) => Promise<boolean>;
const listeners = new WeakMap<TerminalManager, Set<Listener>>();

export function subscribeTerminalReveal(manager: TerminalManager, listener: Listener) {
  const set = listeners.get(manager) ?? new Set<Listener>();
  listeners.set(manager, set);
  set.add(listener);
  return () => set.delete(listener);
}

// Transient intent only. Never replay a reveal on initial sync or reconnect.
export async function requestTerminalReveal(
  manager: TerminalManager,
  workspaceId: string,
  terminalId: string,
) {
  const results = await Promise.allSettled(
    Array.from(listeners.get(manager) ?? [], async (listener) => listener(workspaceId, terminalId)),
  );
  return results.some((r) => r.status === "fulfilled" && r.value);
}
