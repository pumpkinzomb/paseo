import { SearchField } from "@/components/ui/search-field";
import { resolveExplicitHostAddress } from "@/desktop/browser/explicit-host-address";
import { browserPreviewHosts } from "@/desktop/browser/preview-hosts";
import { useHosts } from "@/runtime/host-runtime";
import { isLoopbackBrowserUrl } from "@/desktop/browser/proxy/internal/classify";
import {
  memo,
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
  type ComponentType,
  type ReactElement,
  type ReactNode,
} from "react";
import {
  Pressable,
  ScrollView,
  Text,
  View,
  type LayoutChangeEvent,
  type PressableStateCallbackType,
} from "react-native";
import { useTranslation } from "react-i18next";
import File from "lucide-react-native/icons/file";
import Globe from "lucide-react-native/icons/globe";
import Pencil from "lucide-react-native/icons/pencil";
import Plus from "lucide-react-native/icons/plus";
import { StyleSheet, withUnistyles } from "react-native-unistyles";
import { useWorkspaceFileSearch } from "@/command-center/workspace-file-search";
import {
  openArchivedAgentInTab,
  showAllArchivedAgents,
  useArchivedAgentsLauncher,
  type ArchivedAgent,
} from "@/archived-agents";
import { getCommandCenterIcon } from "@/command-center/icon";
import { useProviderIcon } from "@/components/provider-icons";
import { TerminalProfileIcon } from "@/components/terminal-profile-icon";
import { Shortcut } from "@/components/ui/shortcut";
import { isWeb } from "@/constants/platform";
import { useShortcutKeys } from "@/keyboard";
import { useActionHandler, useActionScope } from "@/actions";
import { usePaneContext, usePaneFocus } from "@/panels/pane-context";
import {
  resolveExplorerLaunchInput,
  selectExplorerLaunchResult,
  selectExplorerNewTabShortcuts,
} from "./explorer-new-tab-input";
import { definePanel, type PanelIconProps } from "@/panels/panel-registry";
import {
  createWorkspaceFileTabTarget,
  normalizeWorkspaceFileLocation,
} from "@/workspace/file-open";
import { ICON_SIZE, SPACING, type Theme } from "@/styles/theme";
import { formatCompactTimeAgo } from "@/utils/time";
import {
  useNewTabLauncher,
  useWorkspaceTabLaunchCatalog,
  type WorkspaceTabLaunchGroup,
  type WorkspaceTabLaunchItem,
} from "@/workspace-tabs/launcher";

const ThemedPlus = withUnistyles(Plus);
const ThemedPencil = withUnistyles(Pencil);
const ThemedFile = withUnistyles(File);
const ThemedGlobe = withUnistyles(Globe);
const mutedColorMapping = (theme: Theme) => ({ color: theme.colors.foregroundMuted });
const extraMutedColorMapping = (theme: Theme) => ({
  color: theme.colors.foregroundExtraMuted,
});
/** Every launcher row leads with the same glyph box so labels share one rail. */
const LAUNCHER_ICON_SIZE = ICON_SIZE.md;
const LAUNCHER_MAX_WIDTH = 380;
const EXPLORER_TILE_WRAP_WIDTH = 274;
/** Cap top centering inset so launchers + up to 3 archived agent rows stay visible in an 800px window. */
const MAX_TOP_SPACER_HEIGHT = SPACING[16];
const EDIT_PROFILES_HIT_SIZE = ICON_SIZE.xs + SPACING[2];
const ROW_DATA_SET = { newTabLauncherRow: "true" };
const ROW_SELECTOR = '[data-new-tab-launcher-row="true"]';

function LauncherIcon({
  Icon,
  color = "",
}: {
  Icon: ComponentType<PanelIconProps>;
  color?: string;
}) {
  return <Icon size={LAUNCHER_ICON_SIZE} color={color} />;
}

const ThemedLauncherIcon = withUnistyles(LauncherIcon);

function LauncherShortcut({ actionId }: { actionId: string }): ReactElement | null {
  const keys = useShortcutKeys(actionId);
  return keys ? <Shortcut chord={keys} /> : null;
}

const NEW_TAB_PANEL_ACTIONS = [
  "paseo/workspace.tab.target.agent",
  "paseo/workspace.terminal.new",
  "paseo/workspace.tab.target.browser",
  "paseo/workspace.tab.target.changes",
  "paseo/workspace.tab.target.files",
] as const;

function launcherForAction(
  actionId: string,
  itemsById: ReadonlyMap<string, WorkspaceTabLaunchItem>,
): WorkspaceTabLaunchItem | undefined {
  switch (actionId) {
    case "paseo/workspace.tab.target.agent":
      return itemsById.get("agent");
    case "paseo/workspace.terminal.new":
      return itemsById.get("terminal");
    case "paseo/workspace.tab.target.browser":
      return itemsById.get("browser");
    case "paseo/workspace.tab.target.changes":
      return itemsById.get("changes") ?? itemsById.get("diff");
    case "paseo/workspace.tab.target.files":
      return itemsById.get("files");
    default:
      return undefined;
  }
}

function rowStyle({
  pressed,
  hovered = false,
  focused = false,
}: PressableStateCallbackType & { hovered?: boolean; focused?: boolean }) {
  return [
    styles.row,
    (hovered || focused) && styles.rowHovered,
    focused && styles.rowFocused,
    pressed && styles.rowPressed,
  ];
}

function editProfilesStyle({ pressed, hovered }: PressableStateCallbackType) {
  return [styles.editProfiles, (hovered || pressed) && styles.editProfilesHovered];
}

function showAllStyle({ pressed, hovered }: PressableStateCallbackType) {
  return [styles.showAll, (hovered || pressed) && styles.showAllHovered];
}

function EditProfilesButton({ label, onPress }: { label: string; onPress: () => void }) {
  return (
    <Pressable
      accessibilityRole="button"
      accessibilityLabel={label}
      onPress={onPress}
      style={editProfilesStyle}
      testID="workspace-new-tab-edit-terminal-profiles"
    >
      <View style={styles.editProfilesGlyph}>
        <ThemedPencil size={ICON_SIZE.xs} uniProps={extraMutedColorMapping} />
      </View>
    </Pressable>
  );
}

function ShowAllArchivedButton({ label, onPress }: { label: string; onPress: () => void }) {
  return (
    <Pressable
      accessibilityRole="button"
      accessibilityLabel={label}
      onPress={onPress}
      style={showAllStyle}
      testID="workspace-new-tab-archived-show-all"
    >
      {({ hovered, pressed }) => (
        <Text style={[styles.showAllText, (hovered || pressed) && styles.showAllTextHovered]}>
          {label}
        </Text>
      )}
    </Pressable>
  );
}

function NewTabRow({
  label,
  leading,
  trailing,
  disabled = false,
  onPress,
  testID,
}: {
  label: string;
  leading: ReactNode;
  trailing?: ReactNode;
  disabled?: boolean;
  onPress: () => void;
  testID: string;
}) {
  return (
    <Pressable
      accessibilityRole="button"
      accessibilityLabel={label}
      dataSet={ROW_DATA_SET}
      disabled={disabled}
      onPress={onPress}
      style={rowStyle}
      tabIndex={-1}
      testID={testID}
    >
      {leading}
      <Text numberOfLines={1} style={styles.rowLabel}>
        {label}
      </Text>
      {trailing}
    </Pressable>
  );
}

function LauncherRow({ item, tile = false }: { item: WorkspaceTabLaunchItem; tile?: boolean }) {
  const { tabId } = usePaneContext();
  const tileStyle = (state: PressableStateCallbackType) => [
    ...rowStyle(state),
    styles.tile,
    item.disabled && styles.disabledTile,
  ];
  const handlePress = useCallback(() => {
    item.launch({ kind: "replace", tabId });
  }, [item, tabId]);

  return (
    <Pressable
      accessibilityRole="button"
      accessibilityLabel={item.label}
      dataSet={ROW_DATA_SET}
      disabled={item.disabled}
      onPress={handlePress}
      style={tile ? tileStyle : rowStyle}
      tabIndex={tile ? 0 : -1}
      testID={`workspace-new-tab-${item.id}`}
    >
      {item.Icon ? <ThemedLauncherIcon Icon={item.Icon} uniProps={mutedColorMapping} /> : null}
      {item.terminalIconKey ? (
        <TerminalProfileIcon iconKey={item.terminalIconKey} size={LAUNCHER_ICON_SIZE} />
      ) : null}
      <Text numberOfLines={tile ? 2 : 1} style={tile ? styles.tileLabel : styles.rowLabel}>
        {item.label}
      </Text>
      {!tile && item.shortcutActionId ? (
        <LauncherShortcut actionId={item.shortcutActionId} />
      ) : null}
    </Pressable>
  );
}

function ArchivedAgentRow({ agent, replaceTabId }: { agent: ArchivedAgent; replaceTabId: string }) {
  const { t } = useTranslation();
  const title = agent.title || t("agentList.fallbackTitle");
  const Icon = getCommandCenterIcon(useProviderIcon(agent.provider, agent.serverId));
  const handlePress = useCallback(() => {
    openArchivedAgentInTab({
      serverId: agent.serverId,
      workspaceId: agent.workspaceId,
      agentId: agent.id,
      replaceTabId,
    });
  }, [agent.id, agent.serverId, agent.workspaceId, replaceTabId]);
  const leading = useMemo(() => <Icon size={LAUNCHER_ICON_SIZE} />, [Icon]);
  const trailing = useMemo(
    () => (
      <Text style={styles.archivedTime} numberOfLines={1}>
        {formatCompactTimeAgo(agent.archivedAt)}
      </Text>
    ),
    [agent.archivedAt],
  );

  return (
    <NewTabRow
      label={title}
      leading={leading}
      trailing={trailing}
      onPress={handlePress}
      testID={`workspace-new-tab-archived-${agent.id}`}
    />
  );
}

function useExplorerPreviewAddress(query: string, browserAvailable: boolean) {
  const hosts = useHosts();
  return useMemo(() => {
    const host = browserAvailable
      ? resolveExplicitHostAddress(query, browserPreviewHosts(hosts))
      : { kind: "ordinary" as const };
    if (host.kind === "host") {
      return {
        input: { url: host.url, searchQuery: "" },
        urlLabel: query.trim(),
        routing: { routingServerId: host.serverId, routingMode: "host" as const },
      };
    }
    if (host.kind !== "ordinary")
      return { input: { url: null, searchQuery: "" }, error: host.kind };
    const input = resolveExplorerLaunchInput(query, browserAvailable);
    const direct =
      input.url && /^https?:\/\//i.test(query.trim()) && !isLoopbackBrowserUrl(input.url);
    return {
      input,
      urlLabel: input.url,
      routing: direct ? { routingMode: "local" as const } : undefined,
    };
  }, [query, browserAvailable, hosts]);
}

function bindExplorerFile(launchFile: (path: string) => void, path: string) {
  return () => launchFile(path);
}

function ExplorerNewTabLanding({ groups }: { groups: readonly WorkspaceTabLaunchGroup[] }) {
  const { serverId, workspaceId, tabId, retargetCurrentTab } = usePaneContext();
  const { focusPane, isInteractive } = usePaneFocus();
  const launcher = useNewTabLauncher();
  const { t } = useTranslation();
  const [query, setQuery] = useState("");
  const [width, setWidth] = useState(0);
  const browserAvailable = groups.some((group) =>
    group.items.some((item) => item.id === "browser" && !item.disabled),
  );
  const preview = useExplorerPreviewAddress(query, browserAvailable);
  const { input } = preview;
  const { entries, loading, error } = useWorkspaceFileSearch({
    enabled: isInteractive && Boolean(input.searchQuery),
    query: input.searchQuery,
    workspace: { serverId, workspaceId },
    limit: 8,
  });
  const readyEntries = loading ? [] : entries;
  const placeholder = browserAvailable
    ? t("workspace.tabs.explorerNewTab.placeholder")
    : t("shell.commandCenter.filePlaceholder");

  const launchFile = useCallback(
    (path: string) => {
      const location = normalizeWorkspaceFileLocation({ path });
      if (!location) return;
      focusPane();
      retargetCurrentTab(createWorkspaceFileTabTarget(location));
    },
    [focusPane, retargetCurrentTab],
  );
  const launchBrowser = useCallback(
    (url: string) => {
      focusPane();
      launcher.launch(
        { kind: "browser", initialUrl: url, ...preview.routing },
        { kind: "replace", tabId },
      );
    },
    [focusPane, launcher, preview.routing, tabId],
  );
  const submit = useCallback(() => {
    // A bare address can also be a file name. Allow the scoped lookup to finish
    // before guessing; explicit URLs do not start a file search.
    if (input.searchQuery && loading) return;
    const result = selectExplorerLaunchResult(input, entries);
    if (result?.kind === "file") launchFile(result.path);
    if (result?.kind === "browser") launchBrowser(result.url);
  }, [entries, input, launchBrowser, launchFile, loading]);

  const shortcuts = selectExplorerNewTabShortcuts(
    groups.find((group) => group.id === "tabs")?.items ?? [],
  );
  const twoColumns = width >= EXPLORER_TILE_WRAP_WIDTH;
  const showingResults = Boolean(query.trim());
  const handleWidth = useCallback(
    (event: LayoutChangeEvent) => setWidth(event.nativeEvent.layout.width),
    [],
  );
  const openResolvedUrl = useCallback(() => {
    if (input.url) launchBrowser(input.url);
  }, [input.url, launchBrowser]);
  let resultsMessage = t("workspace.tabs.explorerNewTab.noFiles");
  if (loading) resultsMessage = t("shell.commandCenter.searchingFiles");
  if (error) resultsMessage = t("workspace.tabs.explorerNewTab.filesFailed");
  if (preview.error)
    resultsMessage = t(`workspace.tabs.explorerNewTab.previewHostError.${preview.error}`);

  return (
    <ScrollView contentContainerStyle={styles.scrollContent} keyboardShouldPersistTaps="handled">
      <View
        style={styles.explorerRail}
        onLayout={handleWidth}
        testID="workspace-explorer-new-tab-landing"
      >
        <SearchField
          fullWidth
          value={query}
          onChangeText={setQuery}
          placeholder={placeholder}
          clearAccessibilityLabel={t("shell.commandCenter.clearSearch")}
          onSubmitEditing={submit}
          testID="workspace-explorer-new-tab-input"
        />
        {showingResults ? (
          <View style={styles.results}>
            {readyEntries.map(({ path, name, directory }) => {
              const open = bindExplorerFile(launchFile, path);
              return (
                <Pressable
                  key={path}
                  accessibilityRole="button"
                  accessibilityLabel={path}
                  onPress={open}
                  style={rowStyle}
                  testID="workspace-explorer-new-tab-file-result"
                >
                  <ThemedFile size={LAUNCHER_ICON_SIZE} uniProps={mutedColorMapping} />
                  <View style={styles.resultText}>
                    <Text numberOfLines={1} style={styles.resultTitle}>
                      {name}
                    </Text>
                    {directory ? (
                      <Text numberOfLines={1} style={styles.resultDescription}>
                        {directory}
                      </Text>
                    ) : null}
                  </View>
                </Pressable>
              );
            })}
            {input.url ? (
              <Pressable
                accessibilityRole="button"
                onPress={openResolvedUrl}
                style={rowStyle}
                testID="workspace-explorer-new-tab-url-result"
              >
                <ThemedGlobe size={LAUNCHER_ICON_SIZE} uniProps={mutedColorMapping} />
                <View style={styles.resultText}>
                  <Text style={styles.resultTitle}>
                    {t("workspace.tabs.explorerNewTab.openUrl")}
                  </Text>
                  <Text numberOfLines={1} style={styles.resultDescription}>
                    {preview.urlLabel}
                  </Text>
                </View>
              </Pressable>
            ) : null}
            {loading || error || (!readyEntries.length && !input.url) ? (
              <Text accessibilityLiveRegion="polite" style={styles.resultDescription}>
                {resultsMessage}
              </Text>
            ) : null}
          </View>
        ) : (
          <View style={styles.group}>
            <View style={styles.groupHeader}>
              <Text accessibilityRole="header" style={styles.groupLabel}>
                {t("workspace.tabs.explorerNewTab.open")}
              </Text>
            </View>
            <View style={styles.tileGrid}>
              {shortcuts.map((item) => (
                <View key={item.id} style={twoColumns ? styles.tileHalf : styles.tileFull}>
                  <LauncherRow item={item} tile />
                </View>
              ))}
            </View>
          </View>
        )}
      </View>
    </ScrollView>
  );
}

function useNewTabDescriptor() {
  const { t } = useTranslation();
  const label = t("workspace.tabs.actions.newTab");
  return {
    label,
    subtitle: label,
    tooltip: label,
    titleState: "ready" as const,
    icon: ThemedPlus,
    statusBucket: null,
  };
}

const NewTabPanel = memo(function NewTabPanel(): ReactElement {
  const { t } = useTranslation();
  const { host, serverId, workspaceId, tabId } = usePaneContext();
  const { isInteractive, focusPane } = usePaneFocus();
  const containerRef = useRef<View | null>(null);
  const [scrollViewportHeight, setScrollViewportHeight] = useState<number | null>(null);
  const [launchersHeight, setLaunchersHeight] = useState<number | null>(null);
  const groups = useWorkspaceTabLaunchCatalog({
    serverId,
    purpose: host === "explorer" ? "supporting" : "primary",
    host,
    surface: "panel",
  });
  const showArchivedAgents = host === "main";
  const archivedWorkspace = useMemo(
    () => (showArchivedAgents && serverId && workspaceId ? { serverId, workspaceId } : null),
    [serverId, showArchivedAgents, workspaceId],
  );
  const archived = useArchivedAgentsLauncher(archivedWorkspace);
  const showArchivedGroup = showArchivedAgents && archived.agents.length > 0;
  const itemsById = useMemo(
    () => new Map(groups.flatMap((group) => group.items).map((item) => [item.id, item])),
    [groups],
  );
  const handlesWorkspaceShortcuts = isInteractive && host === "main";

  const handleScrollLayout = useCallback((event: LayoutChangeEvent) => {
    const nextHeight = event.nativeEvent.layout.height;
    setScrollViewportHeight((current) => (current === nextHeight ? current : nextHeight));
  }, []);

  const handleLaunchersLayout = useCallback((event: LayoutChangeEvent) => {
    const nextHeight = event.nativeEvent.layout.height;
    setLaunchersHeight((current) => (current === nextHeight ? current : nextHeight));
  }, []);

  // Lock the space above the launchers to half the remaining viewport (capped at 64px) so
  // launchers stay pinned and 3 archived rows still clear the bottom edge at 1280x800.
  const lockedTopHeight =
    scrollViewportHeight !== null && launchersHeight !== null
      ? Math.min(
          MAX_TOP_SPACER_HEIGHT,
          Math.max(0, (scrollViewportHeight - SPACING[6] * 2 - launchersHeight) / 2),
        )
      : null;

  useEffect(() => {
    if (!isWeb || !isInteractive || host === "explorer") return;
    const container: unknown = containerRef.current;
    if (!(container instanceof HTMLElement)) return;
    const webContainer = container as HTMLElement;

    function rows() {
      return Array.from(webContainer.querySelectorAll(ROW_SELECTOR)) as HTMLElement[];
    }
    function focusFirstRow() {
      rows()[0]?.focus({ preventScroll: true });
    }
    function handlePointerDown(event: PointerEvent) {
      focusPane();
      if (!(event.target instanceof Element) || !event.target.closest(ROW_SELECTOR)) {
        requestAnimationFrame(focusFirstRow);
      }
    }
    function handleKeyDown(event: KeyboardEvent) {
      const availableRows = rows();
      const currentIndex = availableRows.findIndex((row) => row === document.activeElement);
      let direction = 0;
      if (event.key === "ArrowDown") {
        direction = 1;
      } else if (event.key === "ArrowUp") {
        direction = -1;
      }
      if (direction !== 0 && availableRows.length > 0) {
        event.preventDefault();
        let start = currentIndex;
        if (currentIndex < 0) {
          start = direction > 0 ? -1 : 0;
        }
        const nextIndex = (start + direction + availableRows.length) % availableRows.length;
        availableRows[nextIndex]?.focus();
      }
      if (event.key === "Enter" && currentIndex >= 0) {
        event.preventDefault();
        availableRows[currentIndex]?.click();
      }
    }

    webContainer.addEventListener("pointerdown", handlePointerDown, true);
    webContainer.addEventListener("keydown", handleKeyDown);
    focusFirstRow();
    return () => {
      webContainer.removeEventListener("pointerdown", handlePointerDown, true);
      webContainer.removeEventListener("keydown", handleKeyDown);
    };
  }, [focusPane, host, isInteractive]);

  // The panel stands in for the tab it will replace, so its launchers take the
  // new-tab keys ahead of the workspace while it holds the pane's focus.
  const actionScope = useActionScope("paseo/new-tab", { active: handlesWorkspaceShortcuts });
  useActionHandler(
    NEW_TAB_PANEL_ACTIONS,
    ({ actionId }) => {
      const item = launcherForAction(actionId, itemsById);
      if (!item) return { handled: false };
      item.launch({ kind: "replace", tabId });
    },
    { scope: actionScope },
  );

  return (
    <View ref={containerRef} style={styles.container} testID="workspace-new-tab-panel">
      {host === "explorer" ? (
        <ExplorerNewTabLanding groups={groups} />
      ) : (
        <ScrollView
          style={styles.container}
          contentContainerStyle={styles.scrollContent}
          onLayout={handleScrollLayout}
        >
          <View
            style={[
              styles.topSpacer,
              lockedTopHeight !== null
                ? { flexGrow: 0, flexShrink: 0, flexBasis: "auto", height: lockedTopHeight }
                : null,
            ]}
          />
          <View
            style={styles.rail}
            onLayout={handleLaunchersLayout}
            testID="workspace-new-tab-launchers"
          >
            {groups.map((group) => (
              <View key={group.id} style={styles.group}>
                {group.label ? (
                  <View style={styles.groupHeader}>
                    <Text style={styles.groupLabel}>{group.label}</Text>
                    {group.accessory ? (
                      <EditProfilesButton
                        label={group.accessory.label}
                        onPress={group.accessory.run}
                      />
                    ) : null}
                  </View>
                ) : null}
                {group.items.map((item) => (
                  <LauncherRow key={item.id} item={item} />
                ))}
              </View>
            ))}
          </View>
          <View
            style={[
              styles.rail,
              styles.bottomSlot,
              lockedTopHeight !== null
                ? { flexGrow: 0, flexShrink: 0, flexBasis: "auto", minHeight: lockedTopHeight }
                : null,
            ]}
          >
            {showArchivedGroup ? (
              <View
                style={[styles.group, styles.archivedGroup]}
                testID="workspace-new-tab-archived-group"
              >
                <View style={styles.groupHeader}>
                  <Text style={styles.groupLabel}>{t("archivedAgents.title")}</Text>
                  {archived.hasMore ? (
                    <ShowAllArchivedButton
                      label={t("archivedAgents.showAll")}
                      onPress={showAllArchivedAgents}
                    />
                  ) : null}
                </View>
                {archived.agents.map((agent) => (
                  <ArchivedAgentRow key={agent.id} agent={agent} replaceTabId={tabId} />
                ))}
              </View>
            ) : null}
          </View>
        </ScrollView>
      )}
    </View>
  );
});

export const newTabPanelRegistration = definePanel("new_tab", {
  component: NewTabPanel,
  useDescriptor: useNewTabDescriptor,
});

const styles = StyleSheet.create((theme) => ({
  container: {
    flex: 1,
  },
  scrollContent: {
    flexGrow: 1,
    alignItems: "center",
    padding: theme.spacing[6],
  },
  topSpacer: {
    flexGrow: 1,
    flexShrink: 1,
    flexBasis: 0,
    maxHeight: MAX_TOP_SPACER_HEIGHT,
  },
  bottomSlot: {
    flexGrow: 1,
    flexShrink: 1,
    flexBasis: 0,
    minHeight: 0,
  },
  rail: {
    width: "100%",
    maxWidth: LAUNCHER_MAX_WIDTH,
    gap: theme.spacing[8],
  },
  group: {
    gap: theme.spacing[1],
  },
  explorerRail: {
    width: "100%",
    maxWidth: LAUNCHER_MAX_WIDTH,
    gap: theme.spacing[7],
  },
  omnibox: {
    minHeight: 48,
    flexDirection: "row",
    alignItems: "center",
    gap: theme.spacing[2],
    paddingHorizontal: theme.spacing[4],
    borderRadius: theme.borderRadius.full,
    backgroundColor: theme.colors.surface2,
  },
  omniboxInput: {
    flex: 1,
    minWidth: 0,
    minHeight: 42,
    fontSize: theme.fontSize.base,
    color: theme.colors.foreground,
  },
  tileGrid: {
    flexDirection: "row",
    flexWrap: "wrap",
    marginHorizontal: -theme.spacing[1],
  },
  tileHalf: { width: "50%", padding: theme.spacing[1] },
  tileFull: { width: "100%", padding: theme.spacing[1] },
  tile: {
    minHeight: 78,
    borderRadius: theme.borderRadius["2xl"],
    paddingVertical: theme.spacing[3],
    alignItems: "flex-start",
    justifyContent: "space-between",
    flexDirection: "column",
  },
  disabledTile: { opacity: theme.opacity[50] },
  tileLabel: {
    color: theme.colors.foreground,
    fontSize: theme.fontSize.base,
  },
  results: { gap: theme.spacing[2] },
  resultText: { flex: 1, minWidth: 0, paddingVertical: theme.spacing[2] },
  resultTitle: { color: theme.colors.foreground, fontSize: theme.fontSize.base },
  resultDescription: { color: theme.colors.foregroundMuted, fontSize: theme.fontSize.sm },
  archivedGroup: {
    paddingTop: theme.spacing[8],
  },
  row: {
    flexDirection: "row",
    alignItems: "center",
    gap: theme.spacing[2],
    minHeight: 44,
    paddingHorizontal: theme.spacing[3],
    borderRadius: theme.borderRadius.lg,
    borderWidth: theme.borderWidth[1],
    borderColor: "transparent",
    outlineWidth: 0,
    outlineColor: "transparent",
    backgroundColor: theme.colors.surface1,
  },
  rowHovered: { backgroundColor: theme.colors.surface2 },
  rowFocused: { borderColor: theme.colors.borderAccent },
  rowPressed: { opacity: 0.85 },
  rowLabel: { flex: 1, color: theme.colors.foreground },
  archivedTime: {
    fontSize: theme.fontSize.sm,
    color: theme.colors.foregroundMuted,
  },
  groupHeader: {
    flexDirection: "row",
    alignItems: "center",
    justifyContent: "space-between",
    paddingHorizontal: 2,
  },
  groupLabel: {
    color: theme.colors.foregroundExtraMuted,
    fontSize: theme.fontSize.sm,
    // Without an explicit line height the font's ascent/descent split the text box
    // unevenly and the label rides above the accessory beside it.
    lineHeight: EDIT_PROFILES_HIT_SIZE,
  },
  // The box is the hover target; the negative margin cancels its growth on every
  // side, so its layout footprint stays the glyph and the header keeps its height.
  editProfiles: {
    width: EDIT_PROFILES_HIT_SIZE,
    height: EDIT_PROFILES_HIT_SIZE,
    margin: -(EDIT_PROFILES_HIT_SIZE - ICON_SIZE.xs) / 2,
    borderRadius: theme.borderRadius.md,
    alignItems: "center",
    justifyContent: "center",
  },
  // Opacity sits on the whole glyph, not per path — the pencil's two strokes
  // overlap and would render unevenly if each faded on its own.
  editProfilesGlyph: {
    opacity: theme.opacity[50],
  },
  editProfilesHovered: {
    backgroundColor: theme.colors.surface2,
  },
  showAll: {
    paddingHorizontal: theme.spacing[1.5],
    paddingVertical: 2,
    marginHorizontal: -theme.spacing[1.5],
    marginVertical: -2,
    borderRadius: theme.borderRadius.md,
  },
  showAllHovered: {
    backgroundColor: theme.colors.surface2,
  },
  showAllText: {
    color: theme.colors.foregroundMuted,
    fontSize: theme.fontSize.sm,
    lineHeight: EDIT_PROFILES_HIT_SIZE,
  },
  showAllTextHovered: {
    color: theme.colors.foreground,
  },
}));
