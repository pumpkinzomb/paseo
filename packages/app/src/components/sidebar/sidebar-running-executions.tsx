import { useCallback, useMemo, useState, useSyncExternalStore } from "react";
import { Text, View } from "react-native";
import { useTranslation } from "react-i18next";
import { StyleSheet } from "react-native-unistyles";
import { MoreVertical, Terminal, Globe } from "lucide-react-native";
import type { SidebarProjectEntry } from "@/hooks/use-sidebar-workspaces-list";
import { pluginTerminals } from "@/plugins/client-state/terminals";
import { useSessionStore } from "@/stores/session-store";
import { navigateToWorkspace } from "@/stores/navigation-active-workspace-store";
import { useToast } from "@/contexts/toast-context";
import { openExternalUrl } from "@/utils/open-external-url";
import { confirmDialog } from "@/utils/confirm-dialog";
import { DensityIcon } from "@/components/ui/density-icon";
import { ToolbarButton } from "@/components/ui/pane-content-toolbar";
import {
  ContextMenu,
  ContextMenuTrigger,
  ContextMenuContent,
  ContextMenuItem,
} from "@/components/ui/context-menu";
import { DropdownMenu, DropdownMenuContent, DropdownMenuItem } from "@/components/ui/dropdown-menu";
import { SidebarSectionHeader } from "./sidebar-section-header";
import {
  collectRunningExecutions,
  collectUnassignedExecutions,
  type RunningExecution,
} from "./running-executions";

export function SidebarRunningExecutions({
  project,
  onOpen,
}: {
  project: SidebarProjectEntry;
  onOpen?: () => void;
}) {
  const { t } = useTranslation();
  const terminals = useSyncExternalStore(
    pluginTerminals.subscribe,
    pluginTerminals.getHostTerminals,
  );
  const sessions = useSessionStore((state) => state.sessions);
  const [collapsed, setCollapsed] = useState(false);
  const toggleCollapsed = useCallback(() => setCollapsed((value) => !value), []);
  const executions = useMemo(() => {
    const workspaces = Object.entries(sessions).flatMap(([hostId, session]) =>
      [...session.workspaces.values()].map((workspace) => ({ hostId, workspace })),
    );
    const projectWorkspaces = new Set(
      workspaces
        .filter(({ hostId, workspace }) =>
          project.hosts.some(
            (host) => host.serverId === hostId && host.projectId === workspace.projectId,
          ),
        )
        .map(({ hostId, workspace }) => `${hostId}:${workspace.id}`),
    );
    return collectRunningExecutions(workspaces, terminals).filter((execution) =>
      projectWorkspaces.has(`${execution.hostId}:${execution.workspaceId}`),
    );
  }, [project.hosts, sessions, terminals]);
  const errors = pluginTerminals.getErrors?.();
  const hasError = project.hosts.some((host) => errors?.has(host.serverId));
  if (executions.length === 0 && !hasError) return null;
  return (
    <View style={styles.section} testID={`sidebar-running-${project.viewKey}`}>
      <SidebarSectionHeader
        title={t("sidebar.executions.title", { count: executions.length })}
        collapsed={collapsed}
        onToggle={toggleCollapsed}
      />
      {hasError ? <Text style={styles.detail}>{t("sidebar.executions.unavailable")}</Text> : null}
      {!collapsed
        ? executions.map((execution) => (
            <ExecutionRow key={execution.key} execution={execution} onOpen={onOpen} />
          ))
        : null}
    </View>
  );
}

export function SidebarUnassignedExecutions() {
  const { t } = useTranslation();
  const terminals = useSyncExternalStore(
    pluginTerminals.subscribe,
    pluginTerminals.getHostTerminals,
  );
  const sessions = useSessionStore((state) => state.sessions);
  const executions = useMemo(() => {
    const workspaces = Object.entries(sessions).flatMap(([hostId, session]) =>
      [...session.workspaces.values()].map((workspace) => ({ hostId, workspace })),
    );
    return collectUnassignedExecutions(workspaces, terminals);
  }, [sessions, terminals]);
  if (executions.length === 0) return null;
  return (
    <View style={styles.section} testID="sidebar-unassigned-executions">
      <SidebarSectionHeader
        title={t("sidebar.executions.unassigned", { count: executions.length })}
      />
      {executions.map((execution) => (
        <ExecutionRow key={execution.key} execution={execution} />
      ))}
    </View>
  );
}

function ExecutionRow({ execution, onOpen }: { execution: RunningExecution; onOpen?: () => void }) {
  const { t } = useTranslation();
  const toast = useToast();
  const [pending, setPending] = useState(false);
  const client = useSessionStore((state) => state.sessions[execution.hostId]?.client ?? null);
  const openTerminal = useCallback(() => {
    if (!execution.terminalId || !execution.workspaceId) return;
    navigateToWorkspace({
      serverId: execution.hostId,
      workspaceId: execution.workspaceId,
      target: { kind: "terminal", terminalId: execution.terminalId },
    });
    onOpen?.();
  }, [execution.hostId, execution.workspaceId, execution.terminalId, onOpen]);
  const openAddress = useCallback(async () => {
    if (!execution.url) return;
    try {
      await openExternalUrl(execution.url);
    } catch (error) {
      toast.error(String(error));
    }
  }, [execution.url, toast]);
  const stop = useCallback(async () => {
    if (!client || !client.isConnected || pending) return;
    setPending(true);
    try {
      const confirmed = await confirmDialog({
        title: t("sidebar.executions.stop"),
        message: t("sidebar.executions.stopConfirm", { name: execution.title }),
        confirmLabel: t("sidebar.executions.stop"),
        cancelLabel: t("common.cancel"),
      });
      if (!confirmed) return;
      if (!client.isConnected) throw new Error(t("sidebar.executions.unavailable"));
      if (execution.scriptName && execution.workspaceId) {
        const result = await client.stopWorkspaceScript(
          execution.workspaceId,
          execution.scriptName,
        );
        if (result.error) throw new Error(result.error);
        toast.show(t("sidebar.executions.stopped"));
      } else if (execution.terminalId) {
        client.sendTerminalInput(execution.terminalId, { type: "input", data: "\u0003" });
        toast.show(t("sidebar.executions.stopRequested"));
      }
    } catch (error) {
      toast.error(String(error));
    } finally {
      setPending(false);
    }
  }, [client, pending, execution, t, toast]);
  const stopDisabled = pending || !client?.isConnected;
  const canOpenTerminal = execution.terminalId !== null && execution.workspaceId !== null;
  return (
    <ContextMenu>
      <View style={styles.row}>
        <ContextMenuTrigger onPress={openTerminal} disabled={!canOpenTerminal} style={styles.main}>
          <DensityIcon
            icon={execution.kind === "service" ? Globe : Terminal}
            size="sm"
            color="foregroundMuted"
          />
          <View style={styles.labels}>
            <Text style={styles.title} numberOfLines={1}>
              {execution.title}
            </Text>
            <Text style={styles.detail} numberOfLines={1}>
              {execution.workspaceName} · {t(`sidebar.executions.${execution.kind}`)}
            </Text>
            {execution.url ? (
              <Text style={styles.detail} numberOfLines={1}>
                {execution.url}
              </Text>
            ) : null}
          </View>
        </ContextMenuTrigger>
        <DropdownMenu>
          <ToolbarButton kind="menu" label={t("sidebar.executions.actions")}>
            <DensityIcon icon={MoreVertical} size="sm" color="foregroundMuted" />
          </ToolbarButton>
          <DropdownMenuContent>
            <DropdownMenuItem onSelect={openTerminal} disabled={!canOpenTerminal}>
              {t("sidebar.executions.openTerminal")}
            </DropdownMenuItem>
            {execution.url ? (
              <DropdownMenuItem onSelect={openAddress}>
                {t("sidebar.executions.openAddress")}
              </DropdownMenuItem>
            ) : null}
            <DropdownMenuItem
              onSelect={stop}
              disabled={stopDisabled}
              status={pending ? "pending" : "idle"}
            >
              {t("sidebar.executions.stop")}
            </DropdownMenuItem>
          </DropdownMenuContent>
        </DropdownMenu>
      </View>
      <ContextMenuContent>
        <ContextMenuItem onSelect={openTerminal} disabled={!canOpenTerminal}>
          {t("sidebar.executions.openTerminal")}
        </ContextMenuItem>
        {execution.url ? (
          <ContextMenuItem onSelect={openAddress}>
            {t("sidebar.executions.openAddress")}
          </ContextMenuItem>
        ) : null}
        <ContextMenuItem
          onSelect={stop}
          disabled={stopDisabled}
          status={pending ? "pending" : "idle"}
        >
          {t("sidebar.executions.stop")}
        </ContextMenuItem>
      </ContextMenuContent>
    </ContextMenu>
  );
}

const styles = StyleSheet.create((theme) => ({
  section: { paddingLeft: theme.spacing[3] },
  row: { flexDirection: "row", alignItems: "center" },
  main: {
    flex: 1,
    minWidth: 0,
    flexDirection: "row",
    alignItems: "center",
    gap: theme.spacing[2],
    padding: theme.spacing[2],
    borderRadius: theme.borderRadius.sm,
  },
  labels: { flex: 1, minWidth: 0 },
  title: { color: theme.colors.foreground, fontSize: theme.fontSize.base },
  detail: { color: theme.colors.foregroundMuted, fontSize: theme.fontSize.sm },
}));
