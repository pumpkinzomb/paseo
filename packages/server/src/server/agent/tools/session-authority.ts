import { createHash } from "node:crypto";
import { isNativeCommand } from "./project-git-review.js";
import type { AgentPermissionRequest, AgentPermissionResponse } from "../agent-sdk-types.js";
import { isRuntimePaseoDelegablePermission, linkedLeadToolReview } from "../runtime-mcp-config.js";
import type { BuiltInToolName } from "./tool-metadata.js";
import {
  sessionRole,
  sessionRights,
  type SessionRole,
  type Binding,
  toolRight,
  isBoundActor,
} from "../session-role.js";
export { toolPolicies, toolRight } from "../session-role.js";
import type { ManagedAgent } from "../agent-manager.js";
import { PROJECT_WORKER_MODE } from "../project-worker-delegation.js";
import { PaseoToolInputError } from "./types.js";

import { defaultAssistantSelection } from "../../default-assistant/index.js";
import { isPersonalMemoryLead } from "../owner-memory.js";
import type { PaseoToolHostDependencies } from "./paseo-tools.js";
type Manager = PaseoToolHostDependencies["agentManager"];
type Storage = PaseoToolHostDependencies["agentStorage"];
// A personal coordinator may have no project workspace. Its active anchor
// is verified independently. Ordinary project roles need a registered room.
function eligible(record: NonNullable<ReturnType<Manager["getAgent"]>>) {
  return (
    !record.owner &&
    !record.background &&
    !("archivedAt" in record && record.archivedAt) &&
    !record.internal &&
    (!!record.workspaceId || record.labels?.["neko.coordinator"] === "true")
  );
}
export async function liveSessionRole(
  agentManager: Manager,
  agentStorage: Storage,
  home: string | undefined,
  id: string,
): Promise<SessionRole | null> {
  const actor = agentManager.getAgent(id);
  if (!actor?.session || !eligible(actor)) return null;
  const role = sessionRole(actor);
  if (role === "worker") return role;
  if (!home || !isPersonalMemoryLead(home, actor)) return role === "coordinator" ? null : role;
  return personalRole(agentManager, agentStorage, home, id, actor, role);
}
async function personalRole(
  agentManager: Manager,
  agentStorage: Storage,
  home: string,
  id: string,
  actor: NonNullable<ReturnType<Manager["getAgent"]>>,
  role: SessionRole,
): Promise<SessionRole | null> {
  // A provider handoff can move the coordinator onto a new segment without copying the label.
  const session = actor.session;
  const anchor = await defaultAssistantSelection(agentManager, home).activeConversationAnchor(id);
  const first = anchor ? (agentManager.getAgent(anchor) ?? (await agentStorage.get(anchor))) : null;
  const stored = await agentStorage.get(id);
  const live = agentManager.getAgent(id);
  if (
    !live ||
    live.session !== session ||
    !eligible(live) ||
    live.workspaceId !== actor.workspaceId ||
    !isPersonalMemoryLead(home, live) ||
    sessionRole(live) !== role ||
    stored?.archivedAt
  )
    return null;
  if (first?.labels["neko.coordinator"] === "true" && isPersonalMemoryLead(home, first))
    return "coordinator";
  return role === "coordinator" ? null : role;
}
export async function isLiveCoordinator(...args: Parameters<typeof liveSessionRole>) {
  const role = await liveSessionRole(...args);
  return role !== null && sessionRights[role].personal;
}
export async function isLiveSessionManager(...args: Parameters<typeof liveSessionRole>) {
  const role = await liveSessionRole(...args);
  return role !== null && sessionRights[role].manage;
}

export async function managerMacPin(
  { agentManager, agentStorage }: PaseoToolHostDependencies,
  home: string,
) {
  const anchors = await defaultAssistantSelection(agentManager, home).memoryAnchors();
  const unique = new Set([...anchors.values()].filter((id): id is string => !!id));
  const coordinators = [];
  for (const id of unique) {
    const actor = agentManager.getAgent(id) ?? (await agentStorage.get(id));
    if (actor?.labels["neko.coordinator"] === "true" && isPersonalMemoryLead(home, actor))
      coordinators.push(id);
  }
  // Legacy grants were pinned to the first coordinator segment. Avoid
  // choosing an arbitrary account when several conversations qualify.
  const scope = coordinators.length === 1 ? coordinators[0] : { role: "manager", version: 1 };
  return createHash("sha256")
    .update(JSON.stringify([home, scope]))
    .digest("hex");
}

export function toolAuthority(options: PaseoToolHostDependencies, binding: Binding) {
  async function allows(right: keyof typeof sessionRights.lead) {
    if (!isBoundActor(binding) || !binding.id) return false;
    const role = await liveSessionRole(
      options.agentManager,
      options.agentStorage,
      options.paseoHome,
      binding.id,
    );
    return role !== null && sessionRights[role][right];
  }
  return {
    allows,
    async canReadOwnAccount() {
      const actor = binding.id ? options.agentManager.getAgent(binding.id) : undefined;
      return (
        !!actor &&
        actor.labels["paseo.role"] === "assistant" &&
        !actor.labels["paseo.parent-agent-id"] &&
        (await allows("manage"))
      );
    },
    async check(name: BuiltInToolName, input: unknown) {
      const right = toolRight(name, input, binding, options.serverId);
      if (!right || (await allows(right))) return;
      throw new PaseoToolInputError(
        "Requires an active lead or coordinator. [session-policy/" + name + "/" + right + "]",
      );
    },
  };
}
export function connectedReviewScope(
  request: Pick<AgentPermissionRequest, "provider" | "name" | "metadata">,
  mode?: string | null,
) {
  const { provider, name, metadata } = request;
  const known =
    metadata?.nekoToolReview === "manager_once" ||
    (provider === "codex" &&
      name === "CodexBash" &&
      metadata?.nekoCommandReview === "manager_once");
  return known && mode !== "read-only" && mode !== "plan"
    ? ("manager_once" as const)
    : ("check_on_host" as const);
}
/** Local and connected hosts resolve the same single pending action. */
export function delegatedToolDecision(
  request: AgentPermissionRequest | undefined,
  mode: ManagedAgent["currentModeId"],
  behavior: "allow" | "deny",
  verifiedGit?: AgentPermissionRequest,
  management = false,
): AgentPermissionResponse | undefined {
  if (
    !request ||
    (request.kind !== "tool" && !(request.kind === "plan" && mode === PROJECT_WORKER_MODE))
  )
    return;
  const actions = linkedLeadToolReview(request, management);
  if (actions) {
    if (behavior === "allow" && (mode === "read-only" || mode === "plan")) return;
    const selectedActionId = actions[behavior];
    return selectedActionId ? { behavior, selectedActionId } : undefined;
  }
  if (
    behavior === "deny" ||
    (management && mode !== "read-only" && isNativeCommand(request)) ||
    (mode === PROJECT_WORKER_MODE && verifiedGit === request) ||
    isRuntimePaseoDelegablePermission(request)
  )
    return { behavior };
}

export function ownerOnlySummary(
  target: ManagedAgent,
  id: string,
  status: import("@getpaseo/protocol/messages").AgentSnapshotPayload["status"],
) {
  const live = target.pendingPermissions.get(id);
  if (live?.provider !== "codex" || target.provider !== "codex" || live.kind !== "tool") return [];
  return [
    {
      agentId: target.id,
      status,
      reviewScope: "owner_only",
      request: {
        id: live.id,
        provider: "codex",
        kind: "tool",
        name: live.name,
        title: "Owner approval required. This request is outside delegated review.",
      },
    },
  ];
}
