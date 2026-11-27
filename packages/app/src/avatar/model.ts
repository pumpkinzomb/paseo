/** Face ownership follows the managed parent chain, independently of provider/model/session IDs. */
export interface AvatarAgent {
  id: string;
  serverId: string;
  workspaceId?: string;
  parent: { serverId: string; agentId: string } | null;
  logicalAssistant?: boolean;
  title?: string | null;
  archivedAt?: Date | string | null;
  background?: boolean;
  status: "initializing" | "idle" | "running" | "error" | "closed";
  turnOpen: boolean;
  pendingPermissionCount: number;
  permissionAttention: boolean;
}

export interface AvatarScope {
  serverId: string;
  workspaceId: string;
  agentId: string;
  leadAgentId: string;
  ownerKey: string;
}
export type AvatarResolution =
  | { scope: AvatarScope; reason: null }
  | { scope: null; reason: "missing" | "foreign" | "cycle" };

export function avatarOwnerKey(serverId: string, leadAgentId: string): string {
  return JSON.stringify([serverId, leadAgentId]);
}

export function resolveAvatarScope(input: {
  serverId: string;
  workspaceId: string;
  agentId: string;
  getAgent: (id: string) => AvatarAgent | undefined;
}): AvatarResolution {
  const first = input.getAgent(input.agentId);
  if (!first) return { scope: null, reason: "missing" };
  if (first.workspaceId !== input.workspaceId) return { scope: null, reason: "foreign" };
  const visited = new Set<string>();
  let agent: AvatarAgent | undefined = first;
  while (agent) {
    if (agent.serverId !== input.serverId) return { scope: null, reason: "foreign" };
    if (visited.has(agent.id)) return { scope: null, reason: "cycle" };
    visited.add(agent.id);
    if (!agent.parent) {
      return {
        scope: {
          serverId: input.serverId,
          workspaceId: input.workspaceId,
          agentId: input.agentId,
          leadAgentId: agent.id,
          ownerKey: avatarOwnerKey(input.serverId, agent.id),
        },
        reason: null,
      };
    }
    if (agent.parent.serverId !== input.serverId) return { scope: null, reason: "foreign" };
    agent = input.getAgent(agent.parent.agentId);
  }
  return { scope: null, reason: "missing" };
}

export interface AvatarVoiceSnapshot {
  activeServerId: string | null;
  activeAgentId: string | null;
  isVoiceMode: boolean;
  phase: string;
}
export type AvatarPhase =
  | "unavailable"
  | "disconnected"
  | "starting"
  | "permission"
  | "error"
  | "working"
  | "listening"
  | "speaking"
  | "idle";
export function resolveAvatarPhase(input: {
  scope: AvatarScope | null;
  agent: AvatarAgent | undefined;
  connected: boolean;
  voice: AvatarVoiceSnapshot | null;
}): AvatarPhase {
  const { scope, agent, voice } = input;
  if (!scope || !agent) return "unavailable";
  if (!matchesAvatarTarget(scope, agent)) return "unavailable";
  if (!input.connected) return "disconnected";
  // Closed runtimes retain a resumable conversation. Show its face at rest; stale voice/turn
  // snapshots cannot animate it until the directory publishes a live runtime again.
  if (agent.status === "closed") return "idle";
  if (agent.pendingPermissionCount > 0 || agent.permissionAttention) return "permission";
  if (agent.status === "error") return "error";
  const voicePhase = scopedVoicePhase(scope, voice);
  if (voicePhase === "playing") return "speaking";
  if (
    agent.status === "running" ||
    agent.turnOpen ||
    voicePhase === "waiting" ||
    voicePhase === "submitting"
  )
    return "working";
  if (agent.status === "initializing") return "starting";
  return voicePhase === "listening" ? "listening" : "idle";
}

function scopedVoicePhase(scope: AvatarScope, voice: AvatarVoiceSnapshot | null) {
  return voice?.isVoiceMode === true &&
    voice.activeServerId === scope.serverId &&
    voice.activeAgentId === scope.agentId
    ? voice.phase
    : null;
}
function matchesAvatarTarget(scope: AvatarScope, agent: AvatarAgent) {
  return (
    agent.id === scope.agentId &&
    agent.serverId === scope.serverId &&
    agent.workspaceId === scope.workspaceId
  );
}

/** Per-mounted-view generation guard: late mounts/cues cannot cross owners or target switches. */
export function createAvatarBindingGate() {
  let generation = 0;
  let binding: string | null = null;
  return {
    bind(scope: AvatarScope) {
      binding = JSON.stringify([scope.ownerKey, scope.workspaceId, scope.agentId]);
      return { generation: ++generation, binding };
    },
    accepts(token: { generation: number; binding: string }) {
      return token.generation === generation && token.binding === binding;
    },
    release() {
      generation++;
      binding = null;
    },
  };
}

export interface AvatarConversation {
  activeAgentId: string;
  activeWorkspaceId: string | null;
  segments: readonly { agentId: string; workspaceId: string | null }[];
}
/** Logical assistant segments are daemon-authoritative, not inferred from provider handles. */
export function resolveAvatarConversationScope(
  scope: AvatarScope | null,
  conversation: AvatarConversation | null | undefined,
  getAgent: (id: string) => AvatarAgent | undefined,
): AvatarScope | null {
  if (!scope || !conversation) return scope;
  const selected = conversation.segments.find((segment) => segment.agentId === scope.leadAgentId);
  const current = conversation.segments.find(
    (segment) => segment.agentId === conversation.activeAgentId,
  );
  const first = conversation.segments[0];
  if (
    !selected ||
    !first ||
    !current ||
    !current.workspaceId ||
    !first.workspaceId ||
    new Set(conversation.segments.map((segment) => segment.agentId)).size !==
      conversation.segments.length ||
    current.workspaceId !== conversation.activeWorkspaceId
  )
    return null;
  const lead = getAgent(scope.leadAgentId),
    anchor = getAgent(first.agentId),
    active = getAgent(current.agentId);
  if (
    !lead ||
    !anchor ||
    !active ||
    [lead, anchor, active].some((agent) => agent.serverId !== scope.serverId) ||
    lead.workspaceId !== selected.workspaceId ||
    anchor.workspaceId !== first.workspaceId ||
    active.workspaceId !== current.workspaceId
  )
    return null;
  // Managed children keep their own observed target; only their lead's face anchor is canonicalized.
  const observesLead = scope.agentId === scope.leadAgentId;
  return {
    ...scope,
    leadAgentId: first.agentId,
    ownerKey: avatarOwnerKey(scope.serverId, first.agentId),
    ...(observesLead ? { agentId: current.agentId, workspaceId: current.workspaceId } : {}),
  };
}
