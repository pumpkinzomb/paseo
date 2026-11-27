import type { DaemonClient } from "@getpaseo/client/internal/daemon-client";
import type { TFunction } from "i18next";
import { useCallback, useEffect, useRef } from "react";
import { useTranslation } from "react-i18next";
import { useQueryClient } from "@tanstack/react-query";
import { useToast } from "@/contexts/toast-context";
import { useHostRuntimeClient, getHostRuntimeStore } from "@/runtime/host-runtime";
import { useHostFeature } from "@/runtime/host-features";
import { useSessionStore } from "@/stores/session-store";
import { closeSessionTabs, collectSessionWorkspaces } from "@/default-assistant/lifecycle-layout";
import { executeSessionCascadeDelete } from "@/default-assistant/session-cascade-delete";
import { confirmDialog } from "@/utils/confirm-dialog";
import { toErrorMessage } from "@/utils/error-messages";
import { allAgentHistoryQueryRootKey } from "./agent-history-query-key";
import { ASSISTANT_CONVERSATION_QUERY_ROOT } from "@/default-assistant/conversation";

/** One visible session action. Managers route through whole-conversation lifecycle, never raw deletion. */
export function useDeleteSessionRecord(
  serverId: string,
  agentId?: string,
  onDeleted?: () => void,
  expectedWorkspaceId?: string,
) {
  const { t } = useTranslation();
  const toast = useToast();
  const client = useHostRuntimeClient(serverId);
  const queryClient = useQueryClient();
  const cascadeSupported = useHostFeature(serverId, "agentRecordCascadeDeletion");
  const normalSupported = useHostFeature(serverId, "agentRecordDeletion");
  const assistantSupported = useHostFeature(serverId, "assistantConversationLifecycle");
  const isAssistant = useSessionStore((state) => {
    const session = state.sessions[serverId];
    return agentId
      ? (session?.agents.get(agentId) ?? session?.agentDetails.get(agentId))?.labels?.[
          "paseo.role"
        ] === "assistant"
      : false;
  });
  const supported = cascadeSupported || (isAssistant ? assistantSupported : normalSupported);
  const locked = useRef(false);
  const mounted = useRef(true);
  const target = useRef({ serverId, agentId, expectedWorkspaceId });
  target.current = { serverId, agentId, expectedWorkspaceId };
  useEffect(() => {
    mounted.current = true;
    return () => {
      mounted.current = false;
    };
  }, []);
  const remove = useCallback(async () => {
    if (!client || !agentId || !supported || locked.current) return;
    locked.current = true;
    const stillActive = () =>
      mounted.current &&
      target.current.serverId === serverId &&
      target.current.agentId === agentId &&
      target.current.expectedWorkspaceId === expectedWorkspaceId;
    try {
      const current = await client.fetchAgent({ agentId });
      if (!current) throw new Error(t("sessionRecordDeletion.notFound"));
      if (expectedWorkspaceId && current.agent.workspaceId !== expectedWorkspaceId) {
        throw new Error(t("workspaceSessionDeletion.moved"));
      }
      if (!stillActive()) return;
      const workspaces = collectSessionWorkspaces(serverId);
      if (current.agent.workspaceId) workspaces.set(agentId, current.agent.workspaceId);
      const result = cascadeSupported
        ? await executeSessionCascadeDelete({
            client,
            agentId,
            expectedWorkspaceId: expectedWorkspaceId ?? current.agent.workspaceId ?? undefined,
            title: current.agent.title,
            stillActive,
            t,
          })
        : await confirmLegacyDeletion({
            client,
            agentId,
            title: current.agent.title,
            manager: current.agent.labels?.["paseo.role"] === "assistant",
            stillActive,
            t,
          });
      if (!result) return;
      if (result.error) throw new Error(result.error);
      closeSessionTabs(serverId, result.agentIds, workspaces);
      if (stillActive()) {
        toast.show(t("sessionRecordDeletion.done"), { variant: "success" });
        onDeleted?.();
      }
      try {
        await queryClient.invalidateQueries({ queryKey: allAgentHistoryQueryRootKey() });
        await queryClient.invalidateQueries({
          queryKey: [ASSISTANT_CONVERSATION_QUERY_ROOT, serverId],
        });
        await getHostRuntimeStore().refreshDirectories(serverId);
      } catch {
        toast.error(t("assistantLifecycle.completedRefreshFailed"));
      }
    } catch (error) {
      toast.error(toErrorMessage(error));
    } finally {
      locked.current = false;
    }
  }, [
    agentId,
    cascadeSupported,
    client,
    expectedWorkspaceId,
    onDeleted,
    queryClient,
    serverId,
    supported,
    t,
    toast,
  ]);
  return supported && agentId ? remove : undefined;
}

interface LegacyDeletionOptions {
  client: Pick<DaemonClient, "mutateAssistantConversation" | "deleteAgentRecord">;
  agentId: string;
  title?: string | null;
  manager: boolean;
  stillActive(): boolean;
  t: TFunction;
}

// COMPAT(agentRecordCascadeDeletion): retain the safe single-record/manager confirmation on older
// hosts; remove after 2027-05-20 once the host floor can prepare the exact cascade.
async function confirmLegacyDeletion({
  client,
  agentId,
  title,
  manager,
  stillActive,
  t,
}: LegacyDeletionOptions) {
  const confirmed = await confirmDialog({
    title: `${t(manager ? "assistantLifecycle.delete" : "sessionRecordDeletion.title")}: ${title || agentId}`,
    message: t(manager ? "assistantLifecycle.deleteConfirm" : "sessionRecordDeletion.confirm"),
    confirmLabel: t("assistantLifecycle.delete"),
    cancelLabel: t("common.actions.cancel"),
    destructive: true,
  });
  if (!confirmed || !stillActive()) return null;
  return manager
    ? client.mutateAssistantConversation(agentId, "delete")
    : client.deleteAgentRecord(agentId);
}
