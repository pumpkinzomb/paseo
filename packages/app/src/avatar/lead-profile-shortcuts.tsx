import { useCallback, useState } from "react";
import { Text, View } from "react-native";
import { StyleSheet } from "react-native-unistyles";
import { useTranslation } from "react-i18next";
import { PressHighlight } from "@/components/ui/press-highlight";
import { HostIdentity } from "@/components/sidebar/sidebar-lead-identity";
import { useSessionStore } from "@/stores/session-store";
import type { AvatarScope } from "./model";

export function LeadProfileName({ scope }: { scope: AvatarScope }) {
  const { t } = useTranslation();
  const lead = useSessionStore(
    (s) =>
      s.sessions[scope.serverId]?.agents.get(scope.leadAgentId) ??
      s.sessions[scope.serverId]?.agentDetails.get(scope.leadAgentId) ??
      s.sessions[scope.serverId]?.agents.get(scope.agentId) ??
      s.sessions[scope.serverId]?.agentDetails.get(scope.agentId),
  );
  return (
    <View style={styles.nameBlock} testID="lead-profile-name">
      <Text accessibilityRole="header" style={styles.name} numberOfLines={2}>
        {lead?.title?.trim() || t("avatar.conversation")}
      </Text>
      {!!(lead?.model || lead?.provider) && (
        <Text style={styles.model} numberOfLines={1}>
          {lead.model || lead.provider}
        </Text>
      )}
    </View>
  );
}

export function LeadProfileShortcuts({ serverId }: { serverId: string }) {
  const { t } = useTranslation();
  const host = useSessionStore((s) => s.sessions[serverId]?.serverInfo?.hostname) ?? serverId;
  const [open, setOpen] = useState<"identity" | "memory" | null>(null);
  const close = useCallback(() => setOpen(null), []);
  const identity = useCallback(() => setOpen("identity"), []);
  const memory = useCallback(() => setOpen("memory"), []);
  return (
    <View style={styles.footer} testID="lead-profile-shortcuts">
      <View style={styles.actions}>
        {(
          [
            ["identity", "avatar.soulShortcut", "avatar.soulHint", "avatar.editSoul"],
            ["memory", "leadIdentity.memory.title", "avatar.memoryHint", "avatar.openMemory"],
          ] as const
        ).map(([section, label, hint, action]) => (
          <PressHighlight
            key={section}
            accessibilityRole="button"
            accessibilityLabel={t(label)}
            accessibilityHint={t(hint)}
            testID={`lead-profile-${section}`}
            onPress={section === "identity" ? identity : memory}
            style={styles.action}
            highlightStyle={styles.actionHighlighted}
          >
            <View style={styles.titleRow}>
              <Text style={styles.label}>{t(label)}</Text>
              <Text style={styles.actionWord}>{t(action)}</Text>
            </View>
            <Text style={styles.hint}>{t(hint)}</Text>
          </PressHighlight>
        ))}
      </View>
      <Text style={styles.scope}>{t("avatar.soulScope")}</Text>
      <Text style={styles.scopeMemory}>{t("avatar.memoryScope")}</Text>
      {open && (
        <HostIdentity
          key={open}
          serverId={serverId}
          name={host}
          initialSection={open}
          onClose={close}
        />
      )}
    </View>
  );
}

// The portrait stays a dark surface in every app theme, matching the unchanged canvas.
const styles = StyleSheet.create((theme) => ({
  nameBlock: { paddingHorizontal: 36, paddingTop: 8, alignItems: "center", gap: 4 },
  name: {
    color: "#E8ECE9",
    fontSize: theme.fontSize.lg,
    lineHeight: Math.round(theme.fontSize.lg * 1.375),
    fontWeight: "600",
    textAlign: "center",
    alignSelf: "stretch",
  },
  model: {
    color: "#AAB4AE",
    fontSize: theme.fontSize.sm,
    lineHeight: Math.round(theme.fontSize.sm * 1.5),
  },
  footer: { paddingTop: 28, paddingHorizontal: 20, paddingBottom: 24 },
  actions: { gap: 4 },
  action: { minHeight: 84, padding: 16, borderRadius: 16, gap: 6 },
  actionHighlighted: { backgroundColor: "#FFFFFF0F" },
  titleRow: {
    flexDirection: "row",
    alignItems: "center",
    justifyContent: "space-between",
    gap: 12,
  },
  label: {
    color: "#E8ECE9",
    fontSize: theme.fontSize.base,
    lineHeight: Math.round(theme.fontSize.base * 1.43),
    fontWeight: "600",
    flexShrink: 1,
  },
  actionWord: {
    color: "#BAC5BE",
    fontSize: theme.fontSize.sm,
    lineHeight: Math.round(theme.fontSize.sm * 1.5),
  },
  hint: {
    color: "#BCC5C0",
    fontSize: theme.fontSize.sm,
    lineHeight: Math.round(theme.fontSize.sm * 1.5),
  },
  scope: {
    marginTop: 16,
    marginHorizontal: 16,
    color: "#AAB4AE",
    fontSize: theme.fontSize.sm,
    lineHeight: Math.round(theme.fontSize.sm * 1.5),
  },
  scopeMemory: {
    marginHorizontal: 16,
    color: "#AAB4AE",
    fontSize: theme.fontSize.sm,
    lineHeight: Math.round(theme.fontSize.sm * 1.5),
  },
}));
