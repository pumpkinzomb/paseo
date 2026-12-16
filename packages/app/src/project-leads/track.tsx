import {
  isActiveProjectAgent,
  isIndependentLead,
  PROJECT_LEAD_LINKS_KEY,
  readProjectLeadIds,
  readRemoteProjectLeads,
  REMOTE_PROJECT_LEADS_KEY,
  reachesProjectLead,
} from "@getpaseo/protocol/project-lead-links";
import { useCallback, useEffect, useRef, useState } from "react";
import { Text, View } from "react-native";
import { StyleSheet } from "react-native-unistyles";
import { useTranslation } from "react-i18next";
import { useShallow } from "zustand/shallow";
import { getParentAddressFromLabels } from "@getpaseo/protocol/agent-labels";
import { isCoordinationLead } from "@/hooks/fork-agent-role";
import { linkedLeadActivity } from "./linked-activity";
import { ComposerTrackMark, ComposerTrackPill, ComposerTrackRow } from "@/composer/tracks";
import { useToast } from "@/contexts/toast-context";
import { useRetainedPanelActive } from "@/components/retained-panel";
import { useEnclosingPaneFocus } from "@/panels/pane-context";
import { useHostFeature } from "@/runtime/host-features";
import { getHostRuntimeStore, useHostRuntimeIsConnected } from "@/runtime/host-runtime";
import { useSessionStore } from "@/stores/session-store";
import { toErrorMessage } from "@/utils/error-messages";
import { navigateToAgent } from "@/utils/navigate-to-agent";
import { MaintenanceLeadRow } from "./maintenance-lead-row";
import { countLinkedRemoteApprovals } from "./remote-approvals";
import { countLinkedApprovalStatus } from "./linked-approval-status";
import { useRemoteRoster } from "./use-remote-roster";
import type { RemoteProjectLead } from "@getpaseo/protocol/project-lead-links";

export function ProjectLeadsTrack({ serverId, agentId }: { serverId: string; agentId: string }) {
  const { t } = useTranslation();
  const feature = useHostFeature(serverId, "projectLeadLinks");
  const hierarchy = useHostFeature(serverId, "projectLeadHierarchy");
  const remoteLinkSupport = useHostFeature(serverId, "remoteProjectLeadLink");
  const toast = useToast();
  const localConnected = useHostRuntimeIsConnected(serverId);
  const [operation, setOperation] = useState<string | null>(null);
  const [choosing, setChoosing] = useState(false);
  const toggleChoosing = useCallback(() => setChoosing((current) => !current), []);
  const sessions = useSessionStore((state) => state.sessions);
  const directory = sessions[serverId]?.agents;
  const coordinator = useSessionStore(
    useShallow((state) => {
      const session = state.sessions[serverId];
      return session?.agents.get(agentId) ?? session?.agentDetails.get(agentId);
    }),
  );
  const canManage = feature && coordinator && isActiveProjectAgent(coordinator);
  const remote = canManage
    ? readRemoteProjectLeads(coordinator.metadata?.[REMOTE_PROJECT_LEADS_KEY])
    : [];
  // Hidden remote sidebar rows must not disable the permission feed for linked leads.
  const remoteHostsKey = JSON.stringify([...new Set(remote.map((lead) => lead.serverId))].sort());
  useEffect(() => {
    const runtime = getHostRuntimeStore();
    const hosts = JSON.parse(remoteHostsKey) as string[];
    const releases = hosts.map((host) => runtime.acquireDirectoryDemand(host));
    return () => releases.forEach((release) => release());
  }, [remoteHostsKey]);
  const remoteRoster = useRemoteRoster(remote, sessions);
  if (!feature || !coordinator || !isActiveProjectAgent(coordinator)) return null;
  const canEditProjectLinks = isActiveProjectAgent(coordinator);
  const { parentRecord: localParent, promotedRecords: promotedChildren } =
    readCoordinationLinks(coordinator);
  const currentWorkspaceId = coordinator.workspaceId!;
  const ids = readProjectLeadIds(coordinator.metadata?.[PROJECT_LEAD_LINKS_KEY]);
  const localPending = countLinkedApprovalStatus(
    serverId,
    ids,
    directory,
    localConnected ? sessions[serverId]?.pendingPermissions : undefined,
  );
  const pendingByLead = countLinkedRemoteApprovals(remote, sessions);
  const actionable = remoteRoster.filter(({ state }) => state !== "missing");
  const pendingCount = remoteRoster.reduce(
    (total, row, index) => total + (row.state === "ready" ? (pendingByLead[index] ?? 0) : 0),
    Array.from(localPending.values()).reduce((sum, count) => sum + count, 0),
  );
  const promotedChildIds = promotedChildren.map(({ id }) => id).filter((id) => !ids.includes(id));
  const activity = linkedLeadActivity({
    sessions,
    serverId,
    agentId,
    localConnected,
    localIds: [...ids, ...promotedChildIds],
    remoteRoster,
  });
  const managedCount = ids.length + promotedChildIds.length + actionable.length;
  const otherLeads = [...(directory?.values() ?? [])].filter(
    (candidate) => candidate.id !== agentId && isIndependentLead(candidate),
  );
  const supervisor =
    otherLeads.find((candidate) =>
      readProjectLeadIds(candidate.metadata?.[PROJECT_LEAD_LINKS_KEY]).includes(agentId),
    ) ?? (localParent && isCoordinationLead(localParent) ? localParent : undefined);
  const assigned = new Set(
    otherLeads.flatMap((candidate) =>
      readProjectLeadIds(candidate.metadata?.[PROJECT_LEAD_LINKS_KEY]),
    ),
  );
  const candidates = otherLeads.filter(
    (candidate) =>
      !assigned.has(candidate.id) &&
      !ids.includes(candidate.id) &&
      (hierarchy
        ? !reachesProjectLead(candidate.id, agentId, (id) =>
            readProjectLeadIds(directory?.get(id)?.metadata?.[PROJECT_LEAD_LINKS_KEY]),
          )
        : readProjectLeadIds(candidate.metadata?.[PROJECT_LEAD_LINKS_KEY]).length === 0),
  );
  const label = (id: string) => {
    const lead = directory?.get(id);
    if (!lead) return t("projectLeads.unavailable");
    const project = lead.projectPlacement?.projectName ?? lead.cwd.split("/").findLast(Boolean);
    return [project, lead.title || t("projectLeads.title")].filter(Boolean).join(" · ");
  };
  const remoteCandidates = remoteLinkSupport
    ? Object.entries(sessions).flatMap(([host, session]) => {
        if (host === serverId || !session?.client?.isConnected) return [];
        return [...session.agents.values()]
          .filter(
            (lead) =>
              isIndependentLead(lead) &&
              !remote.some((entry) => entry.serverId === host && entry.agentId === lead.id),
          )
          .map((lead) => ({
            serverId: host,
            agentId: lead.id,
            label: [
              session.client?.getLastServerInfoMessage()?.hostname,
              lead.projectPlacement?.projectName,
              lead.title || t("projectLeads.title"),
            ]
              .filter(Boolean)
              .join(" · "),
          }));
      })
    : [];
  const update = async (projectLeadId: string, linked: boolean, targetServerId?: string) => {
    if (operation) return;
    setOperation(projectLeadId);
    try {
      const client = useSessionStore.getState().sessions[serverId]?.client;
      if (!client) throw Error(t("projectLeads.disconnected"));
      await client.updateAgent(agentId, {
        projectLeadLink: {
          projectLeadId,
          linked,
          ...(targetServerId ? { serverId: targetServerId } : {}),
        },
      });
      setChoosing(false);
    } catch (error) {
      toast.error(toErrorMessage(error));
    } finally {
      setOperation(null);
    }
  };
  const title =
    supervisor && !managedCount ? t("projectLeads.supervisor") : t("projectLeads.title");
  return renderTrack();

  function readCoordinationLinks(record: NonNullable<typeof coordinator>) {
    const parentAddress = getParentAddressFromLabels(record.labels, serverId);
    const parentRecord =
      parentAddress?.serverId === serverId ? directory?.get(parentAddress.agentId) : undefined;
    const promotedRecords = [...(directory?.values() ?? [])].filter((candidate) => {
      if (candidate.id === agentId || !isCoordinationLead(candidate)) return false;
      const parent = getParentAddressFromLabels(candidate.labels, serverId);
      return parent?.serverId === serverId && parent.agentId === agentId;
    });
    return { parentRecord, promotedRecords };
  }

  function openLead(id: string) {
    return () => navigateToAgent({ serverId, agentId: id });
  }

  function updateLink(id: string, linked: boolean, host?: string) {
    return () => void update(id, linked, host);
  }

  function renderTrack() {
    return (
      <>
        <LinkedLeadApprovalNotice key={JSON.stringify([serverId, agentId])} count={pendingCount} />
        <ComposerTrackPill
          segments={[
            { bucket: null, text: managedCount ? `${title} ${managedCount}` : title },
            ...(activity.count
              ? [
                  {
                    bucket: "running" as const,
                    text: t("projectLeads.runningTeams", { count: activity.count }),
                  },
                ]
              : []),
            ...(pendingCount
              ? [
                  {
                    bucket: "needs_input" as const,
                    text: t("projectLeads.pendingApprovals", { count: pendingCount }),
                  },
                ]
              : []),
          ]}
          panelTitle={title}
          testID="project-leads-track"
        >
          {canEditProjectLinks && (
            <MaintenanceLeadRow
              serverId={serverId}
              agentId={agentId}
              workspaceId={currentWorkspaceId}
            />
          )}
          {promotedChildIds.map((id) => (
            <ComposerTrackRow
              key={id}
              testID={`coordinated-project-lead:${id}`}
              onPress={openLead(id)}
            >
              <LeadLabel title={label(id)} running={activity.local.has(id)} />
            </ComposerTrackRow>
          ))}
          {supervisor && (
            <ComposerTrackRow onPress={openLead(supervisor.id)}>
              <Text style={styles.label}>{label(supervisor.id)}</Text>
            </ComposerTrackRow>
          )}
          {remoteRoster.map(({ link, state, title: leadTitle }, index) => (
            <RemoteLeadOpenRow
              key={JSON.stringify([link.serverId, link.agentId])}
              link={link}
              state={state}
              title={leadTitle}
              running={activity.remote[index] === true}
              hasPending={Boolean(pendingByLead[index])}
            />
          ))}
          {(!supervisor || hierarchy) && (
            <>
              {ids.map((id) => (
                <ComposerTrackRow
                  key={id}
                  testID={`linked-project-lead:${id}`}
                  onPress={directory?.has(id) ? openLead(id) : undefined}
                >
                  <View style={styles.linkedRow}>
                    <LeadLabel title={label(id)} running={activity.local.has(id)} />
                    {!!localPending.get(id) && (
                      <Text style={styles.pending} testID="linked-lead-approval-status">
                        {t("projectLeads.pendingApprovals", { count: localPending.get(id) })}
                      </Text>
                    )}
                  </View>
                </ComposerTrackRow>
              ))}
              {canEditProjectLinks &&
                ids.map((id) => (
                  <ComposerTrackRow
                    key={`unlink:${id}`}
                    onPress={updateLink(id, false)}
                    closeOnSelect={false}
                    disabled={operation !== null}
                  >
                    <Text style={styles.label}>
                      {t("projectLeads.unlink", { lead: label(id) })}
                    </Text>
                  </ComposerTrackRow>
                ))}
              {canEditProjectLinks &&
                remoteLinkSupport &&
                remoteRoster.map(({ link: lead, state, title: leadTitle }) => (
                  <ComposerTrackRow
                    key={JSON.stringify(["unlink", lead.serverId, lead.agentId])}
                    onPress={updateLink(lead.agentId, false, lead.serverId)}
                    closeOnSelect={false}
                    disabled={operation !== null}
                  >
                    <Text style={styles.label}>
                      {t(
                        state === "missing" ? "projectLeads.unlinkMissing" : "projectLeads.unlink",
                        {
                          lead: leadTitle,
                        },
                      )}
                    </Text>
                  </ComposerTrackRow>
                ))}
              {canEditProjectLinks && (
                <ComposerTrackRow
                  onPress={toggleChoosing}
                  closeOnSelect={false}
                  disabled={operation !== null}
                >
                  <Text style={styles.label}>{t("projectLeads.link")}</Text>
                </ComposerTrackRow>
              )}
              {canEditProjectLinks &&
                choosing &&
                (candidates.length || remoteCandidates.length ? (
                  <>
                    {candidates.map((lead) => (
                      <ComposerTrackRow
                        key={lead.id}
                        onPress={updateLink(lead.id, true)}
                        closeOnSelect={false}
                        disabled={operation !== null}
                      >
                        <Text style={styles.label}>{label(lead.id)}</Text>
                      </ComposerTrackRow>
                    ))}
                    {remoteCandidates.map((lead) => (
                      <ComposerTrackRow
                        key={JSON.stringify([lead.serverId, lead.agentId])}
                        onPress={updateLink(lead.agentId, true, lead.serverId)}
                        closeOnSelect={false}
                        disabled={operation !== null}
                      >
                        <Text style={styles.label}>{lead.label}</Text>
                      </ComposerTrackRow>
                    ))}
                  </>
                ) : (
                  <ComposerTrackRow>
                    <Text style={styles.label}>{t("projectLeads.none")}</Text>
                  </ComposerTrackRow>
                ))}
            </>
          )}
        </ComposerTrackPill>
      </>
    );
  }
}

/** Owner-facing visibility only: never forwards a request or wakes an agent. */
function LinkedLeadApprovalNotice({ count }: { count: number }) {
  const { t } = useTranslation();
  const { show } = useToast();
  const active = useRetainedPanelActive();
  const focused = useEnclosingPaneFocus()?.isInteractive ?? true;
  const visible = active && focused;
  const lastAnnounced = useRef(0);
  const dismiss = useRef<(() => void) | undefined>(undefined);
  const label = t("projectLeads.linkedApprovalNotice", { count });
  useEffect(() => () => dismiss.current?.(), []);
  useEffect(() => {
    if (!visible || count < lastAnnounced.current) {
      dismiss.current?.();
      dismiss.current = undefined;
    }
    if (count < lastAnnounced.current) lastAnnounced.current = count;
    if (!visible || count <= lastAnnounced.current) return;
    lastAnnounced.current = count;
    dismiss.current?.();
    dismiss.current = show(label, {
      variant: "warning",
      durationMs: 5000,
      testID: "linked-lead-approval-notice",
    });
  }, [count, label, show, visible]);
  return null;
}

function LeadLabel({ title, running }: { title: string; running: boolean }) {
  const { t } = useTranslation();
  return (
    <View style={styles.team}>
      {running && (
        <View testID="linked-lead-running" accessibilityLabel={t("projectLeads.teamRunning")}>
          <ComposerTrackMark bucket="running" />
        </View>
      )}
      <Text style={[styles.label, styles.linkedLabel]} numberOfLines={1}>
        {title}
      </Text>
    </View>
  );
}

function RemoteLeadOpenRow({
  running,
  link,
  state,
  title,
  hasPending,
}: {
  link: RemoteProjectLead;
  state: "ready" | "missing" | "offline" | "checking";
  title: string;
  running: boolean;
  hasPending: boolean;
}) {
  const { t } = useTranslation();
  const { serverId, workspaceId, agentId } = link;
  const handleOpen = useCallback(
    () =>
      navigateToAgent({ serverId, workspaceId, agentId, ...(hasPending ? { asTab: true } : {}) }),
    [serverId, workspaceId, agentId, hasPending],
  );
  if (state === "missing") return null;
  let label = title;
  if (state === "offline") label = t("projectLeads.remoteOffline", { lead: title });
  else if (state === "checking") label = t("projectLeads.remoteChecking", { lead: title });
  else if (hasPending) label = t("projectLeads.reviewRemoteApproval", { lead: title });
  return (
    <ComposerTrackRow
      disabled={state !== "ready"}
      onPress={state === "ready" ? handleOpen : undefined}
    >
      <LeadLabel title={label} running={running} />
    </ComposerTrackRow>
  );
}

const styles = StyleSheet.create((theme) => ({
  label: { color: theme.colors.foreground, fontSize: 13 },
  team: { flex: 1, minWidth: 0, flexDirection: "row", alignItems: "center", gap: 6 },
  linkedRow: {
    flex: 1,
    minWidth: 0,
    flexDirection: "row",
    alignItems: "center",
    justifyContent: "space-between",
    gap: 8,
  },
  linkedLabel: { flex: 1, minWidth: 0 },
  pending: { flexShrink: 0, color: theme.colors.foregroundMuted, fontSize: 12 },
}));
