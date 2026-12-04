import {
  memo,
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
  type ComponentType,
  type ReactElement,
} from "react";
import {
  Pressable,
  ScrollView,
  Text,
  TextInput,
  View,
  type PressableStateCallbackType,
} from "react-native";
import { useTranslation } from "react-i18next";
import { ChevronDown, ChevronUp, File, Globe, Pencil, Plus, Search } from "lucide-react-native";
import { StyleSheet, useUnistyles, withUnistyles } from "react-native-unistyles";
import { useWorkspaceFileSearch } from "@/command-center/workspace-file-search";
import { TerminalProfileIcon } from "@/components/terminal-profile-icon";
import { Shortcut } from "@/components/ui/shortcut";
import { isWeb } from "@/constants/platform";
import { useShortcutKeys } from "@/hooks/use-shortcut-keys";
import { useKeyboardActionHandler } from "@/hooks/use-keyboard-action-handler";
import type { KeyboardActionDefinition } from "@/keyboard/keyboard-action-dispatcher";
import { usePaneContext, usePaneFocus } from "@/panels/pane-context";
import { resolveExplorerLaunchInput, selectExplorerLaunchResult } from "./explorer-new-tab-input";
import { definePanel, type PanelIconProps } from "@/panels/panel-registry";
import {
  createWorkspaceFileTabTarget,
  normalizeWorkspaceFileLocation,
} from "@/workspace/file-open";
import { ICON_SIZE, SPACING, type Theme } from "@/styles/theme";
import {
  useNewTabLauncher,
  useWorkspaceTabLaunchCatalog,
  type WorkspaceTabLaunchGroup,
  type WorkspaceTabLaunchItem,
} from "@/workspace-tabs/launcher";

const ThemedPlus = withUnistyles(Plus);
const ThemedPencil = withUnistyles(Pencil);
const mutedColorMapping = (theme: Theme) => ({ color: theme.colors.foregroundMuted });
const extraMutedColorMapping = (theme: Theme) => ({
  color: theme.colors.foregroundExtraMuted,
});
/** Every launcher row leads with the same glyph box so labels share one rail. */
const LAUNCHER_ICON_SIZE = ICON_SIZE.md;
const LAUNCHER_MAX_WIDTH = 380;
const EXPLORER_TILE_WRAP_WIDTH = 274;
const EXPLORER_TILE_IDS = ["terminal", "browser", "files", "changes", "agent", "diff"];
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

function LauncherRow({ item, tile = false }: { item: WorkspaceTabLaunchItem; tile?: boolean }) {
  const { tabId } = usePaneContext();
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
      style={
        tile
          ? (state) => [...rowStyle(state), styles.tile, item.disabled && styles.disabledTile]
          : rowStyle
      }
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
      {!tile && item.shortcutActionId ? <LauncherShortcut actionId={item.shortcutActionId} /> : null}
    </Pressable>
  );
}

function ExplorerNewTabLanding({ groups }: { groups: readonly WorkspaceTabLaunchGroup[] }) {
  const { serverId, workspaceId, tabId, retargetCurrentTab } = usePaneContext();
  const { focusPane, isInteractive } = usePaneFocus();
  const launcher = useNewTabLauncher();
  const { theme } = useUnistyles();
  const { t } = useTranslation();
  const [query, setQuery] = useState("");
  const [width, setWidth] = useState(0);
  const [expanded, setExpanded] = useState(false);
  const browserAvailable = groups.some((group) =>
    group.items.some((item) => item.id === "browser" && !item.disabled),
  );
  const input = resolveExplorerLaunchInput(query, browserAvailable);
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

  const launchFile = (path: string) => {
    const location = normalizeWorkspaceFileLocation({ path });
    if (!location) return;
    focusPane();
    retargetCurrentTab(createWorkspaceFileTabTarget(location));
  };
  const launchBrowser = (url: string) => {
    focusPane();
    launcher.launch({ kind: "browser", initialUrl: url }, { kind: "replace", tabId });
  };
  const submit = () => {
    // A bare address can also be a file name. Allow the scoped lookup to finish
    // before guessing; explicit URLs do not start a file search.
    if (input.searchQuery && loading) return;
    const result = selectExplorerLaunchResult(input, readyEntries);
    if (result?.kind === "file") launchFile(result.path);
    if (result?.kind === "browser") launchBrowser(result.url);
  };

  const baseItems = groups.find((group) => group.id === "tabs")?.items ?? [];
  const pinned = EXPLORER_TILE_IDS.flatMap((id) => {
    const item = baseItems.find((candidate) => candidate.id === id);
    return item ? [item] : [];
  }).slice(0, 4);
  const otherGroups = groups.flatMap((group) => {
    const items = group.items.filter((item) => !pinned.includes(item));
    return items.length ? [{ ...group, items }] : [];
  });
  const Chevron = expanded ? ChevronUp : ChevronDown;
  const twoColumns = width >= EXPLORER_TILE_WRAP_WIDTH;
  const showingResults = Boolean(query.trim());

  return (
    <ScrollView contentContainerStyle={styles.scrollContent} keyboardShouldPersistTaps="handled">
      <View
        style={styles.explorerRail}
        onLayout={(event) => setWidth(event.nativeEvent.layout.width)}
        testID="workspace-explorer-new-tab-landing"
      >
        <View style={styles.omnibox}>
          <Search size={ICON_SIZE.sm} color={theme.colors.foregroundMuted} />
          <TextInput
            accessibilityLabel={placeholder}
            autoCapitalize="none"
            autoCorrect={false}
            value={query}
            placeholder={placeholder}
            placeholderTextColor={theme.colors.foregroundMuted}
            onChangeText={setQuery}
            onFocus={focusPane}
            onSubmitEditing={submit}
            returnKeyType="go"
            submitBehavior="submit"
            style={styles.omniboxInput}
            testID="workspace-explorer-new-tab-input"
          />
        </View>
        {showingResults ? (
          <View style={styles.results}>
            {readyEntries.map(({ path, name, directory }) => (
              <Pressable
                key={path}
                accessibilityRole="button"
                accessibilityLabel={path}
                onPress={() => launchFile(path)}
                style={rowStyle}
                testID="workspace-explorer-new-tab-file-result"
              >
                <File size={LAUNCHER_ICON_SIZE} color={theme.colors.foregroundMuted} />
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
            ))}
            {input.url ? (
              <Pressable
                accessibilityRole="button"
                onPress={() => input.url && launchBrowser(input.url)}
                style={rowStyle}
                testID="workspace-explorer-new-tab-url-result"
              >
                <Globe size={LAUNCHER_ICON_SIZE} color={theme.colors.foregroundMuted} />
                <View style={styles.resultText}>
                  <Text style={styles.resultTitle}>
                    {t("workspace.tabs.explorerNewTab.openUrl")}
                  </Text>
                  <Text numberOfLines={1} style={styles.resultDescription}>
                    {input.url}
                  </Text>
                </View>
              </Pressable>
            ) : null}
            {loading || error || (!readyEntries.length && !input.url) ? (
              <Text accessibilityLiveRegion="polite" style={styles.resultDescription}>
                {loading
                  ? t("shell.commandCenter.searchingFiles")
                  : error
                    ? t("workspace.tabs.explorerNewTab.filesFailed")
                    : t("workspace.tabs.explorerNewTab.noFiles")}
              </Text>
            ) : null}
          </View>
        ) : (
          <View style={styles.group}>
            <View style={styles.groupHeader}>
              <Text accessibilityRole="header" style={styles.groupLabel}>
                {t("workspace.tabs.explorerNewTab.open")}
              </Text>
              {otherGroups.length ? (
                <Pressable
                  accessibilityRole="button"
                  accessibilityLabel={t("workspace.tabs.explorerNewTab.more")}
                  accessibilityState={{ expanded }}
                  onPress={() => setExpanded((value) => !value)}
                  style={styles.moreTools}
                  testID="workspace-explorer-new-tab-more"
                >
                  <Chevron size={ICON_SIZE.sm} color={theme.colors.foregroundMuted} />
                </Pressable>
              ) : null}
            </View>
            <View style={styles.tileGrid}>
              {pinned.map((item) => (
                <View key={item.id} style={twoColumns ? styles.tileHalf : styles.tileFull}>
                  <LauncherRow item={item} tile />
                </View>
              ))}
            </View>
            {expanded
              ? otherGroups.map((group) => (
                  <View key={group.id} style={styles.overflowGroup}>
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
                      <LauncherRow key={item.id} item={item} tile />
                    ))}
                  </View>
                ))
              : null}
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
  const { host, serverId, tabId } = usePaneContext();
  const { isInteractive, focusPane } = usePaneFocus();
  const containerRef = useRef<View | null>(null);
  const groups = useWorkspaceTabLaunchCatalog({
    serverId,
    purpose: host === "explorer" ? "supporting" : "primary",
    host,
    surface: "panel",
  });
  const itemsById = useMemo(
    () => new Map(groups.flatMap((group) => group.items).map((item) => [item.id, item])),
    [groups],
  );
  const handlesWorkspaceShortcuts = isInteractive && host === "main";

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

  const handleKeyboardAction = useCallback(
    (action: KeyboardActionDefinition): boolean => {
      if (action.id === "workspace.agent.new" || action.id === "workspace.tab.target.agent") {
        itemsById.get("agent")?.launch({ kind: "replace", tabId });
        return true;
      }
      if (action.id === "workspace.terminal.new") {
        itemsById.get("terminal")?.launch({ kind: "replace", tabId });
        return true;
      }
      if (action.id === "workspace.browser.new" || action.id === "workspace.tab.target.browser") {
        itemsById.get("browser")?.launch({ kind: "replace", tabId });
        return true;
      }
      if (action.id === "workspace.tab.target.changes") {
        const changesItem = itemsById.get("changes") ?? itemsById.get("diff");
        if (!changesItem) return false;
        changesItem.launch({ kind: "replace", tabId });
        return true;
      }
      if (action.id === "workspace.tab.target.files") {
        const filesItem = itemsById.get("files");
        if (!filesItem) return false;
        filesItem.launch({ kind: "replace", tabId });
        return true;
      }
      return false;
    },
    [itemsById, tabId],
  );
  useKeyboardActionHandler({
    handlerId: `new-tab:${tabId}`,
    actions: [
      "workspace.agent.new",
      "workspace.terminal.new",
      "workspace.browser.new",
      "workspace.tab.target.agent",
      "workspace.tab.target.browser",
      "workspace.tab.target.changes",
      "workspace.tab.target.files",
    ],
    enabled: handlesWorkspaceShortcuts,
    priority: 250,
    handle: handleKeyboardAction,
  });

  return (
    <View ref={containerRef} style={styles.container} testID="workspace-new-tab-panel">
      {host === "explorer" ? (
        <ExplorerNewTabLanding groups={groups} />
      ) : (
        <ScrollView contentContainerStyle={styles.scrollContent}>
          <View style={styles.rail}>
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
    justifyContent: "center",
    padding: theme.spacing[6],
  },
  rail: {
    width: "100%",
    maxWidth: LAUNCHER_MAX_WIDTH,
    gap: theme.spacing[12],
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
  moreTools: {
    width: 34,
    height: 34,
    alignItems: "center",
    justifyContent: "center",
  },
  overflowGroup: { marginTop: theme.spacing[3], gap: theme.spacing[2] },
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
  // The section header shares the launcher rows' outer rails. The pencil's own
  // padding is subtracted so its glyph — not its hover box — lands on the right rail.
  groupHeader: {
    flexDirection: "row",
    alignItems: "center",
    justifyContent: "space-between",
    paddingHorizontal: 2,
    marginBottom: theme.spacing[1],
  },
  groupLabel: {
    color: theme.colors.foregroundExtraMuted,
    fontSize: theme.fontSize.sm,
    // Without an explicit line height the font's ascent/descent split the text box
    // unevenly and the label rides above the pencil beside it.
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
    outlineWidth: 0,
    outlineColor: "transparent",
  },
  // Opacity sits on the whole glyph, not per path — the pencil's two strokes
  // overlap and would render unevenly if each faded on its own.
  editProfilesGlyph: {
    opacity: theme.opacity[50],
  },
  editProfilesHovered: {
    backgroundColor: theme.colors.surface2,
  },
}));
