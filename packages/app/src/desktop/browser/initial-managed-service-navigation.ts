import type { WorkspaceScriptPayload } from "@getpaseo/protocol/messages";

const held = new WeakMap<HTMLElement, () => void>();

export function isLocalManagedProxyCandidate(url: string, daemonPort: number): boolean {
  try {
    const parsed = new URL(url);
    return (
      parsed.protocol === "http:" &&
      !parsed.username &&
      !parsed.password &&
      parsed.hostname.endsWith(".localhost") &&
      Number(parsed.port || 80) === daemonPort
    );
  } catch {
    return false;
  }
}

type ServiceRestoreStatus = WorkspaceScriptPayload & { restorePending?: true };

type Warmup = "idle" | "running" | "signed";

function warmupState(service: ServiceRestoreStatus, current: Warmup | null): Warmup | null {
  if (service.lifecycle === "running" && service.health === "healthy" && service.terminalId)
    return null;
  if (service.restorePending) return "signed";
  if (service.lifecycle === "running") return current === "signed" ? current : "running";
  if (
    service.terminalId ||
    service.exitCode !== null ||
    current === "signed" ||
    current === "running"
  )
    return null;
  // We have an exact authenticated configured origin but the daemon has not
  // loaded its applied checkpoint yet. Do not confuse a brief grace with proof.
  return "idle";
}

/** A manual navigation must win even before a webview has attached its first guest. */
export function cancelHeldManagedNavigation(guest: HTMLElement) {
  const cancel = held.get(guest);
  cancel?.();
  return cancel !== undefined;
}

export function holdInitialManagedNavigation(options: {
  guest: HTMLElement;
  url: string;
  daemonPort: number;
  isCurrent(): boolean;
  readScripts(): Promise<readonly ServiceRestoreStatus[]>;
  discoveryMs?: number;
  warmupMs?: number;
  intervalMs?: number;
  signedWarmupMs?: number;
  onManualNavigation?(): void;
}): () => void {
  const { guest, url, daemonPort, readScripts } = options;
  if (!isLocalManagedProxyCandidate(url, daemonPort)) return () => {};
  const origin = new URL(url).origin;
  let disposed = false;
  let currentWarmup: Warmup | null = null;
  let timer: ReturnType<typeof setTimeout> | undefined;
  let retry: ReturnType<typeof setTimeout> | undefined;
  // The saved src is still detached. No about:blank guest, URL rewrite, or HTTP request.
  guest.removeAttribute("src");
  const cancelByUser = () => {
    dispose();
    options.onManualNavigation?.();
  };
  held.set(guest, cancelByUser);
  timer = setTimeout(release, options.discoveryMs ?? 350);
  queueMicrotask(() => void inspect(null));

  function dispose() {
    disposed = true;
    clearTimeout(timer);
    clearTimeout(retry);
    if (held.get(guest) === cancelByUser) held.delete(guest);
  }

  function isCurrent() {
    return !disposed && guest.isConnected && !guest.hasAttribute("src") && options.isCurrent();
  }

  function release() {
    const current = isCurrent();
    dispose();
    if (current) guest.setAttribute("src", url);
  }

  function warmupLimit(warmup: Warmup) {
    if (warmup === "signed") return options.signedWarmupMs ?? 45_000;
    if (warmup === "running") return options.warmupMs ?? 6_000;
    return 2_000;
  }

  async function inspect(expectedName: string | null, expectedTerminalId?: string) {
    if (!isCurrent()) return dispose();
    const scripts = await readScripts().catch(() => []);
    if (!isCurrent()) return dispose();
    const matches = scripts.filter((script) => {
      const proxy = script.localProxyUrl ?? "";
      return (
        script.type === "service" &&
        isLocalManagedProxyCandidate(proxy, daemonPort) &&
        new URL(proxy).origin === origin
      );
    });
    const service = matches.length === 1 ? matches[0] : undefined;
    if (!service || (expectedName !== null && service.scriptName !== expectedName))
      return release();

    if (expectedTerminalId && service.terminalId !== expectedTerminalId) return release();
    const nextWarmup = warmupState(service, currentWarmup);
    if (!nextWarmup) return release();
    if (nextWarmup !== currentWarmup) {
      currentWarmup = nextWarmup;
      clearTimeout(timer);
      timer = setTimeout(release, warmupLimit(nextWarmup));
    }
    retry = setTimeout(
      () =>
        void inspect(
          service.scriptName,
          expectedTerminalId ??
            (service.lifecycle === "running" ? (service.terminalId ?? undefined) : undefined),
        ),
      options.intervalMs ?? 300,
    );
  }

  return release;
}
