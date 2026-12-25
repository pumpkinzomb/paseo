import { ConnectionRow } from "./coordinator-connection";
import { router } from "expo-router";
import { buildPluginSettingsRoute } from "@/plugins/settings/routes";
import type { HostWatch } from "@/schedules/aggregated-schedules";
import { CoordinatorAgenda } from "./coordinator-agenda-view";
import { useCallback, useEffect, useMemo } from "react";
import { Text, View } from "react-native";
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
  name: string;
  onClose: () => void;
  onMemory: () => void;
}
export function CoordinatorBrief({ watch, serverId, agentId, name, onClose, onMemory }: Props) {
  const { t } = useTranslation();
  const header = useMemo(() => ({ title: t("defaultAssistant.brief") + " · " + name }), [t, name]);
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
  return (
    <AdaptiveModalSheet visible onClose={onClose} header={header} desktopMaxWidth={480}>
      <View style={styles.content} testID="coordinator-brief">
        {watch?.length ? (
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
                    {issue.name || issue.id} ·{" "}
                    {t(`defaultAssistant.scheduleIssues.${issue.health}`)}
                  </Text>
                ))}
              </View>
            ))}
          </View>
        ) : null}
        {connected && conversation.data && !conversation.error ? (
          <>
            <CoordinatorAgenda serverId={serverId} conversation={conversation.data} />
            <FollowUp
              agentId={conversation.data.activeAgentId}
              serverId={serverId}
              onMemory={onMemory}
            />
            <Teams serverId={serverId} agentId={agentId} />
            <Mail
              key={conversation.data.activeAgentId}
              serverId={serverId}
              anchor={agentId}
              agentId={conversation.data.activeAgentId}
            />
          </>
        ) : (
          <Text style={styles.body}>{unavailable}</Text>
        )}
      </View>
    </AdaptiveModalSheet>
  );
}

function ReviewControl({
  enabled,
  busy,
  memoryOff,
  at,
  onPress,
}: {
  enabled: boolean;
  busy: boolean;
  memoryOff: boolean;
  at?: number;
  onPress: () => void;
}) {
  const { t } = useTranslation();
  return (
    <>
      <Text style={styles.detail}>{t("defaultAssistant.initiativeHint")}</Text>
      {at !== undefined && (
        <Text style={styles.detail}>
          {t("defaultAssistant.initiativeAt", { at: new Date(at).toLocaleString() })}
        </Text>
      )}
      <Button variant="outline" disabled={busy || (!enabled && memoryOff)} onPress={onPress}>
        {t(enabled ? "defaultAssistant.initiativeOff" : "defaultAssistant.initiativeOn")}
      </Button>
    </>
  );
}
function FollowUp({
  serverId,
  agentId,
  onMemory,
}: Pick<Props, "serverId" | "agentId" | "onMemory">) {
  const client = useHostRuntimeClient(serverId);
  const { t } = useTranslation();
  const query = useFetchQuery({
    queryKey: ["coordinator-follow-up", serverId],
    queryFn: async () => {
      if (!client) throw Error("Offline");
      const snapshot = await client.manageOwnerMemory({ kind: "proactive-read" });
      return snapshot.proactive ? { ...snapshot.proactive, memoryEnabled: snapshot.enabled } : null;
    },
    dataShape: "value",
    retry: false,
    gcTime: 0,
    staleTimeMs: 0,
    refetchInterval: 120000,
  });
  const current = query.data?.current;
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
    <View style={styles.card}>
      <Text style={styles.title}>{t("leadIdentity.proactive.title")}</Text>
      {query.error && (
        <Text style={styles.detail}>{t("defaultAssistant.followUpUnavailable")}</Text>
      )}
      {query.data && !query.data.enabled && (
        <Text style={styles.detail}>{t("defaultAssistant.followUpSetup")}</Text>
      )}
      {memoryOff && <Text style={styles.detail}>{t("defaultAssistant.discoveryMemoryOff")}</Text>}
      {current ? (
        <>
          <Text style={styles.body}>{current.title}</Text>
          <Text style={styles.detail}>
            {t(
              (
                {
                  deadline: "leadIdentity.proactive.deadline",
                  "public-opportunity": "leadIdentity.proactive.publicWhy",
                  blocked: "leadIdentity.proactive.blocked",
                } as const
              )[current.reason],
              { date: current.dueDate },
            )}
          </Text>
        </>
      ) : (
        <Text style={styles.detail}>
          {query.data?.enabled
            ? t("defaultAssistant.clearBrief")
            : t("leadIdentity.proactive.scope")}
        </Text>
      )}
      {query.data?.reviewEnabled !== undefined && (
        <ReviewControl
          busy={busy}
          enabled={query.data.reviewEnabled}
          memoryOff={memoryOff}
          at={query.data.reviewedAt}
          onPress={review}
        />
      )}
      {change.error && <Text style={styles.detail}>{t("common.errors.unableToSave")}</Text>}
      {query.data && (
        <Button variant="outline" disabled={busy} onPress={toggle}>
          {t(
            query.data.enabled ? "leadIdentity.proactive.disable" : "leadIdentity.proactive.enable",
          )}
        </Button>
      )}
      <Button variant="outline" onPress={onMemory}>
        {t("leadIdentity.memory.title")} · {t("leadIdentity.proactive.title")}
      </Button>
    </View>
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
  serverId,
  agentId,
  anchor,
  compact,
  initial,
}: Target & { anchor: string; compact?: boolean; initial?: boolean }) {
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
