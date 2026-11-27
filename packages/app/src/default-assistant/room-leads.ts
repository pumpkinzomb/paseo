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

export function selectLeadWork<
  T extends Pick<Agent, "id" | "labels" | "archivedAt" | "background"> & { workspaceId?: string },
>(
  agents: Iterable<T>,
  serverId: string,
  conversation: AssistantConversation,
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
    // A reused source can host helpers from several leads; its association is placement,
    // while a task workspace's association still owns its prepared work.
    if (parent && agent.workspaceId && scope?.sourceWorkspaceIds?.has(agent.workspaceId))
      return parent.serverId === serverId && segments.has(parent.agentId);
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

    return parent?.serverId === serverId && segments.has(parent.agentId);
  });
}

function matchesLeadAssociation(
  association: WorkspaceLeadAssociation,
  owner: {
    serverId: string;
    roomWorkspaceId: string | undefined;
    conversation: AssistantConversation;
  },
) {
  return (
    association.serverId === owner.serverId &&
    association.roomWorkspaceId === owner.roomWorkspaceId &&
    association.logicalId === owner.conversation.logicalId &&
    association.anchorAgentId === owner.conversation.segments[0]?.agentId
  );
}
