import { LoadingSpinner } from "@/components/ui/loading-spinner";
import { Alert } from "@/components/ui/alert";
import { Button } from "@/components/ui/button";
import { useCallback, useEffect, useMemo, useState } from "react";
import { CheckCircle2, ChevronRight, CircleAlert, SquareTerminal } from "lucide-react-native";
import { useTranslation } from "react-i18next";
import { Pressable, type PressableStateCallbackType, ScrollView, Text, View } from "react-native";
import invariant from "tiny-invariant";
import { StyleSheet, withUnistyles } from "react-native-unistyles";
import { usePaneContext } from "@/panels/pane-context";
import { definePanel, type PanelDescriptor } from "@/panels/panel-registry";
import { buildWorkspaceTabPersistenceKey } from "@/workspace-tabs/model";
import { CODE_SURFACE_DATASET } from "@/styles/code-surface";
import type { Theme } from "@/styles/theme";
import {
  useWorkspaceSetupStore,
  type WorkspaceSetupSnapshot,
} from "@/stores/workspace-setup-store";
import { useHostRuntimeClient } from "@/runtime/host-runtime";
import { useWorkspaceFields } from "@/stores/session-store-hooks";
import { useRetainedPanelActive } from "@/components/retained-panel";
import { useAppActivelyVisible } from "@/hooks/use-app-visible";
import { useHostFeature } from "@/runtime/host-features";
import { describeSetupFailure } from "@/panels/setup-failure";

function useSetupPanelDescriptor(
  target: { kind: "setup"; workspaceId: string },
  context: { serverId: string; workspaceId: string },
): PanelDescriptor {
  const { t } = useTranslation();
  const fields = useWorkspaceFields(context.serverId, target.workspaceId, (workspace) => ({
    status: workspace.setupStatus ?? null,
  }));

  if (fields?.status === "completed") {
    return {
      label: t("workspace.setup.descriptor.label"),
      subtitle: t("workspace.setup.descriptor.completed"),
      tooltip: t("workspace.setup.descriptor.completed"),
      titleState: "ready",
      icon: CheckCircle2,
      statusBucket: null,
    };
  }

  if (fields?.status === "failed") {
    return {
      label: t("workspace.setup.descriptor.label"),
      subtitle: t("workspace.setup.descriptor.failed"),
      tooltip: t("workspace.setup.descriptor.failed"),
      titleState: "ready",
      icon: CircleAlert,
      statusBucket: null,
    };
  }

  if (fields?.status === "blocked") {
    return {
      label: t("workspace.setup.descriptor.label"),
      subtitle: t("workspace.setup.descriptor.blocked"),
      tooltip: t("workspace.setup.descriptor.blocked"),
      titleState: "ready",
      icon: CircleAlert,
      statusBucket: null,
    };
  }

  return {
    label: t("workspace.setup.descriptor.label"),
    subtitle: t("workspace.setup.descriptor.workspace"),
    tooltip: t("workspace.setup.descriptor.workspace"),
    titleState: "ready",
    icon: SquareTerminal,
    statusBucket: fields?.status === "running" ? "running" : null,
  };
}

type CommandStatus = "running" | "completed" | "failed";

function CommandStatusIcon({ status }: { status: CommandStatus }) {
  if (status === "running") {
    return <ThemedLoadingSpinner size={14} uniProps={foregroundColorMapping} />;
  }
  if (status === "completed") {
    return <ThemedCheckCircle2 size={14} uniProps={greenColorMapping} />;
  }
  return <ThemedCircleAlert size={14} uniProps={redColorMapping} />;
}

function formatDuration(ms: number): string {
  if (ms < 1000) return `${ms}ms`;
  const seconds = Math.floor(ms / 1000);
  if (seconds < 60) return `${seconds}s`;
  const minutes = Math.floor(seconds / 60);
  const remainingSeconds = seconds % 60;
  return `${minutes}m ${remainingSeconds}s`;
}

/**
 * Process carriage returns in log text so progress-bar output renders cleanly.
 * Splits on \r, keeps only the last segment per CR-delimited group (unless followed by \n).
 */
function processCarriageReturns(text: string): string {
  if (!text.includes("\r")) return text;
  return text
    .split("\n")
    .map((line) => {
      if (!line.includes("\r")) return line;
      const segments = line.split("\r");
      return segments[segments.length - 1];
    })
    .join("\n");
}

type SetupCommand = WorkspaceSetupSnapshot["detail"]["commands"][number];

const EMPTY_COMMANDS: SetupCommand[] = [];

function SetupRetryAction({
  serverId,
  workspaceId,
  retry,
}: {
  serverId: string;
  workspaceId: string;
  retry: boolean;
}) {
  const { t } = useTranslation();
  const client = useHostRuntimeClient(serverId);
  const supportsSetupRun = useHostFeature(serverId, "workspaceSetupRun");
  const [runError, setRunError] = useState<string | null>(null);
  const [isRunningSetup, setIsRunningSetup] = useState(false);
  const runSetup = useCallback(async () => {
    if (!client) return;
    setRunError(null);
    setIsRunningSetup(true);
    try {
      const response = await client.runWorkspaceSetup(workspaceId);
      if (response.error) throw new Error(response.error);
      if (!response.started) setRunError(t("workspace.setup.failure.notStarted"));
    } catch (error) {
      setRunError(error instanceof Error ? error.message : t("workspace.setup.blocked.runFailed"));
    } finally {
      setIsRunningSetup(false);
    }
  }, [client, t, workspaceId]);

  if (!client || !supportsSetupRun) return null;
  return (
    <>
      <Button accessibilityRole="button" onPress={runSetup} loading={isRunningSetup}>
        {t(retry ? "workspace.setup.failure.retry" : "workspace.setup.blocked.run")}
      </Button>
      {runError ? (
        <Text selectable style={styles.errorText}>
          {runError}
        </Text>
      ) : null}
    </>
  );
}

function SetupFailureNotice({
  failure,
  blockedSource,
  canRetry,
  serverId,
  workspaceId,
}: {
  failure: NonNullable<ReturnType<typeof describeSetupFailure>>;
  blockedSource: WorkspaceSetupSnapshot["blockedSource"];
  canRetry: boolean;
  serverId: string;
  workspaceId: string;
}) {
  const { t } = useTranslation();
  const title = blockedSource
    ? t("workspace.setup.blocked.title")
    : t(`workspace.setup.failure.${failure.stage}`);
  const description = (
    <View style={styles.failureDetails}>
      {blockedSource ? (
        <Text style={styles.detailText}>
          {t("workspace.setup.blocked.description", {
            repository: blockedSource.headRepository,
          })}
        </Text>
      ) : null}
      {failure.stage === "command" ? (
        <Text selectable style={styles.failureCommand} testID="workspace-setup-failed-command">
          {failure.command}
        </Text>
      ) : null}
      {failure.error || !blockedSource ? (
        <Text selectable style={styles.detailText} testID="workspace-setup-error-detail">
          {failure.error ?? t("workspace.setup.failure.noDiagnostic")}
        </Text>
      ) : null}
      {canRetry && !blockedSource ? (
        <Text style={styles.detailText}>{t("workspace.setup.failure.sourceOnly")}</Text>
      ) : null}
    </View>
  );
  return (
    <Alert
      size="sm"
      variant={blockedSource ? "warning" : "error"}
      title={title}
      testID={blockedSource ? "workspace-setup-blocked" : "workspace-setup-failure"}
    >
      <View style={styles.failureBody}>
        {description}
        {canRetry || blockedSource ? (
          <SetupRetryAction serverId={serverId} workspaceId={workspaceId} retry={!blockedSource} />
        ) : null}
      </View>
    </Alert>
  );
}

function resolveAutoExpandIndex(commands: { index: number; status: string }[]): number | null {
  const running = commands.find((c) => c.status === "running");
  if (running) return running.index;
  if (commands.length > 0) return commands[commands.length - 1].index;
  return null;
}

function resolveSetupStatusLabel(
  status: string | undefined,
  labels: Record<CommandStatus | "blocked" | "waiting", string>,
): string {
  if (status === "running") return labels.running;
  if (status === "completed") return labels.completed;
  if (status === "failed") return labels.failed;
  if (status === "blocked") return labels.blocked;
  return labels.waiting;
}

interface BuildCommandRowPropsArgs {
  command: SetupCommand;
  autoExpandIndex: number | null;
  expandedIndices: Set<number>;
  manuallyCollapsed: Set<number>;
}

function buildCommandRowState(args: BuildCommandRowPropsArgs) {
  const { command, autoExpandIndex, expandedIndices, manuallyCollapsed } = args;
  const isExpanded = expandedIndices.has(command.index);
  const commandLog = command.log;
  const hasLog = commandLog.trim().length > 0;
  const isExpandable = command.status !== "running" || hasLog;
  const isAutoExpanded = command.index === autoExpandIndex && !manuallyCollapsed.has(command.index);
  const showDetail = isExpanded || isAutoExpanded;
  const processedLog = hasLog ? processCarriageReturns(commandLog) : "";
  return { hasLog, isExpandable, isAutoExpanded, showDetail, processedLog };
}

function useWorkspaceSetupSnapshot(serverId: string, workspaceId: string, enabled: boolean) {
  const client = useHostRuntimeClient(serverId);
  const key = buildWorkspaceTabPersistenceKey({ serverId, workspaceId });
  const snapshot = useWorkspaceSetupStore((state) => (key ? (state.snapshots[key] ?? null) : null));
  const applySnapshot = useWorkspaceSetupStore((state) => state.applySnapshot);
  const [error, setError] = useState<string | null>(null);
  useEffect(() => {
    if (!client || !enabled) return;
    setError(null);
    const subscription = client.observeWorkspaceSetup(workspaceId);
    const detach = subscription.subscribe({
      snapshot: (response) => {
        applySnapshot({ serverId, workspaceId, snapshot: response.snapshot });
      },
      update: (message) => {
        if (message.type === "workspace_setup_progress")
          applySnapshot({ serverId, workspaceId, snapshot: message.payload });
      },
      error: (failure) => setError(failure instanceof Error ? failure.message : String(failure)),
    });
    return () => {
      detach();
      void subscription
        .release()
        .catch((failure) => console.warn("Failed to release setup observation", failure));
    };
  }, [client, enabled, serverId, applySnapshot, workspaceId]);
  return { snapshot, error };
}

function useExpandedSetupCommands() {
  const [expandedIndices, setExpandedIndices] = useState<Set<number>>(new Set());
  const [manuallyCollapsed, setManuallyCollapsed] = useState<Set<number>>(new Set());
  const toggleExpanded = useCallback((index: number, isAutoExpanded: boolean) => {
    setExpandedIndices((prev) => {
      const next = new Set(prev);
      if (next.has(index) || isAutoExpanded) {
        next.delete(index);
        if (isAutoExpanded) setManuallyCollapsed((current) => new Set(current).add(index));
      } else {
        next.add(index);
        setManuallyCollapsed((current) => {
          const updated = new Set(current);
          updated.delete(index);
          return updated;
        });
      }
      return next;
    });
  }, []);
  return { expandedIndices, manuallyCollapsed, toggleExpanded };
}

function useCanRetryTaskSetup(serverId: string, workspaceId: string) {
  const workspace = useWorkspaceFields(serverId, workspaceId, (record) => ({
    canRetry:
      record.workspacePurpose === "task" &&
      record.workspaceKind === "worktree" &&
      record.creatorAgent?.serverId === serverId,
  }));
  return workspace?.canRetry === true;
}

function SetupPanel() {
  const { t } = useTranslation();
  const { serverId, target } = usePaneContext();
  invariant(target.kind === "setup", "SetupPanel requires setup target");

  const canRetryTask = useCanRetryTaskSetup(serverId, target.workspaceId);
  const isActive = useRetainedPanelActive();
  const isVisible = useAppActivelyVisible();
  const supportsObservation = useHostFeature(serverId, "workspaceSetupObservation");
  const { snapshot, error: observationError } = useWorkspaceSetupSnapshot(
    serverId,
    target.workspaceId,
    isActive && isVisible && supportsObservation,
  );

  const commands = snapshot?.detail.commands ?? EMPTY_COMMANDS;
  const hasNoSetupCommands = snapshot?.status === "completed" && commands.length === 0;
  const isWaiting = !snapshot || (snapshot.status === "running" && commands.length === 0);

  const { expandedIndices, manuallyCollapsed, toggleExpanded } = useExpandedSetupCommands();

  const failure = describeSetupFailure(snapshot);
  const autoExpandIndex =
    failure?.stage === "command" ? failure.index : resolveAutoExpandIndex(commands);
  const statusLabels = useMemo(
    () => ({
      running: t("workspace.setup.status.running"),
      completed: t("workspace.setup.status.completed"),
      failed: t("workspace.setup.status.failed"),
      blocked: t("workspace.setup.status.blocked"),
      waiting: t("workspace.setup.status.waiting"),
    }),
    [t],
  );
  const statusLabel = resolveSetupStatusLabel(snapshot?.status, statusLabels);

  return (
    <ScrollView
      style={styles.container}
      contentContainerStyle={styles.contentContainer}
      testID="workspace-setup-panel"
    >
      {/* Hidden element for status — preserves testID for E2E */}
      <Text style={styles.hiddenStatus} testID="workspace-setup-status">
        {statusLabel}
      </Text>
      {!supportsObservation && <Alert variant="warning" title={t("workspace.setup.updateHost")} />}
      {observationError && <Alert variant="error" description={observationError} />}
      {failure && (
        <SetupFailureNotice
          failure={failure}
          blockedSource={snapshot?.status === "blocked" ? snapshot.blockedSource : undefined}
          canRetry={canRetryTask}
          serverId={serverId}
          workspaceId={target.workspaceId}
        />
      )}
      {supportsObservation && (!observationError || snapshot) && (
        <SetupPanelBody
          commands={commands}
          isWaiting={isWaiting}
          hasNoSetupCommands={hasNoSetupCommands}
          autoExpandIndex={autoExpandIndex}
          expandedIndices={expandedIndices}
          manuallyCollapsed={manuallyCollapsed}
          onToggle={toggleExpanded}
        />
      )}
    </ScrollView>
  );
}

interface SetupPanelBodyProps {
  commands: SetupCommand[];
  isWaiting: boolean;
  hasNoSetupCommands: boolean;
  autoExpandIndex: number | null;
  expandedIndices: Set<number>;
  manuallyCollapsed: Set<number>;
  onToggle: (index: number, isAutoExpanded: boolean) => void;
}

function SetupPanelBody(props: SetupPanelBodyProps) {
  const { t } = useTranslation();
  const { commands } = props;
  if (props.isWaiting) {
    return (
      <View style={styles.waitingContainer}>
        <ThemedLoadingSpinner size="large" uniProps={foregroundMutedColorMapping} />
        <Text style={styles.waitingText}>{t("workspace.setup.waiting")}</Text>
      </View>
    );
  }
  if (props.hasNoSetupCommands) {
    return (
      <View style={styles.emptyContainer}>
        <Text
          style={styles.emptyText}
          accessible
          accessibilityLabel={t("workspace.setup.accessibility.noCommands")}
        >
          {t("workspace.setup.empty.noCommands")}
        </Text>
      </View>
    );
  }
  if (commands.length === 0) return null;
  return (
    <View style={styles.commandList}>
      {commands.map((command) => {
        const rowState = buildCommandRowState({
          command,
          autoExpandIndex: props.autoExpandIndex,
          expandedIndices: props.expandedIndices,
          manuallyCollapsed: props.manuallyCollapsed,
        });
        return (
          <SetupCommandRow
            key={`${command.index}:${command.command}`}
            command={command}
            {...rowState}
            onToggle={props.onToggle}
          />
        );
      })}
    </View>
  );
}

interface SetupCommandRowProps {
  command: SetupCommand;
  showDetail: boolean;
  isAutoExpanded: boolean;
  isExpandable: boolean;
  hasLog: boolean;
  processedLog: string;
  onToggle: (index: number, isAutoExpanded: boolean) => void;
}

function SetupCommandRow({
  command,
  showDetail,
  isAutoExpanded,
  isExpandable,
  hasLog,
  processedLog,
  onToggle,
}: SetupCommandRowProps) {
  const { t } = useTranslation();
  const handlePress = useCallback(() => {
    if (!isExpandable) return;
    onToggle(command.index, isAutoExpanded);
  }, [command.index, isAutoExpanded, isExpandable, onToggle]);

  const pressableStyle = useCallback(
    ({ pressed }: PressableStateCallbackType) => [
      styles.commandRow,
      showDetail && styles.commandRowExpanded,
      pressed && styles.commandRowPressed,
    ],
    [showDetail],
  );

  const accessibilityState = useMemo(() => ({ expanded: showDetail }), [showDetail]);

  return (
    <View style={styles.commandItem}>
      <Pressable
        onPress={handlePress}
        style={pressableStyle}
        accessibilityRole="button"
        accessibilityState={accessibilityState}
      >
        <View style={styles.commandStatusIcon}>
          <CommandStatusIcon status={command.status} />
        </View>
        <Text style={styles.commandText} numberOfLines={1}>
          {command.command}
        </Text>
        {command.durationMs != null ? (
          <Text style={styles.commandDuration}>{formatDuration(command.durationMs)}</Text>
        ) : null}
        <SetupCommandChevron showDetail={showDetail} />
      </Pressable>
      {showDetail ? (
        <View style={styles.commandDetail}>
          {hasLog ? (
            <ScrollView
              style={styles.logScroll}
              contentContainerStyle={styles.logScrollContent}
              horizontal={false}
              showsVerticalScrollIndicator
              testID="workspace-setup-log"
              accessible
              accessibilityLabel={t("workspace.setup.accessibility.log")}
            >
              <Text selectable dataSet={CODE_SURFACE_DATASET} style={styles.logText}>
                {processedLog}
              </Text>
            </ScrollView>
          ) : (
            <View
              style={styles.logScrollContent}
              testID="workspace-setup-log"
              accessible
              accessibilityLabel={t("workspace.setup.accessibility.log")}
            >
              <Text style={styles.emptyLogText}>{t("workspace.setup.log.noOutput")}</Text>
            </View>
          )}
        </View>
      ) : null}
    </View>
  );
}

export const setupPanelRegistration = definePanel("setup", {
  component: SetupPanel,
  useDescriptor: useSetupPanelDescriptor,
});

function SetupCommandChevron({ showDetail }: { showDetail: boolean }) {
  const chevronStyle = useMemo(
    () => [styles.chevron, showDetail && styles.chevronExpanded],
    [showDetail],
  );
  return (
    <ThemedChevronRight size={14} uniProps={foregroundMutedColorMapping} style={chevronStyle} />
  );
}

const ThemedLoadingSpinner = withUnistyles(LoadingSpinner);
const ThemedCheckCircle2 = withUnistyles(CheckCircle2);
const ThemedCircleAlert = withUnistyles(CircleAlert);
const ThemedChevronRight = withUnistyles(ChevronRight);

const foregroundColorMapping = (theme: Theme) => ({
  color: theme.colors.foreground,
});
const foregroundMutedColorMapping = (theme: Theme) => ({
  color: theme.colors.foregroundMuted,
});
const greenColorMapping = (theme: Theme) => ({
  color: theme.colors.palette.green[500],
});
const redColorMapping = (theme: Theme) => ({
  color: theme.colors.palette.red[500],
});

const styles = StyleSheet.create((theme) => ({
  container: {
    flex: 1,
    minHeight: 0,
    backgroundColor: theme.colors.surface0,
  },
  contentContainer: {
    padding: theme.spacing[4],
    flexGrow: 1,
    gap: theme.spacing[3],
  },
  hiddenStatus: {
    position: "absolute",
    width: 1,
    height: 1,
    overflow: "hidden",
    opacity: 0,
  },
  waitingContainer: {
    flex: 1,
    alignItems: "center",
    justifyContent: "center",
    gap: theme.spacing[3],
  },
  waitingText: {
    fontSize: theme.fontSize.base,
    color: theme.colors.foregroundMuted,
  },
  emptyContainer: {
    flex: 1,
    alignItems: "center",
    justifyContent: "center",
  },
  emptyText: {
    fontSize: theme.fontSize.base,
    color: theme.colors.foregroundMuted,
  },
  commandList: {
    gap: theme.spacing[2],
  },
  commandItem: {
    borderRadius: theme.borderRadius.lg,
    borderWidth: theme.borderWidth[1],
    borderColor: theme.colors.border,
    overflow: "hidden",
  },
  commandRow: {
    flexDirection: "row",
    alignItems: "center",
    gap: theme.spacing[2],
    paddingHorizontal: theme.spacing[3],
    paddingVertical: theme.spacing[2],
    backgroundColor: theme.colors.surface1,
  },
  commandRowExpanded: {
    borderBottomWidth: theme.borderWidth[1],
    borderBottomColor: theme.colors.border,
  },
  commandRowPressed: {
    opacity: 0.8,
  },
  commandStatusIcon: {
    width: 18,
    height: 18,
    alignItems: "center",
    justifyContent: "center",
    flexShrink: 0,
  },
  commandText: {
    flex: 1,
    fontSize: theme.fontSize.base,
    color: theme.colors.foreground,
  },
  commandDuration: {
    fontSize: theme.fontSize.sm,
    color: theme.colors.foregroundMuted,
    flexShrink: 0,
  },
  chevron: {
    flexShrink: 0,
  },
  chevronExpanded: {
    transform: [{ rotate: "90deg" }],
  },
  commandDetail: {
    backgroundColor: theme.colors.surface0,
  },
  logScroll: {
    maxHeight: 400,
  },
  logScrollContent: {
    padding: theme.spacing[3],
  },
  logText: {
    fontFamily: theme.fontFamily.mono,
    fontSize: theme.fontSize.code,
    lineHeight: 20,
    color: theme.colors.foreground,
  },
  emptyLogText: {
    fontSize: theme.fontSize.base,
    color: theme.colors.foregroundMuted,
    fontStyle: "italic",
  },
  failureBody: {
    flex: 1,
    alignItems: "flex-start",
    gap: theme.spacing[2],
  },
  failureDetails: {
    alignSelf: "stretch",
    gap: theme.spacing[2],
  },
  detailText: {
    fontSize: theme.fontSize.sm,
    color: theme.colors.foreground,
  },
  failureCommand: {
    fontSize: theme.fontSize.code,
    fontFamily: theme.fontFamily.mono,
    color: theme.colors.foreground,
  },
  errorText: {
    fontSize: theme.fontSize.sm,
    color: theme.colors.foreground,
  },
}));
