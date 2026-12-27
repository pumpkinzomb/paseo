import {
  resolvePinnedWorkspace,
  inspectDelegatedWorkspaceFiles,
} from "./delegated-workspace-files.js";
import { applyProjectFileAction } from "./delegated-workspace-edit.js";
import { runReviewedMacWorkspaceCommand } from "../providers/workspace-command-review.js";
import { LinkedWorkspaceEditRequestSchema } from "@getpaseo/protocol/messages";
import type { ToolHosts } from "../host-operations/index.js";
import { compileWorkspaceFileAction } from "../providers/workspace-file-actions.js";
import type { createProjectToolAccess } from "./project-tool-access.js";
import { PaseoToolInputError } from "./types.js";

type Access = ReturnType<typeof createProjectToolAccess>;
type Current = NonNullable<Awaited<ReturnType<Access["current"]>>>;
interface Operation {
  serverId: string;
  projectId: string;
  workspaceId: string;
  command?: string;
  timeoutMs?: number;
  fileAction?: Parameters<typeof compileWorkspaceFileAction>[0];
  expectedSha256?: string;
}

export function canEditWorkspace(agent: Current["agent"]) {
  const mode = agent.currentModeId;
  if (mode === "plan" || mode === "read-only" || mode === "ask") return false;
  return agent.provider !== "cursor" || mode === "agent";
}

function prepareOperation(input: Operation) {
  const { fileAction, expectedSha256 } = input;
  if (expectedSha256 && !["replace", "copy", "delete"].includes(fileAction?.action ?? ""))
    throw new PaseoToolInputError("Only replace, copy and delete accept a file hash.");
  if (fileAction?.action === "list" || fileAction?.action === "read") {
    const query =
      fileAction.action === "list"
        ? {
            kind: "list" as const,
            relativePath: fileAction.path === "." ? "" : fileAction.path,
            offset: 0,
          }
        : { kind: "read" as const, relativePath: fileAction.path, startLine: 1 };
    return { kind: "inspect" as const, query };
  }
  if (!fileAction || fileAction.action === "deleteDirectory") {
    const command = fileAction ? compileWorkspaceFileAction(fileAction) : input.command;
    if (!command) throw new PaseoToolInputError("Specify one workspace command.");
    return { kind: "command" as const, command };
  }
  const query = LinkedWorkspaceEditRequestSchema.shape.query.parse({
    ...fileAction,
    ...(expectedSha256 ? { expectedSha256 } : {}),
  });
  return { kind: "edit" as const, query };
}

export async function runLocalWorkspaceOperation(
  regs: Parameters<typeof resolvePinnedWorkspace>[0],
  input: Operation,
  authorized: (write: boolean) => boolean,
  canManage: () => Promise<boolean>,
  signal?: AbortSignal,
) {
  const operation = prepareOperation(input);
  const { serverId, projectId, workspaceId } = input;
  const scope = { projectId, workspaceId };
  const write = operation.kind !== "inspect";
  const allowed = () => !signal?.aborted && authorized(write);
  if (!allowed())
    throw new PaseoToolInputError("Workspace access is unavailable in this session or mode.");
  const { root, identity, pin } = await resolvePinnedWorkspace(regs, scope);
  const assertGrant = () => {
    if (!allowed()) throw new PaseoToolInputError("Workspace access changed.");
    return pin;
  };
  assertGrant();
  if (operation.kind === "command") {
    const result = await runReviewedMacWorkspaceCommand({
      workspaceRoot: root,
      registered: { workspaceRegistry: regs.workspaceRegistry, workspaceId, projectId },
      cwd: root,
      expectedProjectIdentity: identity,
      command: operation.command,
      timeoutMs: input.timeoutMs,
      execution: input.fileAction ? "workspace" : "terminal",
      signal,
      canManage,
      ownerAuthorizedWorkspace: allowed,
    });
    return { serverId, ...scope, ...result };
  }
  const timeout = AbortSignal.timeout(10_000);
  const deps = {
    ...regs,
    managed: await canManage(),
    assertGrant,
    signal: signal ? AbortSignal.any([signal, timeout]) : timeout,
  };
  const result =
    operation.kind === "inspect"
      ? await inspectDelegatedWorkspaceFiles(deps, scope, operation.query)
      : await applyProjectFileAction(deps, scope, operation.query);
  return { serverId, ...scope, result };
}

/** One protected route per invocation. Never replay a lost mutation locally or remotely. */
export async function runConnectedWorkspaceOperation(
  hosts: ToolHosts,
  access: Access,
  current: Current,
  input: Operation,
  canManageSessions: () => Promise<boolean>,
  signal?: AbortSignal,
) {
  if (!hosts.useConfidential) throw new PaseoToolInputError("Protected host support is required.");
  const { serverId, projectId, workspaceId } = input;
  const target = { projectId, workspaceId };
  const operation = prepareOperation(input);
  const reading = operation.kind === "inspect";
  const session = current.agent.session;
  const origin = current.agent.workspaceId;
  if (!reading && !canEditWorkspace(current.agent))
    throw new PaseoToolInputError("Switch to an editing mode first.");
  async function checkCurrent(destination: string | undefined) {
    const live = await access.current();
    signal?.throwIfAborted();
    if (
      !live ||
      live.agent.session !== session ||
      live.agent.workspaceId !== origin ||
      live.agent.session?.currentReviewedOwnerProjectEdit?.() ||
      destination !== serverId
    )
      throw new PaseoToolInputError("The project session or destination changed.");
    if (!reading && !canEditWorkspace(live.agent))
      throw new PaseoToolInputError("Switch to an editing mode first.");
  }
  return hosts.useConfidential(
    serverId,
    async (client) => {
      // Older strict schemas reject unknown fields. Never retry a mutation to probe support.
      const features = client.getLastServerInfoMessage()?.features;
      const managed =
        (reading ? features?.managedWorkspaceReads : features?.managedWorkspaceWrites) &&
        (await canManageSessions());
      const writeTarget = managed ? { ...target, managedSession: true as const } : target;
      await checkCurrent(client.getLastServerInfoMessage()?.serverId);
      const checked = <T>(reply: { projectId: string; workspaceId: string; result: T }) => {
        if (reply.projectId !== projectId || reply.workspaceId !== workspaceId)
          throw new PaseoToolInputError("Check the destination workspace before retrying.");
        return reply.result;
      };
      if (operation.kind === "inspect") {
        const { query } = operation;
        const result = checked(await client.inspectLinkedWorkspaceFiles({ ...writeTarget, query }));
        if (result.relativePath !== query.relativePath || result.kind !== query.kind)
          throw new PaseoToolInputError("The returned file changed.");
        return { serverId, ...target, result };
      }
      if (operation.kind === "command") {
        if (managed && !(await canManageSessions()))
          throw new PaseoToolInputError("Session role changed.");
        const result = checked(
          await client.runLinkedWorkspaceCommand({
            ...writeTarget,
            command: operation.command,
            ...(input.timeoutMs === undefined ? {} : { timeoutMs: input.timeoutMs }),
          }),
        );
        return { serverId, ...target, ...result };
      }
      const { query } = operation;
      const result = checked(await client.editLinkedWorkspaceFile({ ...writeTarget, query }));
      if (result.action !== query.action || result.path !== query.path)
        throw new PaseoToolInputError("Inspect the remote file before retrying.");
      return { serverId, ...target, result };
    },
    signal,
    reading ? ["workspace.read"] : ["workspace.read", "workspace.write"],
  );
}
