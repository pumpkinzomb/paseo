import type { DesktopLocalUpdateRuntimeReason } from "@/desktop/host";
import { useMemo } from "react";
import { useLocalAppUpdate } from "@/hooks/use-local-app-update";
import type { Theme } from "@/styles/theme";
import { Text, View } from "react-native";
import { CircleArrowUp, GitBranch } from "lucide-react-native";
import { useTranslation } from "react-i18next";
import { StyleSheet, withUnistyles } from "react-native-unistyles";
import { Button } from "@/components/ui/button";
import { Tooltip, TooltipTrigger, TooltipContent } from "@/components/ui/tooltip";
import { StatusBadge } from "@/components/ui/status-badge";
import { resolveAppVersion } from "@/utils/app-version";

const foregroundMutedIconColorMapping = (theme: Theme) => ({ color: theme.colors.foregroundMuted });
const ThemedGitBranch = withUnistyles(GitBranch);
const FAILURE_KEYS = {
  blocked: "localAppUpdate.blocked",
  recovery_required: "localAppUpdate.recoveryRequired",
  failed: "localAppUpdate.failed",
} as const;
const WAIT_KEYS = {
  runtime_busy: "localAppUpdate.waitingForRuntime",
  foreground_turn: "localAppUpdate.waitingForForeground",
  approval_pending: "localAppUpdate.waitingForApproval",
  codex_background_command: "localAppUpdate.waitingForCodexCommand",
} as const;
const DEV_BUILD_LABEL = process.env.EXPO_PUBLIC_PASEO_DEV_BUILD_LABEL?.trim() || null;

/** Only a trusted local controller may supply a verified candidate and its action.
 * No candidate is inferred from the package version or development label.
 * The production caller deliberately supplies no update until that bridge exists.
 */
export type LocalAppUpdate =
  | { status: "unavailable" }
  | {
      status: "verified";
      releaseId: string;
      pending?: boolean;
      retryable?: boolean;
      onUpdateAndRestart: () => void;
    };

export function ConnectedAppVersionStatus() {
  const bridge = useLocalAppUpdate();
  return (
    <AppVersionStatus
      version={bridge.version}
      update={bridge.update}
      productionReady={bridge.ready}
      prepared={bridge.prepared}
      failure={bridge.failure}
      failureReason={bridge.failureReason}
      waiting={bridge.waiting}
      onCancel={bridge.cancel}
    />
  );
}

export function AppVersionStatus({
  version = resolveAppVersion(),
  update,
  productionReady = false,
  prepared = false,
  failure = null,
  failureReason,
  waiting = null,
  onCancel,
}: {
  version?: string | null;
  update?: LocalAppUpdate;
  productionReady?: boolean;
  prepared?: boolean;
  failure?: "blocked" | "failed" | "recovery_required" | null;
  failureReason?: "transport_mismatch" | DesktopLocalUpdateRuntimeReason | null;
  waiting?: { canCancel: boolean; reason?: DesktopLocalUpdateRuntimeReason } | null;
  onCancel?: () => void;
}) {
  const { t } = useTranslation();
  if (!version) return null;
  const canUpdate =
    !waiting &&
    productionReady &&
    update?.status === "verified" &&
    update.releaseId.trim() &&
    (!failure || (failure === "blocked" && update.retryable === true));
  return (
    <View style={styles.row} testID="sidebar-build-status">
      <View style={styles.mainRow} testID="app-version-action-row">
        <Text
          style={styles.version}
          numberOfLines={1}
          accessibilityLabel={t("localAppUpdate.version", { version })}
          testID="app-version-label"
        >
          v{version}
        </Text>
        {canUpdate && update?.status === "verified" ? (
          <UpdateAction update={update} retry={failure === "blocked"} />
        ) : null}
        {waiting?.canCancel ? (
          <Button size="sm" variant="ghost" onPress={onCancel} testID="local-app-update-cancel">
            {t("common.actions.cancel")}
          </Button>
        ) : null}
        <PreparedUpdateLabel prepared={prepared} hasAction={!!canUpdate} hasFailure={!!failure} />
      </View>
      <UpdateFeedback waiting={waiting} failure={failure} reason={failureReason} />
    </View>
  );
}

function UpdateFeedback({
  waiting,
  failure,
  reason,
}: {
  waiting: Parameters<typeof AppVersionStatus>[0]["waiting"];
  failure: Parameters<typeof AppVersionStatus>[0]["failure"];
  reason: Parameters<typeof AppVersionStatus>[0]["failureReason"];
}) {
  const { t } = useTranslation();
  if (waiting)
    return (
      <Text
        accessibilityLiveRegion="polite"
        style={styles.failure}
        testID="local-app-update-waiting"
      >
        {t(WAIT_KEYS[waiting.reason ?? "runtime_busy"])}
      </Text>
    );
  if (failure)
    return (
      <Text accessibilityRole="alert" testID="local-app-update-error" style={styles.failure}>
        {t(localUpdateFailureKey(failure, reason))}
      </Text>
    );
  return null;
}

function localUpdateFailureKey(
  failure: NonNullable<Parameters<typeof AppVersionStatus>[0]["failure"]>,
  reason: Parameters<typeof AppVersionStatus>[0]["failureReason"],
) {
  if (failure === "blocked" && reason === "transport_mismatch")
    return "localAppUpdate.transportMismatch";
  if (failure === "blocked" && reason === "codex_background_command")
    return "localAppUpdate.codexCommandStillRunning";
  if (failure === "blocked" && reason === "approval_pending")
    return "localAppUpdate.approvalStillPending";
  if (failure === "blocked" && reason === "foreground_turn")
    return "localAppUpdate.foregroundStillRunning";
  if (failure === "blocked" && reason === "runtime_busy") return "localAppUpdate.runtimeStillBusy";
  return FAILURE_KEYS[failure];
}

function PreparedUpdateLabel({
  prepared,
  hasAction,
  hasFailure,
}: {
  prepared: boolean;
  hasAction: boolean;
  hasFailure: boolean;
}) {
  const { t } = useTranslation();
  if (!prepared || hasAction || hasFailure) return null;
  return (
    <Text style={styles.version} testID="local-app-update-prepared">
      {t("localAppUpdate.prepared")}
    </Text>
  );
}

function UpdateAction({
  update,
  retry,
}: {
  update: Extract<LocalAppUpdate, { status: "verified" }>;
  retry: boolean;
}) {
  const { t } = useTranslation();
  const hint = t(retry ? "localAppUpdate.retryHint" : "localAppUpdate.restartHint");
  let label = t("localAppUpdate.update");
  if (retry) label = t("common.actions.retry");
  if (update.pending) label = t("localAppUpdate.updating");
  return (
    <View style={styles.action}>
      <Tooltip>
        <TooltipTrigger asChild>
          <Button
            size="sm"
            variant="ghost"
            leftIcon={CircleArrowUp}
            loading={update.pending}
            disabled={update.pending}
            onPress={update.onUpdateAndRestart}
            accessibilityLabel={update.pending ? label : hint}
            testID="local-app-update-restart"
          >
            {label}
          </Button>
        </TooltipTrigger>
        <TooltipContent>
          <Text style={styles.hint}>{hint}</Text>
        </TooltipContent>
      </Tooltip>
    </View>
  );
}

/** This label describes the build, not the selected workspace's Git branch. */
export function DevelopmentBuildBadge({ label = DEV_BUILD_LABEL }: { label?: string | null }) {
  const { t } = useTranslation();
  const leading = useMemo(
    () => <ThemedGitBranch size={12} uniProps={foregroundMutedIconColorMapping} />,
    [],
  );
  if (!label?.trim()) return null;
  return (
    <View
      pointerEvents="none"
      style={styles.buildBadge}
      testID="dev-build-label"
      accessibilityLabel={t("localAppUpdate.developmentBuild", { label })}
    >
      <StatusBadge label={label} size="xs" leading={leading} />
    </View>
  );
}

const styles = StyleSheet.create((theme) => ({
  failure: {
    fontSize: theme.fontSize.sm,
    color: theme.colors.foregroundMuted,
  },
  row: {
    minHeight: 32,
    justifyContent: "center",
    gap: theme.spacing[1],
    paddingHorizontal: theme.spacing[3],
    paddingVertical: theme.spacing[0.5],
    borderBottomWidth: 1,
    borderBottomColor: theme.colors.border,
  },
  mainRow: {
    flexDirection: "row",
    alignItems: "center",
    justifyContent: "space-between",
    gap: theme.spacing[1],
  },
  action: { flexShrink: 0 },
  hint: { fontSize: theme.fontSize.sm, color: theme.colors.foreground },
  version: {
    flexShrink: 1,
    color: theme.colors.foregroundMuted,
    fontSize: theme.fontSize.sm,
  },
  buildBadge: { maxWidth: 160, overflow: "hidden", flexShrink: 1 },
}));
