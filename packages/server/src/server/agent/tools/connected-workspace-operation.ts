import { LinkedWorkspaceEditRequestSchema } from "@getpaseo/protocol/messages";
import type { ToolHosts } from "../host-operations/index.js";
import { compileWorkspaceFileAction } from "../providers/workspace-file-actions.js";
import type { createProjectToolAccess } from "./project-tool-access.js";
import { PaseoToolInputError } from "./types.js";

type Access = ReturnType<typeof createProjectToolAccess>;
type Current = NonNullable<Awaited<ReturnType<Access["current"]>>>;
type Operation = {
  serverId: string;
  projectId: string;
  workspaceId: string;
  command?: string;
  fileAction?: Parameters<typeof compileWorkspaceFileAction>[0];
  expectedSha256?: string;
};

function canEdit({ agent }: Current) {
  return agent.currentModeId !== "plan" &&
    (agent.provider !== "cursor" || agent.currentModeId === "agent");
}

/** One protected route per invocation. Never replay a lost mutation locally or remotely. */
export async function runConnectedWorkspaceOperation(
  hosts: ToolHosts,
  access: Access,
  current: Current,
  input: Operation,
  signal?: AbortSignal,
) {
  if (!hosts.useConfidential) throw new PaseoToolInputError("Protected host support is required.");
  const { serverId, projectId, workspaceId, fileAction, expectedSha256 } = input;
  const target = { projectId, workspaceId };
  const reading = fileAction?.action === "list" || fileAction?.action === "read";
  if (expectedSha256 && !["replace", "copy", "delete"].includes(fileAction?.action ?? ""))
    throw new PaseoToolInputError("Only replace, copy and delete accept a file hash.");
  return hosts.useConfidential(serverId, async (client) => {
    const live = await access.current();
    signal?.throwIfAborted();
    if (!live || live.agent.session !== current.agent.session ||
        live.agent.workspaceId !== current.agent.workspaceId ||
        client.getLastServerInfoMessage()?.serverId !== serverId)
      throw new PaseoToolInputError("The project session or destination changed.");
    if (!reading && (!canEdit(current) || !canEdit(live)))
      throw new PaseoToolInputError("Switch to an editing mode first.");
    const checked = <T>(reply: { projectId: string; workspaceId: string; result: T }) => {
      if (reply.projectId !== projectId || reply.workspaceId !== workspaceId)
        throw new PaseoToolInputError("Check the destination workspace before retrying.");
      return reply.result;
    };
    if (reading) {
      const relativePath = fileAction.action === "list" && fileAction.path === "." ? "" : fileAction.path;
      const result = checked(await client.inspectLinkedWorkspaceFiles({
        ...target,
        query: fileAction.action === "list"
          ? { kind: "list", relativePath, offset: 0 }
          : { kind: "read", relativePath, startLine: 1 },
      }));
      if (result.relativePath !== relativePath || result.kind !== fileAction.action)
        throw new PaseoToolInputError("The returned file changed.");
      return { serverId, ...target, result };
    }
    if (!fileAction || fileAction.action === "deleteDirectory") {
      const command = fileAction ? compileWorkspaceFileAction(fileAction) : input.command;
      if (!command) throw new PaseoToolInputError("Specify one workspace command.");
      const result = checked(await client.runLinkedWorkspaceCommand({ ...target, command }));
      return { serverId, ...target, ...result };
    }
    const query = LinkedWorkspaceEditRequestSchema.shape.query.parse({
      ...fileAction, ...(expectedSha256 ? { expectedSha256 } : {}),
    });
    const result = checked(await client.editLinkedWorkspaceFile({ ...target, query }));
    if (result.action !== query.action || result.path !== query.path)
      throw new PaseoToolInputError("Inspect the remote file before retrying.");
    return { serverId, ...target, result };
  }, signal, reading ? ["workspace.read"] : ["workspace.read", "workspace.write"]);
}
