import type { WorkspaceScriptPayload } from "@getpaseo/protocol/messages";
import { isLocalManagedProxyCandidate } from "./initial-managed-service-navigation";

type LegacyScriptStatus = WorkspaceScriptPayload & { legacyBrowserOrigin?: string };
type Guest = HTMLElement & { loadURL?: (url: string) => Promise<void> };
type NavigationEvent = Event & {
  isMainFrame?: boolean;
  url?: string;
  validatedURL?: string;
  errorCode?: number;
};

const active = new WeakMap<HTMLElement, () => void>();

function parseLegacyAddress(value: string): URL | null {
  // URL also accepts hex, octal and shortened IPv4. Do not silently canonicalize those.
  const authority = /^http:\/\/127\.0\.0\.1:[1-9][0-9]{0,4}(?=[/?#]|$)/.exec(value)?.[0];
  if (!authority || /[\\\s]/.test(value)) return null;
  try {
    const parsed = new URL(value);
    return parsed.origin === authority && (parsed.href === value || parsed.origin === value)
      ? parsed
      : null;
  } catch {
    return null;
  }
}

export function isLegacyServiceAddress(value: string): boolean {
  return parseLegacyAddress(value) !== null;
}

export function cancelLegacyServiceMigration(guest: HTMLElement) {
  active.get(guest)?.();
}

function findMapping(scripts: readonly LegacyScriptStatus[], origin: string, daemonPort: number) {
  const matches = scripts.filter(
    (script) => script.type === "service" && script.legacyBrowserOrigin === origin,
  );
  if (matches.length !== 1) return null;
  const script = matches[0]!;
  const managed = script.localProxyUrl ?? "";
  if (!isLocalManagedProxyCandidate(managed, daemonPort)) return null;
  const managedOrigin = new URL(managed).origin;
  if (managed !== managedOrigin && managed !== managedOrigin + "/") return null;
  return { script, origin: managedOrigin };
}

type Mapping = NonNullable<ReturnType<typeof findMapping>>;

/** A saved raw page is never blocked; migration requires an explicit daemon mapping. */
export function watchRestoredLegacyServicePage(options: {
  guest: Guest;
  url: string;
  daemonPort: number;
  isCurrent(): boolean;
  readScripts(): Promise<readonly LegacyScriptStatus[]>;
  onCommitted(url: string): void;
  discoveryMs?: number;
  waitMs?: number;
  intervalMs?: number;
}): () => void {
  const legacy = parseLegacyAddress(options.url);
  if (!legacy) return () => {};
  const { guest } = options;
  const legacyOrigin = legacy.origin;
  const legacyHref = legacy.href;
  const savedSuffix = legacyHref.slice(legacyOrigin.length);
  let disposed = false;
  let initialStarted = false;
  let observing = false;
  let destination: string | null = null;
  let destinationStarted = false;
  let timer = setTimeout(dispose, options.discoveryMs ?? 12_000);
  let retry: ReturnType<typeof setTimeout> | undefined;

  function dispose() {
    disposed = true;
    clearTimeout(timer);
    clearTimeout(retry);
    if (active.get(guest) === dispose) active.delete(guest);
    guest.removeEventListener("did-start-navigation", start);
    guest.removeEventListener("did-navigate", committed);
    guest.removeEventListener("did-navigate-in-page", inPage);
    guest.removeEventListener("did-fail-load", failed);
  }
  function start(event: Event) {
    const nav = event as NavigationEvent;
    if (nav.isMainFrame !== true) return;
    if (destination && !destinationStarted && nav.url === destination) {
      destinationStarted = true;
      return;
    }
    if (!initialStarted && parseLegacyAddress(nav.url ?? "")?.href === legacyHref) {
      initialStarted = true;
      return;
    }
    dispose();
  }
  function committed(event: Event) {
    const url = (event as NavigationEvent).url;
    if (url?.startsWith("chrome-error://")) return;
    if (destination === null && parseLegacyAddress(url ?? "")?.href === legacyHref) {
      observe();
      return;
    }
    const migrated = destination !== null && url === destination && current();
    dispose();
    if (migrated && url) options.onCommitted(url);
  }
  function inPage(event: Event) {
    if ((event as NavigationEvent).isMainFrame === true) dispose();
  }
  function failed(event: Event) {
    const nav = event as NavigationEvent;
    if (nav.isMainFrame !== true) return;
    if (
      destination ||
      nav.errorCode !== -102 ||
      parseLegacyAddress(nav.validatedURL ?? "")?.href !== legacyHref
    ) {
      dispose();
      return;
    }
    observe();
  }
  function observe() {
    if (!observing) {
      initialStarted = true;
      observing = true;
      void inspect(null);
    }
  }
  function current() {
    return !disposed && guest.isConnected && options.isCurrent();
  }

  async function inspect(expected: Mapping | null) {
    if (!current()) return dispose();
    const scripts = await options.readScripts().catch(() => []);
    if (!current()) return dispose();
    const mapping = findMapping(scripts, legacyOrigin, options.daemonPort);
    if (
      !mapping ||
      (expected &&
        (mapping.script.scriptName !== expected.script.scriptName ||
          mapping.origin !== expected.origin ||
          (expected.script.lifecycle === "running" &&
            expected.script.terminalId !== null &&
            mapping.script.terminalId !== expected.script.terminalId)))
    )
      return dispose();
    const { script } = mapping;
    if (script.lifecycle === "running" && script.health === "healthy" && script.terminalId) {
      // Concatenate two separately validated URL segments. Relative URL
      // resolution would treat a saved path beginning "//" as a new host.
      destination = mapping.origin + savedSuffix;
      if (!guest.loadURL) return dispose();
      try {
        await guest.loadURL(destination);
      } catch {
        dispose();
      }
      return;
    }
    if (!expected) {
      clearTimeout(timer);
      timer = setTimeout(dispose, options.waitMs ?? 180_000);
    }
    retry = setTimeout(() => void inspect(mapping), options.intervalMs ?? 1_000);
  }

  active.set(guest, dispose);
  guest.addEventListener("did-start-navigation", start);
  guest.addEventListener("did-navigate", committed);
  guest.addEventListener("did-navigate-in-page", inPage);
  guest.addEventListener("did-fail-load", failed);
  return dispose;
}
