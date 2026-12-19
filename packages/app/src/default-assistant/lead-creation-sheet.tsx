import { useCallback, useMemo, useRef, useState } from "react";
import { Text, View } from "react-native";
import { useTranslation } from "react-i18next";
import { StyleSheet } from "react-native-unistyles";
import { useMutation, useQueryClient } from "@tanstack/react-query";
import { randomUUID } from "expo-crypto";
import type { AgentModelDefinition } from "@getpaseo/protocol/agent-types";
import { AdaptiveModalSheet } from "@/components/adaptive-modal-sheet";
import { Button } from "@/components/ui/button";
import { PressHighlight } from "@/components/ui/press-highlight";
import { SearchField } from "@/components/ui/search-field";
import { formatThinkingOptionLabel } from "@/agent-controls/labels";
import { useProvidersSnapshot } from "@/hooks/use-providers-snapshot";
import { useHostFeature } from "@/runtime/host-features";
import {
  getHostRuntimeStore,
  useHostRuntimeClient,
  useHostRuntimeIsConnected,
} from "@/runtime/host-runtime";
import { normalizeAgentSnapshot } from "@/utils/agent-snapshots";
import { toErrorMessage } from "@/utils/error-messages";
import { navigateToAgent } from "@/utils/navigate-to-agent";
import { cacheAssistantConversation } from "./conversation";
import { navigateAssistantConversation } from "./conversation-navigation";
import { buildLeadCreationRequest, type LeadCreationTarget } from "./lead-creation";
import {
  assistantModelGroups,
  filterAssistantModelGroups,
  type AssistantModelSelection,
} from "./model-selection";

export function LeadCreationSheet({
  target,
  onClose,
  onCreated,
  onProvisioned,
}: {
  target: LeadCreationTarget;
  onClose: () => void;
  onCreated?: () => void;
  onProvisioned?: (agentId: string) => Promise<void>;
}) {
  const { t } = useTranslation();
  const queryClient = useQueryClient();
  const client = useHostRuntimeClient(target.serverId);
  const connected = useHostRuntimeIsConnected(target.serverId);
  const available = useLeadCreationAvailable(target);
  const catalog = useProvidersSnapshot(target.serverId, { cwd: target.cwd, enabled: available });
  const groups = useMemo(() => assistantModelGroups(catalog.entries ?? []), [catalog.entries]);
  const [search, setSearch] = useState("");
  const shown = useMemo(() => filterAssistantModelGroups(groups, search), [groups, search]);
  const [selection, setSelection] = useState<AssistantModelSelection | null>(null);
  const [effort, setEffort] = useState<string | undefined>();
  const provider = groups.find((group) => group.provider === selection?.provider);
  const model = provider?.models.find((entry) => entry.id === selection?.model);
  const validEffort = effortAvailable(model, effort);
  const canCreate = Boolean(client && connected && available && model && validEffort);
  const submitted = useRef(new Map<string, string>());
  const inFlight = useRef(false);
  const refresh = useMutation({ mutationFn: () => catalog.refresh() });
  const create = useMutation({
    mutationFn: async () => {
      if (!client || !connected || !available || !provider || !model || !validEffort) {
        throw new Error(t("defaultAssistant.noModels"));
      }
      const selectionKey = JSON.stringify([provider.provider, model.id, effort]);
      let requestId = submitted.current.get(selectionKey);
      if (!requestId) {
        requestId = randomUUID();
        submitted.current.set(selectionKey, requestId);
      }
      const result = await client.ensureDefaultAssistant(
        buildLeadCreationRequest({
          target,
          provider: provider.provider,
          model,
          thinkingOptionId: effort,
          requestId,
        }),
      );
      if (result.error || !result.agent || !result.workspace) {
        throw new Error(result.error ?? t("defaultAssistant.handoffSourceMissing"));
      }
      await onProvisioned?.(result.agent.id);
      // The sidebar discovers room Leads from the active agent directory,
      // not from the conversation cache used to open the new tab. The daemon's
      // creation reply is already a confirmed snapshot; do not wait for an
      // optional directory delta or for a first task to arrive.
      const runtime = getHostRuntimeStore();
      if (runtime.getClient(target.serverId) === client) {
        runtime.tryAcceptAgentSnapshot(
          target.serverId,
          normalizeAgentSnapshot(
            { ...result.agent, workspaceId: result.agent.workspaceId ?? result.workspace.id },
            target.serverId,
          ),
        );
      }
      return {
        agentId: result.agent.id,
        workspaceId: result.workspace.id,
        conversation: result.conversation,
      };
    },
    onSuccess: async ({ agentId, workspaceId, conversation }) => {
      if (conversation)
        await cacheAssistantConversation(queryClient, target.serverId, conversation);
      onClose();
      onCreated?.();
      if (conversation) navigateAssistantConversation({ serverId: target.serverId, conversation });
      else navigateToAgent({ serverId: target.serverId, agentId, workspaceId, pin: true });
    },
    onSettled: () => {
      inFlight.current = false;
    },
  });
  const close = useCallback(() => {
    if (!inFlight.current) onClose();
  }, [onClose]);
  const { mutate: createLead, isPending } = create;
  const { mutate: refreshModels } = refresh;
  const submit = useCallback(() => {
    if (inFlight.current || !canCreate) return;
    inFlight.current = true;
    createLead();
  }, [createLead, canCreate]);
  const refreshCatalog = useCallback(() => refreshModels(), [refreshModels]);
  const selectModel = useCallback((next: AssistantModelSelection) => {
    setSelection(next);
    setEffort(undefined);
  }, []);
  const header = useMemo(() => ({ title: t("defaultAssistant.createLead") }), [t]);
  const error = create.error ?? refresh.error ?? catalog.error;
  return (
    <AdaptiveModalSheet
      visible
      onClose={close}
      header={header}
      desktopMaxWidth={620}
      testID="lead-creation-sheet"
    >
      <Text style={styles.hint}>
        {target.workspaceLabel
          ? `${target.hostLabel} · ${target.workspaceLabel}`
          : target.hostLabel}
      </Text>
      <LeadCatalogStatus
        connected={connected}
        available={available}
        loading={catalog.isLoading}
        hasModels={groups.length > 0}
      />
      {error ? (
        <Text style={styles.error} accessibilityRole="alert">
          {toErrorMessage(error)}
        </Text>
      ) : null}
      {available ? (
        <View style={styles.search}>
          <SearchField
            value={search}
            onChangeText={setSearch}
            placeholder={t("defaultAssistant.searchModels")}
            clearAccessibilityLabel={t("common.actions.clear")}
            fullWidth
            testID="lead-creation-model-search"
          />
        </View>
      ) : null}
      {shown.map((group) => (
        <View key={group.provider} style={styles.group}>
          <Text style={styles.label}>{group.label}</Text>
          {group.models.map((entry) => (
            <LeadModelChoice
              key={entry.id}
              provider={group.provider}
              model={entry}
              selected={selection}
              disabled={isPending}
              canStart={canCreate && !isPending}
              onStart={submit}
              onSelect={selectModel}
            />
          ))}
        </View>
      ))}
      <LeadThinkingChoices
        options={model?.thinkingOptions}
        selected={effort}
        disabled={isPending}
        onSelect={setEffort}
      />
      <View style={styles.actions}>
        <Button
          variant="ghost"
          onPress={refreshCatalog}
          disabled={!canRefresh(connected, available, refresh.isPending, isPending)}
        >
          {t("defaultAssistant.refreshModels")}
        </Button>
        <Button variant="outline" onPress={close} disabled={create.isPending}>
          {t("common.actions.cancel")}
        </Button>
        <Button onPress={submit} disabled={!canCreate || isPending} testID="lead-creation-confirm">
          {t("defaultAssistant.createLead")}
        </Button>
      </View>
    </AdaptiveModalSheet>
  );
}

function useLeadCreationAvailable(target: LeadCreationTarget): boolean {
  const supportsAssistant = useHostFeature(target.serverId, "defaultAssistant");
  const supportsSelection = useHostFeature(target.serverId, "defaultAssistantModelSelection");
  const supportsWorkspace = useHostFeature(target.serverId, "defaultAssistantWorkspaceCreation");
  const supportsProject = useHostFeature(target.serverId, "defaultAssistantProjectLeadCreation");
  return (
    supportsAssistant &&
    supportsSelection &&
    (!target.workspaceId || supportsWorkspace) &&
    (!target.projectId || supportsProject)
  );
}

function effortAvailable(
  model: AgentModelDefinition | undefined,
  effort: string | undefined,
): boolean {
  return !effort || model?.thinkingOptions?.some((option) => option.id === effort) === true;
}

function canRefresh(
  connected: boolean,
  available: boolean,
  refreshing: boolean,
  creating: boolean,
) {
  return connected && available && !refreshing && !creating;
}

function LeadCatalogStatus({
  connected,
  available,
  loading,
  hasModels,
}: {
  connected: boolean;
  available: boolean;
  loading: boolean;
  hasModels: boolean;
}) {
  const { t } = useTranslation();
  if (!connected) return <Text style={styles.hint}>{t("defaultAssistant.connecting")}</Text>;
  if (!available) return <Text style={styles.hint}>{t("defaultAssistant.updateHost")}</Text>;
  if (loading) return <Text style={styles.hint}>{t("defaultAssistant.loadingModels")}</Text>;
  if (!hasModels) return <Text style={styles.hint}>{t("defaultAssistant.noModels")}</Text>;
  return null;
}

function LeadModelChoice({
  provider,
  model,
  selected,
  disabled,
  canStart,
  onStart,
  onSelect,
}: {
  provider: string;
  model: AgentModelDefinition;
  selected: AssistantModelSelection | null;
  disabled: boolean;
  canStart: boolean;
  onStart: () => void;
  onSelect: (selection: AssistantModelSelection) => void;
}) {
  const { t } = useTranslation();
  const active = selected?.provider === provider && selected.model === model.id;
  const accessibilityState = useMemo(() => ({ selected: active, disabled }), [active, disabled]);
  const style = useMemo(() => [styles.modelRow, active && styles.selected], [active]);
  const select = useCallback(
    () => onSelect({ provider, model: model.id }),
    [provider, model.id, onSelect],
  );
  return (
    <View style={style}>
      <PressHighlight
        accessibilityRole="button"
        accessibilityLabel={model.label}
        accessibilityState={accessibilityState}
        disabled={disabled}
        testID={`lead-creation-model-${provider}-${model.id}`}
        onPress={select}
        style={styles.choice}
      >
        <Text style={styles.label} numberOfLines={1}>
          {model.label}
        </Text>
      </PressHighlight>
      {active ? (
        <Button size="sm" onPress={onStart} disabled={!canStart} testID="lead-creation-start-now">
          {t("defaultAssistant.startLeadNow")}
        </Button>
      ) : null}
    </View>
  );
}

function LeadThinkingChoices({
  options,
  selected,
  disabled,
  onSelect,
}: {
  options?: AgentModelDefinition["thinkingOptions"];
  selected?: string;
  disabled: boolean;
  onSelect: (id: string | undefined) => void;
}) {
  const { t } = useTranslation();
  if (!options?.length) return null;
  return (
    <View style={styles.group}>
      <Text style={styles.label}>{t("agentControls.thinking.title")}</Text>
      <View style={styles.options}>
        <LeadThinkingChoice
          selected={!selected}
          disabled={disabled}
          onSelect={onSelect}
          label={t("defaultAssistant.providerDefault")}
        />
        {options.map((option) => (
          <LeadThinkingChoice
            key={option.id}
            id={option.id}
            selected={selected === option.id}
            disabled={disabled}
            onSelect={onSelect}
            label={formatThinkingOptionLabel(option)}
          />
        ))}
      </View>
    </View>
  );
}

function LeadThinkingChoice({
  id,
  selected,
  disabled,
  onSelect,
  label,
}: {
  id?: string;
  selected: boolean;
  disabled: boolean;
  onSelect: (id: string | undefined) => void;
  label: string;
}) {
  const select = useCallback(() => onSelect(id), [id, onSelect]);
  return (
    <Button
      variant={selected ? "default" : "outline"}
      onPress={select}
      disabled={disabled}
      testID={id ? `lead-creation-effort-${id}` : undefined}
    >
      {label}
    </Button>
  );
}

const styles = StyleSheet.create((theme) => ({
  label: { color: theme.colors.foreground, fontSize: theme.fontSize.sm },
  hint: { color: theme.colors.foregroundMuted, marginBottom: theme.spacing[3] },
  error: { color: theme.colors.destructive, marginBottom: theme.spacing[3] },
  search: { marginBottom: theme.spacing[3] },
  group: { marginBottom: theme.spacing[4], gap: theme.spacing[2] },
  modelRow: {
    flexDirection: "row",
    alignItems: "center",
    borderRadius: theme.borderRadius.md,
  },
  choice: { flex: 1, minWidth: 0, borderRadius: theme.borderRadius.md, padding: theme.spacing[2] },
  selected: {
    backgroundColor: theme.colors.surface1,
    paddingRight: theme.spacing[2],
    gap: theme.spacing[2],
  },
  options: { flexDirection: "row", flexWrap: "wrap", gap: theme.spacing[2] },
  actions: {
    flexDirection: "row",
    flexWrap: "wrap",
    justifyContent: "flex-end",
    gap: theme.spacing[2],
  },
}));
