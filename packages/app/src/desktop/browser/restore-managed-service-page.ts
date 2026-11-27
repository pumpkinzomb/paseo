import type { WorkspaceScriptPayload } from "@getpaseo/protocol/messages";

type ManagedRestoreGuest = HTMLElement & { loadURL?: (url: string) => Promise<void> };
type ManagedNavigationEvent = Event & {
  isMainFrame?: boolean;
  url?: string;
  validatedURL?: string;
  errorCode?: number;
};

function parseLocalProxy(value: string): URL | null {
  try {
    const url = new URL(value);
    if (
      url.protocol === "http:" &&
      url.hostname.endsWith(".localhost") &&
      !url.username &&
      !url.password
    ) {
      return url;
    }
  } catch {
    // Invalid saved URLs do not qualify.
  }
  return null;
}

/** Only an untouched restored tab with a transient transport failure gets one retry. */
export function watchRestoredManagedServicePage(options: {
  guest: ManagedRestoreGuest;
  initialUrl: string;
  isCurrent(): boolean;
  readScripts(): Promise<readonly WorkspaceScriptPayload[]>;
  timeoutMs?: number;
  intervalMs?: number;
}): () => void {
  const { guest } = options;
  const initial = parseLocalProxy(options.initialUrl);
  if (!initial) return () => {};
  const savedHref = initial.href;
  const savedOrigin = initial.origin;
  let disposed = false;
  let started = false;
  let polling = false;
  let retry: ReturnType<typeof setTimeout> | undefined;
  const timeout = setTimeout(dispose, options.timeoutMs ?? 12_000);

  function dispose() {
    if (disposed) return;
    disposed = true;
    clearTimeout(timeout);
    clearTimeout(retry);
    guest.removeEventListener("did-start-navigation", start);
    guest.removeEventListener("did-navigate", committed);
    guest.removeEventListener("did-navigate-in-page", inPage);
    guest.removeEventListener("did-fail-load", failed);
  }
  function start(event: Event) {
    const navigation = event as ManagedNavigationEvent;
    if (navigation.isMainFrame !== true) return;
    if (started || parseLocalProxy(navigation.url ?? "")?.href !== savedHref) {
      dispose();
      return;
    }
    started = true;
  }
  function committed(event: Event) {
    const url = (event as ManagedNavigationEvent).url;
    if (url?.startsWith("chrome-error://")) return;
    dispose();
  }
  function inPage(event: Event) {
    if ((event as ManagedNavigationEvent).isMainFrame === true) dispose();
  }
  function failed(event: Event) {
    const failure = event as ManagedNavigationEvent;
    if (failure.isMainFrame !== true) return;
    // Chromium net::ERR_CONNECTION_REFUSED; not TLS, DNS, application HTTP errors or aborts.
    if (
      failure.errorCode !== -102 ||
      parseLocalProxy(failure.validatedURL ?? "")?.href !== savedHref
    ) {
      dispose();
      return;
    }
    if (!polling) {
      polling = true;
      void poll();
    }
  }
  function isCurrent() {
    return !disposed && guest.isConnected && options.isCurrent();
  }
  async function poll() {
    if (!isCurrent()) {
      dispose();
      return;
    }
    const scripts = await options.readScripts().catch(() => []);
    if (!isCurrent()) {
      dispose();
      return;
    }
    const ready = scripts.filter(
      (script) =>
        script.type === "service" &&
        script.lifecycle === "running" &&
        script.health === "healthy" &&
        script.terminalId &&
        parseLocalProxy(script.localProxyUrl ?? "")?.origin === savedOrigin,
    );
    if (ready.length === 1) {
      dispose();
      void guest.loadURL?.(savedHref).catch(() => {});
      return;
    }
    retry = setTimeout(() => void poll(), options.intervalMs ?? 500);
  }

  guest.addEventListener("did-start-navigation", start);
  guest.addEventListener("did-navigate", committed);
  guest.addEventListener("did-navigate-in-page", inPage);
  guest.addEventListener("did-fail-load", failed);
  return dispose;
}
