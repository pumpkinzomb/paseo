import { SidebarActionGlyph } from "@/components/sidebar/sidebar-action-glyph";
import { confirmDialog } from "@/utils/confirm-dialog";
import { useCoordinatorInbox, unreadCount } from "@/default-assistant/coordinator-unread";
import { useCoordinatorFollowUps } from "./sidebar-proactive-suggestions";
import { useFetchQueries } from "@/data/query";
import { watchSummary, type HostWatch } from "@/schedules/aggregated-schedules";
import AsyncStorage from "@react-native-async-storage/async-storage";
import { isIndependentLead } from "@getpaseo/protocol/project-lead-links";
import { useMutation, useQueryClient } from "@tanstack/react-query";
import Orbit from "lucide-react-native/icons/orbit";
import Inbox from "lucide-react-native/icons/inbox";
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

// Only resolve personal coordinators. A generic lead, or the daemon's current agent,
// may belong to an unrelated project. Directory reads never create or promote agents.
function useSharedCoordinator(hosts: ReturnType<typeof useHosts>, enabled: boolean) {
  const ids = useMemo(() => hosts.map((h) => h.serverId), [hosts]);
  const statuses = useHostRuntimeConnectionStatuses(ids);
  const online = JSON.stringify(enabled ? ids.filter((id) => statuses.get(id) === "online") : []);
  useEffect(() => {
    const releases = (JSON.parse(online) as string[]).map((id) =>
      getHostRuntimeStore().acquireDirectoryDemand(id),
    );
    return () => {
      for (const release of releases) release();
    };
  }, [online]);
  return useSessionStore(
    useShallow((state) => {
      if (!enabled) return null;
      let match: Pin | null = null;
      for (const serverId of ids) {
        const agents = state.sessions[serverId]?.agents;
        if (!agents) continue;
        for (const agent of agents.values()) {
          if (!isPersonalCoordinator(agent)) continue;
          if (match) return null;
          match = { serverId, agentId: agent.id, name: agent.title?.trim() || agent.id };
        }
      }
      return match;
    }),
  );
}
function getCoordinatorMarker(serverId: string, agentId: string) {
  const agent = useSessionStore.getState().sessions[serverId]?.agents.get(agentId);
  return agent && isPersonalCoordinator(agent);
}
function isPersonalCoordinator(agent: import("@/stores/session-store").Agent) {
  return agent.labels?.["neko.coordinator"] === "true" && isHomeLead(agent);
}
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
  const shared = useSharedCoordinator(hosts, pin === null && !error);
  const target = pin ?? shared;
  useEffect(() => {
    useCoordinatorInbox.setState({ shared });
    return () => {
      if (useCoordinatorInbox.getState().shared === shared)
        useCoordinatorInbox.setState({ shared: null });
    };
  }, [shared]);
  const unread = useCoordinatorInbox((state) => unreadCount(state, target));
  const [step, setStep] = useState<Step | null>(null);
  const close = useCallback(() => setStep(null), []);
  const connected = useHostRuntimeIsConnected(target?.serverId ?? "");
  const title = useSessionStore((state) =>
    pin ? state.sessions[pin.serverId]?.agents.get(pin.agentId)?.title : null,
  );
  const name = title?.trim() || target?.name || t("defaultAssistant.coordinator");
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
        if (selected !== shared && !getCoordinatorMarker(serverId, agentId))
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
    else if (target && connected) open.mutate(target);
    else choose();
  };
  const hostName = hosts.find((h) => h.serverId === target?.serverId)?.label || target?.serverId;
  return {
    unread,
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

export function SidebarCoordinator({
  onNavigate,
  onAddHost,
}: {
  onNavigate: () => void;
  onAddHost: () => void;
}) {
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
    unread,
  } = useCoordinator(onNavigate);
  const addHost = useCallback(() => {
    close();
    onAddHost();
  }, [close, onAddHost]);
  const watch = useScheduleWatch(hosts, !!pin);
  const followUps = useCoordinatorFollowUps(hosts, !!pin);
  const suggestions = followUps.filter((h) => h.query.isSuccess && h.query.data?.current).length;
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
    if (!pin) return;
    for (const { query } of followUps) {
      if (!query.isFetching && (query.isError || query.data === null)) void query.refetch();
    }
    setStep({ kind: "brief", target: pin });
  }, [setStep, pin, followUps]);
  const disabled = !connected || open.isPending;
  const external = useCallback(() => {
    if (pin) setStep({ kind: "external", serverId: pin.serverId });
  }, [pin, setStep]);
  const header = useMemo(() => ({ title: t("defaultAssistant.coordinator") }), [t]);
  if (!hosts.length && !pin) return null;
  return (
    <>
      <CoordinatorRow
        unread={unread}
        pin={pin}
        connected={connected}
        name={name}
        hostName={hostName}
        error={error}
        open={open}
        choose={choose}
        enter={enter}
        alerts={alerts}
        suggestions={suggestions}
        brief={brief}
      />
      {step?.kind === "brief" && (
        <CoordinatorBrief
          watch={watch}
          followUps={followUps}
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
            <Button variant="outline" disabled={open.isPending} onPress={addHost}>
              {t("settings.addHost")}
            </Button>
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
function ReverseAccess({ serverId, hostLabel }: Host) {
  const { t } = useTranslation();
  const localId = useLocalDaemonServerId();
  const online = useHostRuntimeIsConnected(localId ?? "");
  const client = localId && online ? getHostRuntimeStore().getClient(localId) : null;
  const enabled = client?.getLastServerInfoMessage?.()?.features?.reciprocalHosts === true;
  const directory = useFetchQuery({
    queryKey: ["reciprocal-hosts", localId],
    enabled,
    dataShape: "value",
    staleTimeMs: 0,
    queryFn: async () => client!.listHosts(),
  });
  const target = directory.data?.hosts.find((h) => h.serverId === serverId);
  const active = target?.reverseAccess === true;
  const label = active
    ? t("defaultAssistant.disconnectDevice")
    : t("defaultAssistant.connectDevice");
  const change = useMutation({
    mutationFn: async () => {
      if (!client || !localId || !target) return;
      if (
        !(await confirmDialog({
          title: label,
          message: t(active ? "defaultAssistant.revokeDevice" : "defaultAssistant.trustDevice", {
            host: hostLabel,
            id: serverId,
          }),
          confirmLabel: label,
          destructive: active,
        }))
      )
        return;
      if (getHostRuntimeStore().getClient(localId) !== client) throw Error("host_changed");
      const status = await client.setReciprocalHost(target.registrationId, serverId, !active);
      if (status === "existing") throw Error("existing");
      return status;
    },
    onSettled: () => {
      void directory.refetch();
    },
  });
  const submit = useCallback(() => change.mutate(), [change]);
  if (!enabled || !target || (!active && target.status !== "online")) return null;
  return (
    <>
      <Button variant="outline" disabled={change.isPending} onPress={submit}>
        {label}
      </Button>
      {change.error && <Text style={styles.hint}>{t("defaultAssistant.pairProblem")}</Text>}
      {change.data === "connecting" && (
        <Text style={styles.hint}>{t("defaultAssistant.pairSaved")}</Text>
      )}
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
  const personal = useSessionStore(
    useShallow((state) =>
      Array.from(state.sessions[serverId]?.agents.values() ?? []).filter(isHomeLead),
    ),
  );
  const leads = personal.filter((lead) => !isPersonalCoordinator(lead));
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
      {!local && <ReverseAccess serverId={serverId} hostLabel={hostLabel} />}
      {personal.filter(isPersonalCoordinator).map((lead) => (
        <ExistingLead
          key={lead.id}
          serverId={serverId}
          agentId={lead.id}
          name={lead.title?.trim() || lead.id}
          disabled={disabled || !connected}
          onSelect={onSelect}
        />
      ))}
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
  name: {
    flexShrink: 1,
    minWidth: 0,
    color: theme.colors.foreground,
    fontSize: theme.fontSize.xl,
    fontWeight: theme.fontWeight.semibold,
  },
  unread: {
    minWidth: 18,
    height: 18,
    borderRadius: 9,
    paddingHorizontal: 5,
    alignItems: "center",
    justifyContent: "center",
    backgroundColor: theme.colors.accent,
  },
  unreadText: {
    fontSize: 11,
    lineHeight: 14,
    fontWeight: "600",
    color: theme.colors.accentForeground,
  },
  badge: {
    position: "absolute",
    top: -2,
    right: -2,
    minWidth: 14,
    height: 14,
    paddingHorizontal: 3,
    borderRadius: 7,
    alignItems: "center",
    justifyContent: "center",
    backgroundColor: theme.colors.accent,
  },
  count: { fontSize: 10, lineHeight: 13, fontWeight: "600", color: theme.colors.accentForeground },
  warningBadge: { backgroundColor: theme.colors.destructive },
  warningCount: { color: theme.colors.destructiveForeground },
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

function ReplyBadge({ unread }: { unread: number }) {
  if (!unread) return null;
  return (
    <View testID="coordinator-unread" style={styles.unread}>
      <Text style={styles.unreadText}>{unread > 99 ? "99+" : unread}</Text>
    </View>
  );
}

function CoordinatorRow({
  unread,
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
  suggestions,
}: { unread: number; suggestions: number; alerts: number; brief: () => void } & Pick<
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
            accessibilityLabel={
              unread ? t("defaultAssistant.coordinatorUnread", { name, total: unread }) : name
            }
            disabled={open.isPending || (!error && pin === undefined)}
            onPress={enter}
            accessibilityHint={
              pin ? t("defaultAssistant.openCoordinatorChat", { name }) : undefined
            }
            style={styles.main}
          >
            <Text numberOfLines={1} style={styles.name}>
              {error ? t("common.actions.retry") : name}
            </Text>
            <ReplyBadge unread={unread} />
            {pin && !error && <DensityIcon icon={Orbit} size="lg" color="foreground" />}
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
          accessibilityLabel={[t("defaultAssistant.brief"), alerts + suggestions || null]
            .filter(Boolean)
            .join(", ")}
          testID="coordinator-brief-button"
          disabled={open.isPending}
          style={styles.settings}
          onPress={brief}
        >
          {(state) => (
            <>
              <SidebarActionGlyph icon={Inbox} {...state} />
              {alerts + suggestions > 0 && (
                <View
                  pointerEvents="none"
                  style={[styles.badge, alerts > 0 && styles.warningBadge]}
                  testID="coordinator-brief-count"
                >
                  <Text style={[styles.count, alerts > 0 && styles.warningCount]}>
                    {alerts + suggestions > 9 ? "9+" : alerts + suggestions}
                  </Text>
                </View>
              )}
            </>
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
          onPress={choose}
        >
          {(state) => <SidebarActionGlyph icon={Settings2} {...state} />}
        </PressHighlight>
      )}
    </View>
  );
}
