import {
  isActiveProjectAgent,
  isIndependentLead,
  readRemoteProjectLeads,
  REMOTE_PROJECT_LEADS_KEY,
} from "@getpaseo/protocol/project-lead-links";
import type { AgentStorage } from "./agent-storage.js";
import type { ToolHosts } from "./host-operations/index.js";
import type { OwnerDelegatedOperationControl } from "./owner-delegated-operation-control.js";
import {
  originRemoteAssignmentReceipts,
  type RemoteAssignmentReceipt,
} from "./remote-assignment-receipts.js";
import { remoteLeadReportBinding } from "./project-lead-reports.js";

import { withRemoteTaskAuthority } from "./tools/session-authority.js";
interface OriginDispatchOptions {
  authority: { managed: boolean; assertCurrent(): Promise<void> };
  originServerId: string;
  agentStorage: Pick<AgentStorage, "get">;
  control: OwnerDelegatedOperationControl<() => boolean, string>;
  hosts: ToolHosts;
  paseoHome: string;
  signal?: AbortSignal;
  onOriginRemoteAssignmentStaged?: (record: RemoteAssignmentReceipt) => void;
}

export async function dispatchTrackedRemoteWorkspaceTask(
  deps: OriginDispatchOptions,
  task: {
    managerId: string;
    serverId: string;
    agentId: string;
    assignmentId: string;
    prompt: string;
  },
) {
  const getLink = async () => {
    const manager = await deps.agentStorage.get(task.managerId);
    if (!manager || manager.owner || !isActiveProjectAgent(manager)) return null;
    const matches = readRemoteProjectLeads(manager.metadata[REMOTE_PROJECT_LEADS_KEY]).filter(
      (row) => row.serverId === task.serverId && row.agentId === task.agentId,
    );
    return matches.length === 1 ? matches[0]! : null;
  };
  const link = await getLink();
  if (!link || !deps.hosts.useConfidential)
    throw Error("The current management Lead must own the exact linked destination Lead.");
  return deps.hosts.useConfidential(
    task.serverId,
    async (client) => {
      const target = (await client.fetchAgent(link.agentId))?.agent;
      const workspace = await client.findWorkspace(link.workspaceId);
      if (
        !target ||
        !isIndependentLead(target) ||
        target.workspaceId !== link.workspaceId ||
        !workspace?.projectId
      )
        throw Error("The linked destination Lead or exact registered project workspace changed.");
      const bindingId = remoteLeadReportBinding(task.managerId, link);
      const assertLink = async () => {
        deps.signal?.throwIfAborted();
        await deps.authority.assertCurrent();
        const current = await getLink();
        if (
          !current ||
          remoteLeadReportBinding(task.managerId, current) !== bindingId ||
          current.workspaceId !== link.workspaceId
        )
          throw Error("The owner-linked remote Lead changed.");
      };
      const projectId = workspace.projectId;
      return withRemoteTaskAuthority(
        deps.control,
        deps.originServerId,
        task.managerId,
        { destinationServerId: task.serverId, projectId, workspaceId: link.workspaceId },
        deps.authority.managed,
        client.getLastServerInfoMessage()?.features?.managedTaskObservation,
        async (credential, scope) => {
          await assertLink();
          const journal = originRemoteAssignmentReceipts(deps.paseoHome);
          const staged = journal.stage(
            {
              bindingId,
              managerServerId: deps.originServerId,
              managerAgentId: task.managerId,
              leadServerId: task.serverId,
              leadAgentId: link.agentId,
              leadWorkspaceId: link.workspaceId,
              projectId,
            },
            task.assignmentId,
            task.prompt,
          );
          const receipt = await client.dispatchRemoteWorkspaceTask({
            scope,
            credential,
            bindingId,
            assignmentId: task.assignmentId,
            leadAgentId: link.agentId,
            prompt: task.prompt,
          });
          await assertLink();
          if (receipt.state === "rejected") journal.update(task.assignmentId, "rejected");
          else if (receipt.state === "queued" || receipt.state === "accepted") {
            journal.update(task.assignmentId, "queued");
            deps.onOriginRemoteAssignmentStaged?.(journal.read(task.assignmentId) ?? staged.record);
          }
          return { receipt, status: target.status };
        },
      );
    },
    deps.signal,
    ["workspace.read", "workspace.write"],
  );
}
