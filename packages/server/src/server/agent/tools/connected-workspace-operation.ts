import { workspaceLimits } from "@getpaseo/protocol/workspace-limits";
import {
  resolvePinnedWorkspace,
  inspectDelegatedWorkspaceFiles,
} from "./delegated-workspace-files.js";
import { applyProjectFileAction } from "./delegated-workspace-edit.js";
import { runReviewedMacWorkspaceCommand } from "../providers/workspace-command-review.js";
import {
  LinkedWorkspaceEditRequestSchema,
  type DelegatedWorkspaceFilesResultSchema,
} from "@getpaseo/protocol/messages";
import type { ToolHosts } from "../host-operations/index.js";
import {
  compileWorkspaceFileAction,
  workspaceRelativePath,
  workspaceFileActionSchema,
} from "../providers/workspace-file-actions.js";
import type { createProjectToolAccess } from "./project-tool-access.js";
import { PaseoToolInputError } from "./types.js";

type Access = ReturnType<typeof createProjectToolAccess>;
type Current = NonNullable<Awaited<ReturnType<Access["current"]>>>;
interface Operation {
  serverId: string;
  implicitCwd?: string;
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

// Older connected hosts already support startLine. Bound their page here so
// endLine works across mixed versions without changing the wire protocol.
function selectedPage(
  result: ReturnType<typeof DelegatedWorkspaceFilesResultSchema.parse>,
  action: Operation["fileAction"],
  expectedSha256?: string,
) {
  if (action?.action !== "read" || result.kind !== "read") return result;
  if (expectedSha256 && result.sha256 !== expectedSha256)
    throw new PaseoToolInputError("File changed between pages. Read again from the beginning.");
  const start = action.startLine ?? 1;
  if (result.startLine !== start) throw new PaseoToolInputError("The returned line range changed.");
  const startColumn = action.startColumn ?? 1;
  const count = action.endLine === undefined ? undefined : action.endLine - start + 1;
  const moreLines =
    result.nextStartLine !== null &&
    (action.endLine === undefined || result.nextStartLine <= action.endLine);
  const nextLine = moreLines ? result.nextStartLine : null;
  return {
    ...result,
    startColumn,
    text: result.text.split("\n", count).join("\n"),
    nextStartLine: result.clippedLine ? start : nextLine,
    nextStartColumn: result.clippedLine ? startColumn + Array.from(result.text).length : null,
  };
}

function normalizedAction(input: Operation["fileAction"]) {
  if (!input) return;
  const raw = workspaceFileActionSchema.parse(input);
  const path = workspaceRelativePath(raw.path, raw.action === "list");
  return raw.action === "copy"
    ? { ...raw, path, destination: workspaceRelativePath(raw.destination) }
    : { ...raw, path };
}

function prepareOperation(input: Operation) {
  const { expectedSha256 } = input;
  const fileAction = normalizedAction(input.fileAction);
  if (
    expectedSha256 &&
    !["read", "patch", "replace", "copy", "delete"].includes(fileAction?.action ?? "")
  )
    throw new PaseoToolInputError("Only read, patch, replace, copy and delete accept a file hash.");
  if (fileAction?.action === "list" || fileAction?.action === "read") {
    const query =
      fileAction.action === "list"
        ? {
            kind: "list" as const,
            relativePath: fileAction.path === "." ? "" : fileAction.path,
            offset: fileAction.offset ?? 0,
          }
        : {
            kind: "read" as const,
            relativePath: fileAction.path,
            startLine: fileAction.startLine ?? 1,
            startColumn: fileAction.startColumn ?? 1,
          };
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
  if (input.implicitCwd && JSON.parse(pin)[0] !== input.implicitCwd)
    throw new PaseoToolInputError("The current workspace directory changed.");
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
  if (operation.kind === "inspect") {
    const raw = await inspectDelegatedWorkspaceFiles(deps, scope, operation.query);
    const result = selectedPage(raw, input.fileAction, input.expectedSha256);
    if (!input.implicitCwd) return { serverId, ...scope, result };
    // Preserve the shell-style response as well as the structured page.
    const output =
      result.kind === "list"
        ? result.entries.map((entry) => entry.name + "\n").join("")
        : result.text +
          (raw.kind === "read" && raw.text.startsWith(result.text + "\n") ? "\n" : "");
    const truncated =
      result.kind === "list" ? result.nextOffset !== null : result.nextStartLine !== null;
    return { serverId, ...scope, result, output, truncated, exitCode: 0, boundary: "workspace" };
  }
  const result = await applyProjectFileAction(deps, scope, operation.query);
  return { serverId, ...scope, result };
}

function connectedOperation(operation: ReturnType<typeof prepareOperation>, pages = false) {
  if (pages || operation.kind === "command") return operation;
  if (operation.kind === "inspect") {
    const { query } = operation;
    if (query.kind === "list") return operation;
    if (query.startColumn === 1)
      return {
        ...operation,
        query: { kind: query.kind, startLine: query.startLine, relativePath: query.relativePath },
      };
  } else if (operation.query.action !== "patch") return operation;
  throw new PaseoToolInputError("Update the connected host for column reads and exact patches.");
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
      checkLongCommand(input.timeoutMs, features?.longWorkspaceCommand);
      const wire = connectedOperation(operation, features?.workspaceFilePages);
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
      if (wire.kind === "inspect") {
        const { query } = wire;
        const result = checked(await client.inspectLinkedWorkspaceFiles({ ...writeTarget, query }));
        if (result.relativePath !== query.relativePath || result.kind !== query.kind)
          throw new PaseoToolInputError("The returned file changed.");
        return {
          serverId,
          ...target,
          result: selectedPage(result, input.fileAction, input.expectedSha256),
        };
      }
      if (wire.kind === "command") {
        if (managed && !(await canManageSessions()))
          throw new PaseoToolInputError("Session role changed.");
        const result = checked(
          await client.runLinkedWorkspaceCommand({
            ...writeTarget,
            command: wire.command,
            ...(input.timeoutMs === undefined ? {} : { timeoutMs: input.timeoutMs }),
          }),
        );
        return { serverId, ...target, ...result };
      }
      const { query } = wire;
      const result = checked(await client.editLinkedWorkspaceFile({ ...writeTarget, query }));
      if (result.action !== query.action || result.path !== query.path)
        throw new PaseoToolInputError("Inspect the remote file before retrying.");
      return { serverId, ...target, result };
    },
    signal,
    reading ? ["workspace.read"] : ["workspace.read", "workspace.write"],
  );
}

function checkLongCommand(timeoutMs: number | undefined, supported?: boolean) {
  if ((timeoutMs ?? 0) > workspaceLimits.foregroundMs && !supported)
    throw new PaseoToolInputError("Update the connected host before starting a long command.");
}
