import type { WorkspaceHistoryScope } from "@getpaseo/protocol/messages";
import { useCallback, useEffect, useRef, useState } from "react";
import { useTranslation } from "react-i18next";
import type { TFunction } from "i18next";
import { useQueryClient } from "@tanstack/react-query";
import { useToast } from "@/contexts/toast-context";
import { useHostRuntimeClient, getHostRuntimeStore } from "@/runtime/host-runtime";
import { useHostFeature } from "@/runtime/host-features";
import {
  useActiveWorkspaceSelection,
  type ActiveWorkspaceSelection,
} from "@/stores/navigation-active-workspace-store";
import { redirectIfArchivingActiveWorkspace } from "@/utils/sidebar-workspace-archive-redirect";
import { collectSessionWorkspaces } from "@/default-assistant/lifecycle-layout";
import { confirmDialog } from "@/utils/confirm-dialog";
import { toErrorMessage } from "@/utils/error-messages";
import { allAgentHistoryQueryRootKey } from "./agent-history-query-key";
import { ASSISTANT_CONVERSATION_QUERY_ROOT } from "@/default-assistant/conversation";
import {
  closeWorkspaceRecordDeletionTabs,
  deletePreparedWorkspaceRecords,
  inspectWorkspaceRecordDeletion,
  inspectWorkspaceRecordDeletionResult,
} from "./workspace-record-deletion";

function deletionErrorKey(message: string) {
  if (message.startsWith("Deletion was partially completed"))
    return "workspaceSessionDeletion.partial";
  if (message.startsWith("Deletion result could not be confirmed"))
    return "workspaceSessionDeletion.uncertain";
  if (
    /running work|pending approval|background work|became busy|subagents|still registering/.test(
      message,
    )
  )
    return "workspaceSessionDeletion.busy";
  return null;
}

function redirectDeletedWorkspace(
  serverId: string,
  workspaceId: string,
  scope: string[] | undefined,
  active: ActiveWorkspaceSelection | null,
) {
  const removedWorkspaceIds = scope ?? [workspaceId];
  redirectIfArchivingActiveWorkspace({
    serverId,
    workspaceId:
      active?.serverId === serverId && removedWorkspaceIds.includes(active.workspaceId)
        ? active.workspaceId
        : workspaceId,
    removedWorkspaceIds,
    activeWorkspaceSelection: active,
  });
}

async function confirmWorkspaceDeletion(
  preview: Awaited<ReturnType<typeof inspectWorkspaceRecordDeletion>>,
  history: boolean,
  t: TFunction,
) {
  const count = preview.affectedAgentIds.length;
  const running = preview.runningAgentIds.length;
  let message: string;
  let confirmLabel: string;
  if (running > 0) {
    message = t("workspaceSessionDeletion.cascadeConfirm", { running, count });
    confirmLabel = t("sessionRecordDeletion.cascadeAction");
  } else if (count > 0) {
    message = t("workspaceSessionDeletion.idleConfirm", { count });
    confirmLabel = t("assistantLifecycle.delete");
  } else {
    message = t("workspaceSessionDeletion.emptyConfirm");
    confirmLabel = t("workspaceSessionDeletion.historyMenu");
  }
  return confirmDialog({
    title: t(
      history || count === 0
        ? "workspaceSessionDeletion.historyTitle"
        : "workspaceSessionDeletion.title",
    ),
    message,
    confirmLabel,
    cancelLabel: t("common.actions.cancel"),
    destructive: true,
  });
}

export function useDeleteWorkspaceSessions(
  serverId: string,
  workspaceId: string,
  onDeleted?: () => void,
  options?: { historyScope: WorkspaceHistoryScope },
) {
  const { t } = useTranslation();
  const toast = useToast();
  const client = useHostRuntimeClient(serverId);
  const recordsOnlySupported = useHostFeature(serverId, "workspaceRecordCascadeDeletion");
  const associationSupported = useHostFeature(serverId, "workspaceLeadAssociation");
  const historyScope = options?.historyScope;
  const supported = recordsOnlySupported && (!historyScope || associationSupported);
  const queryClient = useQueryClient();
  const activeWorkspace = useActiveWorkspaceSelection();
  const activeWorkspaceRef = useRef(activeWorkspace);
  activeWorkspaceRef.current = activeWorkspace;
  const locked = useRef(false);
  const scope = `${serverId}:${workspaceId}:${JSON.stringify(historyScope ?? null)}`;
  const currentScope = useRef(scope);
  currentScope.current = scope;
  const mounted = useRef(true);
  const [pending, setPending] = useState(false);
  useEffect(() => {
    mounted.current = true;
    return () => {
      mounted.current = false;
    };
  }, []);
  const remove = useCallback(async () => {
    if (!client || !supported || locked.current) return;
    const requestScope = scope;
    const stillCurrent = () => mounted.current && currentScope.current === requestScope;
    locked.current = true;
    setPending(true);
    let mutationStarted = false;
    let responseReceived = false;
    try {
      // The server inventory includes archived/hidden sessions and children, unlike the sidebar cache.
      const preview = await inspectWorkspaceRecordDeletion(
        client,
        workspaceId,
        historyScope,
        t("workspaceSessionDeletion.moved"),
      );
      if (!stillCurrent()) return;
      if (!(await confirmWorkspaceDeletion(preview, Boolean(historyScope), t)) || !stillCurrent())
        return;
      const ownedWorkspaces = collectSessionWorkspaces(serverId);
      mutationStarted = true;
      const result = await deletePreparedWorkspaceRecords(client, preview);
      responseReceived = true;
      const outcome = inspectWorkspaceRecordDeletionResult(preview, result);
      closeWorkspaceRecordDeletionTabs(serverId, workspaceId, outcome.agentIds, ownedWorkspaces);
      if (outcome.complete) {
        toast.show(t("workspaceSessionDeletion.done"), { variant: "success" });
        redirectDeletedWorkspace(
          serverId,
          workspaceId,
          outcome.workspaceIds,
          activeWorkspaceRef.current,
        );
        if (stillCurrent()) onDeleted?.();
      }
      try {
        await queryClient.invalidateQueries({ queryKey: allAgentHistoryQueryRootKey() });
        await queryClient.invalidateQueries({
          queryKey: [ASSISTANT_CONVERSATION_QUERY_ROOT, serverId],
        });
        await getHostRuntimeStore().refreshDirectories(serverId);
      } catch {
        if (outcome.complete) toast.error(t("assistantLifecycle.completedRefreshFailed"));
      }
      if (!outcome.complete)
        throw new Error(outcome.error || "Deletion result could not be confirmed");
    } catch (error) {
      if (mutationStarted && !responseReceived) {
        try {
          await getHostRuntimeStore().refreshDirectories(serverId);
        } catch {
          /* Preserve uncertain outcome. */
        }
        toast.error(t("workspaceSessionDeletion.uncertain"));
        return;
      }
      const message = toErrorMessage(error);
      const key = deletionErrorKey(message);
      toast.error(key ? t(key) : message);
    } finally {
      locked.current = false;
      if (mounted.current) setPending(false);
    }
  }, [
    client,
    historyScope,
    onDeleted,
    queryClient,
    scope,
    serverId,
    supported,
    t,
    toast,
    workspaceId,
  ]);
  return { remove: supported ? remove : undefined, pending };
}
