import type { DelegatedOperationScope } from "./delegated-operation-grants.js";
import type { LinkedLeadConnection, ProjectLeadReports } from "./project-lead-reports.js";

export interface RemoteWorkspaceTaskProofRequest {
  credential: string | { kind: "managedSession" };
  scope: DelegatedOperationScope;
  bindingId: string;
  leadAgentId: string;
}

interface Dependencies {
  localServerId: string;
  // Derived by the protected route boundary, never from the task request or model inputs.
  connection: LinkedLeadConnection;
  assertProtectedRouteCurrent: () => void;
  verifyRemoteWorkspaceTask: (
    credential: string,
    scope: DelegatedOperationScope,
    assertProtectedRouteCurrent: () => void,
  ) => Promise<boolean>;
  verifyManagedTask?: (scope: DelegatedOperationScope) => Promise<boolean>;
  reports: Pick<ProjectLeadReports, "hasCurrentTaskLink">;
}

export interface RemoteWorkspaceTaskProof {
  bindingId: string;
  managerServerId: string;
  managerAgentId: string;
  leadServerId: string;
  leadAgentId: string;
  leadWorkspaceId: string;
  projectId: string;
}

/**
 * Compose exact workspace authority with the admitted lead link. This proof carries no
 * credential and is not an acceptance receipt: no prompt has run and no event is authorized.
 */
export async function verifyRemoteWorkspaceTaskProof(
  deps: Dependencies,
  request: RemoteWorkspaceTaskProofRequest,
): Promise<RemoteWorkspaceTaskProof> {
  const { scope, credential, bindingId, leadAgentId } = request;
  const { subject, target } = scope;
  const { connection, assertProtectedRouteCurrent } = deps;
  const deny = () => Error("Current exact remote management task proof required.");
  assertProtectedRouteCurrent();
  if (
    scope.action !== "workspace.task.observe" ||
    subject.originServerId !== connection.serverId ||
    target.destinationServerId !== deps.localServerId ||
    subject.originServerId === deps.localServerId
  )
    throw deny();
  const linked = () =>
    deps.reports.hasCurrentTaskLink(connection, {
      bindingId,
      coordinatorId: subject.originAgentId,
      subordinateId: leadAgentId,
      workspaceId: target.workspaceId,
      projectId: target.projectId,
    });
  if (
    !(await linked()) ||
    !(typeof credential === "string"
      ? await deps.verifyRemoteWorkspaceTask(credential, scope, assertProtectedRouteCurrent)
      : credential?.kind === "managedSession" && (await deps.verifyManagedTask?.(scope))) ||
    !(await linked())
  )
    throw deny();
  assertProtectedRouteCurrent();
  return {
    bindingId,
    managerServerId: subject.originServerId,
    managerAgentId: subject.originAgentId,
    leadServerId: target.destinationServerId,
    leadAgentId,
    leadWorkspaceId: target.workspaceId,
    projectId: target.projectId,
  };
}
