import { useCallback, useEffect, useMemo, useState } from "react";
import { ScrollView, Text, View, type LayoutChangeEvent } from "react-native";
import ContactRound from "lucide-react-native/icons/contact-round";
import Settings2 from "lucide-react-native/icons/settings-2";
import { StyleSheet, withUnistyles } from "react-native-unistyles";
import { useTranslation } from "react-i18next";
import invariant from "tiny-invariant";
import { ToolbarButton } from "@/components/ui/pane-content-toolbar";
import { ICON_SIZE, type Theme } from "@/styles/theme";
import { LoadingSpinner } from "@/components/ui/loading-spinner";
import { Button } from "@/components/ui/button";
import { SelectField } from "@/components/ui/select-field";
import { useRetainedPanelActive } from "@/components/retained-panel";
import { usePaneContext } from "@/panels/pane-context";
import { definePanel } from "@/panels/panel-registry";
import { useWorkspaceLayoutStore } from "@/stores/workspace-layout-store";
import { buildWorkspaceTabPersistenceKey, type WorkspaceTabTarget } from "@/workspace-tabs/model";
import { useAvatarPreferences, useAvatarPreferencesHydrated } from "./preferences";
import { AVATAR_FACE_PACKS } from "./face-packs";
import { useAvatarBinding } from "./use-avatar-binding";
import { AvatarCanvas } from "./canvas";
import { LeadProfileName, LeadProfileShortcuts } from "./lead-profile-shortcuts";
import { ProfilePanelCurrent } from "./profile-panel-current";
import { toAvatarAgent } from "./binding";
import { avatarConversationOptions, preferredAvatarConversation } from "./selection";

const ThemedSettings = withUnistyles(Settings2);
const controlColor = (theme: Theme) => ({ color: theme.colors.foregroundMuted });
const ThemedContact = withUnistyles(ContactRound);
const ThemedLoadingSpinner = withUnistyles(LoadingSpinner);
const spinnerColor = (theme: Theme) => ({ color: theme.colors.foregroundMuted });
function AvatarPanel() {
  // Hidden retained panels release the entire store/voice binding and renderer.
  const active = useRetainedPanelActive();
  return active ? <ActiveAvatarPanel /> : <View style={styles.root} />;
}
function ActiveAvatarPanel() {
  const { t } = useTranslation();
  const { workspace, target, retargetCurrentTab } = usePaneContext();
  const { serverId, workspaceId } = workspace;
  invariant(target.kind === "avatar", "AvatarPanel requires avatar target");
  const [settings, setSettings] = useState(false);
  const measurePortrait = useCallback((event: LayoutChangeEvent) => {
    setPanelWidth(event.nativeEvent.layout.width);
  }, []);
  const [panelWidth, setPanelWidth] = useState(320);
  const portraitHeight = Math.max(336, Math.min(432, panelWidth * 1.2));
  const {
    agentId,
    followsConversation,
    options,
    selected,
    scope,
    phase,
    loading,
    directoryLoading,
    canvasExpressionsSupported,
    canvasPresenceSupported,
    expressionsSupported,
    presenceSupported,
  } = useAvatarPanelBinding(serverId, workspaceId, target.agentId, retargetCurrentTab);
  const face = useAvatarPreferences((state) => (scope ? state.faces[scope.ownerKey] : undefined));
  const setFace = useAvatarPreferences((state) => state.setFace);
  const hydrated = useAvatarPreferencesHydrated();
  const selectAgent = useCallback(
    (nextAgentId: string) => retargetCurrentTab({ kind: "avatar", agentId: nextAgentId }),
    [retargetCurrentTab],
  );
  const selectFace = useCallback(
    (packId: string) => {
      if (scope) setFace(scope.ownerKey, packId === "sunny" ? { packId: "sunny" } : null);
    },
    [scope, setFace],
  );
  const openSettings = useCallback(() => setSettings(true), []);
  const closeSettings = useCallback(() => setSettings(false), []);
  const settingsControl = useMemo(
    () => (
      <ToolbarButton label={t("avatar.settings")} onPress={openSettings}>
        <ThemedSettings size={ICON_SIZE.sm} uniProps={controlColor} />
      </ToolbarButton>
    ),
    [t, openSettings],
  );
  const faceDisplay = useMemo(
    () => ({ label: face ? t(AVATAR_FACE_PACKS.sunny.labelKey) : t("avatar.unassigned") }),
    [face, t],
  );
  const faceOptions = useMemo(
    () => [
      { id: "none", value: "none", label: t("avatar.unassigned") },
      { id: "sunny", value: "sunny", label: t(AVATAR_FACE_PACKS.sunny.labelKey) },
    ],
    [t],
  );
  if (!hydrated || loading)
    return (
      <View style={styles.root} testID="avatar-panel">
        <ThemedLoadingSpinner uniProps={spinnerColor} />
      </View>
    );
  if (settings || !scope || !face || phase === "unavailable")
    return (
      <ScrollView style={styles.root} contentContainerStyle={styles.settings} testID="avatar-panel">
        <SelectField
          label={t("avatar.conversation")}
          value={agentId || null}
          selectedDisplay={selected ?? null}
          options={options}
          onChange={selectAgent}
          disabled={followsConversation}
          placeholder={t("avatar.chooseConversation")}
          emptyText={t("avatar.noConversations")}
          loading={directoryLoading}
        />
        {Boolean(agentId) && (!scope || phase === "unavailable") && (
          <Text style={styles.hint}>{t("avatar.lineageUnavailable")}</Text>
        )}
        {scope && (
          <>
            <Text style={styles.hint}>{t("avatar.ownerHint")}</Text>
            <SelectField
              label={t("avatar.face")}
              value={face?.packId ?? "none"}
              selectedDisplay={faceDisplay}
              options={faceOptions}
              onChange={selectFace}
              placeholder={t("avatar.face")}
              emptyText={t("avatar.unassigned")}
            />
            <Text style={styles.hint}>{t("avatar.liveHint")}</Text>
            <Text style={styles.hint}>{t("avatar.nativeVoiceHint")}</Text>
            {!presenceSupported && (
              <Text style={styles.hint}>{t("avatar.presenceUnavailable")}</Text>
            )}
            {!expressionsSupported && (
              <Text style={styles.hint}>{t("avatar.expressionUnavailable")}</Text>
            )}
            {face && phase !== "unavailable" && (
              <Button onPress={closeSettings}>{t("avatar.showFace")}</Button>
            )}
            <LeadProfileShortcuts key={scope.ownerKey} serverId={scope.serverId} embedded />
          </>
        )}
      </ScrollView>
    );
  return (
    <ScrollView style={styles.root} testID="avatar-panel" onLayout={measurePortrait}>
      <View style={styles.surface}>
        <ProfilePanelCurrent top={portraitHeight - 84} />
        <View style={[styles.canvasRegion, { height: portraitHeight }]}>
          <AvatarCanvas
            key={JSON.stringify([scope.ownerKey, scope.agentId])}
            scope={scope}
            phase={phase}
            expressionsSupported={canvasExpressionsSupported}
            presenceSupported={canvasPresenceSupported}
            settingsControl={settingsControl}
          />
        </View>
        <LeadProfileName scope={scope} />
        <LeadProfileShortcuts key={scope.ownerKey} serverId={scope.serverId} />
      </View>
    </ScrollView>
  );
}

function useAvatarPanelBinding(
  serverId: string,
  workspaceId: string,
  targetAgentId: string | undefined,
  retargetCurrentTab: (target: WorkspaceTabTarget) => void,
) {
  const workspaceKey = buildWorkspaceTabPersistenceKey({ serverId, workspaceId });
  const layout = useWorkspaceLayoutStore((state) =>
    workspaceKey ? state.layoutByWorkspace[workspaceKey] : undefined,
  );
  const preferred = preferredAvatarConversation(layout);
  // Bind during render: persisted avatar tabs can still name the previous conversation.
  const agentId = preferred ?? targetAgentId ?? "";
  const {
    agents,
    scope,
    phase,
    loading,
    expressionsSupported,
    presenceSupported,
    directoryLoading,
    targetLive,
    observedAgent,
    validatedLogicalAnchor,
  } = useAvatarBinding(serverId, workspaceId, agentId);
  const options = useMemo(
    () =>
      avatarConversationOptions({
        serverId,
        workspaceId,
        agents: [...(agents?.values() ?? [])].flatMap((agent) => {
          const value = toAvatarAgent(agent);
          return value ? [value] : [];
        }),
        observed: observedAgent,
        validatedLogicalAnchor,
      }),
    [agents, serverId, workspaceId, observedAgent, validatedLogicalAnchor],
  );
  const defaultId =
    options.find((option) => option.value === preferred)?.value ??
    (options.length === 1 ? options[0].value : undefined);
  useEffect(() => {
    const nextId = preferred ?? (!targetAgentId ? defaultId : undefined);
    if (nextId && nextId !== targetAgentId) retargetCurrentTab({ kind: "avatar", agentId: nextId });
  }, [preferred, targetAgentId, defaultId, retargetCurrentTab]);
  const selected = options.find((option) => option.value === agentId);
  return {
    agentId,
    followsConversation: preferred !== null,
    options,
    selected,
    scope,
    phase,
    loading,
    directoryLoading,
    targetLive,
    expressionsSupported,
    presenceSupported,
    canvasExpressionsSupported: expressionsSupported && targetLive,
    canvasPresenceSupported: presenceSupported && targetLive,
  };
}

export const avatarPanelRegistration = definePanel("avatar", {
  component: AvatarPanel,
  presentation: {
    label: (t) => t("avatar.title"),
    subtitle: (t) => t("avatar.subtitle"),
    tooltip: (t) => t("avatar.title"),
    icon: ThemedContact,
  },
});
const styles = StyleSheet.create((theme) => ({
  root: { flex: 1, minHeight: 0, backgroundColor: theme.colors.surfaceWorkspace },
  surface: { position: "relative", overflow: "hidden" },
  canvasRegion: { minWidth: 0, overflow: "hidden", backgroundColor: "#050708" },
  settings: { padding: theme.spacing[4], gap: theme.spacing[4] },
  hint: { color: theme.colors.foregroundMuted, fontSize: theme.fontSize.sm },
}));
