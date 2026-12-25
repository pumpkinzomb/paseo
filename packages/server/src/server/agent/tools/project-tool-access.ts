import { resolveAgentLineage } from "../agent-caller-policy.js";
import { isActiveProjectAgent } from "@getpaseo/protocol/project-lead-links";
import type { ManagedAgent } from "../agent-manager.js";
import { allowsProjectWorker, PROJECT_WORKER_MODE } from "../project-worker-delegation.js";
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
  | "agentStorage"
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
    if (
      action === "archive" &&
      deps.serverId &&
      caller() &&
      (await ownsArchiveDescendant(deps, { agentId: id, serverId: deps.serverId }, target))
    )
      return Boolean(caller());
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
  return { bound, caller, requireCaller, current, isCurrent, canManage };
}

export { delegatedToolDecision } from "./session-authority.js";

// A stored parent still links an idle reviewer to its creator after the parent
// is archived. This proof is only for reversible conversation archival.
export async function ownsArchiveDescendant(
  deps: Pick<Dependencies, "serverId" | "agentManager" | "agentStorage">,
  caller: { agentId: string; serverId: string },
  target: { id: string; labels?: Record<string, unknown> },
) {
  const serverId = deps.serverId;
  if (!serverId) return false;
  return (
    (await resolveAgentLineage({
      caller,
      target: { agentId: target.id, serverId },
      targetLabels: (target.labels ?? {}) as Record<string, string>,
      lookupLabels: async (address) => {
        if (address.serverId !== serverId) return undefined;
        const node =
          deps.agentManager.getAgent(address.agentId) ??
          (await deps.agentStorage.get(address.agentId));
        if (!node || node.internal || node.owner || node.labels?.["neko.coordinator"] === "true")
          return undefined;
        return node.labels;
      },
    })) === "descendant"
  );
}
