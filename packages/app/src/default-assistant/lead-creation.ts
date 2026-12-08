import type { AgentModelDefinition } from "@getpaseo/protocol/agent-types";
import type { DaemonClient } from "@getpaseo/client/internal/daemon-client";

export interface LeadCreationTarget {
  serverId: string;
  hostLabel: string;
  workspaceId?: string;
  projectId?: string;
  workspaceLabel?: string;
  cwd?: string;
}

/** A selection is scoped to the exact provider/model, not another route to the same model. */
export function buildLeadCreationRequest(input: {
  target: LeadCreationTarget;
  provider: string;
  model: AgentModelDefinition;
  thinkingOptionId?: string;
  requestId: string;
}): Parameters<DaemonClient["ensureDefaultAssistant"]>[0] {
  const { target, provider, model, thinkingOptionId, requestId } = input;
  if (
    thinkingOptionId &&
    !model.thinkingOptions?.some((option) => option.id === thinkingOptionId)
  ) {
    throw new Error("The selected reasoning level is no longer available for this model.");
  }
  if (target.workspaceId && target.projectId) {
    throw new Error("A separate project lead cannot reuse a workspace.");
  }
  return {
    newSession: true,
    requestId,
    ...(target.workspaceId ? { workspaceId: target.workspaceId } : {}),
    ...(target.projectId ? { projectId: target.projectId } : {}),
    provider,
    model: model.id,
    ...(thinkingOptionId ? { thinkingOptionId } : {}),
  };
}
