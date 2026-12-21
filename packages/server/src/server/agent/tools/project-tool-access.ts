import { isNativeCommand } from "./project-git-review.js";
import { getParentAddressFromLabels } from "@getpaseo/protocol/agent-labels";
import { isActiveProjectAgent } from "@getpaseo/protocol/project-lead-links";
import type { ManagedAgent } from "../agent-manager.js";
import type { AgentPermissionRequest, AgentPermissionResponse } from "../agent-sdk-types.js";
import { allowsProjectWorker, PROJECT_WORKER_MODE } from "../project-worker-delegation.js";
import { isRuntimePaseoDelegablePermission, linkedLeadToolReview } from "../runtime-mcp-config.js";
import type { PaseoToolHostDependencies } from "./paseo-tools.js";
import { PaseoToolInputError } from "./types.js";

type Dependencies = Pick<
  PaseoToolHostDependencies,
  | "serverId"
  | "callerAgentId"
  | "agentCallerBound"
  | "voiceOnly"
  | "workspaceRegistry"
  | "projectRegistry"
  | "daemonConfigStore"
  | "agentManager"
>;

/** The transport binds the caller once. Resolve mutable resources at execution time. */
export function createProjectToolAccess(
  deps: Dependencies,
  context: { lockedCwd?: string | null; allowCustomCwd?: boolean } | null,
) {
  const id = deps.agentCallerBound && !deps.voiceOnly ? deps.callerAgentId : undefined;
  const bound = Boolean(id);
  function caller(): ManagedAgent | null {
    if (!id || context?.lockedCwd || context?.allowCustomCwd === false) return null;
    const agent = deps.agentManager.getAgent(id);
    return agent?.workspaceId && agent.lifecycle !== "closed" && isActiveProjectAgent(agent)
      ? agent
      : null;
  }
  function requireCaller() {
    const agent = caller();
    if (!agent) throw new PaseoToolInputError("An active project session is required.");
    return agent;
  }
  async function workspace(workspaceId: string) {
    const value = await deps.workspaceRegistry?.get(workspaceId);
    if (!value?.projectId || value.archivedAt !== null || value.untrustedSource || value.background)
      return null;
    const project = await deps.projectRegistry?.get(value.projectId);
    return project?.archivedAt === null ? { ...value, projectId: value.projectId } : null;
  }
  async function current() {
    const agent = caller();
    if (!agent?.workspaceId) return null;
    const source = await workspace(agent.workspaceId);
    const live = caller();
    if (
      !source ||
      !live ||
      live.workspaceId !== agent.workspaceId ||
      live.session !== agent.session
    )
      return null;
    return { agent: live, source };
  }
  async function isCurrent() {
    return (await current()) !== null;
  }
  // Archiving a direct child only changes its session record. Its task workspace
  // may already have been retired. Never use this proof for tool approvals.
  function ownsWorker(target: { id: string; labels?: Record<string, unknown> }) {
    const parent = deps.serverId && getParentAddressFromLabels(target.labels, deps.serverId);
    return Boolean(
      id &&
      target.id !== id &&
      parent &&
      parent.serverId === deps.serverId &&
      parent.agentId === id,
    );
  }
  async function canManage(
    target: {
      id: string;
      workspaceId?: string;
      labels?: Record<string, unknown>;
      background?: boolean;
    },
    action: "archive" | "review",
  ) {
    if (!id || target.id === id) return false;
    if (action === "archive" && ownsWorker(target)) return Boolean(caller());
    if (!target.workspaceId || target.background) return false;
    const [origin, destination] = await Promise.all([current(), workspace(target.workspaceId)]);
    const live = caller();
    if (
      !origin ||
      !destination ||
      !live ||
      live.session !== origin.agent.session ||
      live.workspaceId !== origin.agent.workspaceId
    )
      return false;
    const sameProject = origin.source.projectId === destination.projectId;
    const delegated = allowsProjectWorker(
      deps.daemonConfigStore?.get().projectWorkerDelegation,
      destination.projectId,
    );
    if (action === "review") return sameProject && delegated;
    if (live.currentModeId === PROJECT_WORKER_MODE) return sameProject && delegated;
    return sameProject || delegated;
  }
  return { bound, caller, requireCaller, current, isCurrent, canManage, ownsWorker };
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
