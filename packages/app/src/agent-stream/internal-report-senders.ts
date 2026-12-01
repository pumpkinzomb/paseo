import type { AgentAddress } from "@getpaseo/protocol/addresses";
import { getParentAddressFromLabels } from "@getpaseo/protocol/agent-labels";
import { PROJECT_LEAD_LINKS_KEY, readProjectLeadIds, REMOTE_PROJECT_LEADS_KEY, readRemoteProjectLeads } from "@getpaseo/protocol/project-lead-links";

type AgentSummary = {
  id: string;
  labels: Record<string, string>;
  metadata?: Record<string, unknown>;
};

type Directory = {
  agents: ReadonlyMap<string, AgentSummary>;
  agentDetails: ReadonlyMap<string, AgentSummary>;
};

export function collectInternalReportSenderKeys(
  directories: readonly [string, Directory][],
  lead: AgentAddress,
): string[] {
  const keys = new Set<string>();
  for (const [host, { agents, agentDetails }] of directories) {
    if (host === lead.serverId) {
      const coordinator = agents.get(lead.agentId) ?? agentDetails.get(lead.agentId);
      for (const id of readProjectLeadIds(coordinator?.metadata?.[PROJECT_LEAD_LINKS_KEY])) {
        if (id !== lead.agentId) keys.add(JSON.stringify([host, id]));
      }
      for (const remote of readRemoteProjectLeads(coordinator?.metadata?.[REMOTE_PROJECT_LEADS_KEY])) {
        if (remote.serverId !== host) keys.add(JSON.stringify([remote.serverId, remote.agentId]));
      }
    }
    for (const directory of [agents, agentDetails]) {
      for (const [id, record] of directory) {
        // The live directory wins over stale detail (for example, after detaching a child).
        if (directory === agentDetails && agents.has(id)) continue;
        const parent = getParentAddressFromLabels(record.labels, host);
        if (parent?.serverId === lead.serverId && parent.agentId === lead.agentId) {
          keys.add(JSON.stringify([host, id]));
        }
      }
    }
  }
  return [...keys].sort();
}
