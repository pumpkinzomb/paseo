import { ChevronLeft, History } from "lucide-react-native";
import { AdaptiveModalSheet } from "@/components/adaptive-modal-sheet";
import { CallTranscriptBody } from "@/voice/call-transcript";
import { previousAssistantSegments } from "./conversation-model";
import { useCallback, useEffect, useMemo, useState } from "react";
import { ScrollView, Text, View } from "react-native";
import { useTranslation } from "react-i18next";
import { StyleSheet } from "react-native-unistyles";
import type { AssistantConversation } from "@getpaseo/protocol/messages";
import type { DaemonClient } from "@getpaseo/client/internal/daemon-client";
import { Button } from "@/components/ui/button";
import { useFetchQuery } from "@/data/query";
import { useHostFeature } from "@/runtime/host-features";
import { useHostRuntimeClient } from "@/runtime/host-runtime";
import { toErrorMessage } from "@/utils/error-messages";
import { useAssistantConversationContext } from "./conversation";
import { AssistantOriginalHistoryBody, useAssistantOriginalHistorySource } from "./handoff-source";

type HistoryRoute = "overview" | "calls" | { agentId: string } | { originalAgentId: string };

type Segment = AssistantConversation["segments"][number];
type Cursor = NonNullable<Parameters<DaemonClient["fetchAgentTimeline"]>[1]>["cursor"];

export function AssistantConversationHistory({
  serverId,
  agentId,
}: {
  serverId: string;
  agentId: string;
}) {
  const conversation = useAssistantConversationContext();
  const { t } = useTranslation();
  const originalSource = useAssistantOriginalHistorySource(serverId, agentId);
  const scope = JSON.stringify([
    serverId,
    agentId,
    conversation?.logicalId,
    conversation?.activeAgentId,
    originalSource,
  ]);
  const [selection, setSelection] = useState<{ scope: string; route: HistoryRoute } | null>(null);
  useEffect(() => setSelection(null), [scope]);
  const route = selection?.scope === scope ? selection.route : null;
  const setRoute = (route: HistoryRoute) => setSelection({ scope, route });
  const previous = useMemo(() => previousAssistantSegments(conversation), [conversation]);
  const supportsSources = useHostFeature(serverId, "assistantOriginalHistorySources");
  const client = useHostRuntimeClient(serverId);
  const opened = route !== null;
  const [discovered, setDiscovered] = useState<{ scope: string; ids: string[] } | null>(null);
  useEffect(() => {
    setDiscovered(null);
    if (!opened || !supportsSources || !client) return;
    let alive = true;
    void client.readAssistantOriginalHistory(agentId, { listOnly: true }).then(
      (result) => {
        if (alive && !result.error)
          setDiscovered({ scope, ids: result.availableSourceAgentIds ?? [] });
      },
      () => {},
    );
    return () => {
      alive = false;
    };
  }, [opened, supportsSources, client, scope, agentId]);
  const originalIds = supportsSources
    ? discovered?.scope === scope
      ? discovered.ids
      : []
    : originalSource
      ? [originalSource]
      : [];
  const segment =
    route && typeof route === "object" && "agentId" in route
      ? previous.find((item) => item.agentId === route.agentId)
      : undefined;
  const originalId =
    route && typeof route === "object" && "originalAgentId" in route ? route.originalAgentId : null;
  const close = useCallback(() => setSelection(null), []);
  const back = () => setRoute("overview");
  const overview =
    route === "overview" ||
    (typeof route === "object" && !segment && (!originalId || !originalIds.includes(originalId)));
  const originalLabel = (id: string) => {
    const entry = conversation?.segments.find((item) => item.agentId === id);
    const title = t("defaultAssistant.originalHistoryTitle");
    return entry?.model || entry?.provider ? `${title} · ${entry.model ?? entry.provider}` : title;
  };
  const segmentLabel = (item: Segment, index: number) =>
    t("defaultAssistant.historySegment", {
      index: index + 1,
      provider: item.provider,
      model: item.model ?? "",
    });
  const title = overview
    ? t("voiceCall.previousRecords")
    : route === "calls"
      ? t("defaultAssistant.historyCalls")
      : originalId
        ? originalLabel(originalId)
        : segment
          ? segmentLabel(segment, previous.indexOf(segment))
          : t("voiceCall.previousRecords");

  return (
    <View style={styles.container} testID="assistant-conversation-history">
      <Button
        variant="ghost"
        leftIcon={History}
        onPress={() => setRoute("overview")}
        testID="assistant-history-toggle"
        accessibilityLabel={t("voiceCall.previousRecords")}
      />
      {route !== null ? (
        <AdaptiveModalSheet visible header={{ title }} onClose={close} desktopMaxWidth={680}>
          <ScrollView key={JSON.stringify(route)} nestedScrollEnabled>
            {overview ? (
              <View style={styles.menu} testID="assistant-history-overview">
                <Button variant="ghost" onPress={() => setRoute("calls")}>
                  {t("defaultAssistant.historyCalls")}
                </Button>
                {previous.length ? (
                  <Text style={styles.notice}>{t("defaultAssistant.historyNotice")}</Text>
                ) : null}
                {previous.map((item, index) => (
                  <Button
                    key={item.agentId}
                    variant="ghost"
                    onPress={() => setRoute({ agentId: item.agentId })}
                    testID={`assistant-history-segment-${item.agentId}`}
                  >
                    {segmentLabel(item, index)}
                  </Button>
                ))}
                {originalIds.map((id) => (
                  <Button
                    key={id}
                    variant="ghost"
                    onPress={() => setRoute({ originalAgentId: id })}
                    testID="assistant-original-history-open"
                  >
                    {originalLabel(id)}
                  </Button>
                ))}
              </View>
            ) : (
              <View style={styles.menu}>
                <Button
                  variant="ghost"
                  leftIcon={ChevronLeft}
                  onPress={back}
                  testID="assistant-history-back"
                >
                  {t("voiceCall.previousRecords")}
                </Button>
                {route === "calls" ? (
                  <CallTranscriptBody serverId={serverId} agentId={agentId} />
                ) : originalId ? (
                  <AssistantOriginalHistoryBody
                    key={JSON.stringify([scope, originalId])}
                    serverId={serverId}
                    agentId={agentId}
                    sourceAgentId={supportsSources ? originalId : undefined}
                  />
                ) : segment ? (
                  <HistoryPage
                    key={segment.agentId}
                    serverId={serverId}
                    agentId={segment.agentId}
                  />
                ) : null}
              </View>
            )}
          </ScrollView>
        </AdaptiveModalSheet>
      ) : null}
    </View>
  );
}

function HistoryPage({
  serverId,
  agentId,
  cursor,
}: {
  serverId: string;
  agentId: string;
  cursor?: Cursor;
}) {
  const { t } = useTranslation();
  const client = useHostRuntimeClient(serverId);
  const [older, setOlder] = useState(false);
  const loadOlder = useCallback(() => setOlder(true), []);
  const query = useFetchQuery({
    queryKey: ["assistantSegmentHistory", serverId, agentId, cursor ?? null],
    queryFn: async () => {
      if (!client) throw new Error(t("defaultAssistant.handoffDisconnected"));
      const result = await client.fetchAgentTimeline(agentId, {
        direction: cursor ? "before" : "tail",
        cursor,
        limit: 100,
      });
      if (result.error) throw new Error(result.error);
      if (result.gap || result.staleCursor)
        throw new Error(t("defaultAssistant.handoffIncomplete"));
      return result;
    },
    dataShape: "value",
    staleTimeMs: 30_000,
    enabled: Boolean(client),
    retry: false,
  });
  const { refetch } = query;
  const retry = useCallback(() => {
    void refetch();
  }, [refetch]);
  if (query.error)
    return (
      <View>
        <Text style={styles.notice}>{toErrorMessage(query.error)}</Text>
        <Button variant="ghost" onPress={retry}>
          {t("common.actions.retry")}
        </Button>
      </View>
    );
  if (!query.data) return <Text style={styles.notice}>{t("defaultAssistant.historyLoading")}</Text>;
  const page = query.data;
  return (
    <View>
      {page.hasOlder && page.startCursor && older ? (
        <HistoryPage serverId={serverId} agentId={agentId} cursor={page.startCursor} />
      ) : null}
      {page.hasOlder && page.startCursor && !older ? (
        <Button variant="ghost" onPress={loadOlder}>
          {t("defaultAssistant.historyOlder")}
        </Button>
      ) : null}
      {page.entries.map((entry) => {
        const item = entry.item;
        if (
          (item.type !== "user_message" && item.type !== "assistant_message") ||
          typeof item.text !== "string"
        )
          return null;
        return (
          <View key={`${entry.seqStart}:${entry.seqEnd}`} style={styles.message}>
            <Text style={styles.role}>
              {item.type === "user_message"
                ? t("defaultAssistant.historyUser")
                : t("defaultAssistant.title")}
            </Text>
            <Text selectable style={styles.text}>
              {item.text}
            </Text>
          </View>
        );
      })}
      {!page.entries.length ? (
        <Text style={styles.notice}>{t("defaultAssistant.historyEmpty")}</Text>
      ) : null}
    </View>
  );
}

const styles = StyleSheet.create((theme) => ({
  container: { alignItems: "flex-end" },
  menu: { gap: theme.spacing[2], padding: theme.spacing[3] },
  message: { paddingVertical: theme.spacing[2] },
  role: { color: theme.colors.foregroundMuted, fontSize: theme.fontSize.sm },
  text: { color: theme.colors.foreground, fontSize: theme.fontSize.base },
  notice: {
    color: theme.colors.foregroundMuted,
    fontSize: theme.fontSize.sm,
    padding: theme.spacing[2],
  },
}));
