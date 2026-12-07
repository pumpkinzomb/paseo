import { useCallback, useEffect, useRef, useState } from "react";
import { useLocalSearchParams, useRouter } from "expo-router";
import { ScrollView, Text, View } from "react-native";
import { StyleSheet } from "react-native-unistyles";
import { useTranslation } from "react-i18next";
import { HostRouteBootstrapBoundary } from "@/components/host-route-bootstrap-boundary";
import { MenuHeader } from "@/components/headers/menu-header";
import { Button } from "@/components/ui/button";
import {
  chooseArchivedSession,
  mergeStoredHistoryPage,
  type StoredHistoryPage,
} from "@/components/sidebar/stored-session-history";
import { useDirectoryDemand } from "@/hooks/use-directory-demand";
import { useHostRuntimeSnapshot } from "@/runtime/host-runtime";
import { useSessionStore } from "@/stores/session-store";
import { useHasHydratedWorkspaces } from "@/stores/session-store-hooks";
import { planTimelineTailFetch } from "@/timeline/timeline-sync-plan";
import { buildHostRootRoute } from "@/utils/host-routes";
import { toErrorMessage } from "@/utils/error-messages";

export default function StoredSessionHistoryRoute() {
  const params = useLocalSearchParams<{
    serverId: string;
    agentId: string;
    workspaceId?: string;
    parentWorkspaceId?: string;
  }>();
  const normalized = {
    serverId: typeof params.serverId === "string" ? params.serverId : "",
    agentId: typeof params.agentId === "string" ? params.agentId : "",
    workspaceId: typeof params.workspaceId === "string" ? params.workspaceId : "",
    parentWorkspaceId: typeof params.parentWorkspaceId === "string" ? params.parentWorkspaceId : "",
  };
  return (
    <HostRouteBootstrapBoundary>
      <StoredSessionHistory key={JSON.stringify(normalized)} {...normalized} />
    </HostRouteBootstrapBoundary>
  );
}

export function StoredSessionHistory({
  serverId,
  agentId,
  workspaceId,
  parentWorkspaceId,
}: {
  serverId: string;
  agentId: string;
  workspaceId: string;
  parentWorkspaceId: string;
}) {
  const router = useRouter();
  const { t } = useTranslation();
  useDirectoryDemand(serverId || null);
  const hydrated = useHasHydratedWorkspaces(serverId);
  const entry = useSessionStore((state) =>
    chooseArchivedSession(state.sessions[serverId], { parentWorkspaceId, workspaceId, agentId }),
  );
  const runtime = useHostRuntimeSnapshot(serverId);
  const client = runtime?.connectionStatus === "online" ? runtime.client : null;
  const [page, setPage] = useState<StoredHistoryPage>();
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const pending = useRef<object | null>(null);
  const canRead = hydrated && Boolean(entry && client);
  const close = useCallback(() => {
    if (router.canGoBack()) router.back();
    else router.replace(buildHostRootRoute(serverId));
  }, [router, serverId]);
  const load = useCallback(
    async (previous?: StoredHistoryPage) => {
      if (!client || !canRead || pending.current) return;
      const token = {};
      pending.current = token;
      setBusy(true);
      setError(null);
      try {
        const plan = planTimelineTailFetch();
        const response = await client.fetchAgentTimeline(agentId, {
          ...plan,
          ...(previous?.cursor
            ? {
                direction: "before" as const,
                cursor: { epoch: previous.cursor.epoch, seq: previous.cursor.startSeq },
              }
            : {}),
          storedOnly: true,
          timeout: 10_000,
        });
        if (pending.current !== token) return;
        if (response.agentId !== agentId)
          throw new Error("Stored history did not match the requested session.");
        setPage(mergeStoredHistoryPage(previous, response));
      } catch (cause) {
        if (pending.current === token) setError(toErrorMessage(cause));
      } finally {
        if (pending.current === token) {
          pending.current = null;
          setBusy(false);
        }
      }
    },
    [agentId, canRead, client],
  );
  useEffect(() => {
    setPage(undefined);
    setError(null);
    setBusy(false);
    void load();
    return () => {
      pending.current = null;
    };
  }, [load]);

  const messages = canRead
    ? page?.items.filter(
        (item) => item.kind === "user_message" || item.kind === "assistant_message",
      )
    : undefined;
  return (
    <View style={styles.container} testID="archived-sub-session-history">
      <MenuHeader
        title={entry?.name ?? t("sessions.title")}
        rightContent={<Button onPress={close}>{t("common.actions.close")}</Button>}
      />
      <ScrollView contentContainerStyle={styles.content}>
        <Text style={styles.copy}>{t("agentPanel.completedTask.title")}</Text>
        {client && (!hydrated || busy) ? (
          <Text style={styles.copy}>{t("defaultAssistant.historyLoading")}</Text>
        ) : null}
        {!client || (hydrated && !entry) ? (
          <Text style={styles.copy}>{t("sessions.hostLoadFailed", { host: serverId })}</Text>
        ) : null}
        {error && canRead ? (
          <View>
            <Text style={styles.copy}>{error}</Text>
            <Button onPress={() => void load(page)}>{t("common.actions.retry")}</Button>
          </View>
        ) : null}
        {canRead && page?.hasOlder && page.cursor ? (
          <Button disabled={busy} onPress={() => void load(page)}>
            {t("defaultAssistant.historyOlder")}
          </Button>
        ) : null}
        {page && canRead && !messages?.length && !busy ? (
          <Text style={styles.copy}>{t("defaultAssistant.historyEmpty")}</Text>
        ) : null}
        {messages?.map((item) => (
          <View key={item.id} style={styles.message}>
            {item.kind === "user_message" ? (
              <Text style={styles.copy}>{t("defaultAssistant.historyUser")}</Text>
            ) : null}
            <Text selectable style={styles.copy}>
              {item.text}
            </Text>
          </View>
        ))}
      </ScrollView>
    </View>
  );
}

const styles = StyleSheet.create((theme) => ({
  container: { flex: 1, backgroundColor: theme.colors.surface0 },
  content: { padding: theme.spacing[4], gap: theme.spacing[3] },
  message: {
    padding: theme.spacing[3],
    backgroundColor: theme.colors.surface2,
    borderRadius: theme.borderRadius.lg,
  },
  copy: { color: theme.colors.foreground },
}));
