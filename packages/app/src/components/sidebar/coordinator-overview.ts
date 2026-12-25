import {
  PROJECT_LEAD_LINKS_KEY,
  REMOTE_PROJECT_LEADS_KEY,
  readProjectLeadIds,
  readRemoteProjectLeads,
} from "@getpaseo/protocol/project-lead-links";
import type { DaemonClient } from "@getpaseo/client/internal/daemon-client";
import { useSessionStore } from "@/stores/session-store";
import { linkedLeadActivity } from "@/project-leads/linked-activity";
import { countLinkedApprovalStatus } from "@/project-leads/linked-approval-status";
import { countLinkedRemoteApprovals } from "@/project-leads/remote-approvals";
import { type Discovery, type Context } from "./coordinator-discovery";
import { readNews } from "./coordinator-news";
import { readInbox, resolveCoordinator } from "./coordinator-inbox";
import { agendaKey, type AgendaPrefs } from "./coordinator-agenda";
import type { Pin } from "@/default-assistant/coordinator-pin";

function projectCounts(serverId: string, agentId: string) {
  const sessions = useSessionStore.getState().sessions;
  const host = sessions[serverId];
  const lead = host?.agents.get(agentId);
  const localIds = readProjectLeadIds(lead?.metadata?.[PROJECT_LEAD_LINKS_KEY]);
  const remote = readRemoteProjectLeads(lead?.metadata?.[REMOTE_PROJECT_LEADS_KEY]);
  const remoteRoster = remote.map((link) => ({
    link,
    state:
      sessions[link.serverId]?.client?.isConnected &&
      sessions[link.serverId]?.agents.get(link.agentId)?.workspaceId === link.workspaceId
        ? "ready"
        : "offline",
  }));
  const activity = linkedLeadActivity({
    sessions,
    serverId,
    agentId,
    localIds,
    localConnected: true,
    remoteRoster,
  });
  const local = countLinkedApprovalStatus(
    serverId,
    localIds,
    host?.agents,
    host?.pendingPermissions,
  );
  const approvals = [...local.values(), ...countLinkedRemoteApprovals(remote, sessions)].reduce(
    (a, b) => a + b,
    0,
  );
  return {
    running: activity.count,
    approvals,
    partial:
      !lead ||
      localIds.some((id) => !host?.agents.has(id)) ||
      remoteRoster.some((item) => item.state === "offline"),
  };
}
function projectTitles(serverId: string, agentId: string) {
  const { sessions } = useSessionStore.getState();
  const host = sessions[serverId];
  const meta = host?.agents.get(agentId)?.metadata;
  const local = readProjectLeadIds(meta?.[PROJECT_LEAD_LINKS_KEY]).map((id) =>
    host?.agents.get(id),
  );
  const remote = readRemoteProjectLeads(meta?.[REMOTE_PROJECT_LEADS_KEY]).map((link) => {
    const session = sessions[link.serverId];
    const agent = session?.agents.get(link.agentId);
    return session?.client?.isConnected && agent?.workspaceId === link.workspaceId
      ? agent
      : undefined;
  });
  return [...local, ...remote].flatMap((a) =>
    a?.title && !a.archivedAt ? [{ text: a.title, at: a.lastActivityAt?.getTime() }] : [],
  );
}
export interface Overview {
  pick?: Discovery;
  running: number;
  approvals: number;
  mail: number;
  news: number;
  partial: boolean;
}
export async function overview(
  client: DaemonClient,
  pin: Pin,
  room: string,
  prefs: AgendaPrefs,
  context: Context = {},
) {
  const result: Overview = { running: 0, approvals: 0, mail: 0, news: 0, partial: false };
  const conversation = await resolveCoordinator(client, pin.agentId);
  if (agendaKey(pin.serverId, conversation.logicalId) !== room) throw Error("Coordinator changed");
  if (prefs.overview) {
    Object.assign(result, projectCounts(pin.serverId, conversation.activeAgentId));
    try {
      const inbox = await readInbox(client, conversation.activeAgentId);
      result.mail = inbox.grant?.pending ?? 0;
      result.partial ||=
        !!inbox.grant && (inbox.failed || inbox.stage !== "ready" || !!inbox.grant.gap);
    } catch {
      // Optional mail integration can be absent on a project-only host.
      result.mail = 0;
    }
  }
  if (prefs.news) {
    try {
      const news = await readNews(client, prefs.interests ?? "", {
        ...context,
        projects: prefs.overview ? projectTitles(pin.serverId, conversation.activeAgentId) : [],
        muted: prefs.mutedTopics,
        liked: prefs.likedTopics,
      });
      result.pick = news.pick;
      result.news = news.pick ? 1 : 0;
      result.partial ||= news.partial;
    } catch {
      result.partial = true;
    }
  }
  return result;
}
