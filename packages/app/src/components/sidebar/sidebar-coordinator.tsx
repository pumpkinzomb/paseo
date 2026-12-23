import { useFetchQueries } from "@/data/query";
import { watchSummary, type HostWatch } from "@/schedules/aggregated-schedules";
import AsyncStorage from "@react-native-async-storage/async-storage";
import { isIndependentLead } from "@getpaseo/protocol/project-lead-links";
import { useMutation, useQueryClient } from "@tanstack/react-query";
import UserRoundCog from "lucide-react-native/icons/user-round-cog";
import Newspaper from "lucide-react-native/icons/newspaper";
import {
  SIDEBAR_MIN_HEIGHT,
  SIDEBAR_ACTION_END,
  SIDEBAR_LIST_INSET,
  SIDEBAR_ROW_START,
} from "./sidebar-metrics";
import { ExternalAgents } from "./external-agents";
import { CoordinatorBrief } from "./coordinator-brief";
import Settings2 from "lucide-react-native/icons/settings-2";
import { HostIdentity } from "./sidebar-lead-identity";
import { useCallback, useEffect, useMemo, useState } from "react";
import { useTranslation } from "react-i18next";
import { Text, View } from "react-native";
import { StyleSheet } from "react-native-unistyles";
import { readPin, key, type Pin } from "@/default-assistant/coordinator-pin";
import { useShallow } from "zustand/shallow";
import { AdaptiveModalSheet } from "@/components/adaptive-modal-sheet";
import { AdaptiveRenameModal } from "@/components/rename-modal";
import { Button } from "@/components/ui/button";
import { DensityIcon } from "@/components/ui/density-icon";
import { Tooltip, TooltipContent, TooltipTrigger } from "@/components/ui/tooltip";
import { PressHighlight } from "@/components/ui/press-highlight";
import { useFetchQuery } from "@/data/query";
import { cacheAssistantConversation } from "@/default-assistant/conversation";
import { validateAssistantConversation } from "@/default-assistant/conversation-model";
import { navigateAssistantConversation } from "@/default-assistant/conversation-navigation";
import { LeadCreationSheet } from "@/default-assistant/lead-creation-sheet";
import { useLocalDaemonServerId } from "@/hooks/use-is-local-daemon";
import {
  getHostRuntimeStore,
  useHosts,
  useHostRuntimeIsConnected,
  useHostRuntimeConnectionStatuses,
} from "@/runtime/host-runtime";
import { useSessionStore } from "@/stores/session-store";
import { toErrorMessage } from "@/utils/error-messages";

// The daemon's currentAgentId also changes when a project lead is created.
// Pin an explicit conversation anchor on this device and resolve its current segment on open.
interface Host {
  serverId: string;
  hostLabel: string;
}
type Step =
  | { kind: "brief"; target: Pin }
  | { kind: "external"; serverId: string }
  | { kind: "choose" }
  | { kind: "memory"; host: Host; agentId: string }
  | { kind: "name"; host: Host }
  | { kind: "create"; host: Host; name: string }
  | { kind: "rename"; pin: Pin };

function useCoordinator(onNavigate: () => void) {
  const { t } = useTranslation();
  const cache = useQueryClient();
  const hosts = useHosts();
  const {
    data: pin,
    error,
    refetch,
  } = useFetchQuery({
    queryKey: [key],
    queryFn: readPin,
    dataShape: "value",
    staleTimeMs: 60_000,
  });
  const [step, setStep] = useState<Step | null>(null);
  const close = useCallback(() => setStep(null), []);
  const connected = useHostRuntimeIsConnected(pin?.serverId ?? "");
  const title = useSessionStore((state) =>
    pin ? state.sessions[pin.serverId]?.agents.get(pin.agentId)?.title : null,
  );
  const name = title?.trim() || pin?.name || t("defaultAssistant.coordinator");
  const save = useCallback(
    async (next: Pin) => {
      await AsyncStorage.setItem(key, JSON.stringify(next));
      cache.setQueryData([key], next);
    },
    [cache],
  );
  const rename = useCallback(
    async (next: Pin) => {
      const client = getHostRuntimeStore().getClient(next.serverId);
      if (!client) throw new Error(t("projectLeads.disconnected"));
      await client.updateAgent(next.agentId, {
        name: next.name,
        labels: { "neko.coordinator": "true" },
      });
      await save(next);
    },
    [save, t],
  );
  const open = useMutation({
    mutationFn: async (selected: Pin) => {
      const { serverId, agentId } = selected;
      const client = getHostRuntimeStore().getClient(serverId);
      if (!client) throw new Error(t("projectLeads.disconnected"));
      const { conversation, error: problem } = await client.getDefaultAssistantConversation({
        agentId,
      });
      if (
        problem ||
        !conversation ||
        conversation.archivedAt ||
        !conversation.segments.some((segment) => segment.agentId === agentId)
      )
        throw new Error(problem || t("projectLeads.unavailable"));
      validateAssistantConversation(conversation);
      if (getHostRuntimeStore().getClient(serverId) !== client)
        throw new Error(t("projectLeads.disconnected"));
      await cacheAssistantConversation(cache, serverId, conversation);
      if (selected !== pin) {
        const anchor = conversation.segments[0].agentId;
        await client.updateAgent(anchor, { labels: { "neko.coordinator": "true" } });
        await save({ ...selected, agentId: anchor });
      }
      navigateAssistantConversation({ serverId, conversation });
    },
    onSuccess: () => {
      close();
      onNavigate();
    },
    onError: () => setStep({ kind: "choose" }),
  });
  const choose = useCallback(() => setStep({ kind: "choose" }), []);
  const enter = () => {
    if (error) void refetch();
    else if (pin && connected) open.mutate(pin);
    else choose();
  };
  const hostName = hosts.find((h) => h.serverId === pin?.serverId)?.label || pin?.serverId;
  return {
    hosts,
    pin,
    name,
    connected,
    error,
    open,
    step,
    close,
    choose,
    enter,
    hostName,
    rename,
    setStep,
  };
}

function useScheduleWatch(hosts: ReturnType<typeof useHosts>, enabled: boolean): HostWatch[] {
  const ids = useMemo(() => hosts.map((h) => h.serverId), [hosts]);
  const statuses = useHostRuntimeConnectionStatuses(ids);
  const results = useFetchQueries<ReturnType<typeof watchSummary>>(
    ids.map((serverId) => ({
      queryKey: ["coordinator-schedule-watch", serverId, statuses.get(serverId)],
      enabled: enabled && statuses.get(serverId) === "online",
      dataShape: "value",
      staleTimeMs: 0,
      gcTime: 0,
      retry: false,
      refetchInterval: 30_000,
      queryFn: async () => {
        const client = getHostRuntimeStore().getClient(serverId);
        if (!client) throw Error("Offline");
        const payload = await client.scheduleList();
        if (payload.error) throw Error("Schedule check failed");
        return watchSummary(payload.schedules);
      },
    })),
  );
  return hosts.map(({ serverId, label }, i) => ({
    serverId,
    label: label || serverId,
    result: results[i]?.isSuccess ? results[i].data : undefined,
  }));
}

export function SidebarCoordinator({ onNavigate }: { onNavigate: () => void }) {
  const { t } = useTranslation();
  const {
    hosts,
    pin,
    name,
    connected,
    error,
    open,
    step,
    close,
    choose,
    enter,
    hostName,
    rename,
    setStep,
  } = useCoordinator(onNavigate);
  const watch = useScheduleWatch(hosts, !!pin);
  const alerts = watch.reduce((sum, h) => sum + (h.result?.issues.length ?? 0), 0);
  const { edit, memory, start, cancelName, submitName, provision } = useSetupActions({
    step,
    setStep,
    pin,
    name,
    hostName,
    rename,
  });
  const brief = useCallback(() => {
    if (pin) setStep({ kind: "brief", target: pin });
  }, [setStep, pin]);
  const disabled = !connected || open.isPending;
  const external = useCallback(() => {
    if (pin) setStep({ kind: "external", serverId: pin.serverId });
  }, [pin, setStep]);
  const header = useMemo(() => ({ title: t("defaultAssistant.coordinator") }), [t]);
  if (!hosts.length && !pin) return null;
  return (
    <>
      <CoordinatorRow
        pin={pin}
        connected={connected}
        name={name}
        hostName={hostName}
        error={error}
        open={open}
        choose={choose}
        enter={enter}
        alerts={alerts}
        brief={brief}
      />
      {step?.kind === "brief" && (
        <CoordinatorBrief
          watch={watch}
          serverId={step.target.serverId}
          agentId={step.target.agentId}
          name={name}
          onClose={close}
          onMemory={memory}
        />
      )}
      {step?.kind === "external" && <ExternalAgents serverId={step.serverId} onClose={close} />}
      {step?.kind === "choose" && (
        <AdaptiveModalSheet visible onClose={close} header={header} desktopMaxWidth={460}>
          <View style={styles.content}>
            <Text style={styles.hint}>{t("defaultAssistant.coordinatorHint")}</Text>
            {open.error && <Text style={styles.hint}>{toErrorMessage(open.error)}</Text>}
            {pin && (
              <>
                <Button variant="outline" disabled={disabled} onPress={edit}>
                  {t("workspace.tabs.menu.renameAgent")} · {name}
                </Button>
                <Button variant="outline" disabled={disabled} onPress={memory}>
                  {t("leadIdentity.memory.title")} · {hostName}
                </Button>
                <Button variant="outline" disabled={disabled} onPress={external}>
                  {t("defaultAssistant.external.title")}
                </Button>
              </>
            )}
            <CoordinatorHosts
              hosts={hosts}
              pin={pin}
              disabled={open.isPending}
              onCreate={start}
              onSelect={open.mutate}
            />
          </View>
        </AdaptiveModalSheet>
      )}
      {step?.kind === "memory" && (
        <HostIdentity
          serverId={step.host.serverId}
          name={step.host.hostLabel}
          memoryAgentId={step.agentId}
          initialSection="memory"
          showProactive
          onClose={close}
        />
      )}
      {step?.kind === "rename" && (
        <AdaptiveRenameModal
          visible
          title={t("defaultAssistant.coordinatorName")}
          initialValue={step.pin.name}
          maxLength={200}
          onClose={close}
          onSubmit={submitName}
        />
      )}
      {step?.kind === "name" && (
        <AdaptiveRenameModal
          visible
          title={t("defaultAssistant.coordinatorName")}
          initialValue=""
          maxLength={200}
          submitLabel={t("defaultAssistant.createLead")}
          onClose={cancelName}
          onSubmit={submitName}
        />
      )}
      {step?.kind === "create" && (
        <LeadCreationSheet
          target={step.host}
          onClose={close}
          onCreated={onNavigate}
          onProvisioned={provision}
        />
      )}
    </>
  );
}

// Only show personal home sessions here. The server independently verifies the exact home.
function isHomeLead(agent: import("@/stores/session-store").Agent) {
  return (
    isIndependentLead(agent) &&
    /(?:^|\/)(?:assistant|\.paseo-assistant-workspaces\/[a-f0-9]{24})\/[a-f0-9]{24}$/.test(
      agent.cwd.replaceAll("\\", "/"),
    )
  );
}
interface HostActions {
  disabled: boolean;
  onCreate: (host: Host) => void;
  onSelect: (pin: Pin) => void;
}

function CoordinatorHosts({
  hosts,
  pin,
  ...actions
}: HostActions & { hosts: ReturnType<typeof useHosts>; pin: Pin | null | undefined }) {
  const pinnedId = pin?.serverId;
  const localId = useLocalDaemonServerId();
  const ids = useMemo(() => hosts.map((host) => host.serverId), [hosts]);
  const statuses = useHostRuntimeConnectionStatuses(ids);
  function priority(id: string) {
    if (id === pinnedId) return 0;
    if (statuses.get(id) !== "online") return 3;
    return id === localId ? 1 : 2;
  }
  const ordered = [...hosts].sort((a, b) => priority(a.serverId) - priority(b.serverId));
  const preferred =
    pinnedId ?? ordered.find((host) => statuses.get(host.serverId) === "online")?.serverId;
  return (
    <>
      {ordered.map((host) => (
        <HostChoices
          key={host.serverId}
          serverId={host.serverId}
          hostLabel={host.label || host.serverId}
          current={host.serverId === pinnedId}
          local={host.serverId === localId}
          preferred={host.serverId === preferred}
          {...actions}
        />
      ))}
    </>
  );
}
function HostChoices({
  serverId,
  hostLabel,
  current,
  local,
  preferred,
  disabled,
  onCreate,
  onSelect,
}: Host & HostActions & { current: boolean; local: boolean; preferred: boolean }) {
  const { t } = useTranslation();
  const connected = useHostRuntimeIsConnected(serverId);
  useEffect(() => {
    if (connected) return getHostRuntimeStore().acquireDirectoryDemand(serverId);
  }, [connected, serverId]);
  const [expanded, setExpanded] = useState(false);
  const create = useCallback(
    () => onCreate({ serverId, hostLabel }),
    [onCreate, serverId, hostLabel],
  );
  const toggle = useCallback(() => setExpanded((value) => !value), []);
  const leads = useSessionStore(
    useShallow((state) =>
      Array.from(state.sessions[serverId]?.agents.values() ?? []).filter(isHomeLead),
    ),
  );
  return (
    <View style={[styles.group, preferred && styles.currentGroup]}>
      <View style={styles.hostHeader}>
        <Text numberOfLines={1} style={styles.hostName}>
          {hostLabel}
        </Text>
        {local && !current && (
          <Text style={styles.currentLabel}>{t("settings.about.thisDevice")}</Text>
        )}
        {current && (
          <Text style={styles.currentLabel}>{t("agentPanel.unavailable.selectedHost")}</Text>
        )}
      </View>
      {!connected && <Text style={styles.hint}>{t("projectLeads.disconnected")}</Text>}
      <Button
        variant={preferred ? "default" : "outline"}
        disabled={disabled || !connected}
        onPress={create}
      >
        {t("defaultAssistant.createLead")}
      </Button>
      {!!leads.length && (
        <Button variant="outline" disabled={disabled || !connected} onPress={toggle}>
          {t("defaultAssistant.existingLead")}
        </Button>
      )}
      {expanded &&
        leads.map((lead) => (
          <ExistingLead
            key={lead.id}
            serverId={serverId}
            agentId={lead.id}
            name={lead.title?.trim() || lead.projectPlacement?.projectName || lead.id}
            disabled={disabled || !connected}
            onSelect={onSelect}
          />
        ))}
    </View>
  );
}
function ExistingLead({
  serverId,
  agentId,
  name,
  disabled,
  onSelect,
}: Pin & { disabled: boolean; onSelect: (pin: Pin) => void }) {
  const select = useCallback(
    () => onSelect({ serverId, agentId, name }),
    [onSelect, serverId, agentId, name],
  );
  return (
    <Button variant="outline" disabled={disabled} onPress={select}>
      {name} · {agentId.slice(0, 7)}
    </Button>
  );
}
const styles = StyleSheet.create((theme) => ({
  row: {
    flexDirection: "row",
    alignItems: "center",
    marginLeft: SIDEBAR_LIST_INSET,
    marginRight: SIDEBAR_ACTION_END,
    marginVertical: theme.spacing[1],
    gap: theme.spacing[0.5],
  },
  main: {
    flexDirection: "row",
    alignItems: "center",
    gap: 6,
    backgroundColor: theme.colors.surfaceSidebarHover,
    flex: 1,
    minWidth: 0,
    paddingLeft: SIDEBAR_ROW_START,
    paddingRight: theme.spacing[2],
    minHeight: SIDEBAR_MIN_HEIGHT,
    borderRadius: theme.borderRadius.lg,
  },
  settings: {
    height: SIDEBAR_MIN_HEIGHT,
    width: SIDEBAR_MIN_HEIGHT,
    borderRadius: theme.borderRadius.lg,
    alignItems: "center",
    justifyContent: "center",
  },
  hover: { backgroundColor: theme.colors.surfaceSidebarHover },
  mainHover: { backgroundColor: theme.colors.surfaceSidebarSelected },
  name: {
    flexShrink: 1,
    minWidth: 0,
    color: theme.colors.foreground,
    fontSize: theme.fontSize.xl,
    fontWeight: theme.fontWeight.semibold,
  },
  alert: { color: theme.colors.destructive, fontWeight: "600" },
  tooltipText: { fontSize: theme.fontSize.base, color: theme.colors.popoverForeground },
  detail: { maxWidth: "42%", color: theme.colors.foregroundMuted, fontSize: theme.fontSize.sm },
  hint: { color: theme.colors.foregroundMuted, fontSize: theme.fontSize.sm },
  content: { padding: 16, gap: 16 },
  group: {
    gap: theme.spacing[2],
    padding: theme.spacing[3],
    borderWidth: 1,
    borderColor: theme.colors.border,
    borderRadius: theme.borderRadius.lg,
  },
  currentGroup: { borderColor: theme.colors.borderAccent },
  hostHeader: { flexDirection: "row", alignItems: "center", gap: theme.spacing[2] },
  hostName: {
    flex: 1,
    fontSize: theme.fontSize.base,
    fontWeight: theme.fontWeight.medium,
    color: theme.colors.foreground,
  },
  currentLabel: { flexShrink: 1, color: theme.colors.foregroundMuted, fontSize: theme.fontSize.sm },
}));

function useSetupActions({
  step,
  setStep,
  pin,
  name,
  hostName,
  rename,
}: Pick<
  ReturnType<typeof useCoordinator>,
  "step" | "setStep" | "pin" | "name" | "hostName" | "rename"
>) {
  const edit = useCallback(() => {
    if (pin) setStep({ kind: "rename", pin: { ...pin, name } });
  }, [pin, name, setStep]);
  const memory = useCallback(() => {
    if (pin)
      setStep({
        kind: "memory",
        agentId: pin.agentId,
        host: { serverId: pin.serverId, hostLabel: hostName || pin.serverId },
      });
  }, [pin, setStep, hostName]);
  const start = useCallback((host: Host) => setStep({ kind: "name", host }), [setStep]);
  const cancelName = useCallback(
    () => setStep((current) => (current?.kind === "name" ? null : current)),
    [setStep],
  );
  const submitName = useCallback(
    async (value: string) => {
      if (step?.kind === "name") setStep({ kind: "create", name: value.trim(), host: step.host });
      if (step?.kind === "rename") await rename({ ...step.pin, name: value.trim() });
    },
    [step, setStep, rename],
  );
  const provision = useCallback(
    async (agentId: string) => {
      if (step?.kind === "create")
        await rename({ serverId: step.host.serverId, agentId, name: step.name });
    },
    [step, rename],
  );

  return { edit, memory, start, cancelName, submitName, provision };
}

function CoordinatorRow({
  pin,
  connected,
  name,
  hostName,
  error,
  open,
  choose,
  enter,
  brief,
  alerts,
}: { alerts: number; brief: () => void } & Pick<
  ReturnType<typeof useCoordinator>,
  "pin" | "connected" | "name" | "hostName" | "error" | "open" | "choose" | "enter"
>) {
  const { t } = useTranslation();
  return (
    <View style={styles.row}>
      <Tooltip delayDuration={300} enabledOnDesktop={Boolean(pin && hostName)}>
        <TooltipTrigger asChild>
          <PressHighlight
            testID="sidebar-coordinator"
            accessibilityRole="button"
            accessibilityLabel={name}
            disabled={open.isPending || (!error && pin === undefined)}
            onPress={enter}
            accessibilityHint={
              pin ? t("defaultAssistant.openCoordinatorChat", { name }) : undefined
            }
            style={styles.main}
            highlightStyle={styles.mainHover}
          >
            <Text numberOfLines={1} style={styles.name}>
              {error ? t("common.actions.retry") : name}
            </Text>
            {pin && !error && <DensityIcon icon={UserRoundCog} size="sm" color="foregroundMuted" />}
            {pin && !connected && (
              <Text numberOfLines={1} style={styles.detail}>
                {t("projectLeads.disconnected")}
              </Text>
            )}
          </PressHighlight>
        </TooltipTrigger>
        <TooltipContent side="bottom" align="start" offset={4}>
          <Text style={styles.tooltipText}>
            {t("defaultAssistant.openCoordinatorChat", { name })}
          </Text>
          <Text style={styles.hint}>{hostName}</Text>
        </TooltipContent>
      </Tooltip>
      {pin && (
        <PressHighlight
          accessibilityRole="button"
          accessibilityLabel={t("defaultAssistant.brief")}
          testID="coordinator-brief-button"
          disabled={open.isPending}
          style={styles.settings}
          highlightStyle={styles.hover}
          onPress={brief}
        >
          {alerts ? (
            <Text style={styles.alert}>{alerts}</Text>
          ) : (
            <DensityIcon icon={Newspaper} size="sm" color="foregroundMuted" />
          )}
        </PressHighlight>
      )}
      {pin && (
        <PressHighlight
          accessibilityRole="button"
          accessibilityLabel={t("defaultAssistant.coordinator")}
          testID="coordinator-settings"
          disabled={open.isPending}
          style={styles.settings}
          highlightStyle={styles.hover}
          onPress={choose}
        >
          <DensityIcon icon={Settings2} size="sm" color="foregroundMuted" />
        </PressHighlight>
      )}
    </View>
  );
}
