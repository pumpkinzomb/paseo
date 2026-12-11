import { realpath } from "node:fs/promises";
import { z } from "zod";
import { runGitCommand, type RunGitCommand } from "../../../utils/run-git-command.js";
import type { PersistedWorkspaceRecord } from "../../workspace-registry.js";

export const cleanupSha = z.string().regex(/^(?:[a-f0-9]{40}|[a-f0-9]{64})$/);
export const cleanupStatuses = [
  "merged_clean",
  "not_proven_merged",
  "dirty",
  "busy",
  "protected",
  "base_unavailable",
  "checkout_unavailable",
] as const;

export const cleanupCandidate = z.object({
  workspaceId: z.string(),
  title: z.string(),
  status: z.enum(cleanupStatuses),
  baseRef: z.string().nullable(),
  baseSha: cleanupSha.nullable(),
  headSha: cleanupSha.nullable(),
});

type Candidate = z.infer<typeof cleanupCandidate>;
type RecordForCleanup = Pick<
  PersistedWorkspaceRecord,
  | "workspaceId"
  | "projectId"
  | "archivedAt"
  | "kind"
  | "displayName"
  | "title"
  | "cwd"
  | "worktreeRoot"
  | "baseBranch"
  | "branch"
  | "workspacePurpose"
  | "isPaseoOwnedWorktree"
  | "untrustedSource"
  | "background"
>;
export function isCleanupTask(workspace: RecordForCleanup, source: RecordForCleanup): boolean {
  if (
    workspace.workspaceId === source.workspaceId ||
    workspace.projectId !== source.projectId ||
    workspace.archivedAt !== null ||
    workspace.kind !== "worktree" ||
    workspace.untrustedSource ||
    workspace.background
  )
    return false;
  // New managed task rows carry their purpose. Old rows also need the explicit
  // registered worktree owner; a title or a task-looking branch is not authority.
  return (
    workspace.workspacePurpose === "task" ||
    (!workspace.workspacePurpose &&
      workspace.isPaseoOwnedWorktree &&
      workspace.branch?.startsWith("task-") === true)
  );
}

function trackingBase(registeredBase: string | null): string | null {
  if (!registeredBase || registeredBase === "main" || registeredBase === "refs/heads/main") {
    return "refs/remotes/origin/main";
  }
  return /^refs\/remotes\/[A-Za-z0-9][A-Za-z0-9._/-]+$/.test(registeredBase)
    ? registeredBase
    : null;
}

function createGitRead(git: RunGitCommand, signal?: AbortSignal) {
  const read = (cwd: string, args: string[], acceptExitCodes?: number[]) => {
    signal?.throwIfAborted();
    return git(["--no-optional-locks", "--no-replace-objects", ...args], {
      cwd,
      timeout: 5_000,
      maxOutputBytes: 64 * 1024,
      envOverlay: { GIT_OPTIONAL_LOCKS: "0", GIT_TERMINAL_PROMPT: "0", GIT_NO_LAZY_FETCH: "1" },
      acceptExitCodes,
    });
  };
  const value = async (cwd: string, ...args: string[]) => {
    const reply = await read(cwd, args);
    if (reply.truncated || reply.stderr || reply.exitCode !== 0) throw Error("Git read failed");
    return reply.stdout.trim();
  };
  return { read, value };
}

async function hasSameCheckoutRepository(
  worktree: string,
  source: string,
  value: ReturnType<typeof createGitRead>["value"],
): Promise<boolean> {
  if (source === worktree) return false;
  const [root, taskCommon, sourceCommon] = await Promise.all([
    value(worktree, "rev-parse", "--show-toplevel"),
    value(worktree, "rev-parse", "--path-format=absolute", "--git-common-dir"),
    value(source, "rev-parse", "--path-format=absolute", "--git-common-dir"),
  ]);
  return (
    (await realpath(root)) === worktree &&
    (await realpath(taskCommon)) === (await realpath(sourceCommon))
  );
}

async function applyMergeEvidence(
  candidate: Candidate,
  worktree: string,
  { read, value }: ReturnType<typeof createGitRead>,
  signal?: AbortSignal,
): Promise<Candidate> {
  const baseRef = candidate.baseRef;
  if (!baseRef || !candidate.headSha) return { ...candidate, status: "base_unavailable" };
  let baseSha: string;
  try {
    baseSha = cleanupSha.parse(
      await value(worktree, "rev-parse", "--verify", baseRef + "^{commit}"),
    );
  } catch {
    signal?.throwIfAborted();
    return { ...candidate, status: "base_unavailable" };
  }
  const ancestry = await read(
    worktree,
    ["merge-base", "--is-ancestor", candidate.headSha, baseSha],
    [0, 1],
  );
  if (ancestry.stderr || ancestry.truncated || ancestry.signal || ancestry.exitCode === null) {
    return { ...candidate, baseSha, status: "checkout_unavailable" };
  }
  return {
    ...candidate,
    baseSha,
    status: ancestry.exitCode === 0 ? "merged_clean" : "not_proven_merged",
  };
}

export async function inspectCleanupCandidate(input: {
  workspace: RecordForCleanup;
  source: RecordForCleanup;
  getRuntimeStatus: (workspace: RecordForCleanup) => Promise<"idle" | "busy" | "protected">;
  signal?: AbortSignal;
  git?: RunGitCommand;
}): Promise<Candidate> {
  const { workspace, source, getRuntimeStatus, signal, git = runGitCommand } = input;
  const result: Candidate = {
    workspaceId: workspace.workspaceId,
    title: workspace.title ?? workspace.displayName,
    status: "protected",
    baseRef: null,
    baseSha: null,
    headSha: null,
  };
  if (!isCleanupTask(workspace, source)) return result;
  try {
    signal?.throwIfAborted();
    const runtime = await getRuntimeStatus(workspace);
    if (runtime !== "idle") return { ...result, status: runtime };
    const [worktree, sourcePath] = await Promise.all([
      realpath(workspace.worktreeRoot ?? workspace.cwd),
      realpath(source.worktreeRoot ?? source.cwd),
    ]);
    const reader = createGitRead(git, signal);
    if (!(await hasSameCheckoutRepository(worktree, sourcePath, reader.value))) return result;
    const status = await reader.read(worktree, [
      "status",
      "--porcelain=v1",
      "-z",
      "--untracked-files=normal",
      "--ignore-submodules=none",
    ]);
    if (status.stderr || status.signal || status.exitCode !== 0)
      return { ...result, status: "checkout_unavailable" };
    if (status.truncated || status.stdout) return { ...result, status: "dirty" };
    const headSha = cleanupSha.parse(
      await reader.value(worktree, "rev-parse", "--verify", "HEAD^{commit}"),
    );
    return await applyMergeEvidence(
      { ...result, headSha, baseRef: trackingBase(workspace.baseBranch) },
      worktree,
      reader,
      signal,
    );
  } catch {
    signal?.throwIfAborted();
    return { ...result, status: "checkout_unavailable" };
  }
}
