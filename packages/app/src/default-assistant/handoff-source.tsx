import { useAssistantConversationContext } from "./conversation";
import { useCallback, useEffect, useState } from "react";
import { Text, View } from "react-native";
import { useTranslation } from "react-i18next";
import { StyleSheet } from "react-native-unistyles";
import { Button } from "@/components/ui/button";
import { useHostRuntimeClient } from "@/runtime/host-runtime";
import { useHostFeature } from "@/runtime/host-features";
import { useSessionStore } from "@/stores/session-store";
import { navigateToAgent } from "@/utils/navigate-to-agent";

function useHandoffSourceId(serverId: string, agentId: string) {
  return useSessionStore(
    (state) =>
      state.sessions[serverId]?.agents.get(agentId)?.labels?.["paseo.handoff.sourceAgentId"],
  );
}

/** Used only in the history sheet; no request is made until the detail mounts. */
export function useAssistantOriginalHistorySource(serverId: string, agentId: string) {
  const sourceId = useHandoffSourceId(serverId, agentId);
  const supported = useHostFeature(serverId, "assistantOriginalHistory");
  return supported && sourceId && sourceId !== agentId ? sourceId : null;
}

/** Legacy navigation and isolation notices are independent of the history sheet. */
export function AssistantHandoffSource({
  serverId,
  agentId,
}: {
  serverId: string;
  agentId: string;
}) {
  const { t } = useTranslation();
  const conversation = useAssistantConversationContext();
  const sourceId = useHandoffSourceId(serverId, agentId);
  const isIsolation = useSessionStore(
    (state) =>
      state.sessions[serverId]?.agents.get(agentId)?.labels?.["paseo.handoff.reason"] ===
      "lead-runtime-isolation",
  );
  const openSource = useCallback(() => {
    if (sourceId) navigateToAgent({ serverId, agentId: sourceId, pin: true });
  }, [serverId, sourceId]);
  if (!sourceId || sourceId === agentId || (conversation && !isIsolation)) return null;
  return (
    <View style={styles.row} testID="assistant-handoff-source">
      <Text style={styles.notice}>
        {t(
          isIsolation ? "defaultAssistant.isolationMoved" : "defaultAssistant.handoffSourceNotice",
        )}
      </Text>
      <Button variant="ghost" onPress={openSource} testID="assistant-handoff-open-source">
        {t("defaultAssistant.handoffOpenSource")}
      </Button>
    </View>
  );
}

export function AssistantOriginalHistoryBody({
  serverId,
  agentId,
  sourceAgentId,
}: {
  serverId: string;
  agentId: string;
  sourceAgentId?: string;
}) {
  const { t } = useTranslation();
  const client = useHostRuntimeClient(serverId);
  const [data, setData] = useState<Awaited<
    ReturnType<NonNullable<typeof client>["readAssistantOriginalHistory"]>
  > | null>(null);
  const [failed, setFailed] = useState(false);
  useEffect(() => {
    if (!client) return;
    let mounted = true;
    const result = sourceAgentId
      ? client.readAssistantOriginalHistory(agentId, { sourceAgentId })
      : client.readAssistantOriginalHistory(agentId);
    void result.then(
      (result) => {
        if (mounted) setData(result);
      },
      () => {
        if (mounted) setFailed(true);
      },
    );
    return () => {
      mounted = false;
    };
  }, [agentId, client, sourceAgentId]);
  const history = data?.history;
  return (
    <View testID="assistant-original-history">
      <Text style={styles.notice}>{t("defaultAssistant.originalHistoryNotice")}</Text>
      {history?.state === "ready" ? (
        <View>
          {history.messages.map((message, index) => (
            <View key={index} style={styles.message}>
              <Text style={styles.notice}>
                {t(
                  message.role === "user"
                    ? "defaultAssistant.originalHistoryUser"
                    : "defaultAssistant.originalHistoryAssistant",
                )}
              </Text>
              <Text selectable style={styles.messageText}>
                {message.text}
                {message.clipped ? "…" : ""}
              </Text>
            </View>
          ))}
          {!history.messages.length ? (
            <Text style={styles.notice}>{t("defaultAssistant.originalHistoryEmpty")}</Text>
          ) : null}
          {history.hasMore ? (
            <Text style={styles.notice}>{t("defaultAssistant.originalHistoryLimited")}</Text>
          ) : null}
        </View>
      ) : (
        <Text style={styles.notice}>
          {t(
            !client || failed || data
              ? "defaultAssistant.originalHistoryUnavailable"
              : "defaultAssistant.originalHistoryLoading",
          )}
        </Text>
      )}
    </View>
  );
}

const styles = StyleSheet.create((theme) => ({
  row: {
    flexDirection: "row",
    alignItems: "center",
    flexWrap: "wrap",
    gap: theme.spacing[2],
    paddingHorizontal: theme.spacing[3],
  },
  notice: { color: theme.colors.foregroundMuted, fontSize: 12, flexShrink: 1 },
  message: { paddingVertical: theme.spacing[2] },
  messageText: { color: theme.colors.foreground, fontSize: 14 },
}));
