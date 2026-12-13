import { getParentAddressFromLabels } from "@getpaseo/protocol/agent-labels";
import { textFieldsMatchClass } from "@getpaseo/protocol/search/text-match";
import type { AggregatedAgent } from "@/hooks/use-aggregated-agents";
import type { CommandCenterArchivedAgentResult } from "./results";

export function buildArchivedAgentRows(input: {
  agents: readonly AggregatedAgent[];
  query: string;
  matchedByHost: boolean;
  fallbackTitle: string;
  open(agent: { serverId: string; workspaceId: string | null; agentId: string }): void;
}): CommandCenterArchivedAgentResult[] {
  const byId = new Map<string, CommandCenterArchivedAgentResult>();
  for (const agent of [...input.agents].sort(
    (a, b) => (b.archivedAt?.getTime() ?? 0) - (a.archivedAt?.getTime() ?? 0),
  )) {
    if (!agent.archivedAt || getParentAddressFromLabels(agent.labels, agent.serverId)) continue;
    const id = `archived-agent:${agent.serverId}:${agent.id}`;
    if (byId.has(id)) continue;
    const title = agent.title?.trim() || input.fallbackTitle;
    const subtitle = [
      agent.serverLabel,
      agent.projectPlacement?.workspaceName || agent.projectPlacement?.projectName,
      agent.provider,
    ]
      .filter(Boolean)
      .join(" · ");
    if (
      !input.matchedByHost &&
      input.query.trim() &&
      !textFieldsMatchClass(input.query, [title, subtitle])
    ) {
      continue;
    }
    const target = {
      serverId: agent.serverId,
      workspaceId: agent.workspaceId ?? null,
      agentId: agent.id,
    };
    byId.set(id, {
      kind: "archived-agent",
      id,
      title,
      subtitle,
      provider: agent.provider,
      activityAt: agent.archivedAt,
      ...target,
      run: () => input.open(target),
    });
  }
  return [...byId.values()];
}
