import { useCallback, useMemo, useState, type ReactElement } from "react";
import { View } from "react-native";
import Activity from "lucide-react-native/icons/activity";
import CircleArrowUp from "lucide-react-native/icons/circle-arrow-up";
import CircleHelp from "lucide-react-native/icons/circle-question-mark";
import Gift from "lucide-react-native/icons/gift";
import Keyboard from "lucide-react-native/icons/keyboard";
import { useTranslation } from "react-i18next";
import { StyleSheet, withUnistyles } from "react-native-unistyles";
import { DiscordIcon } from "@/components/icons/discord-icon";
import { Button } from "@/components/ui/button";
import { Tooltip, TooltipContent, TooltipTrigger } from "@/components/ui/tooltip";
import { GitHubIcon } from "@/components/icons/github-icon";
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuHint,
  DropdownMenuItem,
  DropdownMenuLabel,
  DropdownMenuSeparator,
  useDropdownMenuClose,
} from "@/components/ui/dropdown-menu";
import { SidebarFooterMenuTrigger } from "./sidebar-footer-menu-trigger";
import { useAppDiagnosticStore } from "@/diagnostics/store";
import { useHardwareKeyboardPresent } from "@/keyboard";
import { useHostRuntimeIsConnected, useHosts } from "@/runtime/host-runtime";
import { useKeyboardShortcutsStore } from "@/stores/keyboard-shortcuts-store";
import { useSessionStore } from "@/stores/session-store";
import { ICON_SIZE, type Theme } from "@/styles/theme";
import type { HostProfile } from "@/types/host-connection";
import { formatVersionWithPrefix } from "@/desktop/updates/desktop-updates";
import {
  useConfirmDesktopAppUpdate,
  useDesktopAppUpdater,
} from "@/desktop/updates/use-desktop-app-updater";
import { useLocalAppUpdate } from "@/hooks/use-local-app-update";
import { useLocalDaemonServerId } from "@/hooks/use-is-local-daemon";
import { usePaseoUpstreamRelease } from "@/desktop/updates/use-paseo-upstream-release";
import { resolveAppVersion } from "@/utils/app-version";
import { openChangelog } from "@/changelog";
import { openExternalUrl } from "@/utils/open-external-url";

const updateMenuItemDataSet = { menuItem: "true" };
const DISCORD_URL = "https://discord.gg/jz8T2uahpH";
const GITHUB_ISSUE_URL = "https://github.com/getpaseo/paseo/issues/new";
const ThemedActivity = withUnistyles(Activity);
const ThemedGift = withUnistyles(Gift);
const ThemedKeyboard = withUnistyles(Keyboard);
const ThemedDiscordIcon = withUnistyles(DiscordIcon);
const ThemedGitHubIcon = withUnistyles(GitHubIcon);
const foregroundMutedColorMapping = (theme: Theme) => ({
  color: theme.colors.foregroundMuted,
});
const diagnosticLeadingIcon = (
  <ThemedActivity size={ICON_SIZE.sm} uniProps={foregroundMutedColorMapping} />
);
const shortcutsLeadingIcon = (
  <ThemedKeyboard size={ICON_SIZE.sm} uniProps={foregroundMutedColorMapping} />
);
const discordLeadingIcon = (
  <ThemedDiscordIcon size={ICON_SIZE.sm} uniProps={foregroundMutedColorMapping} />
);
const githubLeadingIcon = (
  <ThemedGitHubIcon size={ICON_SIZE.sm} uniProps={foregroundMutedColorMapping} />
);
const changelogLeadingIcon = (
  <ThemedGift size={ICON_SIZE.sm} uniProps={foregroundMutedColorMapping} />
);

function LocalUpdateButton({
  onSelect,
  testID = "sidebar-help-local-update",
  label,
  pending = false,
}: {
  onSelect: () => void;
  testID?: string;
  label?: string;
  pending?: boolean;
}) {
  const { t } = useTranslation();
  const close = useDropdownMenuClose();
  const onPress = useCallback(() => {
    close();
    onSelect();
  }, [close, onSelect]);

  const actionLabel = label ?? t("settings.about.updates.update");
  return (
    <Tooltip>
      <TooltipTrigger asChild>
        <Button
          size="sm"
          variant="ghost"
          leftIcon={CircleArrowUp}
          testID={testID}
          accessibilityLabel={actionLabel}
          disabled={pending}
          loading={pending}
          dataSet={updateMenuItemDataSet}
          onPress={onPress}
        />
      </TooltipTrigger>
      <TooltipContent>{actionLabel}</TooltipContent>
    </Tooltip>
  );
}

function HostVersionHint({
  host,
  updateAction,
}: {
  host: HostProfile;
  updateAction?: ReactElement;
}) {
  const { t } = useTranslation();
  const isConnected = useHostRuntimeIsConnected(host.serverId);
  const daemonVersion = useSessionStore(
    (state) => state.sessions[host.serverId]?.serverInfo?.version ?? null,
  );
  const version = isConnected
    ? formatVersionWithPrefix(daemonVersion)
    : t("settings.about.offline");

  return (
    <DropdownMenuHint
      style={styles.versionHint}
      trailing={version}
      trailingAction={updateAction}
      testID={`sidebar-help-host-version-${host.serverId}`}
    >
      {host.label}
    </DropdownMenuHint>
  );
}

/** The Help menu's trigger, and the menu it opens. */
export function SidebarHelpMenu() {
  const { t } = useTranslation();
  const [open, setOpen] = useState(false);
  const upstream = usePaseoUpstreamRelease();

  return (
    <DropdownMenu open={open} onOpenChange={setOpen}>
      <SidebarFooterMenuTrigger
        icon={CircleHelp}
        label={t("sidebar.help.trigger")}
        menuOpen={open}
        testID="sidebar-help"
        noticeLabel={
          upstream ? t("sidebar.help.upstreamVersion", { version: upstream.version }) : undefined
        }
      />
      <DropdownMenuContent side="top" align="end" offset={8} width={280} testID="sidebar-help-menu">
        <SidebarHelpMenuItems />
      </DropdownMenuContent>
    </DropdownMenu>
  );
}

/** The Help menu's rows, shared by the Help menu and the footer's overflow page for it. */
export function SidebarHelpMenuItems() {
  const { t } = useTranslation();
  const shortcutsAvailable = useHardwareKeyboardPresent();
  const openAppDiagnostic = useAppDiagnosticStore((state) => state.open);
  const setShortcutsDialogOpen = useKeyboardShortcutsStore((state) => state.setShortcutsDialogOpen);
  const local = useLocalAppUpdate();
  const version = formatVersionWithPrefix(local.version ?? resolveAppVersion());
  const hosts = useHosts();
  const upstream = usePaseoUpstreamRelease();
  const openUpstreamRelease = useCallback(() => {
    if (upstream) void openExternalUrl(upstream.url);
  }, [upstream]);
  const localServerId = useLocalDaemonServerId();
  // Observe the background updater's status without starting checks when the menu opens.
  const { isDesktopApp, status, availableUpdate, isInstalling, installUpdate } =
    useDesktopAppUpdater({ observeOnly: true });
  const isUpdateReady = availableUpdate?.readyToInstall === true;
  const canUpdate =
    isDesktopApp &&
    status === "available" &&
    !isInstalling &&
    availableUpdate?.hasUpdate === true &&
    isUpdateReady;
  const handleInstallUpdate = useConfirmDesktopAppUpdate({
    isDesktopApp,
    isUpdateReady,
    installUpdate,
  });

  const localUpdate = !local.waiting && local.update.status === "verified" ? local.update : null;
  const localUpdateAction = useMemo(
    () =>
      localUpdate ? (
        <LocalUpdateButton
          testID="sidebar-help-app-update"
          label={t(local.failure === "blocked" ? "common.actions.retry" : "localAppUpdate.update")}
          pending={localUpdate.pending}
          onSelect={localUpdate.onUpdateAndRestart}
        />
      ) : undefined,
    [local.failure, localUpdate, t],
  );
  const updateAction =
    canUpdate && !localUpdate && !local.waiting ? (
      <LocalUpdateButton onSelect={handleInstallUpdate} />
    ) : undefined;

  const openKeyboardShortcuts = useCallback(() => {
    setShortcutsDialogOpen(true);
  }, [setShortcutsDialogOpen]);

  const openDiscord = useCallback(() => {
    void openExternalUrl(DISCORD_URL);
  }, []);

  const openGitHubIssue = useCallback(() => {
    void openExternalUrl(GITHUB_ISSUE_URL);
  }, []);

  return (
    <>
      <DropdownMenuLabel>{t("sidebar.help.sectionHelp")}</DropdownMenuLabel>
      {shortcutsAvailable ? (
        <DropdownMenuItem
          testID="sidebar-help-shortcuts"
          leading={shortcutsLeadingIcon}
          onSelect={openKeyboardShortcuts}
        >
          {t("sidebar.help.shortcuts")}
        </DropdownMenuItem>
      ) : null}
      <DropdownMenuItem
        testID="sidebar-help-changelog"
        leading={changelogLeadingIcon}
        onSelect={openChangelog}
      >
        {t("sidebar.help.whatsNew")}
      </DropdownMenuItem>
      <DropdownMenuItem
        testID="sidebar-help-diagnostics"
        leading={diagnosticLeadingIcon}
        onSelect={openAppDiagnostic}
      >
        {t("sidebar.help.diagnostics")}
      </DropdownMenuItem>
      <DropdownMenuSeparator />
      <DropdownMenuLabel>{t("sidebar.help.reportIssue")}</DropdownMenuLabel>
      <DropdownMenuItem
        testID="sidebar-help-discord"
        leading={discordLeadingIcon}
        onSelect={openDiscord}
      >
        {t("sidebar.help.discord")}
      </DropdownMenuItem>
      <DropdownMenuItem
        testID="sidebar-help-github"
        leading={githubLeadingIcon}
        onSelect={openGitHubIssue}
      >
        {t("sidebar.help.github")}
      </DropdownMenuItem>
      <DropdownMenuSeparator />
      {upstream ? (
        <DropdownMenuItem
          testID="sidebar-help-upstream-release"
          leading={githubLeadingIcon}
          onSelect={openUpstreamRelease}
        >
          {t("sidebar.help.upstreamVersion", { version: upstream.version })}
        </DropdownMenuItem>
      ) : null}
      <View style={styles.versionList}>
        <DropdownMenuHint
          style={styles.versionHint}
          trailing={version}
          trailingAction={localUpdateAction}
          testID="sidebar-help-version"
        >
          {t("sidebar.help.appName")}
        </DropdownMenuHint>
        {hosts.map((host) => (
          <HostVersionHint
            key={host.serverId}
            host={host}
            updateAction={host.serverId === localServerId ? updateAction : undefined}
          />
        ))}
      </View>
    </>
  );
}

const styles = StyleSheet.create((theme) => ({
  versionList: {
    gap: theme.spacing[1],
    paddingVertical: theme.spacing[2],
  },
  versionHint: {
    paddingVertical: 0,
  },
}));
