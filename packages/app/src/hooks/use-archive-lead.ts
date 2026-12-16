import { useCallback, useRef } from "react";
import { useTranslation } from "react-i18next";
import { useQueryClient } from "@tanstack/react-query";
import { useToast } from "@/contexts/toast-context";
import { useHostRuntimeClient, getHostRuntimeStore } from "@/runtime/host-runtime";
import { useHostFeature } from "@/runtime/host-features";
import { useSessionStore } from "@/stores/session-store";
import { closeSessionTabs, collectSessionWorkspaces } from "@/default-assistant/lifecycle-layout";
import { ASSISTANT_CONVERSATION_QUERY_ROOT } from "@/default-assistant/conversation";
import { confirmDialog } from "@/utils/confirm-dialog";
import { toErrorMessage } from "@/utils/error-messages";
import { allAgentHistoryQueryRootKey, agentHistoryQueryKey } from "./agent-history-query-key";
import { isCoordinationLead } from "./fork-agent-role";

export function useArchiveLead(serverId: string, agentId: string | undefined, workspaceId: string) {
  const { t } = useTranslation();
  const client = useHostRuntimeClient(serverId);
  const supported = useHostFeature(serverId, "assistantConversationLifecycle");
  const query = useQueryClient();
  const toast = useToast();
  const locked = useRef(false);
  const eligible = useSessionStore((state) => {
    const session = state.sessions[serverId];
    if (!agentId || !session) return false;
    const agent = session.agents.get(agentId) ?? session.agentDetails.get(agentId);
    return !!agent && agent.workspaceId === workspaceId && isCoordinationLead(agent);
  });
  const archive = useCallback(async () => {
    if (!agentId || !client || !eligible || locked.current) return;
    locked.current = true;
    try {
      const current = () => {
        const session = useSessionStore.getState().sessions[serverId];
        return session?.agents.get(agentId) ?? session?.agentDetails.get(agentId);
      };
      const agent = current();
      if (!agent) return;
      const confirmed = await confirmDialog({
        title: t("assistantLifecycle.archive") + " · " + (agent.title || agentId),
        message: t("assistantLifecycle.archiveConfirm"),
        confirmLabel: t("workspace.tabs.confirmations.archive"),
        cancelLabel: t("common.actions.cancel"),
      });
      if (!confirmed) return;
      const latest = current();
      if (!latest || latest.workspaceId !== workspaceId || !isCoordinationLead(latest))
        throw Error(t("workspaceSessionDeletion.moved"));
      const workspaces = collectSessionWorkspaces(serverId);
      const result = await client.mutateAssistantConversation(agentId, "archive");
      if (result.error) throw Error(result.error);
      try {
        closeSessionTabs(serverId, result.agentIds, workspaces);
        await Promise.all([
          query.invalidateQueries({ queryKey: allAgentHistoryQueryRootKey() }),
          query.invalidateQueries({ queryKey: agentHistoryQueryKey(serverId) }),
          query.invalidateQueries({ queryKey: [ASSISTANT_CONVERSATION_QUERY_ROOT, serverId] }),
          query.invalidateQueries({ queryKey: ["roomLeads", serverId] }),
          getHostRuntimeStore().refreshDirectories(serverId),
        ]);
      } catch {
        toast.error(t("assistantLifecycle.completedRefreshFailed"));
      }
    } catch (error) {
      const message = toErrorMessage(error);
      if (message.includes("Archive or detach"))
        toast.error(t("assistantLifecycle.archiveChildren"));
      else if (/running work|pending approval|background work|became busy/.test(message))
        toast.error(t("assistantLifecycle.busyArchive"));
      else toast.error(message);
    } finally {
      locked.current = false;
    }
  }, [agentId, client, eligible, query, serverId, t, toast, workspaceId]);
  return supported && eligible && client ? archive : undefined;
}
