import { useState } from "react";
import { Pill } from "@/components/ui/pill";
import { useTranslation } from "react-i18next";
import { useToast } from "@/contexts/toast-context";
import { useSessionStore } from "@/stores/session-store";
import { useStableEvent } from "@/hooks/use-stable-event";
import { toErrorMessage } from "@/utils/error-messages";

import { coordinationRoleKey as roleKey, isCoordinationLead } from "@/hooks/fork-agent-role";

export function SessionCoordinationRoleButton({
  serverId,
  agentId,
}: {
  serverId: string;
  agentId: string;
}) {
  const session = useSessionStore((state) => state.sessions[serverId]);
  const agent = session?.agents.get(agentId) ?? session?.agentDetails.get(agentId);
  const client = session?.client;
  const { t } = useTranslation();
  const toast = useToast();
  const [changing, setChanging] = useState(false);
  const lead = agent ? isCoordinationLead(agent) : false;
  const nextRole = lead ? "worker" : "lead";
  const current = t(lead ? "projectLeads.currentLead" : "projectLeads.currentWorker");
  const action = t(lead ? "projectLeads.switchToWorker" : "projectLeads.switchToLead");
  const change = useStableEvent(async () => {
    if (changing || !client?.isConnected || !agent?.workspaceId) return;
    setChanging(true);
    try {
      await client.setAgentMetadata(agentId, { [roleKey]: nextRole });
    } catch (error) {
      toast.error(toErrorMessage(error));
    } finally {
      setChanging(false);
    }
  });
  if (!client?.isConnected || !agent?.workspaceId || agent.archivedAt || agent.background)
    return null;
  if (!session.serverInfo?.localCredentialAuth || !session.serverInfo.features?.entityMetadata) {
    return (
      <Pill
        disabled
        label={current}
        accessibilityLabel={current}
        testID="session-coordination-role-current"
      />
    );
  }
  const label = `${current} · ${action}`;
  return (
    <Pill
      accessibilityRole="button"
      label={label}
      accessibilityLabel={label}
      disabled={changing}
      testID="session-coordination-role-switch"
      onPress={change}
    />
  );
}
