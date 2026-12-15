import { useEffect, useMemo } from "react";
import { useShallow } from "zustand/shallow";
import {
  isActiveProjectAgent,
  readRemoteProjectLeads,
  REMOTE_PROJECT_LEADS_KEY,
} from "@getpaseo/protocol/project-lead-links";
import { getHostRuntimeStore } from "@/runtime/host-runtime";
import { useSessionStore } from "@/stores/session-store";
import { selectLinkedRemoteToolApprovals } from "./remote-approvals";

export function useLinkedRemoteApprovals(serverId: string, agentId: string, readOnly: boolean) {
  const metadata = useSessionStore((state) => {
    if (readOnly) return undefined;
    const session = state.sessions[serverId];
    const agent = session?.agents.get(agentId) ?? session?.agentDetails.get(agentId);
    return agent && isActiveProjectAgent(agent)
      ? agent.metadata?.[REMOTE_PROJECT_LEADS_KEY]
      : undefined;
  });
  const leads = useMemo(
    () => readRemoteProjectLeads(metadata).filter((entry) => entry.serverId !== serverId),
    [metadata, serverId],
  );
  // Keep the permission feed alive even when this host is excluded from the sidebar.
  const hostKey = JSON.stringify([...new Set(leads.map((lead) => lead.serverId))].sort());
  useEffect(() => {
    const ids = JSON.parse(hostKey) as string[];
    if (ids.length === 0) return;
    const runtime = getHostRuntimeStore();
    const release = ids.map((id) => runtime.acquireDirectoryDemand(id));
    return () => release.forEach((unregister) => unregister());
  }, [hostKey]);
  const targets = useSessionStore(
    useShallow((state) => leads.map((lead) => state.sessions[lead.serverId])),
  );
  return useMemo(
    () =>
      leads.flatMap((lead, index) => {
        const target = selectLinkedRemoteToolApprovals(serverId, lead, targets[index]);
        return target ? [{ lead, ...target }] : [];
      }),
    [leads, serverId, targets],
  );
}
