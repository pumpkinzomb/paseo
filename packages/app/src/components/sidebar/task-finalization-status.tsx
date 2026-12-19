import { Text } from "react-native";
import { StyleSheet } from "react-native-unistyles";
import { useTranslation } from "react-i18next";
import { Tooltip, TooltipContent, TooltipTrigger } from "@/components/ui/tooltip";
import { taskLifecyclePresentation, type TaskLifecycleInput } from "./task-lifecycle";

export function TaskFinalizationStatus({
  workspace,
}: {
  workspace: TaskLifecycleInput & { workspaceId: string };
}) {
  const { t } = useTranslation();
  const state = taskLifecyclePresentation(workspace);
  if (!state) return null;
  const label = t(`developmentReview.lifecycle.${state.stage}`);
  const reason = "reason" in state ? state.reason : undefined;
  const retry =
    "attempts" in state && state.stage !== "invalidated" && state.nextAttemptAt
      ? t("developmentReview.lifecycleRetry", {
          count: state.attempts,
          at: state.nextAttemptAt,
        })
      : "";
  const accounting = workspace.taskCleanupAccounting;
  let accountingMessage = "";
  if (accounting && ["pending", "blocked"].includes(accounting.state))
    accountingMessage = t(`developmentReview.accounting.${accounting.state}`);
  if (accounting?.state === "purged" && accounting.logicalBytes !== undefined) {
    accountingMessage = t("developmentReview.accountingBytes", { bytes: accounting.logicalBytes });
    if (accounting.reclaimedRoots !== undefined)
      accountingMessage += ` · ${t("developmentReview.accountingRoots", { roots: accounting.reclaimedRoots })}`;
  }
  let blocker: string | undefined;
  if (reason === "Completion scope changed; declare the reviewed task again")
    blocker = t("developmentReview.reviewScope");
  if (reason === "Unpublished paseo.json differs from verified local main history")
    blocker = t("developmentReview.reviewConfig");
  if (reason === "Task checkout contains unpublished files")
    blocker = t("developmentReview.reviewFiles");
  const message = [blocker ?? label, accountingMessage].filter(Boolean).join(" · ");
  const details = [message, reason, retry, accounting?.reason].filter(Boolean).join("\n");
  return (
    <Tooltip enabledOnMobile>
      <TooltipTrigger accessibilityRole="button" accessibilityLabel={message}>
        <Text
          testID={`task-finalization-${workspace.workspaceId}`}
          numberOfLines={2}
          style={styles.status}
        >
          {message}
        </Text>
      </TooltipTrigger>
      <TooltipContent>
        <Text style={styles.diagnostic}>{details}</Text>
      </TooltipContent>
    </Tooltip>
  );
}
const styles = StyleSheet.create((theme) => ({
  diagnostic: { color: theme.colors.popoverForeground, fontSize: theme.fontSize.sm },
  status: { color: theme.colors.foregroundMuted, fontSize: theme.fontSize.sm },
}));
