import { useCallback, useMemo, useState, useSyncExternalStore } from "react";
import { Text, View, useWindowDimensions } from "react-native";
import { useTranslation } from "react-i18next";
import { StyleSheet } from "react-native-unistyles";
import { AdaptiveModalSheet } from "@/components/adaptive-modal-sheet";
import { ProfileSectionIntro } from "@/avatar/profile-section-intro";
import { Button } from "@/components/ui/button";
import { ProfileMarkdownEditor } from "./profile-markdown";
import { Field } from "@/components/ui/form-field";
import { useFetchQuery } from "@/data/query";
import { useHosts, useHostRuntimeClient, useHostRuntimeIsConnected } from "@/runtime/host-runtime";
import { useHostFeature } from "@/runtime/host-features";
import { useIsCompactFormFactor } from "@/constants/layout";
import { confirmDialog } from "@/utils/confirm-dialog";
import { PersonalMemorySheet } from "./personal-memory-sheet";
import type { OwnerMemoryOperation } from "@getpaseo/protocol/messages";
import { openLeadIdentityForm } from "./lead-identity-form-model";

export function SidebarLeadIdentitySheet({
  visible,
  onClose,
}: {
  visible: boolean;
  onClose(): void;
}) {
  return visible ? <IdentityHostSelector onClose={onClose} /> : null;
}
function IdentityHostSelector({ onClose }: { onClose(): void }) {
  const { t } = useTranslation();
  const hosts = useHosts();
  const [selected, setSelected] = useState<string | null>(() =>
    hosts.length === 1 ? hosts[0].serverId : null,
  );
  const header = useMemo(() => ({ title: t("leadIdentity.title") }), [t]);
  if (selected)
    return (
      <HostIdentity
        key={selected}
        serverId={selected}
        name={hosts.find((h) => h.serverId === selected)?.label || selected}
        onClose={onClose}
      />
    );
  return (
    <AdaptiveModalSheet visible onClose={onClose} header={header} testID="lead-identity-hosts">
      <View style={styles.content}>
        <Text style={styles.detail}>
          {t(hosts.length ? "leadIdentity.chooseHost" : "leadIdentity.noHosts")}
        </Text>
        {hosts.map((host) => (
          <IdentityHostButton
            key={host.serverId}
            serverId={host.serverId}
            label={host.label || host.serverId}
            onSelect={setSelected}
          />
        ))}
      </View>
    </AdaptiveModalSheet>
  );
}
function IdentityHostButton({
  serverId,
  label,
  onSelect,
}: {
  serverId: string;
  label: string;
  onSelect(id: string): void;
}) {
  const select = useCallback(() => onSelect(serverId), [onSelect, serverId]);
  return (
    <Button variant="outline" onPress={select}>
      {label}
    </Button>
  );
}
export function HostIdentity({
  serverId,
  name,
  onClose,
  initialSection = "identity",
  memoryAgentId,
  showProactive = false,
  fromProfile = false,
}: {
  memoryAgentId?: string;
  showProactive?: boolean;
  initialSection?: "identity" | "memory";
  fromProfile?: boolean;
  serverId: string;
  name: string;
  onClose(): void;
}) {
  const { t } = useTranslation();
  const client = useHostRuntimeClient(serverId);
  const connected = useHostRuntimeIsConnected(serverId);
  const supported = useHostFeature(serverId, "leadIdentitySettings");
  const memorySupported = useHostFeature(serverId, "ownerMemory");
  const [memoryOpen, setMemoryOpen] = useState(initialSection === "memory");
  const openMemory = useCallback(() => setMemoryOpen(true), []);
  const dismissMemory = useCallback(() => setMemoryOpen(false), []);
  const memoryHeader = useMemo(() => ({ title: t("leadIdentity.memory.title") }), [t]);
  const canOpenMemory = connected && memorySupported;
  const ownerError = t("avatar.memoryOwnerRequired");
  const subscribeToFinish = useCallback(
    (refresh: () => void) => {
      if (!client || !memoryAgentId) return;
      let running = false;
      return client.on("agent_update", ({ payload }) => {
        if (payload.kind !== "upsert" || payload.agent.id !== memoryAgentId) return;
        const active = payload.agent.status === "running" || !!payload.agent.activeTurn;
        if (!active && running && payload.agent.status === "idle") refresh();
        running = active;
      });
    },
    [client, memoryAgentId],
  );
  const manageMemory = useCallback(
    async (operation: OwnerMemoryOperation) => {
      if (!connected || !client) throw new Error("Host disconnected");
      try {
        if (memoryAgentId) return await client.manageOwnerMemory(operation, memoryAgentId);
        return await client.manageOwnerMemory(operation);
      } catch (error) {
        if (error instanceof Error && error.message.includes("direct native owner connection"))
          throw new Error(ownerError, { cause: error });
        throw error;
      }
    },
    [client, connected, ownerError, memoryAgentId],
  );
  const query = useFetchQuery({
    dataShape: "value",
    queryKey: ["lead-identity", serverId],
    enabled: !memoryOpen && connected && supported && Boolean(client),
    queryFn: async () => {
      if (!client) throw new Error("offline");
      return (await client.getDaemonConfig()).config;
    },
    staleTimeMs: 0,
    gcTime: 0,
    retry: false,
  });
  const header = useMemo(
    () => ({
      title: t(fromProfile ? "avatar.soulShortcut" : "leadIdentity.title"),
      subtitle: <Text style={styles.detail}>{name}</Text>,
    }),
    [t, name, fromProfile],
  );
  const persist = useCallback(
    async (text: string, previous: string) => {
      if (!connected || !client) throw new Error("offline");
      const latest = (await client.getDaemonConfig()).config;
      if (latest.leadPersona !== previous) throw new Error("conflict");
      const result = await client.patchDaemonConfig({ leadPersona: text });
      if (result.config.leadPersona === undefined) throw new Error("missing response");
      return result.config.leadPersona;
    },
    [client, connected],
  );
  const { refetch } = query;
  const retry = useCallback(() => {
    void refetch();
  }, [refetch]);
  if (memoryOpen) {
    const closeMemory = initialSection === "memory" ? onClose : dismissMemory;
    if (connected && memorySupported && client)
      return (
        <PersonalMemorySheet
          showProactive={showProactive}
          key={JSON.stringify([serverId, memoryAgentId])}
          subscribeToFinish={subscribeToFinish}
          name={name}
          manage={manageMemory}
          onClose={closeMemory}
          fromProfile={fromProfile}
        />
      );
    return (
      <AdaptiveModalSheet
        visible
        onClose={closeMemory}
        header={memoryHeader}
        testID="lead-memory-unavailable"
      >
        <Text style={styles.detail}>
          {t(connected ? "leadIdentity.unsupported" : "leadIdentity.offline")}
        </Text>
      </AdaptiveModalSheet>
    );
  }
  if (query.isFetchedAfterMount && query.data?.leadPersona !== undefined) {
    return (
      <IdentityEditor
        initial={query.data.leadPersona}
        name={name}
        connected={connected}
        onClose={onClose}
        persist={persist}
        fromProfile={fromProfile}
        onOpenMemory={canOpenMemory && !fromProfile ? openMemory : undefined}
      />
    );
  }
  return renderLoading();

  function renderLoading() {
    let message = "leadIdentity.loading";
    if (!connected) message = "leadIdentity.offline";
    else if (!supported) message = "leadIdentity.unsupported";
    else if (query.isError) message = "leadIdentity.failed";
    return (
      <AdaptiveModalSheet visible onClose={onClose} header={header} testID="lead-identity-loading">
        <View style={styles.content}>
          <Text style={styles.detail}>{t(message)}</Text>
          {query.isError && connected && supported ? (
            <Button variant="outline" onPress={retry}>
              {t("leadIdentity.retry")}
            </Button>
          ) : null}
        </View>
      </AdaptiveModalSheet>
    );
  }
}
function IdentityEditor({
  initial,
  name,
  connected,
  persist,
  onClose,
  onOpenMemory,
  fromProfile,
}: {
  initial: string;
  name: string;
  connected: boolean;
  persist(text: string, previous: string): Promise<string>;
  onOpenMemory?: () => void;
  fromProfile: boolean;
  onClose(): void;
}) {
  const { t } = useTranslation();
  const compact = useIsCompactFormFactor();
  const { height: windowHeight } = useWindowDimensions();
  const [model] = useState(() => openLeadIdentityForm(initial));
  const state = useSyncExternalStore(model.subscribe, model.getState);
  const dirty = state.text !== state.saved;
  const close = useCallback(async () => {
    if (state.saving) return;
    if (
      !dirty ||
      (await confirmDialog({
        title: t("leadIdentity.discardTitle"),
        message: t("leadIdentity.discard"),
        confirmLabel: t("leadIdentity.discardAction"),
        cancelLabel: t("leadIdentity.cancel"),
      }))
    )
      onClose();
  }, [state.saving, dirty, t, onClose]);
  const reset = useCallback(async () => {
    if (
      await confirmDialog({
        title: t("leadIdentity.reset"),
        message: t("leadIdentity.resetConfirm"),
        confirmLabel: t("leadIdentity.reset"),
        cancelLabel: t("leadIdentity.cancel"),
      })
    )
      await model.save(persist, true);
  }, [t, model, persist]);
  const save = useCallback(() => {
    void model.save(persist);
  }, [model, persist]);
  const header = useMemo(
    () => ({
      title: t(fromProfile ? "avatar.soulShortcut" : "leadIdentity.title"),
      subtitle: <Text style={styles.detail}>{name}</Text>,
    }),
    [t, name, fromProfile],
  );
  const footer = useMemo(
    () => (
      <View style={styles.actions}>
        <Button
          variant="outline"
          disabled={state.saving || !connected || !state.saved}
          onPress={reset}
          testID="lead-identity-reset"
        >
          {t("leadIdentity.reset")}
        </Button>
        <Button
          disabled={
            state.saving || !connected || !dirty || !state.text.trim() || state.text.length > 12000
          }
          onPress={save}
          testID="lead-identity-save"
        >
          {t(state.saving ? "leadIdentity.saving" : "leadIdentity.save")}
        </Button>
      </View>
    ),
    [state.saving, state.saved, state.text, connected, dirty, reset, save, t],
  );
  let notice = "leadIdentity.application";
  if (!connected) notice = "leadIdentity.offline";
  else if (state.savedNotice) notice = "leadIdentity.saved";
  return (
    <AdaptiveModalSheet
      visible
      onClose={close}
      header={header}
      desktopMaxWidth={680}
      testID="lead-identity-editor"
      footer={footer}
    >
      <View style={styles.content}>
        {fromProfile ? (
          <ProfileSectionIntro
            tone="identity"
            title={t("avatar.soulHint")}
            detail={t("leadIdentity.scope")}
          />
        ) : (
          <Text style={styles.detail}>{t("leadIdentity.scope")}</Text>
        )}
        <Text style={styles.detail}>{t("leadIdentity.optional")}</Text>
        {onOpenMemory ? (
          <Button variant="outline" disabled={dirty || state.saving} onPress={onOpenMemory}>
            {t("leadIdentity.memory.title")}
          </Button>
        ) : null}
        <Field
          label={t("leadIdentity.persona")}
          error={state.error ? t(`leadIdentity.${state.error}`) : null}
        >
          <ProfileMarkdownEditor
            text={state.text}
            resetKey={state.resetKey}
            onChangeText={model.setText}
            multiline
            editable={!state.saving}
            size={compact ? "md" : "sm"}
            style={styles.editor(windowHeight)}
            testID="lead-identity-text"
            accessibilityLabel={t("leadIdentity.persona")}
          />
          <Text
            style={styles.characterCount}
            testID="lead-identity-character-count"
            accessibilityLiveRegion="polite"
          >
            {t("leadIdentity.characterCount", {
              count: state.text.length,
              maximum: 12000,
            })}
          </Text>
        </Field>
        <Text style={styles.detail}>{t(notice)}</Text>
      </View>
    </AdaptiveModalSheet>
  );
}
const styles = StyleSheet.create((theme) => ({
  content: { gap: theme.spacing[3] },
  detail: { color: theme.colors.foregroundMuted, fontSize: theme.fontSize.sm },
  editor: (windowHeight: number) => ({
    height: Math.min(440, Math.max(220, windowHeight * 0.48)),
    textAlignVertical: "top",
  }),
  characterCount: {
    color: theme.colors.foregroundMuted,
    fontSize: theme.fontSize.sm,
    textAlign: "right",
  },
  actions: { flexDirection: "row", justifyContent: "space-between", gap: theme.spacing[2] },
}));
