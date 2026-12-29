import { MirrorCrop } from "./mirror-crop.electron";
import { mirrorShortcut, mirrorPoint } from "./mirror-input";
import Bookmark from "lucide-react-native/icons/bookmark";
import ScreenShare from "lucide-react-native/icons/screen-share";
import ScreenShareOff from "lucide-react-native/icons/screen-share-off";
import { useChromeReconnect } from "./use-chrome-reconnect";
import {
  chromePanelAction,
  externalSiteHome,
  savedSiteRoots,
  submittedChromeHome,
  takeChromeHome,
} from "./external-site";
import { openExternalUrl } from "@/utils/open-external-url";
import ExternalLink from "lucide-react-native/icons/external-link";
import { resolveExplicitHostAddress } from "@/desktop/browser/explicit-host-address";
import { browserPreviewHosts } from "@/desktop/browser/preview-hosts";
import { openUrlInWorkspaceBrowser } from "@/desktop/browser/open-url-in-workspace";
import { DEFAULT_BROWSER_PROFILE_SLUG, useBrowserProfileCatalog } from "../profiles";
import { ProfileSelector } from "./profile-selector.electron";
import {
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
  type CSSProperties,
  type ReactNode,
  createElement,
} from "react";
import { createPortal } from "react-dom";
import {
  Pressable,
  Text,
  View,
  type PressableStateCallbackType,
  type StyleProp,
  type ViewStyle,
} from "react-native";
import {
  EditingTextInput as TextInput,
  type EditingTextInputHandle,
} from "@/components/ui/text-input";
import { FormTextInput } from "@/components/ui/form-field";
import type { LucideIcon } from "lucide-react-native";
import ArrowLeft from "lucide-react-native/icons/arrow-left";
import ArrowRight from "lucide-react-native/icons/arrow-right";
import Camera from "lucide-react-native/icons/camera";
import ChevronDown from "lucide-react-native/icons/chevron-down";
import Maximize from "lucide-react-native/icons/maximize";
import Monitor from "lucide-react-native/icons/monitor";
import MousePointer2 from "lucide-react-native/icons/mouse-pointer-2";
import type { ChromePanelReply } from "@/desktop/host";
import SearchIcon from "lucide-react-native/icons/search";
import RotateCw from "lucide-react-native/icons/rotate-cw";
import Smartphone from "lucide-react-native/icons/smartphone";
import Tablet from "lucide-react-native/icons/tablet";
import Wrench from "lucide-react-native/icons/wrench";
import X from "lucide-react-native/icons/x";
import { StyleSheet, useUnistyles, withUnistyles } from "react-native-unistyles";
import { useTranslation } from "react-i18next";
import * as Clipboard from "expo-clipboard";
import { Alert } from "@/components/ui/alert";
import { Button } from "@/components/ui/button";
import { LoadingSpinner } from "@/components/ui/loading-spinner";
import { useRetainedPanelActive } from "@/components/retained-panel";
import { Tooltip, TooltipContent, TooltipTrigger } from "@/components/ui/tooltip";
import { useToast } from "@/contexts/toast-context";
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuSeparator,
  DropdownMenuLabel,
  DropdownMenuTrigger,
} from "@/components/ui/dropdown-menu";
import {
  buildWorkspaceAttachmentScopeKey,
  useWorkspaceAttachments,
  useWorkspaceAttachmentsStore,
} from "@/attachments/workspace-attachments-store";
import type { AttachmentMetadata, BrowserElementAttachment } from "@/attachments/types";
import { persistAttachmentFromDataUrl } from "@/attachments/service";
import { WORKSPACE_SECONDARY_HEADER_HEIGHT } from "@/constants/layout";
import { defaultHostAppearance, resolveHostIcon } from "@/hosts/appearance";
import { HostIconGlyph } from "@/hosts/host-icon-glyph";
import { getOverlayRoot } from "@/lib/overlay-root";
import { getHostRuntimeStore, useHosts } from "@/runtime/host-runtime";
import { useElementBounds } from "@/lib/use-element-bounds";
import { useSessionStore } from "@/stores/session-store";
import { STATUS_INDICATOR_FILLED_DOT_SIZE } from "@/utils/status-indicator-geometry";
import {
  getDesktopHost,
  isElectronRuntime,
  type DesktopBrowserShortcutEvent,
} from "@/desktop/host";
import {
  type BrowserViewport,
  createFixedBrowserViewport,
  normalizeWorkspaceBrowserUrl,
  RESPONSIVE_BROWSER_VIEWPORT,
  useBrowserStore,
} from "@/desktop/browser/store";
import {
  getResidentBrowserWebviewPartition,
  prepareBrowserWebview,
  presentBrowserWebview,
  rememberBrowserWebviewSize,
  releaseResidentBrowserWebview,
  showPaneOwnedBrowserWebview,
  removeResidentBrowserWebview,
  takeResidentBrowserWebview,
} from "../resident-webviews";
import { useHostBrowserProxy, type BrowserProxyPaneState } from "../proxy";
import { isAgentInputMovingFocus } from "../automation/focus-guard";
import {
  createElementSelectorController,
  type BrowserElementSelection,
  type ElementSelectorOutcome,
} from "./element-selector.electron";

type ElectronWebview = HTMLElement & {
  canGoBack?: () => boolean;
  canGoForward?: () => boolean;
  goBack?: () => void;
  goForward?: () => void;
  reload?: () => void;
  stop?: () => void;
  getWebContentsId(): number;
  loadURL?: (url: string) => Promise<void>;
  getURL?: () => string;
  isLoading?: () => boolean;
  executeJavaScript?: (code: string) => Promise<unknown>;
  focus?: () => void;
  addEventListener: (type: string, listener: EventListenerOrEventListenerObject) => void;
  removeEventListener: (type: string, listener: EventListenerOrEventListenerObject) => void;
};

interface BrowserElementAnnotation {
  comment: string;
}

type DeviceSizeId =
  | "responsive"
  | "iphone-se"
  | "iphone-14"
  | "iphone-14-pro-max"
  | "pixel-7"
  | "galaxy-s20"
  | "ipad-mini"
  | "ipad-air"
  | "ipad-pro-11"
  | "ipad-pro-12"
  | "surface-pro"
  | "laptop"
  | "desktop-1080"
  | "desktop-1440";

interface DeviceSizePreset {
  id: DeviceSizeId;
  /** Display name (not translated — device names are proper nouns). */
  name: string;
  /** Fixed CSS width, or null for "fill the available area". */
  width: number | null;
  height: number | null;
  icon: LucideIcon;
}

// Viewport presets for the in-app browser. "responsive" fills the pane; the
// others render a fixed-size, centered frame so the user can preview how a page
// behaves at common device sizes. Content is centered (not left-aligned).
const DEVICE_SIZE_PRESETS: readonly DeviceSizePreset[] = [
  { id: "responsive", name: "Responsive", width: null, height: null, icon: Maximize },
  { id: "iphone-se", name: "iPhone SE", width: 375, height: 667, icon: Smartphone },
  { id: "iphone-14", name: "iPhone 14", width: 390, height: 844, icon: Smartphone },
  { id: "iphone-14-pro-max", name: "iPhone 14 Pro Max", width: 430, height: 932, icon: Smartphone },
  { id: "pixel-7", name: "Pixel 7", width: 412, height: 915, icon: Smartphone },
  { id: "galaxy-s20", name: "Galaxy S20", width: 360, height: 800, icon: Smartphone },
  { id: "ipad-mini", name: "iPad Mini", width: 768, height: 1024, icon: Tablet },
  { id: "ipad-air", name: "iPad Air", width: 820, height: 1180, icon: Tablet },
  { id: "ipad-pro-11", name: 'iPad Pro 11"', width: 834, height: 1194, icon: Tablet },
  { id: "ipad-pro-12", name: 'iPad Pro 12.9"', width: 1024, height: 1366, icon: Tablet },
  { id: "surface-pro", name: "Surface Pro", width: 912, height: 1368, icon: Tablet },
  { id: "laptop", name: "Laptop", width: 1366, height: 768, icon: Monitor },
  { id: "desktop-1080", name: "Desktop 1080p", width: 1920, height: 1080, icon: Monitor },
  { id: "desktop-1440", name: "Desktop 1440p", width: 2560, height: 1440, icon: Monitor },
];

const RESPONSIVE_DEVICE_LABEL_KEY = "workspace.browser.devices.responsive";

function formatDevicePresetLabel(preset: DeviceSizePreset, responsiveLabel: string): string {
  const name = preset.id === "responsive" ? responsiveLabel : preset.name;
  if (preset.width && preset.height) {
    return `${name} · ${preset.width}×${preset.height}`;
  }
  return name;
}

const ERR_ABORTED = -3;
const ALLOWED_BROWSER_PROTOCOLS = new Set(["http:", "https:"]);

function truncateText(value: string, maxLength: number): string {
  return value.length > maxLength ? `${value.slice(0, maxLength).trim()}...` : value;
}

function getWebviewLoadErrorMessage(event: Event, failedToLoadLabel: string): string | null {
  const details = event as Event & {
    errorCode?: unknown;
    errorDescription?: unknown;
    isMainFrame?: unknown;
    validatedURL?: unknown;
  };
  if (details.isMainFrame === false || details.errorCode === ERR_ABORTED) {
    return null;
  }

  const description =
    typeof details.errorDescription === "string" && details.errorDescription.trim()
      ? details.errorDescription.trim()
      : failedToLoadLabel;
  const url =
    typeof details.validatedURL === "string" && details.validatedURL.trim()
      ? details.validatedURL.trim()
      : null;

  return url ? `${description}: ${url}` : description;
}

function getLoadUrlRejectionMessage(error: unknown, failedToLoadLabel: string): string | null {
  if (error instanceof Error && error.message.trim()) {
    if (error.message.includes("ERR_ABORTED") || error.message.includes("ERR_BLOCKED_BY_CLIENT")) {
      return null;
    }
    return error.message.trim();
  }
  if (typeof error === "string" && error.trim()) {
    if (error.includes("ERR_ABORTED") || error.includes("ERR_BLOCKED_BY_CLIENT")) {
      return null;
    }
    return error.trim();
  }
  return failedToLoadLabel;
}

function getUnsafeNavigationMessage(
  url: string,
  labels: { invalidUrl: string; unsupportedProtocol: (protocol: string) => string },
): string | null {
  try {
    const parsed = new URL(url);
    if (ALLOWED_BROWSER_PROTOCOLS.has(parsed.protocol) || parsed.href === "about:blank") {
      return null;
    }
    return labels.unsupportedProtocol(parsed.protocol);
  } catch {
    return labels.invalidUrl;
  }
}

function formatElementAttachment(
  selection: BrowserElementSelection,
  annotation?: BrowserElementAnnotation,
): string {
  const textPreview = truncateText(selection.text.trim(), 200);
  const html = truncateText(selection.outerHTML.trim(), 800);
  const parts: string[] = [];

  if (selection.reactSource?.fileName) {
    const loc = [
      selection.reactSource.fileName,
      selection.reactSource.lineNumber != null ? `:${selection.reactSource.lineNumber}` : "",
      selection.reactSource.columnNumber != null ? `:${selection.reactSource.columnNumber}` : "",
    ].join("");
    parts.push(`source: ${selection.reactSource.componentName ?? selection.tag} @ ${loc}`);
  }

  parts.push(`selector: ${selection.selector}`);

  if (textPreview) {
    parts.push(`text: ${JSON.stringify(textPreview)}`);
  }

  parts.push(`size: ${selection.boundingRect.width}x${selection.boundingRect.height}`);

  const keyStyles = Object.entries(selection.computedStyles)
    .filter(([key]) =>
      ["display", "position", "font-size", "color", "background-color"].includes(key),
    )
    .map(([key, value]) => `${key}: ${value}`)
    .join("; ");
  if (keyStyles) {
    parts.push(`styles: ${keyStyles}`);
  }

  if (selection.parentChain.length > 0) {
    parts.push(`parents: ${selection.parentChain.slice(0, 3).join(" > ")}`);
  }

  const comment = annotation?.comment.trim();
  if (comment) {
    parts.push(`feedback: ${comment}`);
  }

  return [
    `<browser-element url="${selection.url}">`,
    parts.map((part) => `  ${part}`).join("\n"),
    `  html: ${html}`,
    `</browser-element>`,
  ].join("\n");
}

function buildBrowserElementAttachment(
  selection: BrowserElementSelection,
  annotation?: BrowserElementAnnotation,
  screenshot?: AttachmentMetadata,
): BrowserElementAttachment {
  const comment = annotation?.comment.trim();
  return {
    url: selection.url,
    selector: selection.selector,
    tag: selection.tag,
    text: selection.text,
    outerHTML: truncateText(selection.outerHTML, 2000),
    computedStyles: selection.computedStyles,
    boundingRect: selection.boundingRect,
    reactSource: selection.reactSource,
    parentChain: selection.parentChain,
    children: selection.children,
    ...(comment ? { comment } : {}),
    ...(screenshot ? { screenshot } : {}),
    formatted: formatElementAttachment(selection, annotation),
  };
}

function buildBrowserAttachmentScopeKey(input: {
  cwd: string | null;
  serverId: string;
  workspaceId: string;
}): string | null {
  if (!input.cwd) {
    return null;
  }
  return buildWorkspaceAttachmentScopeKey({
    serverId: input.serverId,
    workspaceId: input.workspaceId,
    cwd: input.cwd,
  });
}

function executeWebviewJavaScript(webview: ElectronWebview, code: string): Promise<unknown> {
  if (!webview.isConnected) {
    return Promise.resolve(null);
  }
  try {
    return webview.executeJavaScript?.(code) ?? Promise.resolve(null);
  } catch (error) {
    return Promise.reject(error);
  }
}

function ignoreWebviewJavaScriptError() {}

interface BrowserAnnotationMarker {
  index: number;
  selector: string;
}

// Draws numbered badges over annotated elements inside the guest page. The
// overlay is a fixed, pointer-events:none layer that re-measures element rects
// on scroll/resize via rAF. Markers are matched by the CSS selector captured at
// annotation time; unmatched selectors are simply skipped.
function buildAnnotationMarkerScript(markers: readonly BrowserAnnotationMarker[]): string {
  const payload = JSON.stringify(
    markers.map((marker) => ({ index: marker.index, selector: marker.selector })),
  );
  return `
    (function() {
      var markers = ${payload};
      if (window.__paseoAnnotationMarkers) { window.__paseoAnnotationMarkers.update(markers); return true; }
      var host = document.createElement('div');
      host.style.cssText = 'position:fixed;top:0;left:0;width:0;height:0;z-index:2147483646;pointer-events:none;';
      (document.body || document.documentElement).appendChild(host);
      var badges = [];
      var current = markers;
      function clearBadges() {
        for (var i = 0; i < badges.length; i++) { if (badges[i].parentNode) badges[i].parentNode.removeChild(badges[i]); }
        badges = [];
      }
      function reposition() {
        clearBadges();
        for (var i = 0; i < current.length; i++) {
          var m = current[i];
          var el = null;
          try { el = document.querySelector(m.selector); } catch (e) { el = null; }
          if (!el) continue;
          var rect = el.getBoundingClientRect();
          if (rect.width === 0 && rect.height === 0) continue;
          var badge = document.createElement('div');
          badge.textContent = String(m.index);
          badge.style.cssText = 'position:fixed;min-width:18px;height:18px;padding:0 4px;border-radius:9px;background:#2563eb;color:#fff;font:600 11px/18px -apple-system,system-ui,sans-serif;text-align:center;box-shadow:0 1px 3px rgba(0,0,0,0.4);pointer-events:none;box-sizing:border-box;';
          badge.style.left = Math.max(0, rect.left) + 'px';
          badge.style.top = Math.max(0, rect.top) + 'px';
          host.appendChild(badge);
          badges.push(badge);
        }
      }
      var scheduled = false;
      function schedule() {
        if (scheduled) return;
        scheduled = true;
        requestAnimationFrame(function() { scheduled = false; reposition(); });
      }
      window.addEventListener('scroll', schedule, true);
      window.addEventListener('resize', schedule, true);
      window.__paseoAnnotationMarkers = {
        update: function(next) { current = next; schedule(); },
        destroy: function() {
          window.removeEventListener('scroll', schedule, true);
          window.removeEventListener('resize', schedule, true);
          clearBadges();
          if (host.parentNode) host.parentNode.removeChild(host);
          window.__paseoAnnotationMarkers = null;
        }
      };
      reposition();
      return true;
    })()
  `;
}

function applyAnnotationMarkers(
  webview: ElectronWebview,
  markers: readonly BrowserAnnotationMarker[],
): void {
  void executeWebviewJavaScript(webview, buildAnnotationMarkerScript(markers)).catch(
    ignoreWebviewJavaScriptError,
  );
}

function clearAnnotationMarkers(webview: ElectronWebview): void {
  void executeWebviewJavaScript(
    webview,
    "if(window.__paseoAnnotationMarkers) window.__paseoAnnotationMarkers.destroy();",
  ).catch(ignoreWebviewJavaScriptError);
}

function getTextInputNativeElement(
  current: EditingTextInputHandle | null,
): HTMLInputElement | null {
  const native = current?.getNativeRef();
  return native instanceof HTMLInputElement ? native : null;
}

function isBrowserShortcutKey(event: KeyboardEvent, key: "l" | "r"): boolean {
  if (event.altKey || event.shiftKey) {
    return false;
  }
  if (!event.metaKey && !event.ctrlKey) {
    return false;
  }
  const eventKey = event.key.toLowerCase();
  return eventKey === key || event.code === `Key${key.toUpperCase()}`;
}

function isDesktopBrowserShortcutEvent(payload: unknown): payload is DesktopBrowserShortcutEvent {
  if (!payload || typeof payload !== "object") {
    return false;
  }
  const event = payload as Partial<DesktopBrowserShortcutEvent>;
  return event.action === "focus-url";
}

function ToolbarButton({
  label,
  children,
  active,
  disabled,
  onPress,
  style,
}: {
  label: string;
  children: ReactNode;
  active?: boolean;
  disabled?: boolean;
  onPress: () => void;
  style: (state: { hovered?: boolean; pressed?: boolean }) => StyleProp<ViewStyle>;
}) {
  const accessibilityState = useMemo(
    () => ({ disabled: Boolean(disabled), selected: Boolean(active) }),
    [active, disabled],
  );
  return (
    <Tooltip delayDuration={0} enabledOnDesktop enabledOnMobile={false}>
      <TooltipTrigger asChild disabled={disabled}>
        <Pressable
          accessibilityRole="button"
          accessibilityLabel={label}
          accessibilityState={accessibilityState}
          disabled={disabled}
          onPress={onPress}
          style={style}
        >
          {children}
        </Pressable>
      </TooltipTrigger>
      <TooltipContent side="bottom" align="center" offset={8}>
        <Text style={styles.toolbarTooltipText}>{label}</Text>
      </TooltipContent>
    </Tooltip>
  );
}

// Lucide icons themed via withUnistyles so their color stays theme-reactive
// without a banned useUnistyles() call.
const ThemedMaximize = withUnistyles(Maximize);
const ThemedScreenShare = withUnistyles(ScreenShare);
const ThemedSmartphone = withUnistyles(Smartphone);
const ThemedTablet = withUnistyles(Tablet);
const ThemedMonitor = withUnistyles(Monitor);
const ThemedChevronDown = withUnistyles(ChevronDown);
const ThemedLoadingSpinner = withUnistyles(LoadingSpinner);
const deviceMutedIconMapping = (theme: { colors: { foregroundMuted: string } }) => ({
  color: theme.colors.foregroundMuted,
});

function BrowserRoutingButton({
  serverId,
  state,
  style,
  onToggle,
  onCopyHostAddress,
}: {
  serverId: string;
  state: BrowserProxyPaneState;
  style: (state: { hovered?: boolean; pressed?: boolean }) => StyleProp<ViewStyle>;
  onToggle: () => void;
  onCopyHostAddress?: () => void;
}) {
  const { t } = useTranslation();
  const hosts = useHosts();
  const host = useMemo(
    () => hosts.find((entry) => entry.serverId === serverId) ?? null,
    [hosts, serverId],
  );
  const detectedMachineKind = useSessionStore(
    (store) => store.sessions[serverId]?.serverInfo?.machineKind ?? null,
  );
  const hostIcon = useMemo(
    () =>
      resolveHostIcon({
        appearance: host?.appearance ?? defaultHostAppearance(),
        detectedMachineKind,
      }),
    [detectedMachineKind, host?.appearance],
  );
  const hostColor = host?.appearance.color ?? "none";

  const isHostRouted = Boolean(onCopyHostAddress) || state.effectiveRoutingMode === "host";
  const tooltipText = isHostRouted
    ? t("workspace.browser.routing.tooltipHost", { hostName: state.hostLabel })
    : t("workspace.browser.routing.tooltipLocal", { hostName: state.hostLabel });
  const switchLabel = isHostRouted
    ? t("workspace.browser.routing.switchToLocal", { hostName: state.hostLabel })
    : t("workspace.browser.routing.switchToHost", { hostName: state.hostLabel });
  const accessibilityLabel = onCopyHostAddress ? t("workspace.linkActions.copyLink") : switchLabel;
  const accessibilityState = useMemo(() => ({ selected: isHostRouted }), [isHostRouted]);

  let dotStyle = styles.routingDotPending;
  if (state.kind === "ready" && state.proxyStatus === "ready") {
    dotStyle = styles.routingDotReady;
  } else if (
    state.kind === "proxy_error" ||
    (state.kind === "ready" && state.proxyStatus === "error")
  ) {
    dotStyle = styles.routingDotError;
  }

  return (
    <Tooltip delayDuration={0} enabledOnDesktop enabledOnMobile={false}>
      <TooltipTrigger asChild>
        <Pressable
          accessibilityRole="button"
          accessibilityLabel={accessibilityLabel}
          accessibilityState={accessibilityState}
          onPress={onCopyHostAddress ?? onToggle}
          style={style}
          testID="browser-routing-pill"
        >
          {({ hovered, pressed }: PressableStateCallbackType & { hovered?: boolean }) =>
            isHostRouted ? (
              <View style={styles.routingIconFrame}>
                <HostIconGlyph icon={hostIcon} color={hostColor} size={16} />
                <View
                  style={[
                    styles.routingDotHalo,
                    hovered || pressed ? styles.routingDotHaloHovered : styles.routingDotHaloRest,
                  ]}
                >
                  <View style={[styles.routingDot, dotStyle]} />
                </View>
              </View>
            ) : (
              <ThemedMonitor size={16} uniProps={deviceMutedIconMapping} />
            )
          }
        </Pressable>
      </TooltipTrigger>
      <TooltipContent side="bottom" align="center" offset={8}>
        <Text style={styles.toolbarTooltipText}>{tooltipText}</Text>
      </TooltipContent>
    </Tooltip>
  );
}

function BrowserProxyStatusPanel({
  state,
  onBrowseLocally,
}: {
  state: Exclude<BrowserProxyPaneState, { kind: "ready" }>;
  onBrowseLocally?: () => void;
}) {
  const { t } = useTranslation();

  if (state.kind === "connecting") {
    const label = state.isReconnecting
      ? t("workspace.browser.proxy.reconnecting", { hostName: state.hostLabel })
      : t("workspace.browser.proxy.connecting", { hostName: state.hostLabel });
    return (
      <View style={styles.proxyStatusContainer} testID="browser-proxy-status">
        <View style={styles.proxyConnectingCard}>
          <View style={styles.proxyConnectingRow}>
            <ThemedLoadingSpinner size={16} uniProps={deviceMutedIconMapping} />
            <Text style={styles.proxyConnectingText}>{label}</Text>
          </View>
          {onBrowseLocally ? (
            <Button
              variant="outline"
              onPress={onBrowseLocally}
              testID="browser-proxy-browse-locally"
            >
              {t("workspace.browser.proxy.browseLocally")}
            </Button>
          ) : null}
        </View>
      </View>
    );
  }

  if (state.kind === "daemon_update_required") {
    return (
      <View style={styles.proxyStatusContainer} testID="browser-proxy-status">
        <View style={styles.proxyAlertFrame}>
          <Alert
            variant="warning"
            title={t("workspace.browser.proxy.updateTitle", { hostName: state.hostLabel })}
            description={t("workspace.browser.proxy.updateDescription")}
          >
            {onBrowseLocally ? (
              <Button
                variant="outline"
                onPress={onBrowseLocally}
                testID="browser-proxy-browse-locally"
              >
                {t("workspace.browser.proxy.browseLocally")}
              </Button>
            ) : null}
          </Alert>
        </View>
      </View>
    );
  }

  if (state.kind === "host_offline") {
    return (
      <View style={styles.proxyStatusContainer} testID="browser-proxy-status">
        <View style={styles.proxyAlertFrame}>
          <Alert
            variant="warning"
            title={t("workspace.browser.proxy.offlineTitle", { hostName: state.hostLabel })}
            description={t("workspace.browser.proxy.offlineDescription")}
          >
            {onBrowseLocally ? (
              <Button
                variant="outline"
                onPress={onBrowseLocally}
                testID="browser-proxy-browse-locally"
              >
                {t("workspace.browser.proxy.browseLocally")}
              </Button>
            ) : null}
          </Alert>
        </View>
      </View>
    );
  }

  return (
    <View style={styles.proxyStatusContainer} testID="browser-proxy-status">
      <View style={styles.proxyAlertFrame}>
        <Alert
          variant="error"
          title={t("workspace.browser.proxy.errorTitle")}
          description={state.message}
        >
          <Button variant="secondary" onPress={state.retry} testID="browser-proxy-retry">
            {t("common.actions.retry")}
          </Button>
          {onBrowseLocally ? (
            <Button
              variant="outline"
              onPress={onBrowseLocally}
              testID="browser-proxy-browse-locally"
            >
              {t("workspace.browser.proxy.browseLocally")}
            </Button>
          ) : null}
        </Alert>
      </View>
    </View>
  );
}

function resolveThemedDeviceIcon(icon: LucideIcon): typeof ThemedMaximize {
  if (icon === Smartphone) return ThemedSmartphone;
  if (icon === Tablet) return ThemedTablet;
  if (icon === Monitor) return ThemedMonitor;
  return ThemedMaximize;
}

function DeviceSizeMenuItem({
  preset,
  selected,
  label,
  onSelect,
}: {
  preset: DeviceSizePreset;
  selected: boolean;
  label: string;
  onSelect: (id: DeviceSizeId) => void;
}) {
  const ThemedIcon = resolveThemedDeviceIcon(preset.icon);
  const handleSelect = useCallback(() => {
    onSelect(preset.id);
  }, [onSelect, preset.id]);
  const leading = useMemo(
    () => <ThemedIcon size={16} uniProps={deviceMutedIconMapping} />,
    [ThemedIcon],
  );
  return (
    <DropdownMenuItem
      onSelect={handleSelect}
      selected={selected}
      showSelectedCheck
      leading={leading}
    >
      {label}
    </DropdownMenuItem>
  );
}

function SiteOption({
  value,
  label,
  select,
}: {
  value: string;
  label: string;
  select: (value: string) => void;
}) {
  const handleSelect = useCallback(() => select(value), [select, value]);
  return <DropdownMenuItem onSelect={handleSelect}>{label}</DropdownMenuItem>;
}
function SavedSite({
  site,
  profile,
  targets,
  navigate,
  connect,
}: {
  site: string;
  profile: string;
  targets: string[];
  navigate: (site: string) => void;
  connect: (name: string, site?: string) => void;
}) {
  const shortcut = useChromeReconnect(profile, site, undefined);
  const target = shortcut?.target;
  const open = useCallback(() => {
    if (target) connect(target, site);
  }, [connect, target, site]);
  const host = new URL(site).hostname;
  return (
    <>
      <SiteOption value={site} label={host} select={navigate} />
      {target && targets.includes(target) ? (
        <DropdownMenuItem onSelect={open}>{target + " · " + host}</DropdownMenuItem>
      ) : null}
    </>
  );
}
function SiteMenu({
  profile,
  savedKey,
  siteHome,
  baseIconButtonStyle,
  changeShare,
  navigate,
  showExtension,
}: {
  profile: string;
  savedKey: string;
  siteHome: string | null;
  baseIconButtonStyle: (state: { hovered?: boolean; pressed?: boolean }) => StyleProp<ViewStyle>;
  changeShare: (name: string, site?: string, fresh?: boolean) => void;
  navigate: (site: string) => void;
  showExtension: () => void;
}) {
  const { t } = useTranslation();
  const launchChrome = useCallback(() => {
    if (siteHome) changeShare("Chrome", siteHome, true);
  }, [siteHome, changeShare]);
  const siteToast = useToast();
  const [targets, setTargets] = useState<string[]>([]);
  const [saved, setSaved] = useState<string[]>([]);
  const refreshSites = useCallback(
    (open: boolean) => {
      if (!open) return;
      try {
        setSaved(savedSiteRoots(localStorage.getItem(savedKey)));
      } catch {
        setSaved([]);
      }
      void getDesktopHost()
        ?.browser?.tabBrowsers?.()
        .then(setTargets)
        .catch(() => setTargets([]));
    },
    [savedKey],
  );
  const toggleSavedSite = useCallback(() => {
    if (!siteHome) return;
    try {
      const items = savedSiteRoots(localStorage.getItem(savedKey));
      const next = items.includes(siteHome)
        ? items.filter((item) => item !== siteHome)
        : [siteHome, ...items];
      localStorage.setItem(savedKey, JSON.stringify(next));
      setSaved(next);
    } catch {
      siteToast.error(t("workspace.linkActions.openFailed"));
    }
  }, [siteHome, savedKey, t, siteToast]);
  return (
    <DropdownMenu key={savedKey} onOpenChange={refreshSites}>
      <DropdownMenuTrigger
        accessibilityLabel={t("workspace.browser.controls.chromeShare")}
        style={baseIconButtonStyle}
      >
        <ThemedScreenShare size={16} uniProps={deviceMutedIconMapping} />
      </DropdownMenuTrigger>
      <DropdownMenuContent align="end" scrollable maxHeight={360}>
        {siteHome && (
          <DropdownMenuItem onSelect={launchChrome}>
            {t("workspace.browser.controls.launchChromeHome", { site: new URL(siteHome).hostname })}
          </DropdownMenuItem>
        )}
        <DropdownMenuLabel>{t("workspace.browser.controls.chromeShare")}</DropdownMenuLabel>
        {(targets.length ? targets : ["Chrome"]).map((name) => (
          <SiteOption key={name} value={name} label={name} select={changeShare} />
        ))}
        <DropdownMenuItem onSelect={showExtension}>
          {t("workspace.browser.controls.chromeFolder")}
        </DropdownMenuItem>
        {siteHome || saved.length ? (
          <>
            <DropdownMenuSeparator />
            <DropdownMenuLabel>{t("workspace.browser.controls.savedSites")}</DropdownMenuLabel>
            {siteHome && (
              <DropdownMenuItem onSelect={toggleSavedSite}>
                {t(
                  saved.includes(siteHome)
                    ? "workspace.browser.controls.unpinSite"
                    : "workspace.browser.controls.pinSite",
                  { site: new URL(siteHome).hostname },
                )}
              </DropdownMenuItem>
            )}
            {saved.map((site) => (
              <SavedSite
                key={site}
                profile={profile}
                site={site}
                targets={targets}
                navigate={navigate}
                connect={changeShare}
              />
            ))}
          </>
        ) : null}
      </DropdownMenuContent>
    </DropdownMenu>
  );
}

function DeviceSizeMenu({
  selectedId,
  onSelect,
  triggerStyle,
}: {
  selectedId: DeviceSizeId | null;
  onSelect: (id: DeviceSizeId) => void;
  triggerStyle: (state: { hovered?: boolean; pressed?: boolean }) => StyleProp<ViewStyle>;
}) {
  const { t } = useTranslation();
  const selectedPreset =
    DEVICE_SIZE_PRESETS.find((preset) => preset.id === selectedId) ?? DEVICE_SIZE_PRESETS[0];
  const SelectedIcon = resolveThemedDeviceIcon(selectedPreset.icon);
  const label = t("workspace.browser.devices.label");
  return (
    <DropdownMenu>
      <Tooltip delayDuration={0} enabledOnDesktop enabledOnMobile={false}>
        <TooltipTrigger asChild>
          <DropdownMenuTrigger accessibilityLabel={label} style={triggerStyle}>
            <View style={styles.deviceTrigger}>
              <SelectedIcon size={16} uniProps={deviceMutedIconMapping} />
              <ThemedChevronDown size={12} uniProps={deviceMutedIconMapping} />
            </View>
          </DropdownMenuTrigger>
        </TooltipTrigger>
        <TooltipContent side="bottom" align="center" offset={8}>
          <Text style={styles.toolbarTooltipText}>{label}</Text>
        </TooltipContent>
      </Tooltip>
      <DropdownMenuContent align="end" scrollable maxHeight={360}>
        {DEVICE_SIZE_PRESETS.map((preset) => (
          <DeviceSizeMenuItem
            key={preset.id}
            preset={preset}
            selected={preset.id === selectedId}
            label={formatDevicePresetLabel(preset, t(RESPONSIVE_DEVICE_LABEL_KEY))}
            onSelect={onSelect}
          />
        ))}
      </DropdownMenuContent>
    </DropdownMenu>
  );
}

function deviceSizeIdForViewport(viewport: BrowserViewport): DeviceSizeId | null {
  if (viewport.mode === "responsive") {
    return "responsive";
  }
  return (
    DEVICE_SIZE_PRESETS.find(
      (preset) => preset.width === viewport.width && preset.height === viewport.height,
    )?.id ?? null
  );
}

function acquirePartitionedWebview(input: {
  browserId: string;
  serverId: string;
  workspaceId: string;
  partition: string;
  initialUrl: string;
  routingServerId?: string;
}): ElectronWebview {
  const existingResident = takeResidentBrowserWebview(input.browserId) as ElectronWebview | null;
  if (
    existingResident &&
    getResidentBrowserWebviewPartition(existingResident) === input.partition
  ) {
    return existingResident;
  }
  if (existingResident) {
    removeResidentBrowserWebview(input.browserId);
  }
  const webview = document.createElement("webview") as ElectronWebview;
  prepareBrowserWebview(webview, {
    browserId: input.browserId,
    serverId: input.serverId,
    workspaceId: input.workspaceId,
    initialUrl: input.initialUrl,
    partition: input.partition,
    ...(input.routingServerId ? { routingServerId: input.routingServerId } : {}),
  });
  return webview;
}

function rememberResolvedBrowserWebviewSize(browserId: string, webview: HTMLElement): void {
  const bounds = webview.getBoundingClientRect();
  rememberBrowserWebviewSize({ browserId, width: bounds.width, height: bounds.height });
}

// eslint-disable-next-line complexity
export function BrowserPane({
  browserId,
  serverId,
  workspaceId,
  cwd,
  isInteractive,
  onFocusPane,
}: {
  browserId: string;
  serverId: string;
  workspaceId: string;
  cwd: string | null;
  isInteractive?: boolean;
  onFocusPane?: () => void;
}) {
  const { theme } = useUnistyles();
  const { t } = useTranslation();
  const browser = useBrowserStore((state) => state.browsersById[browserId] ?? null);
  const profileSlug = browser?.profileSlug ?? DEFAULT_BROWSER_PROFILE_SLUG;
  const catalog = useBrowserProfileCatalog();
  const updateBrowser = useBrowserStore((state) => state.updateBrowser);
  const setBrowserViewport = useBrowserStore((state) => state.setBrowserViewport);
  const setBrowserRoutingMode = useBrowserStore((state) => state.setBrowserRoutingMode);
  const routingServerId = browser?.routingServerId ?? serverId;
  const explicitHost = Boolean(browser?.routingServerId);
  const proxyState = useHostBrowserProxy({
    serverId: routingServerId,
    routingMode: explicitHost ? "host" : browser?.routingMode,
    profileSlug,
  });
  const isAgentBrowser = Boolean(browser?.agentScopeKey);
  const activePartition =
    !isAgentBrowser && proxyState.kind === "ready" ? proxyState.partition : null;
  const activeRoutingServerId =
    activePartition && proxyState.effectiveRoutingMode === "host" && explicitHost
      ? routingServerId
      : undefined;
  const browserViewport = browser?.viewport ?? RESPONSIVE_BROWSER_VIEWPORT;
  const browserViewportRef = useRef(browserViewport);
  browserViewportRef.current = browserViewport;
  const chromeTab =
    !isAgentBrowser && !explicitHost && proxyState.effectiveRoutingMode !== "host"
      ? getDesktopHost()?.browser?.chromeTab
      : undefined;
  const [mirror, setMirror] = useState<{
    id: string;
    frameId?: string;
    browserName?: string;
    connectedSite?: string;
    controlled?: boolean;
    code?: string;
    image: string | null;
  } | null>(null);
  useEffect(() => {
    if (!chromeTab) return;
    let current = true;
    const unsubscribe = getDesktopHost()?.browser?.onChromeStarted?.((id) => {
      if (id === browserId) setMirror({ id, image: null });
    });
    // The picker can open before the right pane mounts.
    void chromeTab(browserId, "read")
      .then((result) => {
        if (current && result) setMirror({ id: browserId, ...result });
        return undefined;
      })
      .catch(() => {});
    return () => {
      current = false;
      unsubscribe?.();
    };
  }, [browserId, chromeTab]);
  const chromeStatus = mirror?.controlled
    ? "workspace.browser.controls.chromeConnected"
    : "workspace.browser.controls.chromeView";
  const chromeLabel = mirror?.image ? chromeStatus : "workspace.browser.controls.chromeShare";
  const showExtension = useCallback(() => {
    void chromeTab?.(browserId, "extension");
  }, [browserId, chromeTab]);
  const sharing = Boolean(chromeTab && mirror?.id === browserId);
  const panelActive = useRetainedPanelActive();
  const panelInput =
    sharing && panelActive && mirror?.controlled && mirror.frameId
      ? getDesktopHost()?.browser?.chromePanelInput
      : undefined;
  type Field = Extract<ChromePanelReply, object> & { tab: string };
  const [editor, setEditor] = useState<Field | null>(null);
  const [searching, setSearching] = useState(false);
  const inputPending = useRef(false);
  const panelImage = useRef<HTMLImageElement | null>(null);
  const inputRef = useRef<HTMLTextAreaElement | null>(null);
  const searchRef = useRef<HTMLInputElement | null>(null);
  const acceptEditor = useCallback(
    (result: ChromePanelReply) => {
      if (typeof result === "string")
        setEditor({ tab: browserId, id: result, text: "", button: false, multiline: false });
      else if (result && typeof result === "object") setEditor({ tab: browserId, ...result });
      else setEditor(null);
    },
    [browserId],
  );
  useEffect(() => {
    if (!panelInput || (editor && editor.tab !== browserId)) {
      setEditor(null);
      setSearching(false);
    }
  }, [panelInput, editor, browserId]);
  useEffect(() => {
    if (searching) searchRef.current?.focus();
    else if (editor?.button) panelImage.current?.focus();
    else if (editor) inputRef.current?.focus();
  }, [searching, editor]);
  const dismissField = useCallback(() => {
    setSearching(false);
    if (!searching) setEditor(null);
    if (searching && editor) return false;
    panelImage.current?.focus();
    return true;
  }, [searching, editor]);
  const panelCommand = useCallback(
    (key: string) => {
      if (!panelInput || !mirror?.frameId || inputPending.current) return;
      if (key === "search") {
        setSearching(true);
        searchRef.current?.select();
        return;
      }
      const find = ["find", "previous"].includes(key);
      const value = find ? searchRef.current?.value : inputRef.current?.value;
      if (find && !value) return;
      if (key === "escape" && !dismissField()) return;
      if (key === "enter" && !editor) return;
      const version = generation.current;
      const send = getDesktopHost()?.browser?.chromePanelKey;
      if (!send) return;
      inputPending.current = true;
      const editing = ["enter", "nextField", "previousField"].includes(key);
      const frameId = mirror.frameId;
      const deliver = () =>
        key === "up" || key === "down"
          ? panelInput(browserId, {
              frameId,
              x: 0.5,
              y: 0.5,
              deltaY: key === "up" ? -120 : 120,
            })
          : send(browserId, {
              frameId,
              key,
              ref: editing ? editor?.id : undefined,
              value: editing || find ? value : undefined,
            });
      void deliver()
        .catch(() => false)
        .then((result) => {
          if (version === generation.current) {
            if (!result && find)
              toastRef.current.error(t("workspace.browser.controls.chromeNoMatch"));
            if (!result && editing)
              toastRef.current.error(t("workspace.browser.controls.chromeEditFailed"));
            if (editing || key === "reload") {
              acceptEditor(result);
              if (!result || result === true) panelImage.current?.focus();
            }
          }
          return undefined;
        })
        .finally(() => {
          inputPending.current = false;
        });
    },
    [panelInput, mirror?.frameId, dismissField, editor, browserId, acceptEditor, t],
  );
  const toggleFind = useCallback(
    () => panelCommand(searching ? "escape" : "search"),
    [panelCommand, searching],
  );
  const reloadChrome = useCallback(() => panelCommand("reload"), [panelCommand]);
  const panelKeyboard = useCallback(
    (event: React.KeyboardEvent<HTMLElement>) => {
      if (!event.nativeEvent.isTrusted || !panelInput) return;
      const key = mirrorShortcut(event.nativeEvent, keyboardMode(searching, editor));
      if (!key) return;
      event.preventDefault();
      event.stopPropagation();
      if (!event.repeat || key === "up" || key === "down") panelCommand(key);
    },
    [panelInput, searching, editor, panelCommand],
  );
  function keyboardMode(finding: boolean, field: Field | null) {
    if (finding) return "search";
    if (!field || field.button) return "page";
    return field.multiline ? "multi" : "edit";
  }
  function sendPanelInput(event: React.MouseEvent<HTMLImageElement>, deltaY?: number) {
    if (!panelInput || !mirror?.frameId || !event.nativeEvent.isTrusted || inputPending.current)
      return;
    const image = event.currentTarget;
    if (!image.complete || image.currentSrc !== mirror.image) return;
    const point = mirrorPoint(
      image.getBoundingClientRect(),
      image.naturalWidth,
      image.naturalHeight,
      event.clientX,
      event.clientY,
    );
    if (!point) return;
    inputPending.current = true;
    const version = generation.current;
    if (deltaY === undefined) {
      setEditor(null);
      setSearching(false);
      image.focus();
      onFocusPane?.();
    }
    void panelInput(browserId, { frameId: mirror.frameId, ...point, deltaY })
      .then((result) => {
        if (deltaY === undefined && version === generation.current) acceptEditor(result);
        return undefined;
      })
      .catch(() => false)
      .finally(() => {
        inputPending.current = false;
      });
  }
  const [crop, setCrop] = useState<{
    mode: "annotate" | "screenshot";
    image: string;
    site: string;
    id: string;
  } | null>(null);
  const generation = useRef(0);
  useEffect(() => {
    if (!chromeTab) return;
    const counter = generation;
    return () => {
      counter.current++;
      void chromeTab(browserId, "stop").catch(() => {});
    };
  }, [browserId, chromeTab]);
  useEffect(() => {
    if (!sharing || !chromeTab || !panelActive) return;
    let done = false;
    let timer: ReturnType<typeof setTimeout>;
    let failures = 0;
    let revision: string | undefined;
    let pixels: string | null = null;
    const read = async () => {
      const result = await chromeTab(browserId, "read", revision).catch(() => undefined);
      if (done) return;
      if (result === undefined && ++failures <= 5) {
        setMirror({ id: browserId, image: null });
        timer = setTimeout(() => void read(), Math.min(4000, 250 * 2 ** failures));
        return;
      }
      failures = 0;
      if (!result) {
        setMirror(null);
        return;
      }
      if (!result.unchanged) pixels = result.image;
      revision = result.revision;
      setMirror({
        id: browserId,
        browserName: result.browserName,
        frameId: result.frameId,
        connectedSite: result.connectedSite,
        controlled: result.controlled,
        code: result.code,
        image: pixels,
      });
      timer = setTimeout(() => void read(), result.controlled ? 200 : 600);
    };
    void read();
    return () => {
      done = true;
      clearTimeout(timer);
    };
  }, [sharing, browserId, chromeTab, panelActive]);
  useEffect(() => {
    if (!panelActive || !sharing || !panelInput || crop) {
      generation.current++;
      setEditor(null);
      setSearching(false);
    }
  }, [panelActive, sharing, panelInput, crop]);
  const isPresented = panelActive && !sharing;
  const isPresentedRef = useRef(isPresented);
  isPresentedRef.current = isPresented;
  const webviewRef = useRef<ElectronWebview | null>(null);
  const webviewHostRef = useRef<HTMLDivElement | null>(null);
  const webviewClipRef = useRef<HTMLElement | null>(null);
  const urlInputRef = useRef<EditingTextInputHandle | null>(null);
  const initialUrlRef = useRef(browser?.url ?? "about:blank");
  initialUrlRef.current = browser?.url ?? "about:blank";
  const browserIdRef = useRef(browserId);
  browserIdRef.current = browserId;
  const browserRef = useRef(browser);
  browserRef.current = browser;
  const pendingNavigationUrlRef = useRef<string | null>(null);
  const queuedNavigationUrlRef = useRef<string | null>(null);
  const navigateRef = useRef<(nextUrl: string) => void>(() => {});
  const annotationMarkersRef = useRef<BrowserAnnotationMarker[]>([]);
  const [selectorMode, setSelectorMode] = useState<"annotate" | "screenshot" | null>(null);
  const selectorControllerRef = useRef<ReturnType<typeof createElementSelectorController> | null>(
    null,
  );
  if (!selectorControllerRef.current) {
    selectorControllerRef.current = createElementSelectorController();
  }
  const selectorActive = selectorMode !== null;
  const toast = useToast();
  const toastRef = useRef(toast);
  toastRef.current = toast;
  const [pendingSelection, setPendingSelection] = useState<BrowserElementSelection | null>(null);
  // Screenshot is captured at selection time (overlay already torn down, no
  // scroll drift) and reused when the annotation card is submitted.
  const pendingScreenshotRef = useRef<AttachmentMetadata | undefined>(undefined);
  // The URL bar owns what is typed in it. The tab's URL replaces that text only when it changes.
  const urlBarText = browser?.url === "about:blank" ? "" : (browser?.url ?? "");
  const workspaceAttachmentScopeKey = useMemo(
    () => buildBrowserAttachmentScopeKey({ cwd, serverId, workspaceId }),
    [cwd, serverId, workspaceId],
  );
  const workspaceAttachments = useWorkspaceAttachments(workspaceAttachmentScopeKey ?? "");
  const setWorkspaceAttachments = useWorkspaceAttachmentsStore(
    (state) => state.setWorkspaceAttachments,
  );
  const titleStyle = useMemo(
    () => [styles.unavailableTitle, { color: theme.colors.foreground }],
    [theme.colors.foreground],
  );
  const subtitleStyle = useMemo(
    () => [styles.unavailableSubtitle, { color: theme.colors.foregroundMuted }],
    [theme.colors.foregroundMuted],
  );
  const fieldStyle = useMemo<React.CSSProperties>(
    () => ({
      flex: 1,
      minWidth: 0,
      resize: "none",
      border: 0,
      borderRadius: 6,
      padding: "5px 8px",
      font: "inherit",
      fontSize: 13,
      lineHeight: "17px",
      backgroundColor: theme.colors.surface0,
      color: theme.colors.foreground,
      outlineColor: theme.colors.accent,
    }),
    [theme.colors.surface0, theme.colors.foreground, theme.colors.accent],
  );
  const urlInputStyle = useMemo(
    () => [
      styles.urlInput,
      {
        color: theme.colors.foreground,
        outlineStyle: "none",
      } as object,
    ],
    [theme.colors.foreground],
  );
  const errorTextStyle = useMemo(
    () => [styles.metaError, { color: theme.colors.palette.red[500] }],
    [theme.colors.palette.red],
  );
  const browserErrorLabels = useMemo(
    () => ({
      failedToLoad: t("workspace.browser.errors.failedToLoad"),
      invalidUrl: t("workspace.browser.errors.invalidUrl"),
      unsupportedProtocol: (protocol: string) =>
        t("workspace.browser.errors.unsupportedProtocol", { protocol }),
    }),
    [t],
  );
  const browserErrorLabelsRef = useRef(browserErrorLabels);
  browserErrorLabelsRef.current = browserErrorLabels;

  const updateBrowserRef = useRef(updateBrowser);
  updateBrowserRef.current = updateBrowser;

  const selectUrlBar = useCallback(() => {
    window.setTimeout(() => {
      getTextInputNativeElement(urlInputRef.current)?.select();
    }, 0);
  }, []);

  const handleUrlBarFocus = useCallback(() => {
    selectUrlBar();
  }, [selectUrlBar]);

  const focusUrlBar = useCallback(() => {
    urlInputRef.current?.focus();
    selectUrlBar();
  }, [selectUrlBar]);

  const syncNavigationState = useCallback((input?: { syncUrl?: boolean }) => {
    const webview = webviewRef.current;
    if (!webview) {
      return;
    }

    try {
      const currentUrl = webview.getURL?.() ?? webview.getAttribute("src") ?? "";
      const patch = {
        canGoBack: webview.canGoBack?.() ?? false,
        canGoForward: webview.canGoForward?.() ?? false,
        ...(input?.syncUrl === false || !currentUrl
          ? {}
          : { url: normalizeWorkspaceBrowserUrl(pendingNavigationUrlRef.current ?? currentUrl) }),
      };
      updateBrowserRef.current(browserIdRef.current, patch);
    } catch {
      // webview not yet attached
    }
  }, []);

  // This effect owns attachment, presentation and matching webview teardown.
  // eslint-disable-next-line complexity
  useEffect(() => {
    if (!isElectronRuntime()) {
      return;
    }

    const host = webviewHostRef.current;
    const clip = webviewClipRef.current;

    const agentScoped = isAgentBrowser;
    if (!activePartition && !agentScoped) {
      host?.replaceChildren();
      removeResidentBrowserWebview(browserId);
      webviewRef.current = null;
      return;
    }

    if (!host || !clip) {
      return;
    }

    host.replaceChildren();

    const currentUrl = browserRef.current?.url ?? initialUrlRef.current;
    const initialUnsafeNavigationMessage = getUnsafeNavigationMessage(
      currentUrl,
      browserErrorLabelsRef.current,
    );
    const resident = agentScoped ? takeResidentBrowserWebview(browserId) : null;
    if (agentScoped && !resident) return;
    const webview = (resident ??
      acquirePartitionedWebview({
        browserId,
        serverId,
        workspaceId,
        partition: activePartition!,
        ...(activeRoutingServerId ? { routingServerId: activeRoutingServerId } : {}),
        initialUrl: initialUnsafeNavigationMessage ? "about:blank" : currentUrl,
      })) as ElectronWebview;
    webviewRef.current = webview;
    const onRegistered = () => {
      if (webview.dataset.registeredPartition && queuedNavigationUrlRef.current) {
        const queuedUrl = queuedNavigationUrlRef.current;
        queuedNavigationUrlRef.current = null;
        navigateRef.current(queuedUrl);
      }
    };
    onRegistered();
    webview.addEventListener("paseo-profile-registered", onRegistered);

    const placeGuest = agentScoped ? presentBrowserWebview : showPaneOwnedBrowserWebview;
    placeGuest(browserId, webview, host, clip, browserViewportRef.current, isPresentedRef.current);
    const sizeObserver =
      typeof ResizeObserver === "undefined"
        ? null
        : new ResizeObserver(() => {
            if (!isPresentedRef.current) {
              return;
            }
            if (agentScoped) {
              presentBrowserWebview(
                browserIdRef.current,
                webview,
                host,
                clip,
                browserViewportRef.current,
              );
            }
            rememberResolvedBrowserWebviewSize(browserIdRef.current, webview);
          });

    const handleStartLoading = () => {
      selectorControllerRef.current?.stopForWebview(webview);
      updateBrowser(browserId, { isLoading: true, lastError: null });
      syncNavigationState({ syncUrl: false });
    };
    const handleStopLoading = () => {
      updateBrowser(browserId, { isLoading: false });
      syncNavigationState();
    };
    const handleNavigate = (event: Event) => {
      if (
        !webview.isConnected ||
        (event as Event & { isMainFrame?: boolean }).isMainFrame === false
      )
        return;
      const nextUrl =
        typeof (event as Event & { url?: unknown }).url === "string"
          ? ((event as Event & { url?: string }).url ?? "")
          : (webview.getURL?.() ?? webview.getAttribute("src") ?? "");
      const normalized = normalizeWorkspaceBrowserUrl(nextUrl);
      const previousUrl = browserRef.current?.url ?? initialUrlRef.current;
      pendingNavigationUrlRef.current = null;
      updateBrowser(browserIdRef.current, {
        url: normalized,
        ...(normalized !== previousUrl ? { faviconUrl: null } : {}),
        lastError: null,
      });
      syncNavigationState();
    };
    const handleWillNavigate = (event: Event) => {
      const nextUrl =
        typeof (event as Event & { url?: unknown }).url === "string"
          ? ((event as Event & { url?: string }).url ?? "")
          : "";
      if (!nextUrl) {
        return;
      }
      const normalized = normalizeWorkspaceBrowserUrl(nextUrl);
      pendingNavigationUrlRef.current = normalized;
      updateBrowserRef.current(browserIdRef.current, {
        url: normalized,
        ...(normalized !== browserRef.current?.url ? { faviconUrl: null } : {}),
        lastError: null,
      });
    };
    const handleTitleUpdated = (event: Event) => {
      const title =
        typeof (event as Event & { title?: unknown }).title === "string"
          ? ((event as Event & { title?: string }).title ?? "")
          : "";
      updateBrowserRef.current(browserIdRef.current, { title });
    };
    const handleFaviconUpdated = (event: Event) => {
      const favicons = Array.isArray((event as Event & { favicons?: unknown[] }).favicons)
        ? ((event as Event & { favicons?: string[] }).favicons ?? [])
        : [];
      updateBrowserRef.current(browserIdRef.current, { faviconUrl: favicons[0] ?? null });
    };
    const handleLoadFailed = (event: Event) => {
      const message = getWebviewLoadErrorMessage(event, browserErrorLabelsRef.current.failedToLoad);
      if (!message) {
        return;
      }
      updateBrowserRef.current(browserIdRef.current, {
        isLoading: false,
        lastError: message,
      });
    };
    const handleDomReady = () => {
      syncNavigationState();
      // The previous page's overlay is gone after a load; re-apply markers for
      // the freshly loaded document.
      const markers = annotationMarkersRef.current;
      if (markers.length > 0) {
        applyAnnotationMarkers(webview, markers);
      }
    };
    const handleWebviewFocus = () => {
      if (!isPresentedRef.current || isAgentInputMovingFocus(browserIdRef.current)) {
        return;
      }
      onFocusPane?.();
      webview.focus?.();
      const focusBrowser = getDesktopHost()?.browser?.focus;
      if (typeof focusBrowser === "function") {
        void focusBrowser(browserIdRef.current).catch((error) => {
          console.error("[browser-webview] focus failed", error);
        });
      }
    };

    webview.addEventListener("did-start-loading", handleStartLoading);
    webview.addEventListener("did-stop-loading", handleStopLoading);
    webview.addEventListener("will-navigate", handleWillNavigate);
    webview.addEventListener("did-navigate", handleNavigate);
    webview.addEventListener("did-navigate-in-page", handleNavigate);
    webview.addEventListener("page-title-updated", handleTitleUpdated);
    webview.addEventListener("page-favicon-updated", handleFaviconUpdated);
    webview.addEventListener("did-fail-load", handleLoadFailed);
    webview.addEventListener("dom-ready", handleDomReady);
    webview.addEventListener("focus", handleWebviewFocus);
    webview.addEventListener("mousedown", handleWebviewFocus);

    if (isPresentedRef.current) {
      rememberResolvedBrowserWebviewSize(browserId, webview);
    }
    sizeObserver?.observe(host);
    sizeObserver?.observe(clip);
    if (initialUnsafeNavigationMessage) {
      updateBrowserRef.current(browserIdRef.current, {
        isLoading: false,
        lastError: initialUnsafeNavigationMessage,
      });
    }

    return () => {
      webview.removeEventListener("paseo-profile-registered", onRegistered);
      sizeObserver?.disconnect();
      webview.removeEventListener("did-start-loading", handleStartLoading);
      webview.removeEventListener("did-stop-loading", handleStopLoading);
      webview.removeEventListener("will-navigate", handleWillNavigate);
      webview.removeEventListener("did-navigate", handleNavigate);
      webview.removeEventListener("did-navigate-in-page", handleNavigate);
      webview.removeEventListener("page-title-updated", handleTitleUpdated);
      webview.removeEventListener("page-favicon-updated", handleFaviconUpdated);
      webview.removeEventListener("did-fail-load", handleLoadFailed);
      webview.removeEventListener("dom-ready", handleDomReady);
      webview.removeEventListener("focus", handleWebviewFocus);
      webview.removeEventListener("mousedown", handleWebviewFocus);
      const browserStillExists = Boolean(useBrowserStore.getState().browsersById[browserId]);
      if (agentScoped && browserStillExists && webview.isConnected) {
        releaseResidentBrowserWebview(browserId, webview);
      } else if (!agentScoped || !browserStillExists) {
        removeResidentBrowserWebview(browserId, webview);
      }
      selectorControllerRef.current?.stopForWebview(webview);
      if (webviewRef.current === webview) {
        webviewRef.current = null;
      }
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [activePartition, activeRoutingServerId, browserId, isAgentBrowser, onFocusPane, workspaceId]);

  useEffect(() => {
    const webview = webviewRef.current;
    if (!webview) {
      return;
    }
    const host = webviewHostRef.current;
    const clip = webviewClipRef.current;
    if (host && clip) {
      const placeGuest = isAgentBrowser ? presentBrowserWebview : showPaneOwnedBrowserWebview;
      placeGuest(browserId, webview, host, clip, browserViewport, isPresented);
    }
    if (!isPresented) return;
    if (browserViewport.mode === "fixed") {
      rememberBrowserWebviewSize({
        browserId,
        width: browserViewport.width,
        height: browserViewport.height,
      });
    } else {
      rememberResolvedBrowserWebviewSize(browserId, webview);
    }
  }, [browserId, browserViewport, isAgentBrowser, isPresented]);

  const navigate = useCallback(
    (nextUrl: string) => {
      if (!nextUrl.trim()) {
        return;
      }
      // Never rebind a live Electron guest to a different network partition.
      // An explicit address opens a new tab in this same display workspace.
      if (!browserRef.current?.agentScopeKey && nextUrl.trimStart().startsWith("@")) {
        const address = resolveExplicitHostAddress(
          nextUrl,
          browserPreviewHosts(getHostRuntimeStore().getHosts()),
        );
        if (address.kind === "host") {
          openUrlInWorkspaceBrowser({
            serverId,
            workspaceId,
            url: address.url,
            routingServerId: address.serverId,
          });
          urlInputRef.current?.replaceText(urlBarText);
        } else if (address.kind !== "ordinary") {
          updateBrowserRef.current(browserIdRef.current, {
            lastError: t(`workspace.tabs.explorerNewTab.previewHostError.${address.kind}`),
          });
        }
        return;
      }
      const normalizedUrl = normalizeWorkspaceBrowserUrl(nextUrl);
      const unsafeNavigationMessage = getUnsafeNavigationMessage(normalizedUrl, browserErrorLabels);
      const previousUrl = browserRef.current?.url ?? initialUrlRef.current;
      if (unsafeNavigationMessage) {
        updateBrowserRef.current(browserIdRef.current, {
          isLoading: false,
          lastError: unsafeNavigationMessage,
        });
        return;
      }
      const webview = webviewRef.current;
      if (!webview?.isConnected || !webview.dataset.registeredPartition) {
        // Queue navigation submitted before did-attach finishes registering the guest.
        queuedNavigationUrlRef.current = normalizedUrl;
        updateBrowserRef.current(browserIdRef.current, {
          url: normalizedUrl,
          isLoading: true,
          lastError: null,
        });
        return;
      }
      queuedNavigationUrlRef.current = null;
      pendingNavigationUrlRef.current = normalizedUrl;
      updateBrowserRef.current(browserIdRef.current, {
        url: normalizedUrl,
        isLoading: true,
        ...(normalizedUrl !== previousUrl ? { faviconUrl: null } : {}),
        lastError: null,
      });
      if (webview?.loadURL) {
        void webview.loadURL(normalizedUrl).catch((error: unknown) => {
          const message = getLoadUrlRejectionMessage(error, browserErrorLabels.failedToLoad);
          if (!message) {
            return;
          }
          updateBrowserRef.current(browserIdRef.current, {
            isLoading: false,
            lastError: message,
          });
        });
        return;
      }
      if (webview) {
        webview.setAttribute("src", normalizedUrl);
      }
    },
    [browserErrorLabels, serverId, t, workspaceId, urlBarText],
  );
  navigateRef.current = navigate;

  const refetchCatalog = catalog.refetch;
  const refreshProfiles = useCallback(() => {
    void refetchCatalog();
  }, [refetchCatalog]);
  const selectProfile = useCallback(
    (nextSlug: string) => {
      const current = useBrowserStore.getState().browsersById[browserId];
      if (!current || current.profileSlug === nextSlug) {
        return;
      }
      updateBrowser(browserId, {
        profileSlug: nextSlug,
        canGoBack: false,
        canGoForward: false,
        lastError: null,
      });
    },
    [browserId, updateBrowser],
  );

  const handleBack = useCallback(() => {
    webviewRef.current?.goBack?.();
    syncNavigationState();
  }, [syncNavigationState]);

  const handleForward = useCallback(() => {
    webviewRef.current?.goForward?.();
    syncNavigationState();
  }, [syncNavigationState]);

  const handleRefresh = useCallback(() => {
    if (browser?.isLoading) {
      webviewRef.current?.stop?.();
      updateBrowser(browserId, { isLoading: false });
      return;
    }
    webviewRef.current?.reload?.();
  }, [browser?.isLoading, browserId, updateBrowser]);

  useEffect(() => {
    if (!isElectronRuntime() || !isInteractive || sharing) {
      return;
    }

    const handleKeyDown = (event: KeyboardEvent) => {
      if (isBrowserShortcutKey(event, "l")) {
        event.preventDefault();
        event.stopPropagation();
        event.stopImmediatePropagation();
        focusUrlBar();
        return;
      }
      if (isBrowserShortcutKey(event, "r")) {
        event.preventDefault();
        event.stopPropagation();
        event.stopImmediatePropagation();
        handleRefresh();
      }
    };

    window.addEventListener("keydown", handleKeyDown, true);
    return () => {
      window.removeEventListener("keydown", handleKeyDown, true);
    };
  }, [focusUrlBar, handleRefresh, isInteractive, sharing]);

  useEffect(() => {
    if (!isElectronRuntime()) {
      return;
    }
    const unsubscribe = getDesktopHost()?.events?.on?.("browser-shortcut", (payload) => {
      if (!isDesktopBrowserShortcutEvent(payload)) {
        return;
      }
      if (payload.browserId) {
        if (payload.browserId !== browserIdRef.current) {
          return;
        }
        focusUrlBar();
        return;
      }
      if (!isInteractive) {
        return;
      }
      focusUrlBar();
    });

    if (typeof unsubscribe === "function") {
      return unsubscribe;
    }
    return () => {
      void unsubscribe?.then((dispose) => dispose());
    };
  }, [focusUrlBar, isInteractive]);

  const changeShare = useCallback(
    async (target?: string, savedSite?: string, fresh = false) => {
      if (!chromeTab) return;
      const version = ++generation.current;
      const result = await chromeTab(
        browserId,
        chromePanelAction(sharing, fresh ? savedSite : undefined),
        target,
        savedSite,
      ).catch(() => null);
      if (generation.current !== version) return;
      if (!sharing && !result) toastRef.current.error(t("workspace.linkActions.openFailed"));
      setMirror(
        result
          ? {
              id: browserId,
              browserName: result.browserName,
              controlled: result.controlled,
              code: result.code,
              image: result.image,
            }
          : null,
      );
    },
    [chromeTab, browserId, sharing, t],
  );
  const currentPageUrl = browser?.url ?? null;
  useEffect(() => {
    if (!chromeTab || !panelActive || sharing) return;
    const webview = webviewRef.current;
    if (!webview) return;
    const start = () => {
      if (!webview.isConnected || !webview.dataset.registeredPartition) return;
      const site = takeChromeHome(browserId);
      if (site) void changeShare("Chrome", site, true);
    };
    webview.addEventListener("paseo-profile-registered", start);
    start();
    return () => webview.removeEventListener("paseo-profile-registered", start);
  }, [browserId, activePartition, chromeTab, changeShare, panelActive, sharing]);

  const handleSubmitUrlBar = useCallback(() => {
    const raw = urlInputRef.current?.getText()?.trim();
    if (!raw) return;
    const url = normalizeWorkspaceBrowserUrl(raw);
    const root = submittedChromeHome(url, browserRef.current?.url, sharing);
    if (chromeTab && root) {
      void changeShare("Chrome", root, true);
      return;
    }
    navigate(raw);
  }, [navigate, chromeTab, sharing, changeShare]);

  useEffect(() => {
    if (!crop) return;
    if (
      !sharing ||
      crop.id !== browserId ||
      !panelActive ||
      !mirror?.image ||
      crop.site !== mirror.connectedSite
    ) {
      setCrop(null);
      return;
    }
    const escape = (e: KeyboardEvent) => {
      if (e.key === "Escape") setCrop(null);
    };
    window.addEventListener("keydown", escape);
    return () => window.removeEventListener("keydown", escape);
  }, [crop, browserId, sharing, panelActive, mirror?.connectedSite, mirror?.image]);
  const finishCrop = useCallback(
    (dataUrl: string, rect: BrowserElementSelection["boundingRect"]) => {
      if (!crop) return;
      setCrop(null);
      const version = generation.current;
      const save = async () => {
        if (crop.mode === "screenshot") {
          const ok = await getDesktopHost()?.browser?.copyElement?.({
            text: crop.site,
            imageDataUrl: dataUrl,
          });
          if (!ok) throw Error("Copy failed");
          toastRef.current?.show(t("workspace.browser.controls.screenshotCopied"), {
            variant: "success",
          });
          return;
        }
        const screenshot = await persistAttachmentFromDataUrl({
          dataUrl,
          mimeType: "image/png",
          fileName: "chrome-region.png",
        });
        if (generation.current !== version || browserIdRef.current !== browserId) return;
        pendingScreenshotRef.current = screenshot;
        setPendingSelection({
          url: crop.site,
          selector: "viewport region (" + rect.x + ", " + rect.y + ")",
          tag: "region",
          text: "",
          outerHTML: "",
          computedStyles: {},
          boundingRect: rect,
          reactSource: null,
          parentChain: [],
          children: [],
        });
      };
      void save().catch(() =>
        toastRef.current.error(t("workspace.browser.controls.screenshotFailed")),
      );
    },
    [browserId, crop, t],
  );
  const addElementAttachment = useCallback(
    (
      selection: BrowserElementSelection,
      annotation: BrowserElementAnnotation,
      screenshot?: AttachmentMetadata,
    ) => {
      if (!workspaceAttachmentScopeKey) {
        return;
      }
      setWorkspaceAttachments({
        scopeKey: workspaceAttachmentScopeKey,
        attachments: [
          ...workspaceAttachments,
          {
            kind: "browser_element",
            attachment: buildBrowserElementAttachment(selection, annotation, screenshot),
          },
        ],
      });
    },
    [setWorkspaceAttachments, workspaceAttachmentScopeKey, workspaceAttachments],
  );

  const captureElementScreenshot = useCallback(
    async (selection: BrowserElementSelection): Promise<AttachmentMetadata | undefined> => {
      const captureElement = getDesktopHost()?.browser?.captureElement;
      if (typeof captureElement !== "function") {
        return undefined;
      }
      const { x, y, width, height } = selection.boundingRect;
      if (width <= 0 || height <= 0) {
        return undefined;
      }
      try {
        const dataUrl = await captureElement(browserIdRef.current, { x, y, width, height });
        if (!dataUrl) {
          return undefined;
        }
        return await persistAttachmentFromDataUrl({
          dataUrl,
          mimeType: "image/png",
          fileName: `element-${selection.tag}.png`,
        });
      } catch (error) {
        console.warn("[browser-pane] captureElement failed", error);
        return undefined;
      }
    },
    [],
  );

  const screenshotElementToClipboard = useCallback(
    async (selection: BrowserElementSelection) => {
      const text = formatElementAttachment(selection);
      const copyElement = getDesktopHost()?.browser?.copyElement;
      const captureElement = getDesktopHost()?.browser?.captureElement;
      const { x, y, width, height } = selection.boundingRect;

      let imageDataUrl: string | undefined;
      if (typeof captureElement === "function" && width > 0 && height > 0) {
        try {
          const dataUrl = await captureElement(browserIdRef.current, { x, y, width, height });
          imageDataUrl = dataUrl ?? undefined;
        } catch (error) {
          console.warn("[browser-pane] capture element for screenshot failed", error);
        }
      }

      const copiedMessage = imageDataUrl
        ? t("workspace.browser.controls.screenshotCopied")
        : t("workspace.browser.controls.elementCopied");

      // Copy via the main process; the renderer's navigator.clipboard rejects
      // with NotAllowedError because focus is inside the guest <webview>.
      if (typeof copyElement === "function") {
        try {
          const ok = await copyElement({ text, imageDataUrl });
          if (ok) {
            toastRef.current?.show(copiedMessage, { variant: "success" });
          } else {
            toastRef.current?.error(t("workspace.browser.controls.screenshotFailed"));
          }
          return;
        } catch (error) {
          console.warn("[browser-pane] copyElement bridge failed", error);
        }
      }

      // Fallback to expo-clipboard (text only) when the bridge is unavailable.
      try {
        await Clipboard.setStringAsync(text);
        toastRef.current?.show(t("workspace.browser.controls.elementCopied"), {
          variant: "success",
        });
      } catch (error) {
        console.warn("[browser-pane] clipboard fallback failed", error);
        toastRef.current?.error(t("workspace.browser.controls.screenshotFailed"));
      }
    },
    [t],
  );

  const handleSelectorResult = useCallback(
    (selection: BrowserElementSelection, mode: "annotate" | "screenshot") => {
      if (mode === "screenshot") {
        void screenshotElementToClipboard(selection);
        return;
      }
      pendingScreenshotRef.current = undefined;
      setPendingSelection(selection);
      void captureElementScreenshot(selection).then((screenshot) => {
        pendingScreenshotRef.current = screenshot;
        return undefined;
      });
    },
    [captureElementScreenshot, screenshotElementToClipboard],
  );

  const submitAnnotation = useCallback(
    (annotation: BrowserElementAnnotation) => {
      const selection = pendingSelection;
      const screenshot = pendingScreenshotRef.current;
      pendingScreenshotRef.current = undefined;
      setPendingSelection(null);
      if (!selection) {
        return;
      }
      addElementAttachment(selection, annotation, screenshot);
    },
    [addElementAttachment, pendingSelection],
  );

  const cancelAnnotation = useCallback(() => {
    pendingScreenshotRef.current = undefined;
    setPendingSelection(null);
  }, []);

  const showSelectorFailure = useCallback(
    (reason: "loading" | "timeout" | "unavailable") => {
      const message =
        reason === "loading"
          ? t("workspace.browser.controls.selectorLoading")
          : t("workspace.browser.controls.selectorFailed");
      toastRef.current?.error(message);
    },
    [t],
  );

  const handleElementSelectorOutcome = useCallback(
    (outcome: ElementSelectorOutcome) => {
      setSelectorMode(null);
      if (outcome.type === "selected") {
        handleSelectorResult(outcome.selection, outcome.mode);
      } else if (outcome.type === "failed") {
        showSelectorFailure(outcome.reason);
      }
    },
    [handleSelectorResult, showSelectorFailure],
  );

  const startElementSelector = useCallback(
    (mode: "annotate" | "screenshot") => {
      if (mode === "annotate" && !workspaceAttachmentScopeKey) {
        showSelectorFailure("unavailable");
        return;
      }
      const webview = webviewRef.current;
      const controller = selectorControllerRef.current;
      if (!webview || !controller) {
        showSelectorFailure("unavailable");
        return;
      }

      const startResult = controller.start({
        webview,
        mode,
        onFinish: handleElementSelectorOutcome,
      });
      if (startResult !== "started") {
        showSelectorFailure(startResult);
        return;
      }

      pendingScreenshotRef.current = undefined;
      setPendingSelection(null);
      setSelectorMode(mode);
    },
    [handleElementSelectorOutcome, showSelectorFailure, workspaceAttachmentScopeKey],
  );

  const cancelElementSelector = useCallback(() => {
    selectorControllerRef.current?.cancel();
    setSelectorMode(null);
  }, []);

  const siteHome = isAgentBrowser || explicitHost ? null : externalSiteHome(currentPageUrl);
  const reconnect = useChromeReconnect(
    profileSlug,
    chromeTab && isPresented ? siteHome : null,
    sharing && mirror?.image && mirror.controlled ? mirror.connectedSite : undefined,
    mirror?.browserName,
  );
  const toggleChrome = useCallback(
    () => changeShare(reconnect?.target),
    [changeShare, reconnect?.target],
  );
  const savedKey = "neko.browser.shortcuts." + profileSlug;
  const activeRoot =
    sharing && mirror?.image && mirror.controlled ? mirror.connectedSite : undefined;
  const toggleAnnotationCrop = useCallback(() => {
    if (activeRoot && mirror?.image)
      setCrop((current) =>
        current?.mode === "annotate"
          ? null
          : { mode: "annotate", image: mirror.image!, site: activeRoot, id: browserId },
      );
  }, [activeRoot, mirror?.image, browserId]);
  const toggleCopyCrop = useCallback(() => {
    if (activeRoot && mirror?.image)
      setCrop((current) =>
        current?.mode === "screenshot"
          ? null
          : { mode: "screenshot", image: mirror.image!, site: activeRoot, id: browserId },
      );
  }, [activeRoot, mirror?.image, browserId]);
  const cropping = crop && crop.id === browserId && activeRoot === crop.site;

  const [pinnedSite, setPinnedSite] = useState<string | null>(null);
  useEffect(() => {
    try {
      setPinnedSite(
        activeRoot && savedSiteRoots(localStorage.getItem(savedKey)).includes(activeRoot)
          ? activeRoot
          : null,
      );
    } catch {
      setPinnedSite(null);
    }
  }, [savedKey, activeRoot]);
  const pinConnectedSite = useCallback(() => {
    if (!activeRoot || externalSiteHome(activeRoot) !== activeRoot) return;
    try {
      const items = savedSiteRoots(localStorage.getItem(savedKey));
      const pinned = items.includes(activeRoot);
      localStorage.setItem(
        savedKey,
        JSON.stringify(
          pinned ? items.filter((item) => item !== activeRoot) : [activeRoot, ...items],
        ),
      );
      setPinnedSite(pinned ? null : activeRoot);
    } catch {
      toastRef.current.error(t("workspace.linkActions.openFailed"));
    }
  }, [savedKey, activeRoot, t]);
  const openSiteHome = useCallback(() => {
    if (!siteHome) return;
    void openExternalUrl(siteHome).catch(() =>
      toastRef.current.error(t("workspace.linkActions.openFailed")),
    );
  }, [siteHome, t]);
  const annotationMarkers = useMemo<BrowserAnnotationMarker[]>(() => {
    if (!currentPageUrl) {
      return [];
    }
    const normalizedCurrent = normalizeWorkspaceBrowserUrl(currentPageUrl);
    const markers: BrowserAnnotationMarker[] = [];
    let index = 0;
    for (const attachment of workspaceAttachments) {
      if (attachment.kind !== "browser_element") {
        continue;
      }
      index += 1;
      if (normalizeWorkspaceBrowserUrl(attachment.attachment.url) !== normalizedCurrent) {
        continue;
      }
      markers.push({ index, selector: attachment.attachment.selector });
    }
    return markers;
  }, [currentPageUrl, workspaceAttachments]);

  const markersKey = useMemo(() => JSON.stringify(annotationMarkers), [annotationMarkers]);
  annotationMarkersRef.current = annotationMarkers;

  useEffect(() => {
    if (!isElectronRuntime()) {
      return;
    }
    const webview = webviewRef.current;
    if (!webview) {
      return;
    }
    if (annotationMarkers.length === 0) {
      clearAnnotationMarkers(webview);
      return;
    }
    applyAnnotationMarkers(webview, annotationMarkers);
    // markersKey captures the marker contents; re-run when they change.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [markersKey, currentPageUrl]);

  const handleToggleElementSelector = useCallback(() => {
    if (selectorActive) {
      cancelElementSelector();
      return;
    }
    startElementSelector("annotate");
  }, [cancelElementSelector, selectorActive, startElementSelector]);

  const handleToggleScreenshot = useCallback(() => {
    if (selectorActive) {
      cancelElementSelector();
      return;
    }
    startElementSelector("screenshot");
  }, [cancelElementSelector, selectorActive, startElementSelector]);

  const handleOpenDevTools = useCallback(() => {
    const currentBrowserId = browserIdRef.current;
    const openDevTools = getDesktopHost()?.browser?.openDevTools;
    if (typeof openDevTools !== "function") {
      console.warn("[browser-pane] openDevTools bridge missing", { browserId: currentBrowserId });
      return;
    }
    void openDevTools(currentBrowserId)
      .then((result) => {
        console.info("[browser-pane] openDevTools result", {
          browserId: currentBrowserId,
          result,
        });
        return undefined;
      })
      .catch((error: unknown) => {
        console.warn("[browser-pane] openDevTools failed", { browserId: currentBrowserId, error });
      });
  }, []);

  const baseIconButtonStyle = useCallback(
    ({ hovered, pressed }: { hovered?: boolean; pressed?: boolean }) => [
      styles.iconButton,
      (hovered || pressed) && styles.iconButtonHovered,
    ],
    [],
  );
  const profileTriggerStyle = useCallback(
    ({ hovered, pressed }: { hovered?: boolean; pressed?: boolean }) => [
      styles.profileTriggerButton,
      (hovered || pressed) && styles.iconButtonHovered,
    ],
    [],
  );
  const backIconButtonStyle = useCallback(
    ({ hovered, pressed }: { hovered?: boolean; pressed?: boolean }) => [
      styles.iconButton,
      (hovered || pressed) && styles.iconButtonHovered,
      !browser?.canGoBack && styles.iconButtonDisabled,
    ],
    [browser?.canGoBack],
  );
  const forwardIconButtonStyle = useCallback(
    ({ hovered, pressed }: { hovered?: boolean; pressed?: boolean }) => [
      styles.iconButton,
      (hovered || pressed) && styles.iconButtonHovered,
      !browser?.canGoForward && styles.iconButtonDisabled,
    ],
    [browser?.canGoForward],
  );
  const annotateIconButtonStyle = useCallback(
    ({ hovered, pressed }: { hovered?: boolean; pressed?: boolean }) => [
      styles.iconButton,
      selectorMode === "annotate" && styles.selectorActiveButton,
      (hovered || pressed) && styles.iconButtonHovered,
    ],
    [selectorMode],
  );
  const screenshotIconButtonStyle = useCallback(
    ({ hovered, pressed }: { hovered?: boolean; pressed?: boolean }) => [
      styles.iconButton,
      selectorMode === "screenshot" && styles.selectorActiveButton,
      (hovered || pressed) && styles.iconButtonHovered,
    ],
    [selectorMode],
  );

  const selectedDeviceSizeId = useMemo(
    () => deviceSizeIdForViewport(browserViewport),
    [browserViewport],
  );
  const isResponsiveDevice = browserViewport.mode === "responsive";

  const handleSelectDeviceSize = useCallback(
    (deviceSizeId: DeviceSizeId) => {
      const preset =
        DEVICE_SIZE_PRESETS.find((candidate) => candidate.id === deviceSizeId) ??
        DEVICE_SIZE_PRESETS[0];
      setBrowserViewport(
        browserId,
        preset.width === null || preset.height === null
          ? RESPONSIVE_BROWSER_VIEWPORT
          : createFixedBrowserViewport(preset.width, preset.height),
      );
    },
    [browserId, setBrowserViewport],
  );

  const webviewHostStyle = useMemo<CSSProperties>(
    () =>
      isResponsiveDevice
        ? {
            display: "flex",
            flex: 1,
            width: "100%",
            height: "100%",
            minHeight: 0,
            background: theme.colors.surface0,
          }
        : {
            // Fixed-size device frame, centered within webviewWrap (see styles).
            display: "flex",
            width: browserViewport.width,
            height: browserViewport.height,
            minHeight: 0,
            background: theme.colors.surface0,
            boxShadow: "0 2px 16px rgba(0,0,0,0.25)",
          },
    [browserViewport, isResponsiveDevice, theme.colors.surface0],
  );

  const webviewWrapStyle = useMemo(
    () => [styles.webviewWrap, !isResponsiveDevice && styles.webviewWrapDeviceFrame],
    [isResponsiveDevice],
  );

  const handleToggleRoutingMode = useCallback(() => {
    if (!proxyState.isRemoteHost) {
      return;
    }
    const nextMode = proxyState.effectiveRoutingMode === "host" ? "local" : "host";
    setBrowserRoutingMode(browserId, nextMode);
  }, [browserId, proxyState.effectiveRoutingMode, proxyState.isRemoteHost, setBrowserRoutingMode]);

  const handleCopyHostAddress = useCallback(() => {
    const record = browserRef.current;
    if (!record?.routingServerId || !/^https?:\/\//i.test(record.url)) return;
    void Clipboard.setStringAsync(`@${record.routingServerId} ${record.url}`).then(
      () => toastRef.current.copied(t("workspace.linkActions.linkCopiedLabel")),
      () => toastRef.current.error(t("workspace.tabs.toasts.copyFailed")),
    );
  }, [t]);

  const handleBrowseLocally = useCallback(() => {
    setBrowserRoutingMode(browserId, "local");
  }, [browserId, setBrowserRoutingMode]);

  const setWebviewHostNode = useCallback((node: HTMLDivElement | null) => {
    webviewHostRef.current = node;
  }, []);

  const setWebviewClipNode = useCallback((node: unknown) => {
    webviewClipRef.current = node instanceof HTMLElement ? node : null;
  }, []);

  if (!isElectronRuntime()) {
    return (
      <View style={styles.unavailableState}>
        <Text style={titleStyle}>{t("workspace.browser.unavailable.title")}</Text>
        <Text style={subtitleStyle}>{t("workspace.browser.unavailable.subtitle")}</Text>
      </View>
    );
  }

  return (
    <View style={styles.container}>
      <View style={styles.chromeRow}>
        {sharing ? (
          <>
            {searching && panelInput && (
              <View style={styles.urlBarWrap}>
                <input
                  ref={searchRef}
                  type="search"
                  maxLength={512}
                  placeholder={t("workspace.browser.controls.chromeFind")}
                  aria-label={t("workspace.browser.controls.chromeFind")}
                  style={fieldStyle}
                  onKeyDown={panelKeyboard}
                />
              </View>
            )}
            {editor && !editor.button && editor.tab === browserId && panelInput && (
              <textarea
                key={editor.id}
                hidden={searching}
                ref={inputRef}
                rows={1}
                style={fieldStyle}
                maxLength={32000}
                defaultValue={editor.text}
                placeholder={t("workspace.browser.controls.chromeEdit")}
                aria-label={t("workspace.browser.controls.chromeEdit")}
                onKeyDown={panelKeyboard}
              />
            )}
            {!searching && (!editor || editor.button) && (
              <Text numberOfLines={1} style={styles.chromeMirrorTitle}>
                {t(chromeLabel).replace("Chrome", mirror?.browserName ?? "Chrome")}
              </Text>
            )}
            {panelInput && !cropping && (
              <>
                <ToolbarButton
                  label={t("workspace.browser.controls.chromeFind")}
                  onPress={toggleFind}
                  style={baseIconButtonStyle}
                >
                  <SearchIcon size={16} color={theme.colors.foregroundMuted} />
                </ToolbarButton>
                <ToolbarButton
                  label={t("workspace.browser.controls.refresh")}
                  onPress={reloadChrome}
                  style={baseIconButtonStyle}
                >
                  <RotateCw size={16} color={theme.colors.foregroundMuted} />
                </ToolbarButton>
              </>
            )}
            {activeRoot &&
              mirror?.image &&
              (["annotate", "screenshot"] as const).map((mode) => {
                const Icon = mode === "annotate" ? MousePointer2 : Camera;
                const active = crop?.mode === mode;
                const label =
                  mode === "annotate"
                    ? t("workspace.browser.controls.annotateElement")
                    : t("workspace.browser.controls.screenshotElement");
                return (
                  <ToolbarButton
                    key={mode}
                    active={active}
                    disabled={mode === "annotate" && !workspaceAttachmentScopeKey}
                    label={active ? t("workspace.browser.controls.cancelSelector") : label}
                    onPress={mode === "annotate" ? toggleAnnotationCrop : toggleCopyCrop}
                    style={baseIconButtonStyle}
                  >
                    <Icon
                      size={16}
                      color={active ? theme.colors.accent : theme.colors.foregroundMuted}
                    />
                  </ToolbarButton>
                );
              })}
            {activeRoot ? (
              <ToolbarButton
                label={t(
                  pinnedSite === activeRoot
                    ? "workspace.browser.controls.unpinSite"
                    : "workspace.browser.controls.pinSite",
                  { site: new URL(activeRoot).hostname },
                )}
                onPress={pinConnectedSite}
                style={baseIconButtonStyle}
              >
                <Bookmark
                  size={16}
                  color={theme.colors.foreground}
                  fill={pinnedSite === activeRoot ? theme.colors.foreground : "none"}
                />
              </ToolbarButton>
            ) : null}
            <ToolbarButton
              label={t("workspace.browser.controls.chromeStop")}
              onPress={toggleChrome}
              style={baseIconButtonStyle}
            >
              <ScreenShareOff size={16} color={theme.colors.foreground} />
            </ToolbarButton>
          </>
        ) : (
          <>
            <View style={styles.chromeLeft}>
              <ToolbarButton
                label={t("workspace.browser.controls.back")}
                disabled={!browser?.canGoBack}
                onPress={handleBack}
                style={backIconButtonStyle}
              >
                <ArrowLeft size={16} color={theme.colors.foregroundMuted} />
              </ToolbarButton>
              <ToolbarButton
                label={t("workspace.browser.controls.forward")}
                disabled={!browser?.canGoForward}
                onPress={handleForward}
                style={forwardIconButtonStyle}
              >
                <ArrowRight size={16} color={theme.colors.foregroundMuted} />
              </ToolbarButton>
              <ToolbarButton
                label={
                  browser?.isLoading
                    ? t("workspace.browser.controls.stopLoading")
                    : t("workspace.browser.controls.refresh")
                }
                onPress={handleRefresh}
                style={baseIconButtonStyle}
              >
                <RotateCw size={16} color={theme.colors.foregroundMuted} />
              </ToolbarButton>
            </View>
            {(proxyState.isRemoteHost || explicitHost) && !isAgentBrowser ? (
              <BrowserRoutingButton
                serverId={routingServerId}
                state={proxyState}
                style={baseIconButtonStyle}
                onToggle={handleToggleRoutingMode}
                onCopyHostAddress={explicitHost ? handleCopyHostAddress : undefined}
              />
            ) : null}
            <View style={styles.urlBarWrap}>
              <TextInput
                accessibilityLabel={t("workspace.browser.controls.browserUrl")}
                autoCapitalize="none"
                autoCorrect={false}
                onFocus={handleUrlBarFocus}
                onSubmitEditing={handleSubmitUrlBar}
                placeholder={t("workspace.browser.controls.enterUrl")}
                ref={urlInputRef}
                style={urlInputStyle}
                initialValue={urlBarText}
                resetKey={urlBarText}
              />
            </View>
            {!isAgentBrowser ? (
              <ProfileSelector
                selectedSlug={profileSlug}
                catalog={catalog.data ?? []}
                triggerStyle={profileTriggerStyle}
                onSelect={selectProfile}
                refresh={refreshProfiles}
              />
            ) : null}
            <View style={styles.chromeRight}>
              {chromeTab && !selectorActive && (
                <SiteMenu
                  profile={profileSlug}
                  key={savedKey}
                  savedKey={savedKey}
                  siteHome={siteHome}
                  baseIconButtonStyle={baseIconButtonStyle}
                  changeShare={changeShare}
                  navigate={navigate}
                  showExtension={showExtension}
                />
              )}
              {siteHome && (
                <ToolbarButton
                  label={t("workspace.browser.controls.openSiteHome", { site: siteHome })}
                  onPress={openSiteHome}
                  style={baseIconButtonStyle}
                >
                  <ExternalLink size={16} color={theme.colors.foregroundMuted} />
                </ToolbarButton>
              )}
              <DeviceSizeMenu
                selectedId={selectedDeviceSizeId}
                onSelect={handleSelectDeviceSize}
                triggerStyle={baseIconButtonStyle}
              />
              <ToolbarButton
                label={t("workspace.browser.controls.openDevTools")}
                onPress={handleOpenDevTools}
                style={baseIconButtonStyle}
              >
                <Wrench size={16} color={theme.colors.foregroundMuted} />
              </ToolbarButton>
              <ToolbarButton
                label={
                  selectorMode === "annotate"
                    ? t("workspace.browser.controls.cancelSelector")
                    : t("workspace.browser.controls.annotateElement")
                }
                active={selectorMode === "annotate"}
                onPress={handleToggleElementSelector}
                style={annotateIconButtonStyle}
              >
                <MousePointer2
                  size={16}
                  color={
                    selectorMode === "annotate" ? theme.colors.accent : theme.colors.foregroundMuted
                  }
                />
              </ToolbarButton>
              <ToolbarButton
                label={
                  selectorMode === "screenshot"
                    ? t("workspace.browser.controls.cancelSelector")
                    : t("workspace.browser.controls.screenshotElement")
                }
                active={selectorMode === "screenshot"}
                onPress={handleToggleScreenshot}
                style={screenshotIconButtonStyle}
              >
                <Camera
                  size={16}
                  color={
                    selectorMode === "screenshot"
                      ? theme.colors.accent
                      : theme.colors.foregroundMuted
                  }
                />
              </ToolbarButton>
            </View>
          </>
        )}
      </View>
      {reconnect && !selectorActive ? (
        <View style={styles.reconnectRow}>
          <Text numberOfLines={1} style={styles.chromeMirrorTitle}>
            {reconnect.host}
          </Text>
          <Button size="sm" variant="secondary" onPress={toggleChrome}>
            {t("workspace.browser.controls.chromeReconnect").replace("Chrome", reconnect.target)}
          </Button>
          <Button size="sm" variant="ghost" onPress={reconnect.forget}>
            {t("workspace.browser.controls.chromeForget")}
          </Button>
        </View>
      ) : null}
      {(!isAgentBrowser && catalog.error) || browser?.lastError ? (
        <View style={styles.errorRow}>
          <Text numberOfLines={1} style={errorTextStyle}>
            {browser?.lastError ?? t("workspace.browser.profiles.loadFailed")}
          </Text>
          {!isAgentBrowser && !browser?.lastError && catalog.error ? (
            <Button variant="ghost" size="sm" onPress={refreshProfiles}>
              {t("common.actions.retry")}
            </Button>
          ) : null}
        </View>
      ) : null}
      <View
        ref={setWebviewClipNode}
        style={webviewWrapStyle}
        testID={`browser-webview-clip-${browserId}`}
      >
        {proxyState.kind === "ready" || isAgentBrowser ? (
          <>
            {createElement("div", {
              ref: setWebviewHostNode,
              style: sharing
                ? { ...webviewHostStyle, visibility: "hidden", pointerEvents: "none" }
                : webviewHostStyle,
            })}
            {sharing && (
              <View style={styles.chromeMirror}>
                {crop && cropping && (
                  <MirrorCrop
                    key={crop.mode}
                    image={crop.image}
                    color={theme.colors.accent}
                    alt={t(chromeLabel)}
                    onCrop={finishCrop}
                  />
                )}
                {!cropping &&
                  (mirror?.image ? (
                    createElement("img", {
                      ref: panelImage,
                      tabIndex: panelInput ? 0 : undefined,
                      onKeyDown: panelKeyboard,
                      src: mirror.image,
                      draggable: false,
                      onClick: panelInput
                        ? (e: React.MouseEvent<HTMLImageElement>) => sendPanelInput(e)
                        : undefined,
                      onWheel: panelInput
                        ? (e: React.WheelEvent<HTMLImageElement>) => {
                            if (e.ctrlKey || !e.deltaY) return;
                            e.stopPropagation();
                            const magnitude = Math.min(
                              1200,
                              Math.max(100, Math.abs(e.deltaY) * (e.deltaMode ? 40 : 1)),
                            );
                            sendPanelInput(e, Math.sign(e.deltaY) * magnitude);
                          }
                        : undefined,
                      alt: t(
                        mirror?.controlled
                          ? "workspace.browser.controls.chromeConnected"
                          : "workspace.browser.controls.chromeView",
                      ),
                      style: { objectFit: "contain", height: "100%", width: "100%" },
                    })
                  ) : (
                    <View style={styles.chromeWait}>
                      <Text style={subtitleStyle}>
                        {t("workspace.browser.controls.chromeWaiting").replace(
                          "Chrome",
                          mirror?.browserName ?? "Chrome",
                        )}
                      </Text>
                      {mirror?.code && (
                        <Text style={styles.chromeCode}>Neko Agent · {mirror.code}</Text>
                      )}
                      <Pressable accessibilityRole="button" onPress={showExtension}>
                        <Text style={styles.chromeLink}>
                          {t("workspace.browser.controls.chromeFolder")}
                        </Text>
                      </Pressable>
                    </View>
                  ))}
              </View>
            )}
            {pendingSelection ? (
              <BrowserElementAnnotationCard
                anchor={webviewClipRef.current}
                selection={pendingSelection}
                onSubmit={submitAnnotation}
                onCancel={cancelAnnotation}
              />
            ) : null}
          </>
        ) : (
          <BrowserProxyStatusPanel
            state={proxyState}
            onBrowseLocally={explicitHost ? undefined : handleBrowseLocally}
          />
        )}
      </View>
    </View>
  );
}

function BrowserElementAnnotationCard({
  anchor,
  selection,
  onSubmit,
  onCancel,
}: {
  anchor: HTMLElement | null;
  selection: BrowserElementSelection;
  onSubmit: (annotation: BrowserElementAnnotation) => void;
  onCancel: () => void;
}) {
  const { t } = useTranslation();
  const bounds = useElementBounds(anchor);
  const [comment, setComment] = useState("");
  const commentRef = useRef(comment);
  commentRef.current = comment;

  const handleSubmit = useCallback(() => {
    onSubmit({ comment: commentRef.current });
  }, [onSubmit]);

  useEffect(() => {
    const handleKeyDown = (event: KeyboardEvent) => {
      if (event.key === "Escape") {
        event.preventDefault();
        event.stopPropagation();
        onCancel();
        return;
      }
      if (event.key === "Enter" && (event.metaKey || event.ctrlKey)) {
        event.preventDefault();
        event.stopPropagation();
        handleSubmit();
      }
    };
    window.addEventListener("keydown", handleKeyDown, true);
    return () => {
      window.removeEventListener("keydown", handleKeyDown, true);
    };
  }, [handleSubmit, onCancel]);

  const elementText = truncateText(selection.text.trim().replace(/\s+/g, " "), 60);
  const elementLabel = elementText ? `${selection.tag} · ${elementText}` : selection.tag;

  if (!bounds) {
    return null;
  }

  return createPortal(
    <View style={[styles.annotationOverlay, bounds]} pointerEvents="box-none">
      <View style={styles.annotationCard}>
        <View style={styles.annotationHeader}>
          <Text numberOfLines={1} style={styles.annotationTitle}>
            {t("workspace.browser.annotate.title")}
          </Text>
          <Pressable
            accessibilityRole="button"
            accessibilityLabel={t("workspace.browser.annotate.cancel")}
            onPress={onCancel}
            style={styles.annotationCloseButton}
          >
            <ThemedCloseIcon size={16} uniProps={iconForegroundMutedMapping} />
          </Pressable>
        </View>
        <Text numberOfLines={1} style={styles.annotationElement}>
          {elementLabel}
        </Text>
        <FormTextInput
          accessibilityLabel={t("workspace.browser.annotate.placeholder")}
          autoFocus
          multiline
          numberOfLines={3}
          onChangeText={setComment}
          placeholder={t("workspace.browser.annotate.placeholder")}
          initialValue={comment}
        />
        <View style={styles.annotationActions}>
          <Button variant="ghost" onPress={onCancel}>
            {t("workspace.browser.annotate.cancel")}
          </Button>
          <Button variant="default" onPress={handleSubmit}>
            {t("workspace.browser.annotate.submit")}
          </Button>
        </View>
      </View>
    </View>,
    getOverlayRoot(),
  );
}

const ThemedCloseIcon = withUnistyles(X);
const iconForegroundMutedMapping = (theme: { colors: { foregroundMuted: string } }) => ({
  color: theme.colors.foregroundMuted,
});

const styles = StyleSheet.create((theme) => ({
  container: {
    flex: 1,
    minHeight: 0,
    backgroundColor: theme.colors.surface0,
  },
  reconnectRow: {
    flexDirection: "row",
    flexWrap: "wrap",
    alignItems: "center",
    padding: theme.spacing[2],
    gap: theme.spacing[1],
    backgroundColor: theme.colors.surface0,
    borderBottomWidth: 1,
    borderBottomColor: theme.colors.border,
  },
  chromeRow: {
    height: WORKSPACE_SECONDARY_HEADER_HEIGHT,
    flexDirection: "row",
    alignItems: "center",
    gap: theme.spacing[2],
    paddingHorizontal: theme.spacing[2],
    borderBottomWidth: 1,
    borderBottomColor: theme.colors.border,
    backgroundColor: theme.colors.surface0,
  },
  chromeLeft: {
    flexDirection: "row",
    alignItems: "center",
    gap: theme.spacing[1],
    flexShrink: 0,
  },
  chromeRight: {
    flexDirection: "row",
    alignItems: "center",
    gap: theme.spacing[1],
    flexShrink: 0,
  },
  iconButton: {
    width: 28,
    height: 28,
    borderRadius: theme.borderRadius.md,
    alignItems: "center",
    justifyContent: "center",
  },
  profileTriggerButton: {
    minWidth: 28,
    height: 28,
    paddingHorizontal: theme.spacing[1.5],
    borderRadius: theme.borderRadius.md,
    alignItems: "center",
    justifyContent: "center",
  },
  selectorActiveButton: {
    backgroundColor: `${String(theme.colors.accent)}20`,
  },
  iconButtonHovered: {
    backgroundColor: theme.colors.surface2,
  },
  iconButtonDisabled: {
    opacity: 0.45,
  },
  urlBarWrap: {
    flex: 1,
    minWidth: 0,
    height: 28,
    borderRadius: theme.borderRadius.md,
    paddingHorizontal: theme.spacing[2],
    flexDirection: "row",
    alignItems: "center",
    backgroundColor: theme.colors.surface1,
    borderWidth: 1,
    borderColor: theme.colors.border,
  },
  urlInput: {
    flex: 1,
    minWidth: 0,
    fontSize: theme.fontSize.base,
    paddingVertical: 0,
    paddingHorizontal: 0,
  },
  errorRow: {
    flexDirection: "row",
    alignItems: "center",
    gap: theme.spacing[2],
    paddingHorizontal: theme.spacing[2],
    paddingVertical: theme.spacing[1],
    borderBottomWidth: 1,
    borderBottomColor: theme.colors.border,
    backgroundColor: theme.colors.surface0,
  },
  metaError: {
    flex: 1,
    fontSize: theme.fontSize.sm,
  },
  chromeWait: { alignItems: "center", gap: 12 },
  chromeCode: { color: theme.colors.foreground },
  chromeLink: { color: theme.colors.foreground, textDecorationLine: "underline" },
  chromeMirrorTitle: { flex: 1, color: theme.colors.foreground },
  chromeMirror: {
    position: "absolute",
    inset: 0,
    alignItems: "center",
    justifyContent: "center",
    paddingHorizontal: 8,
    backgroundColor: theme.colors.surface0,
  },
  webviewWrap: {
    flex: 1,
    minHeight: 0,
    overflow: "hidden",
  },
  // When a fixed device size is active, center the framed webview both axes over
  // a muted backdrop instead of left-aligning it.
  webviewWrapDeviceFrame: {
    alignItems: "center",
    justifyContent: "center",
    backgroundColor: theme.colors.surface1,
    padding: theme.spacing[3],
  },
  deviceTrigger: {
    flexDirection: "row",
    alignItems: "center",
    gap: theme.spacing[1],
  },
  toolbarTooltipText: {
    fontSize: theme.fontSize.sm,
    color: theme.colors.popoverForeground,
  },
  annotationOverlay: {
    position: "absolute",
    zIndex: 1,
    padding: theme.spacing[3],
    alignItems: "center",
    justifyContent: "flex-end",
  },
  annotationCard: {
    width: "100%",
    maxWidth: 420,
    gap: theme.spacing[2],
    padding: theme.spacing[3],
    borderRadius: theme.borderRadius.lg,
    borderWidth: 1,
    borderColor: theme.colors.border,
    backgroundColor: theme.colors.surface0,
    shadowColor: "#000",
    shadowOpacity: 0.18,
    shadowRadius: 16,
    shadowOffset: { width: 0, height: 6 },
  },
  annotationHeader: {
    flexDirection: "row",
    alignItems: "center",
    justifyContent: "space-between",
    gap: theme.spacing[2],
  },
  annotationTitle: {
    flex: 1,
    fontSize: theme.fontSize.base,
    fontWeight: "600",
    color: theme.colors.foreground,
  },
  annotationCloseButton: {
    width: 24,
    height: 24,
    alignItems: "center",
    justifyContent: "center",
    borderRadius: theme.borderRadius.md,
  },
  annotationElement: {
    fontSize: theme.fontSize.sm,
    color: theme.colors.foregroundMuted,
    marginBottom: theme.spacing[2],
  },
  annotationActions: {
    flexDirection: "row",
    justifyContent: "flex-end",
    gap: theme.spacing[2],
  },
  unavailableState: {
    flex: 1,
    alignItems: "center",
    justifyContent: "center",
    padding: 24,
    gap: 8,
  },
  unavailableTitle: {
    fontSize: theme.fontSize.base,
    fontWeight: "600",
  },
  unavailableSubtitle: {
    fontSize: theme.fontSize.sm,
  },
  routingIconFrame: {
    position: "relative",
    width: 18,
    height: 18,
    alignItems: "center",
    justifyContent: "center",
  },
  routingDotHalo: {
    position: "absolute",
    right: -2,
    bottom: -2,
    width: STATUS_INDICATOR_FILLED_DOT_SIZE + 3,
    height: STATUS_INDICATOR_FILLED_DOT_SIZE + 3,
    borderRadius: theme.borderRadius.full,
    alignItems: "center",
    justifyContent: "center",
  },
  routingDotHaloRest: {
    backgroundColor: theme.colors.surface0,
  },
  routingDotHaloHovered: {
    backgroundColor: theme.colors.surface2,
  },
  routingDot: {
    width: STATUS_INDICATOR_FILLED_DOT_SIZE,
    height: STATUS_INDICATOR_FILLED_DOT_SIZE,
    borderRadius: theme.borderRadius.full,
  },
  routingDotReady: {
    backgroundColor: theme.colors.statusDotSuccess,
  },
  routingDotPending: {
    backgroundColor: theme.colors.statusDotWarning,
  },
  routingDotError: {
    backgroundColor: theme.colors.statusDotDanger,
  },
  proxyStatusContainer: {
    flex: 1,
    alignItems: "center",
    justifyContent: "center",
    padding: theme.spacing[6],
    backgroundColor: theme.colors.surface0,
  },
  proxyConnectingCard: {
    alignItems: "center",
    gap: theme.spacing[3],
  },
  proxyConnectingRow: {
    flexDirection: "row",
    alignItems: "center",
    gap: theme.spacing[2],
  },
  proxyConnectingText: {
    fontSize: theme.fontSize.base,
    color: theme.colors.foregroundMuted,
  },
  proxyAlertFrame: {
    width: "100%",
    maxWidth: 420,
  },
}));
