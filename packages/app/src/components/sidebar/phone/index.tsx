import Server from "lucide-react-native/icons/server";
import X from "lucide-react-native/icons/x";
import { memo, useCallback, useMemo, useRef, useState, type ReactNode } from "react";
import { useTranslation } from "react-i18next";
import { Text, View } from "react-native";
import { StyleSheet, withUnistyles } from "react-native-unistyles";
import { NekoLogo } from "@/components/icons/neko-logo";
import { SidebarDisplayPreferencesMenu } from "@/components/sidebar/display-preferences/menu";
import { SidebarHostPicker } from "@/components/sidebar/sidebar-host-picker";
import {
  SidebarListBottomInsetsProvider,
  type SidebarListBottomInsets,
} from "@/components/sidebar/sidebar-list-scroll";
import { leadingLineGap, sidebarMetrics } from "@/components/sidebar/sidebar-metrics";
import { SidebarSectionRule } from "@/components/sidebar/sidebar-section-header";
import { iconSizeFor } from "@/components/ui/control-geometry";
import { FloatingCapsule } from "@/components/ui/floating-action-button";
import { FLOATING_CONTROL_SIZE, FLOATING_RAIL } from "@/components/ui/floating-control";
import { useIconButtonChromeGlyphSize } from "@/components/ui/icon-button-chrome";
import { foregroundIconColorMapping } from "@/components/ui/icon-color";
import { ToolbarButton } from "@/components/ui/pane-content-toolbar";
import { useIsDefaultSidebarViewShown } from "@/plugins/sidebar-view";
import { useViewportSnapshot } from "@/shell-layout/viewport-context";
import { shownSidebarItems, useSidebarArrangement, type PluginSidebarNavItem } from "@/sidebar-nav";
import {
  UsageSidebarItemView,
  UsageSidebarRoot,
  useUsageInSidebar,
  useUsageSidebarItemState,
  type UsageSidebarItemState,
} from "@/usage";
import {
  PhoneFloatingControls,
  phoneFloatingControlsInsets,
  type PhoneMoreActions,
} from "./internal/floating-controls";
import { PhonePluginsGroup } from "./internal/plugins-group";

export type { PhoneMoreActions };

const NO_BOTTOM_INSETS: SidebarListBottomInsets = { list: 0, toasts: 0 };
const ThemedServer = withUnistyles(Server);
const ThemedX = withUnistyles(X);

/**
 * The phone sidebar's chrome around its list: what leads the list (the Neko mark, the plugin
 * items, and an optional pointer close button), and the controls floating over the list's bottom
 * (Search, Settings, More, and New workspace). `children` renders the list with what leads it;
 * the list leaves room at its end for the controls. When `enabled` is false, the wrapper providers
 * stay mounted so the sidebar list keeps its tree identity across compact <-> wide transitions.
 */
export const PhoneSidebarChrome = memo(function PhoneSidebarChrome({
  enabled = true,
  showCloseButton = false,
  actions,
  children,
}: {
  enabled?: boolean;
  showCloseButton?: boolean;
  actions: PhoneMoreActions;
  /** Renders the list, led by `top`, or what a plugin puts in the list's place, under `top`. */
  children: (top: ReactNode) => ReactNode;
}) {
  const { safeArea } = useViewportSnapshot();
  const { arrangement } = useSidebarArrangement("compact");
  const isDefaultSidebarView = useIsDefaultSidebarViewShown();
  const { inSidebar } = useUsageInSidebar();
  const usageState = useUsageSidebarItemState(enabled && inSidebar);
  const usageStrip = inSidebar && usageState.kind !== "entry" ? usageState : null;
  const plugins = useMemo(() => shownSidebarItems(arrangement.plugins), [arrangement.plugins]);
  const bottomInsets = useMemo<SidebarListBottomInsets>(
    () => (enabled ? phoneFloatingControlsInsets(safeArea.bottom) : NO_BOTTOM_INSETS),
    [enabled, safeArea.bottom],
  );
  const listTop = useMemo(
    () =>
      enabled ? (
        <PhoneListTopView
          plugins={plugins}
          showCloseButton={showCloseButton}
          rightInset={safeArea.right}
          actions={actions}
          usageStrip={usageStrip}
        />
      ) : undefined,
    [actions, enabled, plugins, safeArea.right, showCloseButton, usageStrip],
  );
  return (
    <UsageSidebarRoot>
      <SidebarListBottomInsetsProvider insets={bottomInsets}>
        {children(listTop)}
      </SidebarListBottomInsetsProvider>
      {enabled ? (
        <PhoneFloatingControls
          more={arrangement.more}
          actions={actions}
          bottomSafeArea={safeArea.bottom}
          showStandaloneUsage={usageStrip === null}
          scrimOverhang={isDefaultSidebarView ? undefined : 0}
        />
      ) : null}
    </UsageSidebarRoot>
  );
});

/**
 * The top line's fixed frame: matches `FLOATING_CONTROL_SIZE` so the inline top-right capsule sits
 * flush in the line and stays vertically centred with the Neko lockup.
 */
const TOP_LINE_HEIGHT = FLOATING_CONTROL_SIZE;

const LOCKUP_HEIGHT = 22;

function PhoneHostsButton({
  onAddHost,
  onManageHosts,
  onOpenHostSettings,
}: Pick<PhoneMoreActions, "onAddHost" | "onManageHosts" | "onOpenHostSettings">) {
  const { t } = useTranslation();
  const [open, setOpen] = useState(false);
  const triggerRef = useRef<View | null>(null);
  const glyphSize = useIconButtonChromeGlyphSize("floating", true);
  const hostsLabel = t("sidebar.actions.hosts");
  const openHosts = useCallback(() => setOpen(true), []);

  return (
    <SidebarHostPicker
      label={hostsLabel}
      open={open}
      onOpenChange={setOpen}
      anchorRef={triggerRef}
      onAddHost={onAddHost}
      onManageHosts={onManageHosts}
      onOpenHostSettings={onOpenHostSettings}
    >
      <View ref={triggerRef} collapsable={false}>
        <ToolbarButton
          size="floating"
          compact
          label={hostsLabel}
          onPress={openHosts}
          testID="sidebar-hosts-trigger"
        >
          <ThemedServer size={glyphSize} uniProps={foregroundIconColorMapping} />
        </ToolbarButton>
      </View>
    </SidebarHostPicker>
  );
}

/**
 * The top line (Neko lockup on the 16pt left rail and the non-floating display/hosts capsule —
 * plus pointer close button inside the capsule when `showCloseButton` is set — on the right rail),
 * then the Usage summary strip when enabled in the sidebar, then the Plugins group, then the rule
 * above the list. The first section bar follows the line as it follows a section.
 */
export const PhoneListTopView = memo(function PhoneListTopView({
  plugins,
  showCloseButton = false,
  rightInset,
  actions,
  usageStrip,
}: {
  plugins: readonly PluginSidebarNavItem[];
  showCloseButton?: boolean;
  rightInset: number;
  actions: PhoneMoreActions;
  usageStrip: UsageSidebarItemState | null;
}) {
  const { t } = useTranslation();
  const glyphSize = useIconButtonChromeGlyphSize("floating", true);
  const showDisplayMenu = useIsDefaultSidebarViewShown();
  const hasPlugins = plugins.length > 0;
  return (
    <View>
      <View style={styles.leadingLine}>
        <View style={styles.closeLine(rightInset)}>
          <View style={styles.logoSlot} aria-hidden testID="sidebar-phone-logo">
            <NekoLogo size={LOCKUP_HEIGHT} />
            <Text style={styles.brandName} numberOfLines={1}>
              Neko
            </Text>
          </View>
          <FloatingCapsule
            floating={false}
            style={styles.topCapsule}
            testID="sidebar-phone-top-capsule"
          >
            {showDisplayMenu ? <SidebarDisplayPreferencesMenu variant="capsule" /> : null}
            <PhoneHostsButton
              onAddHost={actions.onAddHost}
              onManageHosts={actions.onManageHosts}
              onOpenHostSettings={actions.onOpenHostSettings}
            />
            {showCloseButton ? (
              <ToolbarButton
                size="floating"
                compact
                label={t("sidebar.actions.closeSidebar")}
                onPress={actions.closeSidebar}
                testID="sidebar-close"
                nativeID="sidebar-close"
              >
                <ThemedX size={glyphSize} uniProps={foregroundIconColorMapping} />
              </ToolbarButton>
            ) : null}
          </FloatingCapsule>
        </View>
      </View>
      {usageStrip ? (
        <View style={styles.usageStrip}>
          <UsageSidebarItemView state={usageStrip} />
        </View>
      ) : null}
      {hasPlugins ? (
        <PhonePluginsGroup items={plugins} ruled={false} onBeforeNavigate={actions.closeSidebar} />
      ) : null}
      {hasPlugins ? <SidebarSectionRule testID="sidebar-nav-separator" /> : null}
    </View>
  );
});

const styles = StyleSheet.create((theme) => ({
  leadingLine: {
    paddingTop: theme.spacing[2],
    marginBottom: leadingLineGap(TOP_LINE_HEIGHT, iconSizeFor("md")),
  },
  closeLine: (rightInset: number) => ({
    height: TOP_LINE_HEIGHT,
    flexDirection: "row",
    alignItems: "center",
    justifyContent: "space-between",
    gap: theme.spacing[2],
    paddingLeft: theme.spacing[4],
    paddingRight: FLOATING_RAIL + rightInset,
  }),
  logoSlot: {
    flexDirection: "row",
    alignItems: "center",
    gap: theme.spacing[1],
    flexShrink: 1,
    minWidth: 0,
    overflow: "hidden",
  },
  brandName: {
    flexShrink: 1,
    color: theme.colors.foreground,
    fontSize: theme.fontSize.base,
    fontWeight: theme.fontWeight.semibold,
  },
  topCapsule: {
    flexShrink: 0,
  },
  usageStrip: {
    paddingHorizontal: theme.spacing[2],
    paddingTop: theme.spacing[1],
    paddingBottom: sidebarMetrics(theme.fontSize.base).itemGap,
  },
}));
