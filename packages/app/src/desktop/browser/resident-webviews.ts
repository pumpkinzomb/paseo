import {
  clearBrowserAutomationPointer,
  hideBrowserAutomationPointer,
  presentBrowserAutomationPointer,
} from "./automation/pointer";
import {
  getDesktopHost,
  type DesktopAttachedBrowserRegistration,
  type DesktopAgentBrowserScope,
  type DesktopBrowserBridge,
} from "@/desktop/host";
import { useBrowserStore, type BrowserViewport } from "@/desktop/browser/store";
import { i18n } from "@/i18n/i18next";
import { WEB_SURFACE_PLANE } from "@/lib/web-surface-plane";

const RESIDENT_BROWSER_HOST_ID = "paseo-browser-resident-webviews";
const BROWSER_ID_ATTRIBUTE = "data-paseo-browser-id";
const BROWSER_SURFACE_ATTRIBUTE = "data-paseo-browser-surface";
const RESIDENT_VIEWPORT_WIDTH = 1280;
const RESIDENT_VIEWPORT_HEIGHT = 800;

const residentWebviewsByBrowserId = new Map<string, HTMLElement>();
const residentSurfacesByBrowserId = new Map<string, HTMLElement>();
const stableGuests = new WeakSet<HTMLElement>();
const stablePlacement = new WeakMap<HTMLElement, { dispose(): void }>();
const residentWebviewSizesByBrowserId = new Map<string, { width: number; height: number }>();
const presentedSurfaces = new WeakSet<HTMLElement>();
const pointerSuspensions = new Set<symbol>();

interface BrowserWebviewElement extends HTMLElement {
  src: string;
  getWebContentsId(): number;
  executeJavaScript(code: string): Promise<unknown>;
  setAudioMuted?(muted: boolean): void;
}

interface GuestActivity {
  presented: boolean;
  agentScoped: boolean;
  serverId: string;
  workspaceId: string;
  backgroundWork: number;
}
const guestActivities = new WeakMap<HTMLElement, GuestActivity>();

function syncGuestAudio(webview: HTMLElement): void {
  const state = guestActivities.get(webview);
  if (!state) return;
  try {
    (webview as BrowserWebviewElement).setAudioMuted?.(state.agentScoped || !state.presented);
  } catch {
    // Electron's guest ID can be unavailable during attachment or replacement.
    // The attachment, ready and registration listeners retry with the latest state.
  }
}

function trackGuestActivity(
  webview: HTMLElement,
  scope: {
    serverId: string;
    workspaceId: string;
    agentScope?: DesktopAgentBrowserScope;
  },
): void {
  if (guestActivities.has(webview)) return;
  guestActivities.set(webview, {
    presented: false,
    agentScoped: Boolean(scope.agentScope),
    serverId: scope.serverId,
    workspaceId: scope.workspaceId,
    backgroundWork: 0,
  });
  const sync = () => syncGuestAudio(webview);
  webview.addEventListener("did-attach", sync);
  webview.addEventListener("dom-ready", sync);
  webview.addEventListener("paseo-profile-registered", sync);
  sync();
}

function setGuestPresented(webview: HTMLElement, presented: boolean): void {
  const state = guestActivities.get(webview);
  if (state && state.presented !== presented) {
    state.presented = presented;
    syncGuestAudio(webview);
  }
}

interface BrowserWebviewIdentity {
  partition: string;
  browserId: string;
  serverId: string;
  workspaceId: string;
  routingServerId?: string;
  agentScope?: DesktopAgentBrowserScope;
}

export interface BrowserWebviewProfileHost {
  readonly profilePartition?: string;
  registerAttachedBrowser(input: DesktopAttachedBrowserRegistration): Promise<void>;
}

function isAttachedBrowserBridge(
  browser: DesktopBrowserBridge | undefined,
): browser is BrowserWebviewProfileHost {
  return browser !== undefined && typeof browser.registerAttachedBrowser === "function";
}

function getBrowserBridge(override?: BrowserWebviewProfileHost): BrowserWebviewProfileHost {
  if (override) {
    return override;
  }
  const browser = getDesktopHost()?.browser;
  if (!isAttachedBrowserBridge(browser)) {
    throw new Error("Electron browser profile bridge is unavailable");
  }
  return browser;
}

const attachmentRecords = new WeakMap<
  HTMLElement,
  { identity: BrowserWebviewIdentity; browser: BrowserWebviewProfileHost }
>();

// Only restore live Electron guests under the identity assigned at attachment.
// Never rebuild a tab from a URL or share private guests across callers.
export async function repairMissingBrowserRegistrations(input: {
  serverId: string;
  workspaceId: string;
  agentId?: string;
  listed: ReadonlySet<string>;
}) {
  const repairs: Promise<void>[] = [];
  for (const [browserId, guest] of residentWebviewsByBrowserId) {
    const record = attachmentRecords.get(guest);
    if (!record || input.listed.has(browserId) || !guest.isConnected) continue;
    const { identity, browser } = record;
    if (
      identity.serverId !== input.serverId ||
      identity.workspaceId !== input.workspaceId ||
      identity.agentScope?.agentId !== input.agentId ||
      identity.browserId !== browserId
    )
      continue;
    repairs.push(
      (async () => {
        const webContentsId = (guest as BrowserWebviewElement).getWebContentsId();
        if (!Number.isInteger(webContentsId) || webContentsId <= 0) throw Error("Guest detached");
        await browser.registerAttachedBrowser({ ...identity, webContentsId });
      })(),
    );
  }
  return (await Promise.allSettled(repairs)).some((r) => r.status === "fulfilled");
}

function registerBrowserWhenAttached(
  webview: BrowserWebviewElement,
  identity: BrowserWebviewIdentity,
  browser: BrowserWebviewProfileHost,
): void {
  attachmentRecords.set(webview, { identity, browser });
  // Reparenting a webview can replace its guest WebContents without replacing
  // this DOM element, so every attachment needs a fresh main-process registration.
  let attachment = 0;
  webview.addEventListener("did-attach", () => {
    const current = ++attachment;
    const isCurrent = () => webview.isConnected && current === attachment;
    delete webview.dataset.registeredPartition;
    const register = async () => {
      // Electron dispatches did-attach before publishing the guest ID on the renderer element.
      // A slow first document need never become ready for the guest to be usable by ID.
      const deadline = Date.now() + 5000;
      while (isCurrent()) {
        const webContentsId = attachedGuestId(webview);
        if (webContentsId === null) {
          if (Date.now() >= deadline) throw new Error("Missing attached guest ID");
          await new Promise((resolve) => setTimeout(resolve, 16));
          continue;
        }
        await browser.registerAttachedBrowser({
          partition: identity.partition,
          browserId: identity.browserId,
          serverId: identity.serverId,
          workspaceId: identity.workspaceId,
          ...(identity.routingServerId ? { routingServerId: identity.routingServerId } : {}),
          webContentsId,
          ...(identity.agentScope ? { agentScope: identity.agentScope } : {}),
        });
        if (isCurrent()) {
          webview.dataset.registeredPartition = identity.partition;
          webview.dispatchEvent(new Event("paseo-profile-registered"));
        }
        return;
      }
    };
    void register().catch((error) => {
      if (!isCurrent()) return;
      useBrowserStore.getState().updateBrowser(identity.browserId, {
        lastError: i18n.t("workspace.browser.profiles.attachFailed"),
      });
      console.error("[browser-webview] attached registration failed", error);
    });
  });
}

function trimNonEmpty(value: string | null | undefined): string | null {
  if (typeof value !== "string") {
    return null;
  }
  const trimmed = value.trim();
  return trimmed.length > 0 ? trimmed : null;
}

function readDocument(): Document | null {
  return typeof document === "undefined" ? null : document;
}

function applyResidentHostParkingStyle(host: HTMLElement): void {
  // The host is permanent. Individual browser surfaces switch between their
  // pane bounds and the proven paintable 1x1 parking geometry.
  host.removeAttribute("aria-hidden");
  host.style.position = "fixed";
  host.style.left = "0";
  host.style.top = "0";
  host.style.width = "100vw";
  host.style.height = "100vh";
  host.style.overflow = "visible";
  host.style.opacity = "1";
  host.style.pointerEvents = "none";
  host.style.display = "block";
  host.style.zIndex = String(WEB_SURFACE_PLANE.browser);
  host.style.clipPath = "";
  host.style.visibility = "visible";
  host.style.transform = "";
}

function syncParkedGuestVisibility(surface: HTMLElement, webview?: HTMLElement): void {
  const activity = webview && guestActivities.get(webview);
  // A clipped 1px guest still schedules animation and script work as if visible.
  // Hide the whole guest surface without detaching it; Chromium may then
  // throttle background work. Dedicated agent guests keep a paintable surface.
  surface.style.visibility =
    activity && !activity.agentScoped && activity.backgroundWork === 0 ? "hidden" : "visible";
}

function applySurfacePointerEvents(surface: HTMLElement): void {
  surface.style.pointerEvents =
    presentedSurfaces.has(surface) && pointerSuspensions.size === 0 ? "auto" : "none";
}

function applyAllSurfacePointerEvents(): void {
  for (const surface of residentSurfacesByBrowserId.values()) {
    applySurfacePointerEvents(surface);
  }
}

/**
 * A browser page runs out of process and takes the pointer events over it. An app drag that
 * crosses browser surfaces holds them off until it calls the returned release.
 */
export function suspendBrowserSurfacePointerEvents(): () => void {
  const suspension = Symbol();
  pointerSuspensions.add(suspension);
  applyAllSurfacePointerEvents();
  return () => {
    pointerSuspensions.delete(suspension);
    applyAllSurfacePointerEvents();
  };
}

function applyParkedBrowserSurfaceStyle(surface: HTMLElement, webview?: HTMLElement): void {
  surface.setAttribute("aria-hidden", "true");
  surface.setAttribute("inert", "");
  surface.setAttribute("tabindex", "-1");
  surface.style.position = "fixed";
  surface.style.left = "0";
  surface.style.top = "0";
  surface.style.width = "1px";
  surface.style.height = "1px";
  surface.style.overflow = "hidden";
  surface.style.opacity = "1";
  presentedSurfaces.delete(surface);
  applySurfacePointerEvents(surface);
  surface.style.display = "block";
  syncParkedGuestVisibility(surface, webview);
  surface.style.transform = "";
  surface.style.clipPath = "";
  delete surface.dataset.paseoPresentedGuest;
}

function getBrowserSurface(browserId: string, ownerDocument: Document): HTMLElement {
  const existing = residentSurfacesByBrowserId.get(browserId);
  if (existing?.isConnected) {
    return existing;
  }
  const surface = ownerDocument.createElement("div");
  surface.setAttribute(BROWSER_SURFACE_ATTRIBUTE, browserId);
  applyParkedBrowserSurfaceStyle(surface);
  getResidentBrowserHost(ownerDocument).appendChild(surface);
  residentSurfacesByBrowserId.set(browserId, surface);
  return surface;
}

function getResidentBrowserHost(ownerDocument: Document): HTMLElement {
  const existing = ownerDocument.getElementById(RESIDENT_BROWSER_HOST_ID);
  if (existing) {
    applyResidentHostParkingStyle(existing);
    return existing;
  }

  const host = ownerDocument.createElement("div");
  host.id = RESIDENT_BROWSER_HOST_ID;
  applyResidentHostParkingStyle(host);
  ownerDocument.body.appendChild(host);
  return host;
}

function findBrowserWebview(browserId: string, ownerDocument: Document): HTMLElement | null {
  for (const element of ownerDocument.querySelectorAll(`[${BROWSER_ID_ATTRIBUTE}]`)) {
    if (!(element instanceof HTMLElement)) {
      continue;
    }
    if (element.getAttribute(BROWSER_ID_ATTRIBUTE) === browserId) {
      return element;
    }
  }
  return null;
}

function dimensionsForBrowser(browserId: string | null): {
  width: number;
  height: number;
} {
  if (!browserId) {
    return { width: RESIDENT_VIEWPORT_WIDTH, height: RESIDENT_VIEWPORT_HEIGHT };
  }
  return (
    residentWebviewSizesByBrowserId.get(browserId) ?? {
      width: RESIDENT_VIEWPORT_WIDTH,
      height: RESIDENT_VIEWPORT_HEIGHT,
    }
  );
}

function applyResidentWebviewStyle(webview: HTMLElement, browserId: string | null): void {
  const dimensions = dimensionsForBrowser(browserId);
  webview.style.display = "inline-flex";
  webview.style.flex = "0 0 auto";
  webview.style.width = `${dimensions.width}px`;
  webview.style.height = `${dimensions.height}px`;
  webview.style.border = "0";
  webview.style.background = "transparent";
  webview.style.position = "absolute";
  webview.style.left = "0";
  webview.style.top = "0";
  webview.style.marginTop = "0";
  webview.style.zIndex = "0";
}

function clearResidentWebviewParkingStyle(webview: HTMLElement): void {
  webview.style.position = "";
  webview.style.left = "";
  webview.style.top = "";
  webview.style.marginTop = "";
  webview.style.zIndex = "";
}

export function rememberBrowserWebviewSize(input: {
  browserId: string;
  width: number;
  height: number;
}): { width: number; height: number } | null {
  const browserId = trimNonEmpty(input.browserId);
  if (!browserId || input.width <= 0 || input.height <= 0) {
    return null;
  }
  const dimensions = {
    width: Math.max(1, Math.round(input.width)),
    height: Math.max(1, Math.round(input.height)),
  };
  residentWebviewSizesByBrowserId.set(browserId, dimensions);
  return dimensions;
}

function applyBrowserWebviewDimensions(
  webview: HTMLElement,
  dimensions: { width: number; height: number },
): void {
  webview.style.display = "flex";
  webview.style.border = "0";
  webview.style.background = "transparent";
  webview.style.flex = "0 0 auto";
  webview.style.width = `${Math.max(1, Math.round(dimensions.width))}px`;
  webview.style.height = `${Math.max(1, Math.round(dimensions.height))}px`;
}

export function applyInactiveBrowserWebviewViewport(
  browserId: string,
  webview: HTMLElement,
  viewport: BrowserViewport,
): void {
  if (viewport.mode === "fixed") {
    rememberBrowserWebviewSize({
      browserId,
      width: viewport.width,
      height: viewport.height,
    });
  }
  applyResidentWebviewStyle(webview, trimNonEmpty(browserId));
}

/** Electron disconnects the guest on DOM reparent, even when its element is reused. */
function positionStableGuest(
  webview: HTMLElement,
  anchor: HTMLElement,
  clip: HTMLElement,
  viewport: BrowserViewport,
): void {
  const surface = webview.parentElement;
  const view = anchor.ownerDocument.defaultView;
  if (!surface || !view) return;

  let frameObserver: IntersectionObserver | undefined;
  let frameBoundsKey = "";
  let paint: number | null = null;
  let disposed = false;

  // ResizeObserver does not see a pane moving without a size change (for
  // example, a workspace split sliding as the sidebar opens).
  const trackFramePosition = (frame: DOMRect) => {
    if (typeof IntersectionObserver === "undefined") return;
    const edges = [
      Math.max(0, Math.floor(frame.top)),
      Math.max(0, Math.floor(view.innerWidth - frame.right)),
      Math.max(0, Math.floor(view.innerHeight - frame.bottom)),
      Math.max(0, Math.floor(frame.left)),
    ];
    const key = edges.join(":");
    if (key === frameBoundsKey) return;
    frameBoundsKey = key;
    frameObserver?.disconnect();
    frameObserver = new IntersectionObserver(requestSync, {
      rootMargin: edges.map((edge) => `${-edge}px`).join(" "),
      threshold: 1,
    });
    frameObserver.observe(clip);
  };

  const sync = () => {
    paint = null;
    if (disposed) return;
    const bounds = anchor.getBoundingClientRect();
    const frame = clip.getBoundingClientRect();
    const left = Math.ceil(Math.max(0, frame.left, bounds.left));
    const top = Math.ceil(Math.max(0, frame.top, bounds.top));
    const right = Math.floor(Math.min(view.innerWidth, frame.right, bounds.right));
    const bottom = Math.floor(Math.min(view.innerHeight, frame.bottom, bounds.bottom));
    if (!anchor.isConnected || !clip.isConnected || right <= left || bottom <= top) {
      setGuestPresented(webview, false);
      hideBrowserAutomationPointer(webview);
      applyParkedBrowserSurfaceStyle(surface, webview);
      return;
    }
    trackFramePosition(frame);

    // Clip with the actual native webview container bounds, not a CSS mask
    // over an oversized surface. Keep the guest mounted at its full viewport.
    Object.assign(surface.style, {
      left: `${left}px`,
      top: `${top}px`,
      width: `${right - left}px`,
      height: `${bottom - top}px`,
      overflow: "hidden",
      pointerEvents: "auto",
      clipPath: "",
    });
    applyBrowserWebviewDimensions(webview, viewport.mode === "responsive" ? bounds : viewport);
    webview.style.left = `${Math.round(bounds.left - left)}px`;
    webview.style.top = `${Math.round(bounds.top - top)}px`;

    surface.removeAttribute("aria-hidden");
    surface.removeAttribute("inert");
    surface.removeAttribute("tabindex");
    surface.dataset.paseoPresentedGuest = "true";
    surface.style.visibility = "visible";
    setGuestPresented(webview, true);
    presentBrowserAutomationPointer(webview);
  };

  function requestSync() {
    if (!disposed && paint === null) paint = view!.requestAnimationFrame(sync);
  }

  stablePlacement.get(webview)?.dispose();
  const resize =
    typeof ResizeObserver === "undefined" ? undefined : new ResizeObserver(requestSync);
  resize?.observe(anchor);
  resize?.observe(clip);
  // Watch only the pane's own layout attributes, not streaming content or
  // the resident surface's writes. The actual rect is read on the next paint.
  const layout =
    typeof MutationObserver === "undefined" ? undefined : new MutationObserver(requestSync);
  for (let node: HTMLElement | null = anchor; node; node = node.parentElement) {
    layout?.observe(node, {
      attributes: true,
      attributeFilter: ["class", "style", "hidden"],
    });
  }
  view.addEventListener("resize", requestSync);
  view.addEventListener("scroll", requestSync, true);
  stablePlacement.set(webview, {
    dispose() {
      disposed = true;
      if (paint !== null) view.cancelAnimationFrame(paint);
      frameObserver?.disconnect();
      resize?.disconnect();
      layout?.disconnect();
      view.removeEventListener("resize", requestSync);
      view.removeEventListener("scroll", requestSync, true);
    },
  });
  sync();
}

function disposeStableGuestPlacement(webview: HTMLElement): void {
  stablePlacement.get(webview)?.dispose();
  stablePlacement.delete(webview);
}

export function presentBrowserWebview(
  browserId: string,
  webview: HTMLElement,
  anchor: HTMLElement,
  clip: HTMLElement,
  viewport: BrowserViewport,
  isPresented = true,
): void {
  const normalizedBrowserId = trimNonEmpty(browserId);
  if (!normalizedBrowserId) {
    return;
  }
  const ownerDocument = readDocument();
  if (!ownerDocument) {
    return;
  }
  if (!isPresented) {
    releaseResidentBrowserWebview(browserId, webview);
    return;
  }
  const surface = getBrowserSurface(normalizedBrowserId, ownerDocument);
  if (webview.parentElement !== surface) {
    surface.appendChild(webview);
  }
  residentWebviewsByBrowserId.set(normalizedBrowserId, webview);
  if (stableGuests.has(webview)) {
    positionStableGuest(webview, anchor, clip, viewport);
    return;
  }
  setGuestPresented(webview, true);
  const anchorBounds = anchor.getBoundingClientRect();
  const clipBounds = clip.getBoundingClientRect();
  const left = Math.max(anchorBounds.left, clipBounds.left);
  const top = Math.max(anchorBounds.top, clipBounds.top);
  const right = Math.min(
    anchorBounds.left + anchorBounds.width,
    clipBounds.left + clipBounds.width,
  );
  const bottom = Math.min(
    anchorBounds.top + anchorBounds.height,
    clipBounds.top + clipBounds.height,
  );
  const surfaceLeft = Math.ceil(left);
  const surfaceTop = Math.ceil(top);
  const surfaceRight = Math.floor(right);
  const surfaceBottom = Math.floor(bottom);
  const hasVisibleArea = surfaceRight > surfaceLeft && surfaceBottom > surfaceTop;
  surface.setAttribute("aria-hidden", "false");
  surface.removeAttribute("inert");
  surface.removeAttribute("tabindex");
  surface.style.position = "fixed";
  surface.style.left = `${surfaceLeft}px`;
  surface.style.top = `${surfaceTop}px`;
  surface.style.width = `${Math.max(0, surfaceRight - surfaceLeft)}px`;
  surface.style.height = `${Math.max(0, surfaceBottom - surfaceTop)}px`;
  surface.style.overflow = "hidden";
  surface.style.opacity = "1";
  if (hasVisibleArea) {
    presentedSurfaces.add(surface);
  } else {
    presentedSurfaces.delete(surface);
  }
  applySurfacePointerEvents(surface);
  surface.style.display = "flex";
  surface.style.visibility = "visible";
  clearResidentWebviewParkingStyle(webview);
  applyBrowserWebviewDimensions(
    webview,
    viewport.mode === "responsive"
      ? { width: anchorBounds.width, height: anchorBounds.height }
      : viewport,
  );
  webview.style.position = "absolute";
  webview.style.left = `${Math.round(anchorBounds.left - surfaceLeft)}px`;
  webview.style.top = `${Math.round(anchorBounds.top - surfaceTop)}px`;
  if (hasVisibleArea) {
    surface.dataset.paseoPresentedGuest = "true";
    presentBrowserAutomationPointer(webview);
  } else {
    delete surface.dataset.paseoPresentedGuest;
    hideBrowserAutomationPointer(webview);
  }
}

/** A visible user guest is a physical descendant of its pane, not a viewport overlay. */
export function showPaneOwnedBrowserWebview(
  browserId: string,
  webview: HTMLElement,
  anchor: HTMLElement,
  clip: HTMLElement,
  viewport: BrowserViewport,
  isPresented: boolean,
): void {
  // A Chrome mirror can be registered before the pane mounts. Reparenting
  // replaces its Electron guest, which would tear down the live tab connection.
  if (stableGuests.has(webview)) {
    presentBrowserWebview(browserId, webview, anchor, clip, viewport, isPresented);
    return;
  }
  const normalized = trimNonEmpty(browserId);
  if (!normalized) return;
  disposeStableGuestPlacement(webview);
  clip.style.overflow = "hidden";
  clip.style.contain = "paint";
  clip.style.isolation = "isolate";
  anchor.style.position = "relative";
  anchor.dataset.paseoPaneOwnsGuest = "true";
  if (isPresented) anchor.dataset.paseoPresentedGuest = "true";
  else delete anchor.dataset.paseoPresentedGuest;
  if (webview.parentElement !== anchor) anchor.appendChild(webview);
  residentWebviewsByBrowserId.set(normalized, webview);
  const parked = residentSurfacesByBrowserId.get(normalized);
  if (parked && parked !== anchor && parked.childElementCount === 0) {
    parked.remove();
    residentSurfacesByBrowserId.delete(normalized);
  }

  clearResidentWebviewParkingStyle(webview);
  Object.assign(webview.style, {
    display: "flex",
    border: "0",
    background: "transparent",
    flex: "0 0 auto",
    minHeight: "0",
    width: viewport.mode === "responsive" ? "100%" : `${viewport.width}px`,
    height: viewport.mode === "responsive" ? "100%" : `${viewport.height}px`,
    visibility: isPresented ? "visible" : "hidden",
    pointerEvents: isPresented ? "auto" : "none",
  });
  setGuestPresented(webview, isPresented);
  if (isPresented) presentBrowserAutomationPointer(webview);
  else hideBrowserAutomationPointer(webview);
}

export function prepareBrowserWebview(
  webview: HTMLElement,
  input: {
    browserId: string;
    serverId: string;
    workspaceId: string;
    initialUrl?: string | null;
    partition?: string;
    profileHost?: BrowserWebviewProfileHost;
    routingServerId?: string;
    agentScope?: DesktopAgentBrowserScope;
  },
): void {
  const browser = getBrowserBridge(input.profileHost);
  const targetPartition = input.partition ?? browser.profilePartition ?? "persist:paseo-browser";
  trackGuestActivity(webview, input);
  webview.setAttribute(BROWSER_ID_ATTRIBUTE, input.browserId);
  webview.setAttribute("partition", targetPartition);
  webview.setAttribute("webpreferences", "transparent=no");
  if (!input.agentScope) webview.setAttribute("allowpopups", "true");
  webview.setAttribute("spellcheck", "false");
  webview.setAttribute("autosize", "on");
  // Electron appends app-identifying tokens that some sites reject. Set this before
  // navigation; internal webviews (such as login) do not use this browser helper.
  webview.setAttribute(
    "useragent",
    navigator.userAgent.replace(/\s+(?:Paseo|Electron)\/[\d.]+/g, ""),
  );
  if (input.initialUrl) {
    (webview as BrowserWebviewElement).src = input.initialUrl;
  }
  registerBrowserWhenAttached(
    webview as BrowserWebviewElement,
    {
      partition: targetPartition,
      browserId: input.browserId,
      serverId: input.serverId,
      workspaceId: input.workspaceId,
      ...(input.routingServerId ? { routingServerId: input.routingServerId } : {}),
      ...(input.agentScope ? { agentScope: input.agentScope } : {}),
    },
    browser,
  );
}

export function getResidentBrowserWebviewPartition(webview: HTMLElement): string | null {
  return trimNonEmpty(webview.getAttribute("partition"));
}

// Keep the resident lookup, replacement, and ownership transfer together.
// eslint-disable-next-line complexity
export function ensureResidentBrowserWebview(input: {
  browserId: string;
  serverId: string;
  workspaceId: string;
  url: string;
  partition?: string;
  profileHost?: BrowserWebviewProfileHost;
  routingServerId?: string;
  agentScope?: DesktopAgentBrowserScope;
  keepGuestMounted?: boolean;
  /** Return true to defer the first src assignment to the caller. */
  beforeAttach?(guest: HTMLElement): boolean;
}): HTMLElement | null {
  const browserId = trimNonEmpty(input.browserId);
  if (!browserId) {
    return null;
  }
  const ownerDocument = readDocument();
  if (!ownerDocument) {
    return null;
  }

  const browser = getBrowserBridge(input.profileHost);
  if (input.agentScope && !(input.partition ?? browser.profilePartition)) return null;
  const desiredPartition = input.partition ?? browser.profilePartition ?? "persist:paseo-browser";

  const resident = residentWebviewsByBrowserId.get(browserId) ?? null;
  if (resident?.isConnected) {
    if (getResidentBrowserWebviewPartition(resident) === desiredPartition) {
      return resident;
    }
    removeResidentBrowserWebview(browserId);
  }

  const existing = findBrowserWebview(browserId, ownerDocument);
  if (existing) {
    if (getResidentBrowserWebviewPartition(existing) === desiredPartition) {
      if (existing.parentElement?.id === RESIDENT_BROWSER_HOST_ID) {
        releaseResidentBrowserWebview(browserId, existing);
      }
      return existing;
    }
    existing.remove();
  }

  const webview = ownerDocument.createElement("webview") as BrowserWebviewElement;
  if (input.keepGuestMounted) stableGuests.add(webview);
  const held = input.beforeAttach?.(webview);
  prepareBrowserWebview(webview, {
    browserId,
    serverId: input.serverId,
    workspaceId: input.workspaceId,
    ...(input.routingServerId ? { routingServerId: input.routingServerId } : {}),
    initialUrl: held ? null : input.url,
    partition: desiredPartition,
    profileHost: input.profileHost ?? browser,
    agentScope: input.agentScope,
  });
  releaseResidentBrowserWebview(browserId, webview);
  return webview;
}

export function getResidentBrowserWebview(browserId: string): HTMLElement | null {
  const normalizedBrowserId = trimNonEmpty(browserId);
  if (!normalizedBrowserId) {
    return null;
  }
  const resident = residentWebviewsByBrowserId.get(normalizedBrowserId) ?? null;
  if (resident?.isConnected) {
    return resident;
  }
  const ownerDocument = readDocument();
  return ownerDocument ? findBrowserWebview(normalizedBrowserId, ownerDocument) : null;
}

export function takeResidentBrowserWebview(browserId: string): HTMLElement | null {
  const normalizedBrowserId = trimNonEmpty(browserId);
  if (!normalizedBrowserId) {
    return null;
  }

  const webview = residentWebviewsByBrowserId.get(normalizedBrowserId) ?? null;
  if (!webview) {
    return null;
  }

  return webview;
}

export function releaseResidentBrowserWebview(browserId: string, webview: HTMLElement): void {
  setGuestPresented(webview, false);
  disposeStableGuestPlacement(webview);
  hideBrowserAutomationPointer(webview);
  const normalizedBrowserId = trimNonEmpty(browserId);
  if (!normalizedBrowserId) {
    webview.remove();
    return;
  }
  const ownerDocument = readDocument();
  if (!ownerDocument) {
    return;
  }

  residentWebviewsByBrowserId.set(normalizedBrowserId, webview);
  applyResidentWebviewStyle(webview, normalizedBrowserId);
  const surface = getBrowserSurface(normalizedBrowserId, ownerDocument);
  applyParkedBrowserSurfaceStyle(surface, webview);
  if (webview.parentElement !== surface) {
    surface.appendChild(webview);
  }
}

/** Allow an already authorized action to paint the exact parked guest without unmuting it. */
export async function withResidentBrowserPageActivity<T>(
  input: { browserId: string; serverId: string; workspaceId: string },
  action: () => Promise<T>,
): Promise<T> {
  const webview = getResidentBrowserWebview(input.browserId);
  const activity = webview && guestActivities.get(webview);
  if (
    !webview ||
    !activity ||
    activity.agentScoped ||
    activity.serverId !== input.serverId ||
    activity.workspaceId !== input.workspaceId
  ) {
    return action();
  }
  const sync = () => {
    const surface = residentSurfacesByBrowserId.get(input.browserId);
    if (
      surface &&
      webview.parentElement === surface &&
      surface.getAttribute("aria-hidden") === "true"
    )
      syncParkedGuestVisibility(surface, webview);
  };
  activity.backgroundWork++;
  sync();
  try {
    return await action();
  } finally {
    activity.backgroundWork--;
    sync();
  }
}

export function resizeResidentBrowserWebview(input: {
  browserId: string;
  width: number;
  height: number;
}): { width: number; height: number } | null {
  const normalizedBrowserId = trimNonEmpty(input.browserId);
  if (!normalizedBrowserId) {
    return null;
  }
  const dimensions = rememberBrowserWebviewSize(input);
  if (!dimensions) {
    return null;
  }

  const ownerDocument = readDocument();
  const webview = ownerDocument ? findBrowserWebview(normalizedBrowserId, ownerDocument) : null;
  if (webview) {
    applyBrowserWebviewDimensions(webview, dimensions);
  }

  return dimensions;
}

export function removeResidentBrowserWebview(browserId: string, expected?: HTMLElement): void {
  const normalizedBrowserId = trimNonEmpty(browserId);
  if (!normalizedBrowserId) {
    return;
  }

  const resident = residentWebviewsByBrowserId.get(normalizedBrowserId) ?? null;
  if (expected && resident !== expected) return;
  const surface = residentSurfacesByBrowserId.get(normalizedBrowserId) ?? null;
  residentWebviewsByBrowserId.delete(normalizedBrowserId);
  residentSurfacesByBrowserId.delete(normalizedBrowserId);
  residentWebviewSizesByBrowserId.delete(normalizedBrowserId);
  if (resident) {
    disposeStableGuestPlacement(resident);
    clearBrowserAutomationPointer(resident);
  }
  resident?.remove();
  surface?.remove();
}

export function clearResidentBrowserWebviewsForTests(): void {
  for (const webview of residentWebviewsByBrowserId.values()) {
    disposeStableGuestPlacement(webview);
    clearBrowserAutomationPointer(webview);
    webview.remove();
  }
  residentWebviewsByBrowserId.clear();
  residentSurfacesByBrowserId.clear();
  residentWebviewSizesByBrowserId.clear();
  readDocument()?.getElementById(RESIDENT_BROWSER_HOST_ID)?.remove();
}

function hasGuestApi(element: HTMLElement): element is BrowserWebviewElement {
  return (
    "getWebContentsId" in element &&
    typeof element.getWebContentsId === "function" &&
    "executeJavaScript" in element &&
    typeof element.executeJavaScript === "function"
  );
}

function attachedGuestId(webview: BrowserWebviewElement): number | null {
  try {
    const id = webview.getWebContentsId();
    return Number.isInteger(id) && id > 0 ? id : null;
  } catch (error) {
    // Electron exposes no error code for a webview awaiting its guest.
    if (
      typeof error === "object" &&
      error !== null &&
      "message" in error &&
      error.message ===
        "The WebView must be attached to the DOM and the dom-ready event emitted before this method can be called."
    )
      return null;
    throw error;
  }
}

async function guestViewportMatches(browserId: string, matches: string): Promise<boolean> {
  const webview = getResidentBrowserWebview(browserId);
  if (!webview || !hasGuestApi(webview)) return false;
  const id = attachedGuestId(webview);
  if (id === null) return false;
  const matched = await webview.executeJavaScript(matches);
  return (
    matched === true &&
    webview === getResidentBrowserWebview(browserId) &&
    attachedGuestId(webview) === id
  );
}

export async function waitForGuestViewport(
  browserId: string,
  dimensions: { width: number; height: number },
): Promise<boolean> {
  if (!getResidentBrowserWebview(browserId)) return true;

  // Electron can defer evaluation until loading stops. Bound even the first read.
  const timeoutMs = 5000;
  const deadline = Date.now() + timeoutMs;
  let timer: ReturnType<typeof setTimeout> | undefined;
  const timeout = new Promise<boolean>((resolve) => {
    timer = setTimeout(() => resolve(false), timeoutMs);
  });
  const matches = `window.innerWidth === ${dimensions.width} && window.innerHeight === ${dimensions.height}`;
  try {
    while (Date.now() < deadline) {
      const matched = await Promise.race([guestViewportMatches(browserId, matches), timeout]);
      if (Date.now() >= deadline) return false;
      if (matched) return true;
      await Promise.race([new Promise((resolve) => setTimeout(resolve, 16)), timeout]);
    }
    return false;
  } finally {
    clearTimeout(timer);
  }
}
