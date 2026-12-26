import { BriefToggle } from "./brief-toggle";
import Clock from "lucide-react-native/icons/clock";
import CirclePause from "lucide-react-native/icons/circle-pause";
import X from "lucide-react-native/icons/x";
import ChevronRight from "lucide-react-native/icons/chevron-right";
import { DensityIcon } from "@/components/ui/density-icon";
import { PressHighlight } from "@/components/ui/press-highlight";
import type { HostFollowUp } from "./sidebar-proactive-suggestions";
import { ConnectionRow } from "./coordinator-connection";
import { router } from "expo-router";
import { buildPluginSettingsRoute } from "@/plugins/settings/routes";
import type { HostWatch } from "@/schedules/aggregated-schedules";
import { CoordinatorAgenda } from "./coordinator-agenda-view";
import { useCallback, useEffect, useMemo, useState } from "react";
import { Linking, Text, View } from "react-native";
import { useTranslation } from "react-i18next";
import { useMutation } from "@tanstack/react-query";
import { StyleSheet } from "react-native-unistyles";
import { AdaptiveModalSheet } from "@/components/adaptive-modal-sheet";
import { Button } from "@/components/ui/button";
import { useFetchQuery } from "@/data/query";
import {
  getHostRuntimeStore,
  useHostRuntimeClient,
  useHostRuntimeIsConnected,
} from "@/runtime/host-runtime";
import { useSessionStore } from "@/stores/session-store";
import {
  PROJECT_LEAD_LINKS_KEY,
  REMOTE_PROJECT_LEADS_KEY,
  readProjectLeadIds,
  readRemoteProjectLeads,
} from "@getpaseo/protocol/project-lead-links";
import { useRemoteRoster } from "@/project-leads/use-remote-roster";
import { linkedLeadActivity } from "@/project-leads/linked-activity";
import { countLinkedApprovalStatus } from "@/project-leads/linked-approval-status";
import { countLinkedRemoteApprovals } from "@/project-leads/remote-approvals";
import {
  changeInbox,
  readInbox,
  resolveCoordinator,
  type Change,
  type Inbox,
} from "./coordinator-inbox";

interface Target {
  watch?: HostWatch[];
  serverId: string;
  agentId: string;
}
interface Props extends Target {
  followUps: HostFollowUp[];
  name: string;
  onClose: () => void;
  onMemory: () => void;
}
function useBriefConversation(serverId: string, agentId: string) {
  const { t } = useTranslation();
  const connected = useHostRuntimeIsConnected(serverId);
  const client = useHostRuntimeClient(serverId);
  const conversation = useFetchQuery({
    queryKey: ["coordinator-brief", serverId, agentId],
    enabled: connected && !!client,
    queryFn: async () => {
      if (!client) throw Error("Offline");
      return resolveCoordinator(client, agentId);
    },
    staleTimeMs: 0,
    gcTime: 0,
    retry: false,
    dataShape: "value",
  });
  let unavailable = t(conversation.error ? "projectLeads.unavailable" : "common.loading");
  if (!connected) unavailable = t("projectLeads.disconnected");
  const room = connected && !conversation.error ? conversation.data : undefined;
  return { room, unavailable };
}
export function CoordinatorBrief({
  followUps,
  watch,
  serverId,
  agentId,
  name,
  onClose,
  onMemory,
}: Props) {
  const { t } = useTranslation();
  const pinned = followUps.find((h) => h.serverId === serverId);
  const [page, setPage] = useState<"brief" | "preferences" | "connections">("brief");
  const preferences = useCallback(() => setPage("preferences"), []);
  const connections = useCallback(() => setPage("connections"), []);
  const back = useCallback(
    () => setPage((current) => (current === "connections" ? "preferences" : "brief")),
    [],
  );
  const header = useMemo(
    () =>
      page === "brief"
        ? {
            title:
              t("defaultAssistant.brief") +
              " · " +
              new Date().toLocaleDateString(undefined, { month: "short", day: "numeric" }),
          }
        : {
            title: t(
              page === "preferences"
                ? "defaultAssistant.briefing.settings"
                : "defaultAssistant.rail.connections",
            ),
            back: { onPress: back },
          },
    [t, page, back],
  );
  const healthy = schedulesHealthy(watch);
  const { room, unavailable } = useBriefConversation(serverId, agentId);
  return (
    <AdaptiveModalSheet visible onClose={onClose} header={header} desktopMaxWidth={420}>
      <View style={styles.content} testID="coordinator-brief">
        {page === "brief" ? (
          <>
            <BriefSummary followUps={followUps} watch={watch} healthy={!!healthy} />
            {room ? (
              <>
                <Teams serverId={serverId} agentId={agentId} />
                <CoordinatorAgenda serverId={serverId} conversation={room} section="brief" />
              </>
            ) : (
              <Text style={styles.body}>{unavailable}</Text>
            )}
            <View style={styles.footer}>
              <Text style={styles.detail}>
                {healthy ? t("defaultAssistant.briefing.healthy", { total: watch?.length }) : name}
              </Text>
              {room && (
                <BriefLink title={t("defaultAssistant.briefing.settings")} onPress={preferences} />
              )}
            </View>
          </>
        ) : null}
        {page !== "brief" && !room && <Text style={styles.body}>{unavailable}</Text>}
        {page !== "brief" && room && (
          <>
            {page === "preferences" && (
              <>
                <Text style={styles.detail}>
                  {name} · {pinned?.label || serverId}
                </Text>
                {pinned ? (
                  <FollowUp query={pinned.query} agentId={room.activeAgentId} serverId={serverId} />
                ) : (
                  <Text style={styles.detail}>{t("defaultAssistant.followUpUnavailable")}</Text>
                )}
                <View style={styles.group}>
                  <Text style={styles.detail}>{t("defaultAssistant.briefing.sources")}</Text>
                  <CoordinatorAgenda
                    serverId={serverId}
                    conversation={room}
                    section="preferences"
                  />
                </View>
              </>
            )}
            {page === "connections" && (
              <CoordinatorAgenda serverId={serverId} conversation={room} section="connections" />
            )}
            <Mail
              key={room.activeAgentId}
              preferences={page === "preferences"}
              serverId={serverId}
              agentId={room.activeAgentId}
              anchor={agentId}
            />
            {page === "preferences" && (
              <View style={styles.footer}>
                <BriefLink title={t("leadIdentity.memory.title")} onPress={onMemory} />
                <BriefLink title={t("defaultAssistant.rail.connections")} onPress={connections} />
              </View>
            )}
          </>
        )}
      </View>
    </AdaptiveModalSheet>
  );
}
function schedulesHealthy(watch: HostWatch[] = []) {
  return watch.length > 0 && watch.every((h) => h.result?.verified && !h.result.issues.length);
}
function BriefSummary({
  followUps,
  watch,
  healthy,
}: Pick<Props, "followUps" | "watch"> & { healthy: boolean }) {
  const { t } = useTranslation();
  const suggestions = followUps.filter((h) => h.query.isSuccess && h.query.data?.current);

  const failed = followUps.filter(({ query }) => query.isError || query.data === null);
  const loading = followUps.some(({ query }) => query.isPending);
  const empty = loading ? t("common.loading") : t("defaultAssistant.clearBrief");
  return (
    <>
      {" "}
      <Text style={styles.detail}>{t("leadIdentity.proactive.title")}</Text>
      {suggestions.map((host) => (
        <Suggestion key={host.serverId + ":" + host.query.data?.current?.id} {...host} />
      ))}
      {!followUps.length && (
        <Text style={styles.body}>{t("defaultAssistant.followUpUnavailable")}</Text>
      )}
      {followUps.length > 0 && !suggestions.length && !failed.length && (
        <Text style={styles.body}>{empty}</Text>
      )}
      {failed.map(({ serverId, label, query }) => (
        <BriefReadError key={serverId} label={label} query={query} />
      ))}
      {watch?.length && !healthy ? (
        <View style={styles.card}>
          <Text style={styles.title}>{t("defaultAssistant.scheduleWatch")}</Text>
          {watch.map(({ serverId: id, label, result }) => (
            <View key={id}>
              <Text style={styles.body}>
                {label} ·{" "}
                {result?.verified
                  ? t("defaultAssistant.scheduleActive", { total: result.active })
                  : t("defaultAssistant.scheduleUnknown")}
              </Text>
              {result?.issues.map((issue) => (
                <Text key={issue.id} style={styles.detail}>
                  {issue.name || issue.id} · {t(`defaultAssistant.scheduleIssues.${issue.health}`)}
                </Text>
              ))}
            </View>
          ))}
        </View>
      ) : null}
    </>
  );
}
function BriefLink({ title, onPress }: { title: string; onPress: () => void }) {
  return (
    <PressHighlight
      accessibilityRole="button"
      onPress={onPress}
      style={styles.link}
      highlightStyle={styles.hover}
    >
      <Text style={styles.body}>{title}</Text>
      <DensityIcon icon={ChevronRight} size="sm" color="foregroundMuted" />
    </PressHighlight>
  );
}

function BriefReadError({ label, query }: { label?: string; query: HostFollowUp["query"] }) {
  const { t } = useTranslation();
  const direct = query.error?.message.includes("direct native owner connection");
  const { refetch } = query;
  const retry = useCallback(() => void refetch(), [refetch]);
  const message = direct
    ? t("defaultAssistant.followUpDirect")
    : t("defaultAssistant.followUpUnavailable");
  return (
    <View>
      <Text style={styles.detail}>
        {label ? label + " · " : ""}
        {query.isFetching ? t("common.loading") : message}
      </Text>
      <Button size="sm" variant="ghost" disabled={query.isFetching} onPress={retry}>
        {t("common.actions.retry")}
      </Button>
    </View>
  );
}

function Suggestion({ serverId, label, query }: HostFollowUp) {
  const { t } = useTranslation();
  const client = useHostRuntimeClient(serverId);
  const state = query.data;
  const current = state?.current;
  const source = current?.source;
  const { refetch } = query;
  const { mutate, isPending, error } = useMutation({
    mutationFn: async (action: "open" | "dismiss") => {
      if (action === "open") {
        if (source?.kind === "official-kstartup") await Linking.openURL(source.url);
        return;
      }
      if (!state || !current || !client || getHostRuntimeStore().getClient(serverId) !== client)
        throw Error("Offline");
      await client.manageOwnerMemory({
        kind: "proactive-dismiss",
        id: current.id,
        revision: state.revision,
      });
    },
    onSettled: async (_, __, action) => {
      if (action === "dismiss") await refetch();
    },
  });
  const dismiss = useCallback(() => mutate("dismiss"), [mutate]);
  const open = useCallback(() => mutate("open"), [mutate]);
  if (!current) return null;
  const reason = (
    {
      deadline: "leadIdentity.proactive.deadline",
      "public-opportunity": "leadIdentity.proactive.publicWhy",
      blocked: "leadIdentity.proactive.blocked",
    } as const
  )[current.reason];
  return (
    <View testID={"brief-suggestion-" + serverId} style={styles.suggestion}>
      <DensityIcon
        icon={current.reason === "blocked" ? CirclePause : Clock}
        size="md"
        color="foregroundMuted"
      />
      <View style={styles.copy}>
        <Text style={styles.title}>{current.title}</Text>
        <Text style={styles.detail}>
          {t(reason, { date: current.dueDate })} · {label}
        </Text>
        {error && <Text style={styles.detail}>{t("leadIdentity.failed")}</Text>}
        {source?.kind === "official-kstartup" && (
          <Button size="sm" variant="ghost" disabled={isPending} onPress={open}>
            {t("leadIdentity.proactive.openSource")}
          </Button>
        )}
      </View>
      <PressHighlight
        accessibilityRole="button"
        accessibilityLabel={t("leadIdentity.proactive.dismiss")}
        testID={"brief-dismiss-" + serverId}
        style={styles.dismiss}
        highlightStyle={styles.hover}
        disabled={isPending || query.isFetching}
        onPress={dismiss}
      >
        <DensityIcon icon={X} size="sm" color="foregroundMuted" />
      </PressHighlight>
    </View>
  );
}

function FollowUp({
  serverId,
  agentId,
  query,
}: Pick<Props, "serverId" | "agentId"> & Pick<HostFollowUp, "query">) {
  const client = useHostRuntimeClient(serverId);
  const { t } = useTranslation();
  const memoryOff = query.data?.memoryEnabled === false;
  const { refetch } = query;
  const change = useMutation({
    mutationFn: async (kind: "proactive-toggle" | "review") => {
      const state = query.data;
      if (!state || !client || getHostRuntimeStore().getClient(serverId) !== client)
        throw Error("Offline");
      const enabled = !state.enabled;
      if (kind === "review")
        await client.manageOwnerMemory(
          {
            kind: "proactive-toggle",
            enabled: true,
            review: !state.reviewEnabled,
            revision: state.revision,
          },
          agentId,
        );
      else await client.manageOwnerMemory({ kind, enabled, revision: state.revision });
    },
    onSettled: async () => {
      await refetch();
    },
  });
  const { mutate } = change;
  const toggle = useCallback(() => mutate("proactive-toggle"), [mutate]);
  const review = useCallback(() => mutate("review"), [mutate]);
  const busy = query.isFetching || change.isPending;
  return (
    <>
      {query.isPending && <Text style={styles.detail}>{t("common.loading")}</Text>}
      {(query.error || (!query.isPending && !query.data)) && <BriefReadError query={query} />}
      {memoryOff && <Text style={styles.detail}>{t("defaultAssistant.discoveryMemoryOff")}</Text>}
      {query.data && (
        <>
          <BriefToggle
            testID="brief-proactive"
            label={t("leadIdentity.proactive.title")}
            hint={t("defaultAssistant.briefing.proactiveHint")}
            value={query.data.enabled}
            disabled={busy || !!query.error}
            onChange={toggle}
          />
          {query.data.reviewEnabled !== undefined && (
            <BriefToggle
              testID="brief-review"
              label={t("defaultAssistant.briefing.review")}
              hint={t("defaultAssistant.briefing.reviewHint")}
              value={query.data.enabled && query.data.reviewEnabled}
              disabled={
                busy ||
                !!query.error ||
                !query.data.enabled ||
                (!query.data.reviewEnabled && memoryOff)
              }
              onChange={review}
            />
          )}
          {query.data.reviewedAt !== undefined && (
            <Text style={styles.detail}>
              {t("defaultAssistant.initiativeAt", {
                at: new Date(query.data.reviewedAt).toLocaleString(),
              })}
            </Text>
          )}
        </>
      )}
      {change.error && <Text style={styles.detail}>{t("common.errors.unableToSave")}</Text>}
    </>
  );
}
export function Teams({ serverId, agentId }: Target) {
  const { t } = useTranslation();
  const sessions = useSessionStore((state) => state.sessions);
  const host = sessions[serverId];
  const lead = host?.agents.get(agentId);
  const ids = readProjectLeadIds(lead?.metadata?.[PROJECT_LEAD_LINKS_KEY]);
  const remote = readRemoteProjectLeads(lead?.metadata?.[REMOTE_PROJECT_LEADS_KEY]);
  const hosts = JSON.stringify(
    [...new Set([serverId, ...remote.map((row) => row.serverId)])].sort(),
  );
  useEffect(() => {
    const runtime = getHostRuntimeStore();
    const release = (JSON.parse(hosts) as string[]).map((id) => runtime.acquireDirectoryDemand(id));
    return () => release.forEach((dispose) => dispose());
  }, [hosts]);
  const roster = useRemoteRoster(remote, sessions);
  const activity = linkedLeadActivity({
    serverId,
    agentId,
    sessions,
    localConnected: true,
    localIds: ids,
    remoteRoster: roster,
  });
  const local = countLinkedApprovalStatus(serverId, ids, host?.agents, host?.pendingPermissions);
  const pending = countLinkedRemoteApprovals(remote, sessions);
  const reviews = [
    ...ids.map((id) => ({
      id,
      title: host?.agents.get(id)?.title || id.slice(0, 7),
      count: local.get(id) ?? 0,
    })),
    ...roster.map((row, i) => ({
      id: row.link.serverId + row.link.agentId,
      title: row.title,
      count: row.state === "ready" ? (pending[i] ?? 0) : 0,
    })),
  ]
    .filter((row) => row.count > 0)
    .sort((a, b) => b.count - a.count);
  if (!ids.length && !remote.length) return null;
  return (
    <View style={styles.card}>
      <Text style={styles.title}>
        {t("projectLeads.title")} · {t("projectLeads.runningTeams", { count: activity.count })}
      </Text>
      {reviews.map((row) => (
        <Text key={row.id} style={styles.body}>
          {row.title} · {t("projectLeads.pendingApprovals", { count: row.count })}
        </Text>
      ))}
      {roster
        .filter((row) => row.state !== "ready")
        .map((row) => (
          <Text style={styles.detail} key={row.link.serverId + row.link.agentId}>
            {row.state === "missing"
              ? row.title + " · " + t("projectLeads.unavailable")
              : t(
                  row.state === "offline"
                    ? "projectLeads.remoteOffline"
                    : "projectLeads.remoteChecking",
                  { lead: row.title },
                )}
          </Text>
        ))}
    </View>
  );
}
export function Mail({
  preferences,
  serverId,
  agentId,
  anchor,
  compact,
  initial,
}: Target & { preferences?: boolean; anchor: string; compact?: boolean; initial?: boolean }) {
  const { t } = useTranslation();
  const client = useHostRuntimeClient(serverId);
  const { data, error, isFetching, refetch } = useFetchQuery({
    queryKey: ["coordinator-inbox", serverId, agentId],
    queryFn: async () => {
      if (!client) throw Error("Offline");
      return readInbox(client, agentId);
    },
    dataShape: "value",
    staleTimeMs: 0,
    gcTime: 0,
    retry: false,
  });
  const change = useMutation({
    mutationFn: async (action: Change) => {
      if (!client || !data || getHostRuntimeStore().getClient(serverId) !== client)
        throw Error("Offline");
      await changeInbox(
        client,
        anchor,
        data,
        action,
        Intl.DateTimeFormat().resolvedOptions().timeZone || "UTC",
      );
    },
    onSettled: async () => {
      await refetch();
    },
  });
  const connect = useCallback(
    () => router.push(buildPluginSettingsRoute(serverId, "external-connections", "connections")),
    [serverId],
  );
  const refresh = useCallback(() => {
    change.reset();
    void refetch();
  }, [change, refetch]);
  const { mutate } = change;
  const urgent = useCallback(() => mutate("urgent"), [mutate]);
  if (preferences) {
    if (error || change.error)
      return (
        <Text style={styles.detail}>
          {t(change.error ? "common.errors.unableToSave" : "defaultAssistant.mailError")}
        </Text>
      );
    if (!data?.grant) return null;
    const { review, ready } = mailState(data.grant, data.stage, data.failed);
    return (
      <BriefToggle
        testID="brief-urgent"
        label={t("defaultAssistant.briefing.urgent")}
        hint={t("defaultAssistant.briefing.mailHint")}
        value={review}
        disabled={isFetching || change.isPending || (!ready && !review)}
        onChange={urgent}
      />
    );
  }
  const content = (
    <MailContent
      compact={compact}
      data={data}
      error={!!error}
      failed={!!change.error}
      busy={isFetching || change.isPending}
      change={change.mutate}
      connect={connect}
      refresh={refresh}
    />
  );
  if (compact)
    return (
      <ConnectionRow
        kind="mail"
        title={data?.grant ? "Gmail" : t("defaultAssistant.connectMail")}
        detail={
          data?.grant && data.stage === "ready" && !error && !data.failed
            ? t("defaultAssistant.mailPending", { count: data.grant.pending })
            : undefined
        }
        initial={initial}
      >
        {content}
      </ConnectionRow>
    );
  return (
    <View style={styles.card}>
      <Text style={styles.title}>Gmail</Text>
      {content}
    </View>
  );
}
function needsMailSetup(data: Inbox | undefined, error: boolean) {
  return error || !!(data && data.stage !== "ready" && data.stage !== "agent-not-granted");
}
function MailContent({
  compact,
  data,
  error,
  failed,
  busy,
  change,
  connect,
  refresh,
}: {
  compact?: boolean;
  data?: Inbox;
  error: boolean;
  failed: boolean;
  busy: boolean;
  change: (action: Change) => void;
  connect: () => void;
  refresh: () => void;
}) {
  const { t } = useTranslation();
  const setup = needsMailSetup(data, error);
  return (
    <>
      {error || failed || data?.failed ? (
        <Text style={styles.detail}>{t("defaultAssistant.mailError")}</Text>
      ) : null}
      {data && !error && (!compact || data.grant || !setup) ? (
        <MailOptions data={data} busy={busy} change={change} />
      ) : null}
      {setup && (
        <Button variant="outline" onPress={connect}>
          {t(compact ? "defaultAssistant.rail.googleAccount" : "defaultAssistant.connectMail")}
        </Button>
      )}
      {!data && !error && <Text style={styles.detail}>{t("common.loading")}</Text>}
      {(!compact || error || data?.failed || data?.grant) && (
        <Button variant="outline" disabled={busy} onPress={refresh}>
          {t("common.actions.reload")}
        </Button>
      )}
    </>
  );
}
function MailOptions({
  data,
  busy,
  change,
}: {
  data: Inbox;
  busy: boolean;
  change: (action: Change) => void;
}) {
  const { t } = useTranslation();
  const { grant, stage } = data;
  const allow = useCallback(() => change("allow"), [change]);
  const revoke = useCallback(() => change("revoke"), [change]);
  const digest = useCallback(() => change("digest"), [change]);
  const urgent = useCallback(() => change("urgent"), [change]);
  if (!grant)
    return stage === "agent-not-granted" && !data.failed ? (
      <>
        <Text style={styles.detail}>{t("defaultAssistant.mailHint")}</Text>
        <Button disabled={busy} onPress={allow}>
          {t("defaultAssistant.mailAllow")}
        </Button>
      </>
    ) : (
      <Text style={styles.detail}>{t("defaultAssistant.mailSetup")}</Text>
    );
  return (
    <GrantedMail
      grant={grant}
      busy={busy}
      stage={stage}
      failed={data.failed}
      digest={digest}
      urgent={urgent}
      revoke={revoke}
    />
  );
}
function GrantedMail({
  grant,
  busy,
  stage,
  failed,
  digest,
  urgent,
  revoke,
}: {
  grant: NonNullable<Inbox["grant"]>;
  busy: boolean;
  stage: Inbox["stage"];
  failed: boolean;
  digest: () => void;
  urgent: () => void;
  revoke: () => void;
}) {
  const { t } = useTranslation();
  const { wake, morning, review, ready, zone } = mailState(grant, stage, failed);
  return (
    <>
      <Text style={styles.body}>{t("defaultAssistant.mailPending", { count: grant.pending })}</Text>
      {!ready && (
        <Text style={styles.detail}>
          {t(
            stage === "reload-needed" || stage === "agent-not-open"
              ? "defaultAssistant.mailReload"
              : "defaultAssistant.mailSetup",
          )}
        </Text>
      )}
      {(grant.gap || wake?.uncertain) && (
        <Text style={styles.detail}>{t("defaultAssistant.mailGap")}</Text>
      )}
      <Text style={styles.detail}>{t("defaultAssistant.mailReviewHint")}</Text>
      <Button variant="outline" disabled={busy || (!ready && !morning)} onPress={digest}>
        {t(morning ? "defaultAssistant.digestOff" : "defaultAssistant.digestOn")} ·{" "}
        {morning?.time ?? "09:00"} ({morning?.timezone ?? zone})
      </Button>
      <Button variant="outline" disabled={busy || (!ready && !review)} onPress={urgent}>
        {t(review ? "defaultAssistant.urgentOff" : "defaultAssistant.urgentOn")}
      </Button>
      <Button variant="outline" disabled={busy} onPress={revoke}>
        {t("defaultAssistant.mailRevoke")}
      </Button>
    </>
  );
}
const styles = StyleSheet.create((theme) => ({
  content: { padding: 16, gap: 12 },
  group: { paddingTop: 14, borderTopWidth: 1, borderTopColor: theme.colors.border, gap: 10 },
  footer: {
    flexDirection: "row",
    justifyContent: "space-between",
    alignItems: "center",
    flexWrap: "wrap",
    borderTopWidth: 1,
    borderTopColor: theme.colors.border,
    paddingTop: 8,
    gap: 4,
  },
  link: {
    flexDirection: "row",
    alignItems: "center",
    minHeight: 34,
    paddingHorizontal: 4,
    borderRadius: 7,
    gap: 3,
    maxWidth: "100%",
  },
  hover: { backgroundColor: theme.colors.surfaceSidebarHover },
  suggestion: { flexDirection: "row", alignItems: "flex-start", gap: 10, paddingVertical: 4 },
  copy: { flex: 1, gap: 4 },
  dismiss: {
    alignItems: "center",
    justifyContent: "center",
    width: 32,
    height: 32,
    marginTop: -6,
    borderRadius: 7,
  },
  card: { padding: 14, gap: 10, borderRadius: 12, backgroundColor: theme.colors.surface2 },
  title: { fontWeight: "600", fontSize: theme.fontSize.base, color: theme.colors.foreground },
  body: { fontSize: theme.fontSize.sm, color: theme.colors.foreground },
  detail: { fontSize: theme.fontSize.sm, color: theme.colors.foregroundMuted },
}));

function mailState(grant: NonNullable<Inbox["grant"]>, stage: Inbox["stage"], failed: boolean) {
  const wake = grant.wake;
  const morning = wake?.digest;
  const review = !!(wake?.reviewNew || wake?.urgentLabel);
  const ready = stage === "ready" && !failed;
  const zone = Intl.DateTimeFormat().resolvedOptions().timeZone || "UTC";

  return { wake, morning, review, ready, zone };
}
