import { useCallback, useEffect, useMemo, useState } from "react";
import { Text, View } from "react-native";
import { Pencil } from "lucide-react-native";
import { AdaptiveRenameModal } from "@/components/rename-modal";
import { useHostRuntimeClient, useHostRuntimeIsConnected } from "@/runtime/host-runtime";
import { StyleSheet, useUnistyles, withUnistyles } from "react-native-unistyles";
import { useTranslation } from "react-i18next";
import { PressHighlight } from "@/components/ui/press-highlight";
import { HostIdentity } from "@/components/sidebar/sidebar-lead-identity";
import { useHostFeature } from "@/runtime/host-features";
import { useStableEvent } from "@/hooks/use-stable-event";
import { useSessionStore } from "@/stores/session-store";
import { profileGlassPalette } from "./profile-glass-palette";
import { ProfilePanelCurrent } from "./profile-panel-current";
import type { AvatarScope } from "./model";

const ThemedPencil = withUnistyles(Pencil, (theme) => ({ color: theme.colors.foregroundMuted }));

export function LeadProfileName({ scope }: { scope: AvatarScope }) {
  const { t } = useTranslation();
  const lead = useSessionStore(
    (s) =>
      s.sessions[scope.serverId]?.agents.get(scope.leadAgentId) ??
      s.sessions[scope.serverId]?.agentDetails.get(scope.leadAgentId) ??
      s.sessions[scope.serverId]?.agents.get(scope.agentId) ??
      s.sessions[scope.serverId]?.agentDetails.get(scope.agentId),
  );
  const client = useHostRuntimeClient(scope.serverId);
  const connected = useHostRuntimeIsConnected(scope.serverId);
  const [rename, setRename] = useState<{ id: string; title: string; ownerKey: string } | null>(
    null,
  );
  const cancelRename = useCallback(() => setRename(null), []);
  const saveName = useCallback(
    async (value: string) => {
      if (!connected || !client) throw new Error(t("workspace.terminal.hostDisconnected"));
      if (!rename || rename.ownerKey !== scope.ownerKey || rename.id !== scope.leadAgentId)
        throw new Error(t("avatar.lineageUnavailable"));
      const name = value.trim();
      if (name !== rename.title.trim()) await client.updateAgent(rename.id, { name });
    },
    [client, connected, rename, scope.leadAgentId, scope.ownerKey, t],
  );
  const leadTitle = lead?.title ?? "";
  const openRename = useCallback(() => {
    setRename({ id: scope.leadAgentId, title: leadTitle, ownerKey: scope.ownerKey });
  }, [scope.leadAgentId, scope.ownerKey, leadTitle]);
  const canRename = connected && !!client && lead?.id === scope.leadAgentId;
  return (
    <View style={styles.nameBlock} testID="lead-profile-name">
      <View style={styles.nameRow}>
        <Text accessibilityRole="header" style={styles.name} numberOfLines={2}>
          {lead?.title?.trim() || t("avatar.conversation")}
        </Text>
        {canRename && (
          <PressHighlight
            accessibilityRole="button"
            accessibilityLabel={t("workspace.tabs.menu.renameAgent")}
            testID="lead-profile-rename"
            onPress={openRename}
            style={styles.renameButton}
            highlightStyle={styles.actionHighlighted}
          >
            <ThemedPencil size={15} />
          </PressHighlight>
        )}
      </View>
      {rename && rename.ownerKey === scope.ownerKey && rename.id === scope.leadAgentId && (
        <AdaptiveRenameModal
          visible
          title={t("workspace.tabs.menu.renameAgent")}
          initialValue={rename.title}
          submitLabel={t("workspace.tabs.menu.rename")}
          maxLength={200}
          onClose={cancelRename}
          onSubmit={saveName}
          testID="lead-profile-rename-dialog"
        />
      )}
      {!!(lead?.model || lead?.provider) && (
        <Text style={styles.model} numberOfLines={1}>
          {lead.model || lead.provider}
        </Text>
      )}
    </View>
  );
}

type ProfileDates = { identity?: string; memory?: string };
function realProfileDate(value: unknown): string | undefined {
  return typeof value === "string" && value.includes("T") && Number.isFinite(Date.parse(value))
    ? value
    : undefined;
}

function useProfileDates(serverId: string, active: boolean): ProfileDates {
  const source = useHostRuntimeClient(serverId);
  const online = useHostRuntimeIsConnected(serverId);
  const identitySupported = useHostFeature(serverId, "leadIdentitySettings");
  const memorySupported = useHostFeature(serverId, "ownerMemory");
  const [state, setState] = useState<{ host: string; dates: ProfileDates }>();
  const fetch = useStableEvent(async () => {
    if (!source) return {};
    const [identity, memory] = await Promise.all([
      identitySupported
        ? source
            .getDaemonConfig()
            .then(({ config }) => realProfileDate(config.leadPersonaUpdatedAt))
            .catch(() => undefined)
        : undefined,
      memorySupported
        ? source
            .manageOwnerMemory({ kind: "read" })
            .then((snapshot) =>
              "lastChangedAt" in snapshot ? realProfileDate(snapshot.lastChangedAt) : undefined,
            )
            .catch(() => undefined)
        : undefined,
    ]);
    return { identity, memory };
  });
  const available = Boolean(source);
  useEffect(() => {
    if (!active || !online || !available || (!identitySupported && !memorySupported)) return;
    let cancelled = false;
    void fetch().then((dates) => {
      if (!cancelled) setState({ host: serverId, dates });
    });
    return () => {
      cancelled = true;
    };
  }, [active, available, online, identitySupported, memorySupported, serverId, fetch]);
  return state?.host === serverId && online
    ? {
        identity: identitySupported ? state.dates.identity : undefined,
        memory: memorySupported ? state.dates.memory : undefined,
      }
    : {};
}

function formatProfileDate(date: string, language: string) {
  return new Intl.DateTimeFormat(language, {
    year: "2-digit",
    month: "2-digit",
    day: "2-digit",
  }).format(new Date(date));
}

export function LeadProfileShortcuts({
  serverId,
  embedded = false,
}: {
  serverId: string;
  embedded?: boolean;
}) {
  const { t, i18n } = useTranslation();
  const host = useSessionStore((s) => s.sessions[serverId]?.serverInfo?.hostname) ?? serverId;
  // Stylesheet callbacks receive CSS var() tokens on web. The hook reads the
  // actual scoped theme and subscribes to updates, so color arithmetic sees hex.
  const {
    theme: { colors },
  } = useUnistyles();
  const palette = useMemo(
    () => ({
      identity: profileGlassPalette(colors, "identity"),
      memory: profileGlassPalette(colors, "memory"),
    }),
    [colors.surfaceWorkspace, colors.foreground, colors.foregroundMuted, colors.accent],
  );
  const [open, setOpen] = useState<"identity" | "memory" | null>(null);
  const dates = useProfileDates(serverId, open === null);
  const close = useCallback(() => setOpen(null), []);
  const identity = useCallback(() => setOpen("identity"), []);
  const memory = useCallback(() => setOpen("memory"), []);
  return (
    <View style={[styles.footer, embedded && styles.embedded]} testID="lead-profile-shortcuts">
      <View style={styles.actions}>
        {(
          [
            ["identity", "avatar.soulShortcut", "avatar.soulHint", "avatar.editSoul"],
            ["memory", "leadIdentity.memory.title", "avatar.memoryHint", "avatar.openMemory"],
          ] as const
        ).map(([section, label, hint, action]) => {
          const knownDate = dates[section];
          const date = knownDate ? formatProfileDate(knownDate, i18n.language) : undefined;
          return (
            <PressHighlight
              key={section}
              accessibilityRole="button"
              accessibilityLabel={t(label)}
              accessibilityHint={t(hint)}
              testID={`lead-profile-${section}`}
              onPress={section === "identity" ? identity : memory}
              style={[styles.action, { backgroundColor: palette[section].fill }]}
              highlightStyle={styles.actionHighlighted}
            >
              <ProfilePanelCurrent top={0} tone={section} />
              <View style={styles.titleRow}>
                <Text style={styles.label}>{t(label)}</Text>
                <Text style={[styles.actionWord, { color: palette[section].secondary }]}>
                  {t(action)}
                </Text>
              </View>
              <Text style={[styles.hint, { color: palette[section].secondary }]}>{t(hint)}</Text>
              {date ? (
                <Text
                  testID={"lead-profile-" + section + "-date"}
                  accessibilityLabel={t("avatar.profileLastUpdated", { date })}
                  style={[styles.date, { color: palette[section].secondary }]}
                >
                  {date}
                </Text>
              ) : null}
            </PressHighlight>
          );
        })}
      </View>
      <Text style={styles.scope}>{t("avatar.soulScope")}</Text>
      <Text style={styles.scopeMemory}>{t("avatar.memoryScope")}</Text>
      {open && (
        <HostIdentity
          key={open}
          serverId={serverId}
          name={host}
          initialSection={open}
          fromProfile
          onClose={close}
        />
      )}
    </View>
  );
}

// Panel text follows the app theme; the ASCII canvas owns its own backdrop.
const styles = StyleSheet.create((theme) => ({
  nameBlock: { paddingHorizontal: 28, paddingTop: 24, alignItems: "center", gap: 3 },
  nameRow: {
    maxWidth: "100%",
    flexDirection: "row",
    alignItems: "center",
    justifyContent: "center",
    gap: 4,
  },
  renameButton: {
    width: 36,
    height: 36,
    borderRadius: 18,
    alignItems: "center",
    justifyContent: "center",
  },
  name: {
    color: theme.colors.foreground,
    fontSize: theme.fontSize.lg,
    lineHeight: Math.round(theme.fontSize.lg * 1.375),
    fontWeight: "600",
    textAlign: "center",
    flexShrink: 1,
  },
  model: {
    color: theme.colors.foregroundMuted,
    fontSize: theme.fontSize.sm,
    lineHeight: Math.round(theme.fontSize.sm * 1.5),
  },
  footer: { paddingTop: 28, paddingHorizontal: 20, paddingBottom: 24 },
  embedded: { paddingHorizontal: 0, paddingTop: 16 },
  actions: { gap: 10 },
  action: {
    position: "relative",
    overflow: "hidden",
    minHeight: 88,
    padding: 16,
    borderRadius: 18,
    gap: 6,
  },
  actionHighlighted: { backgroundColor: theme.colors.surfaceHover },
  titleRow: {
    flexDirection: "row",
    alignItems: "center",
    justifyContent: "space-between",
    gap: 12,
  },
  label: {
    color: theme.colors.foreground,
    fontSize: theme.fontSize.base,
    lineHeight: Math.round(theme.fontSize.base * 1.43),
    fontWeight: "600",
    flexShrink: 1,
  },
  actionWord: {
    color: theme.colors.foregroundMuted,
    fontSize: theme.fontSize.sm,
    lineHeight: Math.round(theme.fontSize.sm * 1.5),
  },
  hint: {
    color: theme.colors.foregroundMuted,
    fontSize: theme.fontSize.sm,
    lineHeight: Math.round(theme.fontSize.sm * 1.5),
  },
  date: { marginTop: 8, fontSize: theme.fontSize.sm, fontVariant: ["tabular-nums"] },
  scope: {
    marginTop: 16,
    marginHorizontal: 16,
    color: theme.colors.foregroundMuted,
    fontSize: theme.fontSize.sm,
    lineHeight: Math.round(theme.fontSize.sm * 1.5),
  },
  scopeMemory: {
    marginHorizontal: 16,
    color: theme.colors.foregroundMuted,
    fontSize: theme.fontSize.sm,
    lineHeight: Math.round(theme.fontSize.sm * 1.5),
  },
}));
