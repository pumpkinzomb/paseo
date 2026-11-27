import { Text, View } from "react-native";
import { StyleSheet } from "react-native-unistyles";
import { useTranslation } from "react-i18next";
import { ParentAgentCallout } from "@/subagents/parent";
import { createContext, useContext, useEffect, useState } from "react";
import { getHostRuntimeStore } from "@/runtime/host-runtime";
import { planTimelineTailFetch } from "@/timeline/timeline-sync-plan";
import { toErrorMessage } from "@/utils/error-messages";
import type { ViewedTimelineStatus } from "@/timeline/viewed-timeline-sync";

interface HistoryState {
  status: ViewedTimelineStatus;
  error: string | null;
  retry: () => void;
}
const Context = createContext<HistoryState | null>(null);
export const CompletedTaskHistoryProvider = Context.Provider;
export const useCompletedTaskHistory = () => useContext(Context);

/** Stored history is a finite read. It must not subscribe to live runtime demand. */
export function useCompletedTaskHistoryRead(serverId: string, agentId: string, enabled: boolean) {
  const [attempt, setAttempt] = useState(0);
  const key = `${serverId}:${agentId}`;
  const [result, setResult] = useState<Pick<HistoryState, "status" | "error"> & { key: string }>({
    key,
    status: "pending",
    error: null,
  });
  useEffect(() => {
    if (!enabled) return;
    let current = true;
    setResult({ key, status: attempt ? "retrying" : "pending", error: null });
    const runtime = getHostRuntimeStore();
    void runtime
      .prepareAgentTimeline(serverId, agentId)
      .then(() =>
        runtime.fetchAgentTimeline(serverId, agentId, {
          ...planTimelineTailFetch(),
          timeout: 10_000,
        }),
      )
      .then(() => {
        if (current) setResult({ key, status: "ready", error: null });
        return undefined;
      })
      .catch((error: unknown) => {
        if (current) setResult({ key, status: "error", error: toErrorMessage(error) });
      });
    return () => {
      current = false;
    };
  }, [serverId, agentId, enabled, attempt, key]);
  return {
    ...(result.key === key ? result : { status: "pending" as const, error: null }),
    retry: () => setAttempt((value) => value + 1),
  };
}

export function HistoryFooter({
  serverId,
  parentAgentId,
}: {
  serverId: string;
  parentAgentId: string | null;
}) {
  const completedHistory = useCompletedTaskHistory();
  const { t } = useTranslation();
  return (
    <View>
      {completedHistory ? (
        <Text style={styles.notice} testID="completed-task-history-notice">
          {t("agentPanel.completedTask.callout")}
        </Text>
      ) : null}
      {parentAgentId ? (
        <ParentAgentCallout serverId={serverId} parentAgentId={parentAgentId} />
      ) : null}
    </View>
  );
}
const styles = StyleSheet.create((theme) => ({
  notice: { color: theme.colors.foregroundMuted, padding: theme.spacing[3], textAlign: "center" },
}));
