import { useId, useEffect, useMemo, useState, useCallback } from "react";
import { ScrollView, Text, View } from "react-native";
import { StyleSheet, withUnistyles } from "react-native-unistyles";
import { useTranslation } from "react-i18next";
import { History } from "lucide-react-native";
import { ToolbarButton } from "@/components/ui/pane-content-toolbar";
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuLabel,
} from "@/components/ui/dropdown-menu";
import { ICON_SIZE, type Theme } from "@/styles/theme";
import { useSessionStore } from "@/stores/session-store";
import { getHostRuntimeStore } from "@/runtime/host-runtime";
import { avatarActivity, mergeAvatarActivity, avatarActionLabel } from "./activity";
import type { AvatarScope } from "./model";

const ThemedHistory = withUnistyles(History);
const iconColor = (theme: Theme) => ({ color: theme.colors.foregroundMuted });

export function AvatarActivityLog({
  scope,
  visible,
  pending,
  unconfirmed,
}: {
  scope: AvatarScope;
  visible: boolean;
  pending: number;
  unconfirmed: boolean;
}) {
  const { t } = useTranslation();
  const [openedFor, setOpenedFor] = useState<string | null>(null);
  const id = useId();
  const generation = useSessionStore(
    (state) => state.sessions[scope.serverId]?.clientGeneration ?? 0,
  );
  const identity = JSON.stringify([scope.serverId, scope.ownerKey, scope.agentId, generation]);
  // Close synchronously on a new target/connection so it cannot acquire an unrequested demand.
  const open = visible && openedFor === identity;
  const sync = useSessionStore(
    (state) => state.sessions[scope.serverId]?.viewedTimelineSync ?? null,
  );
  const tail = useSessionStore((state) =>
    open && visible
      ? state.sessions[scope.serverId]?.agentStreamTail.get(scope.agentId)
      : undefined,
  );
  const head = useSessionStore((state) =>
    open && visible
      ? state.sessions[scope.serverId]?.agentStreamHead.get(scope.agentId)
      : undefined,
  );
  const historyAudits = useMemo(() => avatarActivity(tail ?? []), [tail]);
  const liveAudits = useMemo(() => avatarActivity(head ?? []), [head]);
  const entries = useMemo(
    () => mergeAvatarActivity(historyAudits, liveAudits),
    [historyAudits, liveAudits],
  );
  useEffect(() => {
    if (!open || !visible || !sync) return;
    const sourceId = `avatar-activity:${id}`;
    let disposed = false;
    void getHostRuntimeStore()
      .prepareAgentTimeline(scope.serverId, scope.agentId)
      .catch(() => {
        if (!disposed) setOpenedFor(null);
      });
    sync.replaceVisibleAgentIds(sourceId, [scope.agentId]);
    return () => {
      disposed = true;
      sync.replaceVisibleAgentIds(sourceId, []);
    };
  }, [open, visible, sync, id, scope.serverId, scope.agentId]);
  useEffect(() => {
    if (!visible) setOpenedFor(null);
  }, [visible]);
  const changeOpen = useCallback(
    (value: boolean) => setOpenedFor(value && visible ? identity : null),
    [visible, identity],
  );
  return (
    <DropdownMenu open={open} onOpenChange={changeOpen} compactMode="popover">
      <ToolbarButton
        disabled={!visible}
        kind="menu"
        label={t("avatar.activityTitle")}
        selected={open}
        testID="avatar-activity-trigger"
      >
        <ThemedHistory size={ICON_SIZE.sm} uniProps={iconColor} />
      </ToolbarButton>
      <DropdownMenuContent
        align="end"
        side="bottom"
        minWidth={230}
        testID="avatar-activity-content"
      >
        <DropdownMenuLabel>{t("avatar.activityTitle")}</DropdownMenuLabel>
        {(unconfirmed || pending > 0) && (
          <Text style={styles.status} accessibilityLiveRegion="polite">
            {unconfirmed
              ? t("avatar.activityUnconfirmed")
              : t("avatar.activityPending", { count: pending })}
          </Text>
        )}
        <ScrollView style={styles.entries} contentContainerStyle={styles.list}>
          {entries.length === 0 && <Text style={styles.status}>{t("avatar.activityEmpty")}</Text>}
          {entries.map((entry) => (
            <View key={entry.eventId} style={styles.entry}>
              <Text style={styles.label}>
                {t(avatarActionLabel(entry.gesture), { count: entry.gesture.count })}
              </Text>
              <Text style={styles.status}>{t("avatar.activityDelivered")}</Text>
            </View>
          ))}
        </ScrollView>
      </DropdownMenuContent>
    </DropdownMenu>
  );
}
const styles = StyleSheet.create((theme) => ({
  entries: { maxHeight: 160, flexGrow: 0 },
  list: { padding: theme.spacing[2], gap: theme.spacing[2] },
  entry: {
    flexDirection: "row",
    alignItems: "center",
    justifyContent: "space-between",
    gap: theme.spacing[2],
  },
  label: { fontSize: theme.fontSize.sm, color: theme.colors.foreground },
  status: {
    fontSize: theme.fontSize.sm,
    color: theme.colors.foregroundMuted,
    paddingHorizontal: theme.spacing[2],
  },
}));
