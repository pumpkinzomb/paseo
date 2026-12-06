import type { AssistantConversation } from "@getpaseo/protocol/messages";
import { useShallow } from "zustand/shallow";
import { useTranslation } from "react-i18next";
import { i18n } from "@/i18n/i18next";
import { useProviderIcon } from "@/components/provider-icons";
import type { PanelDescriptor } from "@/panels/panel-registry";
import { resolveAgentLabel } from "@/panels/tab-labels";
import { useSessionStore, selectAgentTurnPresentation, type Agent } from "@/stores/session-store";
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

export function useAgentDescriptor(
  target: { kind: "agent"; agentId: string },
  context: { serverId: string; conversation?: AssistantConversation },
): PanelDescriptor {
  useTranslation();
  const descriptorState = useSessionStore(
    useShallow((state) => {
      const session = state.sessions[context.serverId];
      const agent =
        session?.agents?.get(target.agentId) ?? session?.agentDetails?.get(target.agentId) ?? null;
      const activeId = context.conversation?.activeAgentId;
      const current = context.conversation
        ? (activeId ? session?.agents.get(activeId) ?? session?.agentDetails.get(activeId) : null)
        : agent;
      return {
        provider: agent?.provider ?? current?.provider ?? "codex",
        title: agent?.title ?? null,
        status: current?.status ?? null,
        backgroundWork: current?.backgroundWork,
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

export function buildAgentDescriptor(input: {
  provider: Agent["provider"];
  title: string | null;
  status: Agent["status"] | null;
  backgroundWork?: Agent["backgroundWork"];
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
        pendingPermissionCount: input.pendingPermissionCount,
        requiresAttention: input.requiresAttention,
        attentionReason: input.attentionReason,
      })
    : null;

  return {
    label: label ?? "",
    subtitle:
      statusBucket === "running" && !input.isTurnActive && input.status !== "running"
        ? i18n.t("message.backgroundWork.running")
        : `${formatProviderLabel(provider)} agent`,
    tooltip: label ?? `${formatProviderLabel(provider)} agent`,
    titleState: label ? "ready" : "loading",
    icon: input.icon,
    statusBucket,
  };
}
