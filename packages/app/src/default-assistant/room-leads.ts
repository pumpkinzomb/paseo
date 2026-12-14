import type { Agent } from "@/stores/session-store";
import {
  getParentAddressFromLabels,
  getParentAgentIdFromLabels,
} from "@getpaseo/protocol/agent-labels";
import type { AssistantConversation, WorkspaceLeadAssociation } from "@getpaseo/protocol/messages";
import { planAssistantConversationNavigation } from "./conversation-navigation-plan";

/** Fetch each logical conversation once, even when the directory contains several segments. */
export async function resolveRoomLeads(
  workspaceId: string,
  agentIds: readonly string[],
  load: (agentId: string) => Promise<AssistantConversation>,
): Promise<AssistantConversation[]> {
  const covered = new Set<string>();
  const leads: AssistantConversation[] = [];
  for (const agentId of agentIds) {
    if (covered.has(agentId)) continue;
    const conversation = await load(agentId);
    const plan = planAssistantConversationNavigation(conversation);
    for (const segment of conversation.segments) covered.add(segment.agentId);
    if (plan.workspaceId === workspaceId && !conversation.archivedAt) leads.push(conversation);
  }
  return leads;
}

export function selectRoomLeadAgentIds(
  agents: Iterable<Pick<Agent, "id" | "workspaceId" | "labels" | "archivedAt" | "background">>,
  workspaceId: string,
): string[] {
  return [...agents]
    .filter(
      (agent) =>
        agent.workspaceId === workspaceId &&
        agent.labels["paseo.role"] === "assistant" &&
        !getParentAgentIdFromLabels(agent.labels) &&
        !agent.archivedAt &&
        !agent.background,
    )
    .map((agent) => agent.id)
    .sort();
}

type CoordinationSidebarAgent = Pick<
  Agent,
  "id" | "workspaceId" | "labels" | "metadata" | "archivedAt" | "background"
>;

// This is a presentation overlay, not a rewrite of the canonical parent/role.
// Locate the existing room by following only same-host parent identities.
export function selectRoomPromotedLeads<T extends CoordinationSidebarAgent>(
  agents: readonly T[],
  serverId: string,
  workspaceId: string,
): T[] {
  const byId = new Map(agents.map((agent) => [agent.id, agent]));
  return agents.filter((agent) => {
    if (
      !agent.workspaceId ||
      agent.archivedAt ||
      agent.background ||
      agent.metadata?.["paseo.coordination-role"] !== "lead"
    )
      return false;
    if (agent.labels["paseo.role"] === "assistant" && !getParentAgentIdFromLabels(agent.labels))
      return false; // Already rendered via the canonical room-Lead query.
    const visited = new Set<string>();
    let current: T | undefined = agent;
    while (current) {
      if (visited.has(current.id) || current.archivedAt || current.background) return false;
      visited.add(current.id);
      const parent = getParentAddressFromLabels(current.labels, serverId);
      if (!parent) return current.workspaceId === workspaceId;
      if (parent.serverId !== serverId) return false;
      current = byId.get(parent.agentId);
    }
    return false;
  });
}

export interface LeadWorkIdentity {
  logicalId: string;
  segments: readonly { agentId: string }[];
}

export function selectLeadWork<
  T extends Pick<Agent, "id" | "labels" | "archivedAt" | "background"> & { workspaceId?: string },
>(
  agents: Iterable<T>,
  serverId: string,
  conversation: LeadWorkIdentity,
  scope?: {
    roomWorkspaceId: string;
    associations: ReadonlyMap<string, WorkspaceLeadAssociation>;
    sourceWorkspaceIds?: ReadonlySet<string>;
  },
): T[] {
  const segments = new Set(conversation.segments.map((segment) => segment.agentId));
  return [...agents].filter((agent) => {
    if (agent.archivedAt || agent.background || segments.has(agent.id)) return false;
    const parent = getParentAddressFromLabels(agent.labels, serverId);
    // A direct managed relationship remains visible even when the staff share
    // a folder. Folder placement is not the parent identity.
    if (parent) return parent.serverId === serverId && segments.has(parent.agentId);
    const association =
      agent.workspaceId && agent.workspaceId !== scope?.roomWorkspaceId
        ? scope?.associations.get(agent.workspaceId)
        : undefined;
    if (association)
      return (
        !(
          agent.labels["paseo.role"] === "assistant" && !getParentAgentIdFromLabels(agent.labels)
        ) &&
        matchesLeadAssociation(association, {
          serverId,
          roomWorkspaceId: scope?.roomWorkspaceId,
          conversation,
        })
      );

    return false;
  });
}

function matchesLeadAssociation(
  association: WorkspaceLeadAssociation,
  owner: {
    serverId: string;
    roomWorkspaceId: string | undefined;
    conversation: LeadWorkIdentity;
  },
) {
  return (
    association.serverId === owner.serverId &&
    association.roomWorkspaceId === owner.roomWorkspaceId &&
    association.logicalId === owner.conversation.logicalId &&
    association.anchorAgentId === owner.conversation.segments[0]?.agentId
  );
}
