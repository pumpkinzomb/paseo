import type { AgentPermissionRequest } from "../agent-sdk-types.js";
import type { ManagedAgent } from "../agent-manager.js";
import type { PaseoToolHostDependencies } from "./paseo-tools.js";
import { runGitCommand } from "../../../utils/run-git-command.js";
import { delegationRef } from "./development-task.js";

// Only native live callbacks are eligible. Copies from history and MCP input have no authority.
const native = new WeakMap<AgentPermissionRequest, { cwd: string; command: string }>();
export function recordProjectCommand(
  request: AgentPermissionRequest,
  cwd: string,
  command: string,
) {
  if (request.name === "CodexBash" && request.kind === "tool" && request.provider === "codex")
    native.set(request, { cwd, command });
}
// Only a live adapter callback can authorize a single command. Never trust wire metadata.
export function isNativeCommand(request: AgentPermissionRequest) {
  const recorded = native.get(request);
  return Boolean(
    recorded &&
    request.provider === "codex" &&
    request.kind === "tool" &&
    request.name === "CodexBash" &&
    recorded.cwd === request.input?.cwd &&
    recorded.command === request.input?.command,
  );
}
function eligibleFiles(output: string) {
  const paths = output.split("\0").filter(Boolean);
  return (
    paths.length > 0 &&
    paths.every(
      (name) =>
        !/(?:^|\/)\.|secret|credential|password|token|private|id_rsa|keychain|\.env|\.(?:pem|key|p12|pfx|sqlite\d*|db)$|[\r\n]/i.test(
          name,
        ),
    )
  );
}
async function checkGit(cwd: string, command: string, branch: string) {
  const ff = /^git merge --ff-only ([a-f0-9]{8,64})$/.exec(command);
  const commit = /^git commit -m (?:'[^'\r\n]+'|"[^"$\x60\\\r\n]+")$/.test(command);
  if (!ff && !commit) return false;
  const git = async (...args: string[]) => (await runGitCommand(args, { cwd })).stdout;
  if (
    (await git("rev-parse", "--show-toplevel")).trim() !== cwd ||
    (await git("symbolic-ref", "HEAD")).trim() !== "refs/heads/" + branch
  )
    return false;
  const head = (await git("rev-parse", "HEAD")).trim();
  const diff = ["diff", "--name-only", "--no-ext-diff", "--no-renames", "-z"];
  if (ff) {
    const sha = await delegationRef(cwd, ff[1]);
    await git("merge-base", "--is-ancestor", head, sha);
    if ((await git("status", "--porcelain", "--untracked-files=no")).length) return false;
    return eligibleFiles(await git(...diff, head, sha, "--"));
  }
  return eligibleFiles(await git(...diff, "--cached", head, "--"));
}
export async function reviewedProjectGit(
  request: AgentPermissionRequest | undefined,
  agent: Pick<ManagedAgent, "provider" | "currentModeId" | "cwd" | "workspaceId">,
  registry?: Pick<NonNullable<PaseoToolHostDependencies["workspaceRegistry"]>, "get">,
) {
  if (
    !request ||
    agent.provider !== "codex" ||
    agent.currentModeId !== "project-write" ||
    !agent.workspaceId
  )
    return;
  const action = native.get(request);
  if (
    !action ||
    action.cwd !== agent.cwd ||
    action.cwd !== request.input?.cwd ||
    action.command !== request.input?.command
  )
    return;
  try {
    const branch = await activeTaskBranch(registry, agent.workspaceId, action.cwd);
    if (!branch) return;
    if (await checkGit(action.cwd, action.command, branch)) return request;
  } catch {
    /* A missing or ambiguous checkout stays with the owner. */
  }
  return;
}

async function activeTaskBranch(
  registry: Parameters<typeof reviewedProjectGit>[2],
  workspaceId: string,
  cwd: string,
) {
  const w = await registry?.get(workspaceId);
  if (
    !w?.isPaseoOwnedWorktree ||
    w.kind !== "worktree" ||
    w.workspaceId !== workspaceId ||
    w.archivedAt !== null ||
    w.untrustedSource ||
    w.workspacePurpose !== "task" ||
    w.worktreeRoot !== cwd ||
    w.cwd !== cwd ||
    !w.branch?.startsWith("task-")
  )
    return;
  return w.branch;
}
