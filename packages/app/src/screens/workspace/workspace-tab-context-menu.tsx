import { useWorkspaceTabMenuLeadingIcon } from "./workspace-tab-menu-leading-icon";
import { Fragment, useMemo, type ComponentProps, type ReactNode } from "react";
import { Text } from "react-native";
import { StyleSheet } from "react-native-unistyles";
import { useTranslation } from "react-i18next";
import {
  ContextMenuContent,
  ContextMenuItem,
  ContextMenuSeparator,
} from "@/components/ui/context-menu";
import type { WorkspaceTabMenuEntry, WorkspaceTabMenuLabels } from "./workspace-tab-menu";

export function useWorkspaceTabMenuLabels(): WorkspaceTabMenuLabels {
  const { t } = useTranslation();
  return useMemo(
    () => ({
      copyResumeCommand: t("workspace.tabs.menu.copyResumeCommand"),
      copyAgentId: t("workspace.tabs.menu.copyAgentId"),
      copyTerminalId: t("workspace.tabs.menu.copyTerminalId"),
      copyFilePath: t("workspace.tabs.menu.copyFilePath"),
      rename: t("workspace.tabs.menu.rename"),
      closeAbove: t("workspace.tabs.menu.closeAbove"),
      closeBelow: t("workspace.tabs.menu.closeBelow"),
      closeLeft: t("workspace.tabs.menu.closeLeft"),
      closeRight: t("workspace.tabs.menu.closeRight"),
      closeOthers: t("workspace.tabs.menu.closeOthers"),
      reloadAgent: t("workspace.tabs.menu.reloadAgent"),
      reloadAgentTooltip: t("workspace.tabs.menu.reloadAgentTooltip"),
      close: t("workspace.tabs.menu.close"),
    }),
    [t],
  );
}

export function WorkspaceTabContextMenuContent({
  entries,
  fileOpenWith,
  ...props
}: Omit<ComponentProps<typeof ContextMenuContent>, "children"> & {
  entries: readonly WorkspaceTabMenuEntry[];
  fileOpenWith?: ReactNode;
}) {
  return (
    <ContextMenuContent align="start" width={220} {...props}>
      {entries.map((entry) => {
        if (entry.kind === "separator") return <ContextMenuSeparator key={entry.key} />;
        if (entry.kind === "file-panel-open-with")
          return <Fragment key={entry.key}>{fileOpenWith}</Fragment>;
        if (entry.kind === "item") return <TabContextMenuItem key={entry.key} entry={entry} />;
        return null;
      })}
    </ContextMenuContent>
  );
}

function TabContextMenuItem({
  entry,
}: {
  entry: Extract<WorkspaceTabMenuEntry, { kind: "item" }>;
}) {
  const leading = useWorkspaceTabMenuLeadingIcon(entry.icon, entry.destructive);
  const trailing = useMemo(
    () => (entry.hint ? <Text style={styles.menuItemHint}>{entry.hint}</Text> : undefined),
    [entry.hint],
  );
  return (
    <ContextMenuItem
      testID={entry.testID}
      disabled={entry.disabled}
      destructive={entry.destructive}
      onSelect={entry.onSelect}
      tooltip={entry.tooltip}
      leading={leading}
      trailing={trailing}
    >
      {entry.label}
    </ContextMenuItem>
  );
}

const styles = StyleSheet.create((theme) => ({
  menuItemHint: {
    color: theme.colors.foregroundMuted,
    fontSize: theme.fontSize.sm,
  },
}));
