import { useState } from "react";
import { Button } from "@/components/ui/button";
import { useTranslation } from "react-i18next";
import { useToast } from "@/contexts/toast-context";
import { useSessionStore } from "@/stores/session-store";
import { useStableEvent } from "@/hooks/use-stable-event";
import { toErrorMessage } from "@/utils/error-messages";

const roleKey = "paseo.coordination-role";

function isLeadRole(agent: { metadata?: Record<string, unknown>; labels: Record<string, string> }) {
  const saved = agent.metadata?.[roleKey];
  if (saved === "lead" || saved === "worker") return saved === "lead";
  return agent.labels["paseo.role"] === "assistant" && !agent.labels["paseo.parent-agent-id"];
}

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
  const lead = agent ? isLeadRole(agent) : false;
  const nextRole = lead ? "worker" : "lead";
  const label = t(lead ? "projectLeads.switchToWorker" : "projectLeads.switchToLead");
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
  if (
    !client?.isConnected ||
    !session.serverInfo?.localCredentialAuth ||
    !session.serverInfo.features?.entityMetadata ||
    !agent?.workspaceId ||
    agent.archivedAt ||
    agent.background
  )
    return null;
  return (
    <Button
      variant="outline"
      size="sm"
      accessibilityLabel={label}
      disabled={changing}
      testID="session-coordination-role-switch"
      onPress={change}
    >
      {label}
    </Button>
  );
}
