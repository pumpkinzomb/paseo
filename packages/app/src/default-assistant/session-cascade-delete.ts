import type { DaemonClient } from "@getpaseo/client/internal/daemon-client";
import type { AgentRecordDeletePlan } from "@getpaseo/protocol/messages";
import type { TFunction } from "i18next";
import { confirmDialog } from "@/utils/confirm-dialog";

type CascadeClient = Pick<DaemonClient, "prepareAgentRecordDeletion" | "cascadeDeleteAgentRecord">;

interface SessionCascadeDeleteOptions {
  client: CascadeClient;
  agentId: string;
  expectedWorkspaceId?: string;
  title?: string | null;
  stillActive(): boolean;
  t: TFunction;
}

/** Only the daemon's exact plan can permit a mutation. Never use directory snapshots as consent. */
export async function executeSessionCascadeDelete({
  client,
  agentId,
  expectedWorkspaceId,
  title,
  stillActive,
  t,
}: SessionCascadeDeleteOptions) {
  const { plan, error } = await client.prepareAgentRecordDeletion(agentId, expectedWorkspaceId);
  if (!stillActive()) return null;
  if (error !== null) throw new Error(error || t("sessionRecordDeletion.cascadeUnavailable"));
  const expected = plan && validatePlan(plan, agentId);
  if (!plan || !expected) throw new Error(t("sessionRecordDeletion.cascadeUnavailable"));
  const hasRunningChildren = plan.activeDescendantCount > 0;
  const heading = t(
    hasRunningChildren
      ? "sessionRecordDeletion.cascadeTitle"
      : "sessionRecordDeletion.cascadeIdleTitle",
  );
  const confirmed = await confirmDialog({
    title: title ? `${heading} ${title}` : heading,
    message: t(
      hasRunningChildren
        ? "sessionRecordDeletion.cascadeConfirm"
        : "sessionRecordDeletion.cascadeIdleConfirm",
      {
        activeCount: plan.activeDescendantCount,
        descendantCount: plan.descendantCount,
      },
    ),
    confirmLabel: t(
      hasRunningChildren ? "sessionRecordDeletion.cascadeAction" : "assistantLifecycle.delete",
    ),
    cancelLabel: t("common.actions.cancel"),
    destructive: true,
  });
  if (!confirmed) return null;
  if (!stillActive()) return null;
  const result = await client.cascadeDeleteAgentRecord(agentId, plan.token);
  if (result.error !== null) {
    throw new Error(result.error || t("sessionRecordDeletion.cascadeUnverified"));
  }
  if (
    result.agentIds.length !== expected.size ||
    new Set(result.agentIds).size !== expected.size ||
    !result.agentIds.every((id) => expected.has(id))
  )
    throw new Error(t("sessionRecordDeletion.cascadeUnverified"));
  return result;
}

function validatePlan(plan: AgentRecordDeletePlan, agentId: string): ReadonlySet<string> | null {
  const expected = new Set(plan.agentIds);
  const running = new Set(plan.runningAgentIds);
  if (
    !plan.token ||
    !expected.has(agentId) ||
    expected.size !== plan.agentIds.length ||
    plan.descendantCount < 0 ||
    plan.descendantCount >= expected.size ||
    running.size !== plan.runningAgentIds.length ||
    running.size !== plan.activeDescendantCount ||
    running.size > plan.descendantCount ||
    running.has(agentId) ||
    !plan.runningAgentIds.every((id) => expected.has(id))
  )
    return null;
  return expected;
}
