import { useCallback, useMemo } from "react";
import type { AssistantConversation } from "@getpaseo/protocol/messages";
import { useShallow } from "zustand/react/shallow";
import { useSessionStore } from "@/stores/session-store";
import { useDirectoryDemand } from "@/hooks/use-directory-demand";
import { useAssistantConversation } from "@/default-assistant/conversation";
import { useVoiceOptional } from "@/contexts/voice-context";
import { useHostRuntimeIsConnected } from "@/runtime/host-runtime";
import { toAvatarAgent } from "./binding";
import {
  resolveAvatarScope,
  resolveAvatarPhase,
  resolveAvatarConversationScope,
  type AvatarScope,
} from "./model";
import { useAvatarLineage, useAvatarConversationRecords } from "./metadata";

export function useAvatarBinding(serverId: string, workspaceId: string, agentId: string) {
  const { agents, details, expressionsSupported, presenceSupported, directoryHydrated } =
    useSessionStore(
      useShallow((state) => ({
        agents: state.sessions[serverId]?.agents,
        details: state.sessions[serverId]?.agentDetails,
        directoryHydrated: state.sessions[serverId]?.hasHydratedAgents === true,
        // COMPAT(avatarPresence): added after v0.15.22; remove after 2027-05-18 when host floor includes leases.
        presenceSupported: state.sessions[serverId]?.serverInfo?.features?.avatarPresence === true,
        // COMPAT(avatarExpressions): added after v0.15.22; remove gate after 2027-05-18 once host floor includes cues.
        expressionsSupported:
          state.sessions[serverId]?.serverInfo?.features?.avatarExpressions === true,
      })),
    );
  useDirectoryDemand(serverId);
  const getDirectoryAgent = useCallback(
    (id: string) => toAvatarAgent(agents?.get(id) ?? details?.get(id)),
    [agents, details],
  );
  const lineage = useAvatarLineage(serverId, workspaceId, agentId, getDirectoryAgent);
  const getLineageAgent = useCallback(
    (id: string) => getDirectoryAgent(id) ?? lineage.data?.find((agent) => agent.id === id),
    [getDirectoryAgent, lineage.data],
  );
  const resolution = useMemo(
    () =>
      resolveAvatarScope({
        serverId,
        workspaceId,
        agentId,
        getAgent: getLineageAgent,
      }),
    [serverId, workspaceId, agentId, getLineageAgent],
  );
  const logical = useAssistantConversation(serverId, resolution.scope?.leadAgentId);
  const extra = useAvatarConversationRecords(serverId, logical.data, getLineageAgent);
  const getAgent = (id: string) =>
    getLineageAgent(id) ?? extra.records.find((agent) => agent.id === id);
  const requiresLogical =
    logical.required || getLineageAgent(resolution.scope?.leadAgentId ?? "")?.logicalAssistant;
  const scope =
    (logical.enabled && logical.error) ||
    (requiresLogical && !logical.data) ||
    (logical.enabled && logical.isPending)
      ? null
      : resolveAvatarConversationScope(resolution.scope, logical.data, getAgent);
  const voice = useVoiceOptional();
  const connected = useHostRuntimeIsConnected(serverId);
  // Only directory snapshots establish current runtime liveness.
  const currentAgent = scope ? toAvatarAgent(agents?.get(scope.agentId)) : undefined;
  const phase = resolveAvatarPhase({
    scope,
    // Archived/detail lookup snapshots establish identity only, never current turn/voice phase.
    agent: currentAgent,
    voice,
    connected,
  });
  const loading =
    (lineage.isPending && lineage.isFetching) ||
    (logical.enabled && logical.isPending) ||
    extra.loading;
  return {
    agents,
    scope,
    phase,
    loading,
    expressionsSupported,
    presenceSupported,
    directoryLoading: connected && !directoryHydrated,
    targetLive: Boolean(currentAgent && currentAgent.status !== "closed"),
    observedAgent: getLineageAgent(agentId),
    validatedLogicalAnchor: isValidatedLogicalAnchor(scope, logical.data, agentId),
  };
}

function isValidatedLogicalAnchor(
  scope: AvatarScope | null,
  conversation: AssistantConversation | null | undefined,
  agentId: string,
) {
  return Boolean(
    scope &&
    conversation &&
    !conversation.archivedAt &&
    conversation.segments[0]?.agentId === agentId,
  );
}
