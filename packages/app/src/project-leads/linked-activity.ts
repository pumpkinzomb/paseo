import { getParentAddressFromLabels } from "@getpaseo/protocol/agent-labels";
import {
  isIndependentLead,
  PROJECT_LEAD_LINKS_KEY,
  readProjectLeadIds,
  type RemoteProjectLead,
} from "@getpaseo/protocol/project-lead-links";
import {
  selectAgentTurnPresentation,
  type Agent,
  type useSessionStore,
} from "@/stores/session-store";
import { deriveSidebarStateBucket } from "@/utils/sidebar-agent-state";

type Sessions = ReturnType<typeof useSessionStore.getState>["sessions"];
interface Row {
  link: RemoteProjectLead;
  state: string;
}

function visible(agent: Agent, host: string) {
  return (
    agent.serverId === host &&
    !agent.archivedAt &&
    !("internal" in agent && agent.internal) &&
    !agent.background
  );
}

// Walk up from active turns once per host. A team's own lead can be idle
// while nested project leads or workers are still processing their turns.
function activeTeams(session: Sessions[string], host: string, exclude?: string) {
  const active = new Set<string>();
  if (!session) return active;
  const parents = new Map<string, string[]>();
  function addParent(id: string, parent: string) {
    const list = parents.get(id) ?? [];
    list.push(parent);
    parents.set(id, list);
  }
  for (const agent of session.agents.values()) {
    if (agent.id === exclude || !visible(agent, host)) continue;
    const parent = getParentAddressFromLabels(agent.labels, host);
    if (parent?.serverId === host) addParent(agent.id, parent.agentId);
    for (const id of readProjectLeadIds(agent.metadata?.[PROJECT_LEAD_LINKS_KEY])) {
      const child = session.agents.get(id);
      if (child && isIndependentLead(child)) addParent(id, agent.id);
    }
    const bucket = deriveSidebarStateBucket({
      status: selectAgentTurnPresentation(session, agent.id).isActive ? "running" : agent.status,
      pendingPermissionCount: agent.pendingPermissions.length,
      requiresAttention: agent.requiresAttention,
      attentionReason: agent.attentionReason,
    });
    if (bucket === "running") active.add(agent.id);
  }
  // Set iteration visits appended entries and terminates even with cyclic links.
  for (const id of active) {
    for (const parent of parents.get(id) ?? []) {
      const record = session.agents.get(parent);
      if (record && parent !== exclude && visible(record, host)) active.add(parent);
    }
  }
  return active;
}

export function linkedLeadActivity(input: {
  sessions: Sessions;
  serverId: string;
  agentId: string;
  localConnected: boolean;
  localIds: string[];
  remoteRoster: readonly Row[];
}) {
  const { sessions, serverId, agentId, localConnected, localIds, remoteRoster } = input;
  const local = new Set<string>();
  if (localConnected && localIds.length) {
    const active = activeTeams(sessions[serverId], serverId, agentId);
    for (const id of localIds) if (active.has(id)) local.add(id);
  }
  const hosts = new Map<string, Set<string>>();
  const running = new Set<string>();
  const remote = remoteRoster.map(({ link, state }) => {
    if (state !== "ready") return false;
    const session = sessions[link.serverId];
    const lead = session?.agents.get(link.agentId);
    if (!lead || lead.workspaceId !== link.workspaceId || !isIndependentLead(lead)) return false;
    let active = hosts.get(link.serverId);
    if (!active) {
      active = activeTeams(session, link.serverId);
      hosts.set(link.serverId, active);
    }
    if (!active.has(link.agentId)) return false;
    running.add(JSON.stringify([link.serverId, link.agentId]));
    return true;
  });
  return { local, remote, count: local.size + running.size };
}
