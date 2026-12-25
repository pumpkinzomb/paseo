import { ProfilePanelCurrent } from "@/avatar/profile-panel-current";
import { LeadProfileShortcuts } from "@/avatar/lead-profile-shortcuts";
import { useSessionStore } from "@/stores/session-store";
import { ToolbarButton } from "@/components/ui/pane-content-toolbar";
import Settings2 from "lucide-react-native/icons/settings-2";
import { ICON_SIZE } from "@/styles/theme";
import { CoordinatorAvatar, coordinatorPortraitHeight } from "./coordinator-avatar";
import { SegmentedControl } from "@/components/ui/segmented-control";
import { useCallback, useMemo, useState } from "react";
import { ScrollView, Text, View } from "react-native";
import { StyleSheet, withUnistyles } from "react-native-unistyles";
import { useTranslation } from "react-i18next";
import type { AssistantConversation } from "@getpaseo/protocol/messages";
import { useFetchQuery } from "@/data/query";
import { key, readPin } from "@/default-assistant/coordinator-pin";
import { useHostRuntimeClient, useHostRuntimeIsConnected } from "@/runtime/host-runtime";
import { CoordinatorAgenda } from "./coordinator-agenda-view";
import { Teams, Mail } from "./coordinator-brief";
import { readInbox } from "./coordinator-inbox";

interface Target {
  workspaceId?: string | null;
  serverId: string;
  conversation: AssistantConversation;
}
export function CoordinatorRail({ workspaceId, serverId, conversation }: Target) {
  const pin = useFetchQuery({
    queryKey: [key],
    queryFn: readPin,
    staleTimeMs: 60000,
    dataShape: "value",
  }).data;
  const connected = useHostRuntimeIsConnected(serverId);
  if (
    !connected ||
    !pin ||
    pin.serverId !== serverId ||
    pin.agentId !== conversation.segments[0]?.agentId ||
    conversation.archivedAt
  )
    return null;
  return (
    <Profile
      workspaceId={workspaceId}
      key={JSON.stringify([serverId, conversation.logicalId])}
      serverId={serverId}
      conversation={conversation}
      name={pin.name}
    />
  );
}
const Settings = withUnistyles(Settings2, (theme) => ({ color: theme.colors.foregroundMuted }));
const tabs = ["profile", "activity", "interests", "connections"] as const;
type Tab = (typeof tabs)[number];
function Profile({ workspaceId, serverId, conversation, name }: Target & { name: string }) {
  const [tab, setTab] = useState<Tab>("profile");
  const { t } = useTranslation();
  const options = tabs.map((value) => ({
    value,
    label: t(`defaultAssistant.rail.${value}` as const),
  }));
  const agentId = conversation.activeAgentId;
  const model = useSessionStore((state) => state.sessions[serverId]?.agents.get(agentId)?.model);
  const title = useSessionStore(
    (state) => state.sessions[serverId]?.agents.get(conversation.segments[0].agentId)?.title,
  );
  const client = useHostRuntimeClient(serverId);
  const mail = useFetchQuery({
    queryKey: ["coordinator-inbox", serverId, agentId],
    dataShape: "value",
    enabled: !!client && tab === "activity",
    queryFn: () => readInbox(client!, agentId),
    retry: false,
    staleTimeMs: 60000,
    gcTime: 0,
  });
  const [entry, setEntry] = useState<"calendar" | "mail">();
  const selectTab = useCallback((value: Tab) => {
    setEntry(undefined);
    setTab(value);
  }, []);
  const connect = useCallback((target?: "calendar" | "mail") => {
    setEntry(target);
    setTab("connections");
  }, []);
  const settings = useCallback(() => connect(), [connect]);
  const settingsControl = useMemo(
    () => (
      <ToolbarButton label={t("defaultAssistant.rail.connections")} onPress={settings}>
        <Settings size={ICON_SIZE.sm} />
      </ToolbarButton>
    ),
    [settings, t],
  );
  return (
    <ScrollView
      testID="coordinator-rail"
      style={styles.rail}
      contentContainerStyle={styles.surface}
    >
      <ProfilePanelCurrent top={coordinatorPortraitHeight - 84} />
      <CoordinatorAvatar
        settingsControl={settingsControl}
        serverId={serverId}
        workspaceId={
          conversation.segments[0].workspaceId ?? conversation.activeWorkspaceId ?? workspaceId
        }
        agentId={agentId}
        anchor={conversation.segments[0].agentId}
      />
      <View style={styles.header}>
        <Text numberOfLines={2} style={styles.name}>
          {title?.trim() || name}
        </Text>
        {!!model && (
          <Text numberOfLines={1} style={styles.model}>
            {model}
          </Text>
        )}
        <SegmentedControl
          options={options}
          value={tab}
          onValueChange={selectTab}
          variant="pills"
          size="sm"
        />
      </View>
      <View key={tab} style={styles.body}>
        {tab === "profile" && (
          <LeadProfileShortcuts serverId={serverId} memoryAgentId={agentId} embedded />
        )}
        {tab === "connections" && (
          <Mail
            compact
            initial={entry === "mail"}
            serverId={serverId}
            agentId={agentId}
            anchor={conversation.segments[0].agentId}
          />
        )}
        {tab === "activity" && <Teams serverId={serverId} agentId={agentId} />}
        {tab !== "profile" && (
          <CoordinatorAgenda
            pendingMail={
              mail.data?.stage === "ready" && !mail.data.failed
                ? mail.data.grant?.pending
                : undefined
            }
            serverId={serverId}
            conversation={conversation}
            section={tab}
            initialCalendar={entry === "calendar"}
            connect={connect}
            needsMail={
              !!mail.error ||
              (!!mail.data && (!mail.data.grant || mail.data.stage !== "ready" || mail.data.failed))
            }
          />
        )}
      </View>
    </ScrollView>
  );
}
const styles = StyleSheet.create((theme) => ({
  rail: {
    width: 304,
    maxWidth: "100%",
    flexGrow: 0,
    flexShrink: 0,
    borderLeftWidth: 1,
    borderColor: theme.colors.border,
    backgroundColor: theme.colors.surfaceWorkspace,
  },
  surface: { position: "relative", flexGrow: 1, overflow: "hidden" },
  model: {
    color: theme.colors.foregroundMuted,
    fontSize: theme.fontSize.sm,
    marginBottom: 10,
    maxWidth: "100%",
  },
  header: {
    alignItems: "center",
    paddingTop: 20,
    paddingHorizontal: 12,
    paddingBottom: 10,
    gap: 5,
  },
  name: {
    textAlign: "center",
    fontSize: theme.fontSize.xl,
    color: theme.colors.foreground,
    fontWeight: "600",
    maxWidth: "100%",
  },
  body: { paddingHorizontal: 16, paddingBottom: 28, gap: 14 },
}));
