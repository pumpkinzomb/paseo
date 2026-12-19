import {
  OWNER_PROJECT_LEAD_LINKS_KEY,
  readOwnerProjectLeadLinks,
} from "../../project-lead-links.js";
import {
  isActiveProjectAgent,
  isIndependentLead,
  PROJECT_LEAD_LINKS_KEY,
  readProjectLeadIds,
} from "@getpaseo/protocol/project-lead-links";
import type { AgentStorage } from "../../agent-storage.js";
import type { ManagementAssignmentPin } from "../index.js";

interface Workspace {
  workspaceId: string;
  projectId: string | null;
  archivedAt: string | Date | null;
  background?: boolean;
  untrustedSource?: unknown;
}
interface Dependencies {
  serverId: string;
  agents: Pick<AgentStorage, "get">;
  workspace(id: string): Promise<Workspace | null | undefined>;
  project(id: string): Promise<{ archivedAt: string | Date | null } | null | undefined>;
}

export async function pinLinkedLocalManagementAssignment(
  deps: Dependencies,
  managerAgentId: string,
  leadAgentId: string,
  messageId: string,
): Promise<ManagementAssignmentPin | null> {
  if (managerAgentId === leadAgentId) return null;
  const [manager, lead] = await Promise.all([
    deps.agents.get(managerAgentId),
    deps.agents.get(leadAgentId),
  ]);
  if (
    !manager ||
    !lead ||
    manager.owner ||
    lead.owner ||
    !isActiveProjectAgent(manager) ||
    !isIndependentLead(lead) ||
    !manager.workspaceId ||
    !lead.workspaceId ||
    !readProjectLeadIds(manager.metadata[PROJECT_LEAD_LINKS_KEY]).includes(lead.id)
  )
    return null;
  const ownerLinkId = readOwnerProjectLeadLinks(manager.metadata[OWNER_PROJECT_LEAD_LINKS_KEY])[
    lead.id
  ];
  if (!ownerLinkId) return null;
  const [managerWorkspace, workspace] = await Promise.all([
    deps.workspace(manager.workspaceId),
    deps.workspace(lead.workspaceId),
  ]);
  if (
    !activeBinding(managerWorkspace, manager.workspaceId) ||
    !activeBinding(workspace, lead.workspaceId)
  )
    return null;
  const [managerProject, project] = await Promise.all([
    deps.project(managerWorkspace.projectId),
    deps.project(workspace.projectId),
  ]);
  if (managerProject?.archivedAt !== null || project?.archivedAt !== null) return null;
  return {
    id: messageId,
    managerAgentId,
    leadAgentId,
    serverId: deps.serverId,
    leadWorkspaceId: workspace.workspaceId,
    projectId: workspace.projectId,
    ownerLinkId,
  };
}

export async function validateLinkedLocalManagementAssignment(
  deps: Dependencies,
  pin: ManagementAssignmentPin,
): Promise<boolean> {
  if (pin.serverId !== deps.serverId) return false;
  const current = await pinLinkedLocalManagementAssignment(
    deps,
    pin.managerAgentId,
    pin.leadAgentId,
    pin.id,
  );
  return (
    current?.leadWorkspaceId === pin.leadWorkspaceId &&
    current?.projectId === pin.projectId &&
    current?.ownerLinkId === pin.ownerLinkId
  );
}

/** Runtime-only: never let a remembered assignment ID enroll new workers in a later turn. */
const foregroundAssignments = new WeakMap<
  object,
  Map<string, { assignmentId: string; turnId: string }>
>();
export function bindManagementAssignmentTurn(
  host: object,
  leadId: string,
  assignmentId: string,
  turnId: string,
) {
  let byLead = foregroundAssignments.get(host);
  if (!byLead) {
    byLead = new Map();
    foregroundAssignments.set(host, byLead);
  }
  byLead.set(leadId, { assignmentId, turnId });
}
export function managementAssignmentTurnMatches(
  host: object,
  leadId: string,
  assignmentId: string,
  turnId: string | null | undefined,
): boolean {
  const current = foregroundAssignments.get(host)?.get(leadId);
  return !!turnId && current?.assignmentId === assignmentId && current.turnId === turnId;
}

function activeBinding(
  workspace: Workspace | null | undefined,
  id: string,
): workspace is Workspace & { projectId: string } {
  return Boolean(
    workspace?.projectId &&
    workspace.workspaceId === id &&
    workspace.archivedAt === null &&
    !workspace.untrustedSource &&
    !workspace.background,
  );
}
