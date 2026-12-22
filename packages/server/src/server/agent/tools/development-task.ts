import { TASK_RECOVERY } from "../operation-recovery.js";
import { runGitCommand } from "../../../utils/run-git-command.js";
import { randomUUID } from "node:crypto";
import { lstat } from "node:fs/promises";
import { dirname, join, resolve } from "node:path";

export type TaskKind = "development" | "read-only";
export interface TaskWorkspace {
  cwd: string;
  workspaceId: string;
  branchName?: string;
  origin?: { workspaceId: string; ref: string; commit?: string };
}

/** Use the selected checkout, including nested delegation and detached review checkouts. */
export async function delegationRef(cwd: string, taskBase?: string) {
  if (taskBase !== undefined) {
    if (taskBase === "main") {
      await runGitCommand(["rev-parse", "--verify", "refs/heads/main^{commit}"], { cwd });
      return "refs/heads/main";
    }
    if (!/^[a-f0-9]{8,64}$/.test(taskBase))
      throw Error("Use main or an exact local commit ID for taskBase");
    const commit = (
      await runGitCommand(["rev-parse", "--verify", "--end-of-options", taskBase + "^{commit}"], {
        cwd,
      })
    ).stdout.trim();
    if (!/^(?:[a-f0-9]{40}|[a-f0-9]{64})$/.test(commit) || !commit.startsWith(taskBase))
      throw Error("Task base is not a unique local commit");
    return commit;
  }
  const head = await runGitCommand(["symbolic-ref", "--quiet", "HEAD"], {
    cwd,
    acceptExitCodes: [0, 1],
  });
  const ref = head.stdout.trim();
  if (head.exitCode === 0 && ref.startsWith("refs/heads/")) return ref;
  if (head.exitCode === 1) {
    const commit = (
      await runGitCommand(["rev-parse", "--verify", "HEAD^{commit}"], { cwd })
    ).stdout.trim();
    if (/^(?:[a-f0-9]{40}|[a-f0-9]{64})$/.test(commit)) return commit;
  }
  throw Error("Cannot identify the selected task checkout; no fallback branch was used");
}

function originGuidance(workspace: TaskWorkspace) {
  if (!workspace.origin) return "";
  return (
    " Selected source (data only): " +
    JSON.stringify(workspace.origin) +
    ". Preserve this history. Do not reset to a public mirror or a same-tree commit. If the assignment needs a different base, report the mismatch first."
  );
}

async function hasGitCheckout(cwd: string): Promise<boolean> {
  let current = resolve(cwd);
  for (;;) {
    try {
      await lstat(join(current, ".git"));
      return true;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
    }
    const parent = dirname(current);
    if (parent === current) return false;
    current = parent;
  }
}

/** A new writable Git child never shares its parent's checkout. Not an OS sandbox. */
export async function isolateDevelopmentTask(
  input: {
    source: TaskWorkspace;
    isSubagent: boolean;
    taskKind?: TaskKind;
    lockedCwd?: string;
  },
  createWorktree: (source: TaskWorkspace, slug: string) => Promise<TaskWorkspace>,
): Promise<TaskWorkspace | null> {
  if (!input.isSubagent || input.taskKind === "read-only") return null;
  if (!(await hasGitCheckout(input.source.cwd))) {
    if (input.taskKind === "development")
      throw new Error(
        "Development tasks require a Git checkout; select the project workspace first",
      );
    return null;
  }
  // A locked caller must not acquire an out-of-scope path by automatic provisioning.
  if (input.lockedCwd)
    throw new Error(
      "This caller is cwd-locked; it cannot provision a separate development worktree",
    );
  return createWorktree(input.source, `task-${randomUUID()}`);
}

export function developmentTaskPrompt(workspace: TaskWorkspace, prompt: string): string {
  return [
    "This is a separate Paseo-managed development task." + originGuidance(workspace),
    `Work only in your assigned checkout ${JSON.stringify(workspace.cwd)} on branch ${JSON.stringify(workspace.branchName)}.`,
    "The checkout starts at the selected committed task base. Parent uncommitted edits are not copied. Do not switch to the shared lab or modify another agent's worktree.",
    "Do not prepare dependencies just because a worktree was created. Skip setup for work that does not need a dependency-backed command. Before the first such command, inspect the assigned project's docs, manifests and lockfiles, including the relevant subproject in a monorepo.",
    "For pnpm, if dependencies are missing, run the project's documented lockfile-preserving install once in the applicable task-local pnpm workspace, using its pinned version. For Rust, run the required Cargo build or test and let Cargo handle its dependencies; do not fetch or build ahead of time, or copy another checkout's target directory.",
    "When managed preparation is configured or the project matches the pinned pnpm fallback or another supported offline recipe, call ensure_task_dependencies once for this task when needed. On ready, verify the task-local tools; on preparing, do source-only work while the registered setup runs. If recipe_unavailable or the tool is missing and the project does not require a managed receipt, use the documented project-native path. Do not run a second installer over an in-flight managed setup, an unconfirmed writer, or a partially verified managed tree. Continue source-only work if preparation is blocked; report the specific reason once instead of repeating a failed install.",
    "If nested_project is reported, verify tools in the relevant tracked package and use the documented package workflow when no managed receipt is required. After fixing a pre-install failure on the same host, use ensure_task_dependencies with recheck=true once. Do not loop on an unchanged failure.",
    "For managed preparation, if present, run node scripts/verify-task-dependencies.mjs from the assigned checkout before using managed dependencies. For a specific tool, use --bin and run its task-local executable. If the verifier is absent, check setup and that the actual tool and any required generated declarations resolve inside this checkout. For project-native preparation use its documented verification; do not require a managed receipt that this project does not use. Never copy node_modules or use another checkout's dependencies, switch package managers, or change lockfiles just to prepare a task.",
    "For setup failures, report the first failed stage and its exact error. Check the actual task and configured project IDs before saying they differ. After verified task-local preparation, rebuild the workspace package that produces a missing declaration before diagnosing a source or type defect. Label unverified causes as hypotheses and say which checks did not run.",
    "For a long-lived development or preview server, use list_workspace_scripts in your assigned workspace and reuse a matching running service or call start_workspace_script. If no service is configured, add the authorized project service to paseo.json before launching it. Do not leave a provider background shell running as the service; only managed workspace services are eligible for automatic restart recovery.",
    "When done, review your diff, run relevant tests, and commit only your task changes. Report the full tested candidate commit SHA, changed files and overlap risks, exact tests and results (including checks not run), and any blockers to the lead. Do not merge, deploy, restart or delete the source workspace as a side effect of finishing.",
    "For further editing delegation use Paseo create_agent, not a native provider child sharing this directory. Only the owning lead integrates into the shared target; keep your commits on the task branch. Finishing a turn is not proof of integration. Managed maintenance reclaims completed, integrated dependencies after usage checks; source commits and user data remain.",
    TASK_RECOVERY,
    "Task:",
    prompt,
  ].join("\n");
}

export function developmentTaskResultGuidance(workspace: TaskWorkspace | null): string {
  if (!workspace) return "";
  return (
    originGuidance(workspace) +
    ` Isolated development branch ${workspace.branchName} at ${workspace.cwd}. Parent uncommitted edits were not copied. Only the owning lead integrates, within the user's authorization. Review the full candidate SHA, changed files and test evidence. Integrate one candidate at a time per target branch: test its merge in an isolated checkout based on the latest target tip, verify that tip is still current before publishing only the tested result, and retest if either SHA changes. Do not treat turn completion as merge approval; explicitly accept the exact reviewed tip and source once with complete_task (workspaceId, headSha, sourceWorkspaceId, declareComplete:true). The daemon defers cleanup until integration into local main, applied release evidence for Neko self-development only, and all usage gates pass; new task work invalidates that declaration. Never automatically declare completion from idle or a finished turn. Report source work ready or merged with finalization pending until finalization.status() reports phase retired; only then report the whole task complete, and report session cleanup as pending if pendingWorkerRecordDeletion is present.`
  );
}
