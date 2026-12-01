import {
  isIndependentLead,
  PROJECT_LEAD_LINKS_KEY,
  readProjectLeadIds,
  readRemoteProjectLeads,
  REMOTE_PROJECT_LEADS_KEY,
  reachesProjectLead,
} from "@getpaseo/protocol/project-lead-links";
import { useEffect, useState } from "react";
import { Text } from "react-native";
import { StyleSheet } from "react-native-unistyles";
import { useTranslation } from "react-i18next";
import { useShallow } from "zustand/shallow";
import { ComposerTrackPill, ComposerTrackRow } from "@/composer/tracks";
import { useToast } from "@/contexts/toast-context";
import { useHostFeature } from "@/runtime/host-features";
import { getHostRuntimeStore } from "@/runtime/host-runtime";
import { useSessionStore } from "@/stores/session-store";
import { toErrorMessage } from "@/utils/error-messages";
import { navigateToAgent } from "@/utils/navigate-to-agent";
import { MaintenanceLeadRow } from "./maintenance-lead-row";
import { countLinkedRemoteApprovals } from "./remote-approvals";

export function ProjectLeadsTrack({ serverId, agentId }: { serverId: string; agentId: string }) {
  const { t } = useTranslation();
  const feature = useHostFeature(serverId, "projectLeadLinks");
  const hierarchy = useHostFeature(serverId, "projectLeadHierarchy");
  const remoteLinkSupport = useHostFeature(serverId, "remoteProjectLeadLink");
  const toast = useToast();
  const [operation, setOperation] = useState<string | null>(null);
  const [choosing, setChoosing] = useState(false);
  const sessions = useSessionStore((state) => state.sessions);
  const directory = sessions[serverId]?.agents;
  const coordinator = useSessionStore(
    useShallow((state) => {
      const session = state.sessions[serverId];
      return session?.agents.get(agentId) ?? session?.agentDetails.get(agentId);
    }),
  );
  const canManage = feature && coordinator && isIndependentLead(coordinator);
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
  if (!feature || !coordinator || !isIndependentLead(coordinator)) return null;
  const ids = readProjectLeadIds(coordinator.metadata?.[PROJECT_LEAD_LINKS_KEY]);
  const pendingByLead = countLinkedRemoteApprovals(remote, sessions);
  const pendingCount = pendingByLead.reduce((total, count) => total + count, 0);
  const managedCount = ids.length + remote.length;
  const otherLeads = [...(directory?.values() ?? [])].filter(
    (candidate) => candidate.id !== agentId && isIndependentLead(candidate),
  );
  const supervisor = otherLeads.find((candidate) =>
    readProjectLeadIds(candidate.metadata?.[PROJECT_LEAD_LINKS_KEY]).includes(agentId),
  );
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
    const project =
      lead.projectPlacement?.projectName ?? lead.cwd.split("/").filter(Boolean).at(-1);
    return [project, lead.title || t("projectLeads.title")].filter(Boolean).join(" · ");
  };
  const remoteCandidates = remoteLinkSupport
    ? Object.entries(sessions).flatMap(([host, session]) => {
        if (host === serverId || !session?.client?.isConnected) return [];
        return [...session.agents.values()]
          .filter((lead) => isIndependentLead(lead) &&
            !remote.some((entry) => entry.serverId === host && entry.agentId === lead.id))
          .map((lead) => ({
            serverId: host,
            agentId: lead.id,
            label: [
              session.client?.getLastServerInfoMessage()?.hostname,
              lead.projectPlacement?.projectName,
              lead.title || t("projectLeads.title"),
            ].filter(Boolean).join(" · "),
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
        projectLeadLink: { projectLeadId, linked, ...(targetServerId ? { serverId: targetServerId } : {}) },
      });
      setChoosing(false);
    } catch (error) {
      toast.error(toErrorMessage(error));
    } finally {
      setOperation(null);
    }
  };
  const title = supervisor && !managedCount ? t("projectLeads.supervisor") : t("projectLeads.title");
  return (
    <ComposerTrackPill
      segments={[
        { bucket: null, text: managedCount ? `${title} ${managedCount}` : title },
        ...(pendingCount ? [{ bucket: "needs_input" as const, text: t("projectLeads.pendingApprovals", { count: pendingCount }) }] : []),
      ]}
      panelTitle={title}
      testID="project-leads-track"
    >
      <MaintenanceLeadRow
        serverId={serverId}
        agentId={agentId}
        workspaceId={coordinator.workspaceId!}
      />
      {supervisor && (
        <ComposerTrackRow onPress={() => navigateToAgent({ serverId, agentId: supervisor.id })}>
          <Text style={styles.label}>{label(supervisor.id)}</Text>
        </ComposerTrackRow>
      )}
      {remote.map((lead, index) => (
        <ComposerTrackRow
          key={JSON.stringify([lead.serverId, lead.agentId])}
          onPress={() => navigateToAgent({
            serverId: lead.serverId,
            workspaceId: lead.workspaceId,
            agentId: lead.agentId,
            ...(pendingByLead[index] ? { asTab: true } : {}),
          })}
        >
          <Text style={styles.label}>
            {pendingByLead[index]
              ? t("projectLeads.reviewRemoteApproval", { lead: lead.title })
              : lead.title}
          </Text>
        </ComposerTrackRow>
      ))}
      {(!supervisor || hierarchy) && (
        <>
          {ids.map((id) => (
            <ComposerTrackRow
              key={id}
              onPress={
                directory?.has(id) ? () => navigateToAgent({ serverId, agentId: id }) : undefined
              }
            >
              <Text style={styles.label}>{label(id)}</Text>
            </ComposerTrackRow>
          ))}
          {ids.map((id) => (
            <ComposerTrackRow
              key={`unlink:${id}`}
              onPress={() => void update(id, false)}
              closeOnSelect={false}
              disabled={operation !== null}
            >
              <Text style={styles.label}>{t("projectLeads.unlink", { lead: label(id) })}</Text>
            </ComposerTrackRow>
          ))}
          {remoteLinkSupport && remote.map((lead) => (
            <ComposerTrackRow
              key={JSON.stringify(["unlink", lead.serverId, lead.agentId])}
              onPress={() => void update(lead.agentId, false, lead.serverId)}
              closeOnSelect={false}
              disabled={operation !== null}
            >
              <Text style={styles.label}>{t("projectLeads.unlink", { lead: lead.title })}</Text>
            </ComposerTrackRow>
          ))}
          <ComposerTrackRow
            onPress={() => setChoosing(!choosing)}
            closeOnSelect={false}
            disabled={operation !== null}
          >
            <Text style={styles.label}>{t("projectLeads.link")}</Text>
          </ComposerTrackRow>
          {choosing &&
            (candidates.length || remoteCandidates.length ? (
              <>
              {candidates.map((lead) => (
                <ComposerTrackRow
                  key={lead.id}
                  onPress={() => void update(lead.id, true)}
                  closeOnSelect={false}
                  disabled={operation !== null}
                >
                  <Text style={styles.label}>{label(lead.id)}</Text>
                </ComposerTrackRow>
              ))}
              {remoteCandidates.map((lead) => (
                <ComposerTrackRow
                  key={JSON.stringify([lead.serverId, lead.agentId])}
                  onPress={() => void update(lead.agentId, true, lead.serverId)}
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
  );
}

const styles = StyleSheet.create((theme) => ({
  label: { color: theme.colors.foreground, fontSize: 13 },
}));
