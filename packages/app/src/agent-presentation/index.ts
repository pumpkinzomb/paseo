import type { AssistantConversation } from "@getpaseo/protocol/messages";
import { useShallow } from "zustand/shallow";
import { useTranslation } from "react-i18next";
import { i18n } from "@/i18n/i18next";
import { useProviderIcon } from "@/components/provider-icons";
import type { PanelDescriptor } from "@/panels/panel-registry";
import { resolveAgentLabel } from "@/panels/tab-labels";
import { useSessionStore, selectAgentTurnPresentation, type Agent } from "@/stores/session-store";
import { countedBackgroundWork } from "@getpaseo/protocol/agent-state-bucket";
import { deriveSidebarStateBucket } from "@/utils/sidebar-agent-state";

export { resolveAgentLabel };

function formatProviderLabel(provider: Agent["provider"]): string {
  if (!provider) {
    return "Agent";
  }
  return provider
    .split(/[-_\s]+/)
    .filter((part) => part.length > 0)
    .map((part) => part.charAt(0).toUpperCase() + part.slice(1))
    .join(" ");
}

type SessionAgents = ReturnType<typeof useSessionStore.getState>["sessions"][string];

function findAgent(session: SessionAgents | undefined, agentId: string): Agent | null {
  return session?.agents?.get(agentId) ?? session?.agentDetails?.get(agentId) ?? null;
}

export function useAgentDescriptor(
  target: { kind: "agent"; agentId: string },
  context: { serverId: string; conversation?: AssistantConversation },
): PanelDescriptor {
  useTranslation();
  const descriptorState = useSessionStore(
    useShallow((state) => {
      const session = state.sessions[context.serverId];
      const agent = findAgent(session, target.agentId);
      const activeId = context.conversation?.activeAgentId;
      const current = context.conversation
        ? (activeId ? findAgent(session, activeId) : null)
        : agent;
      return {
        provider: agent?.provider ?? current?.provider ?? "codex",
        title: agent?.title ?? null,
        status: current?.status ?? null,
        backgroundWork: current?.backgroundWork,
        waitingOn: current?.waitingOn,
        pendingPermissionCount: current?.pendingPermissions.length ?? 0,
        requiresAttention: current?.requiresAttention ?? false,
        attentionReason: current?.attentionReason ?? null,
        isTurnActive: selectAgentTurnPresentation(
          session,
          context.conversation ? activeId ?? "" : target.agentId,
        ).isActive,
      };
    }),
  );
  const icon = useProviderIcon(descriptorState.provider, context.serverId);
  return buildAgentDescriptor({ ...descriptorState, icon });
}

/**
 * What a waiting agent waits on. It counts its own running background work plus the agents it
 * awaits, so with none of the first running, it is waiting on agents.
 */
function describeWaiting(backgroundWork: Agent["backgroundWork"]): string {
  return countedBackgroundWork(backgroundWork) > 0
    ? i18n.t("message.backgroundWork.running")
    : i18n.t("message.waitingOnAgents");
}

export function buildAgentDescriptor(input: {
  provider: Agent["provider"];
  title: string | null;
  status: Agent["status"] | null;
  backgroundWork?: Agent["backgroundWork"];
  waitingOn?: Agent["waitingOn"];
  pendingPermissionCount: number;
  requiresAttention: boolean;
  attentionReason: Agent["attentionReason"];
  isTurnActive: boolean;
  icon: PanelDescriptor["icon"];
}): PanelDescriptor {
  const provider = input.provider;
  const label = resolveAgentLabel(input.title);
  const statusBucket = input.status
    ? deriveSidebarStateBucket({
        status: input.isTurnActive ? "running" : input.status,
        backgroundWork: input.backgroundWork,
        waitingOn: input.waitingOn,
        pendingPermissionCount: input.pendingPermissionCount,
        requiresAttention: input.requiresAttention,
        attentionReason: input.attentionReason,
      })
    : null;

  return {
    label: label ?? "",
    subtitle:
      statusBucket === "waiting"
        ? describeWaiting(input.backgroundWork)
        : `${formatProviderLabel(provider)} agent`,
    tooltip: label ?? `${formatProviderLabel(provider)} agent`,
    titleState: label ? "ready" : "loading",
    icon: input.icon,
    statusBucket,
  };
}
