import { getParentAddressFromLabels } from "@getpaseo/protocol/agent-labels";
import type { Agent } from "@/stores/session-store";
import type { AvatarAgent } from "./model";

export function toAvatarAgent(agent: Agent | undefined): AvatarAgent | undefined {
  if (!agent) return undefined;
  return {
    id: agent.id,
    serverId: agent.serverId,
    workspaceId: agent.workspaceId,
    parent: getParentAddressFromLabels(agent.labels, agent.serverId),
    logicalAssistant: agent.labels["paseo.role"] === "assistant",
    title: agent.title,
    archivedAt: agent.archivedAt,
    background: agent.background,
    status: agent.status,
    turnOpen: agent.turn.phase === "open",
    pendingPermissionCount: agent.pendingPermissions.length,
    permissionAttention: agent.attentionReason === "permission",
  };
}
