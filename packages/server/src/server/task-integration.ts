import { lstat } from "node:fs/promises";
import type { ArchiveDependencies } from "./workspace-archive-service.js";
import { taskIntegrationRef } from "../utils/worktree-base-ref.js";
import type { PersistedWorkspaceRecord } from "./workspace-registry.js";
import { runGitCommand } from "../utils/run-git-command.js";

const sha = /^(?:[a-f0-9]{40}|[a-f0-9]{64})$/;
async function read(cwd: string, args: string[], signal?: AbortSignal) {
  signal?.throwIfAborted();
  const r = await runGitCommand(["--no-replace-objects", ...args], {
    cwd,
    timeout: 5000,
    maxOutputBytes: 4 * 1024 * 1024,
    envOverlay: { GIT_OPTIONAL_LOCKS: "0", GIT_NO_LAZY_FETCH: "1", GIT_TERMINAL_PROMPT: "0" },
  });
  if (r.truncated || r.stderr || r.signal || r.exitCode !== 0)
    throw Error("Incomplete task integration evidence");
  return r.stdout;
}

// Only exact linear replays qualify. Raw diffs pin paths, old/new blob IDs and
// file modes including binary changes. Do not infer completion from git cherry,
// commit subjects, whitespace-insensitive patches or the resulting tree alone.
export async function exactTaskReplay(
  cwd: string,
  head: string,
  target: string,
  signal?: AbortSignal,
) {
  if (!sha.test(head) || !sha.test(target) || head === target) return false;
  const bases = (await read(cwd, ["merge-base", "--all", head, target], signal)).trim();
  if (!sha.test(bases) || bases === head || bases === target) return false;
  async function changes(tip: string, limit: number) {
    const raw = await read(
      cwd,
      [
        "-c",
        "core.quotePath=true",
        "log",
        "--no-color",
        "--no-decorate",
        "--no-notes",
        "--no-show-signature",
        "--first-parent",
        "--no-renames",
        "--no-ext-diff",
        "--no-textconv",
        "--ignore-submodules=none",
        "--raw",
        "--no-abbrev",
        "--format=@%H %P",
        "--max-count=" + limit,
        bases + ".." + tip,
        "--",
      ],
      signal,
    );
    return raw
      .split(/^@/m)
      .slice(1)
      .map((entry) => {
        const [line, ...lines] = entry.split("\n");
        const [id, parent, ...others] = line.split(" ");
        const diff = lines.filter(Boolean);
        return {
          id,
          parent,
          key:
            sha.test(id) &&
            sha.test(parent) &&
            !others.length &&
            diff.length &&
            diff.every((x) => x.startsWith(":") && !x.includes("\ufffd"))
              ? diff.join("\n")
              : null,
        };
      });
  }
  const task = await changes(head, 65);
  if (!task.length || task.length > 64 || task.at(-1)?.parent !== bases || task.some((x) => !x.key))
    return false;
  const main = await changes(target, 512);
  return main.some((_, i) => task.every((entry, j) => entry.key === main[i + j]?.key));
}

export async function taskIntegration(
  cwd: string,
  head: string,
  ref: string,
  allowReplay: boolean,
) {
  const target = (await read(cwd, ["rev-parse", "--verify", ref + "^{commit}"])).trim();
  if (!sha.test(head) || !sha.test(target)) throw Error("Task integration commit unavailable");
  const r = await runGitCommand(
    ["--no-replace-objects", "merge-base", "--is-ancestor", head, target],
    { cwd, acceptExitCodes: [0, 1] },
  );
  if (r.exitCode === 0) return "ancestor";
  if (r.exitCode === 1 && allowReplay && (await exactTaskReplay(cwd, head, target)))
    return "replay";
  throw Error("Task Git check failed: merge-base");
}

// For signed releases the applied revision must itself contain the task.
// Pin the local integration ref and task tip in one compare-and-delete transaction.
export async function removeIntegratedBranch(
  cwd: string,
  branch: string,
  head: string,
  standaloneTip?: string,
  applied?: string,
) {
  const integration = await taskIntegrationRef(cwd);
  const ref = "refs/heads/" + branch;
  const tip = (await read(cwd, ["rev-parse", "--verify", integration + "^{commit}"])).trim();
  if (
    !sha.test(tip) ||
    !sha.test(head) ||
    ref === integration ||
    !branch ||
    branch === "main" ||
    (standaloneTip && tip !== standaloneTip) ||
    (await read(cwd, ["symbolic-ref", "HEAD"])).trim() !== integration
  )
    throw Error("Task integration changed");
  await read(cwd, ["check-ref-format", ref]);
  await taskIntegration(cwd, head, tip, !!standaloneTip);
  if (applied && !standaloneTip) await taskIntegration(cwd, head, applied, false);
  if ((await read(cwd, ["worktree", "list", "--porcelain"])).split("\n").includes("branch " + ref))
    throw Error("Task branch checked out again");
  const result = await runGitCommand(["update-ref", "--no-deref", "--stdin"], {
    cwd,
    input: "verify " + integration + " " + tip + "\ndelete " + ref + " " + head + "\n",
  });
  if (result.exitCode !== 0 || result.signal)
    throw Error("Task branch or integration changed during cleanup");
}

// Ordinary archive can run without a finalization receipt. Capture the actual
// checkout before disposal. Never infer ownership from a branch name alone.
async function manualTaskBranch(record: PersistedWorkspaceRecord) {
  const { mainRepoRoot: cwd, worktreeRoot: root, branch } = record;
  if (
    !cwd ||
    !root ||
    !branch?.startsWith("task-") ||
    record.kind !== "worktree" ||
    !record.isPaseoOwnedWorktree ||
    record.workspacePurpose !== "task" ||
    !record.creatorAgent ||
    !record.parentWorkspaceId ||
    record.untrustedSource ||
    record.background ||
    record.worktreeManagerPluginId ||
    record.taskFinalization?.phase === "archiving"
  )
    return null;
  const head = (await read(root, ["rev-parse", "--verify", "HEAD"])).trim();
  if (
    !sha.test(head) ||
    !(await read(cwd, ["worktree", "list", "--porcelain", "-z"]))
      .split("\0\0")
      .some(
        (entry) =>
          entry.split("\0").slice(0, 3).join("\0") ===
          "worktree " + root + "\0HEAD " + head + "\0branch refs/heads/" + branch,
      )
  )
    return null;
  const integration = await taskIntegrationRef(cwd);
  const tip = (await read(cwd, ["rev-parse", "--verify", integration + "^{commit}"])).trim();
  if (
    !sha.test(tip) ||
    (await read(cwd, [
      "ls-tree",
      "--name-only",
      tip,
      "--",
      "scripts/prepare-managed-local-release.mjs",
    ]))
  )
    return null;
  await taskIntegration(cwd, head, tip, true);
  return { source: cwd, root, branch, head, tip };
}

type BranchRegistry = NonNullable<ArchiveDependencies["branchRegistry"]>;

// Journal only verified task tips. An interrupted disposal that left a checkout
// never authorizes removal of that directory or of a newly reused branch.
export async function stageBranchRemoval(
  deps: Pick<ArchiveDependencies, "branchRegistry" | "getWorkspace">,
  ids: readonly string[],
  path: string,
) {
  if (ids.length !== 1) return null;
  const id = ids[0];
  const registry = deps.branchRegistry;
  const record = registry ? await registry.get(id) : await deps.getWorkspace?.(id);
  if (!record?.archivedAt || record.worktreeRoot !== path) return null;
  const planned = await manualTaskBranch(record);
  if (!planned) return null;
  if (!registry)
    return () => removeIntegratedBranch(planned.source, planned.branch, planned.head, planned.tip);
  const journal = {
    ...planned,
    archivedAt: record.archivedAt,
    retryAfter: Date.now() + 60000,
    attempts: 0,
  };
  await registry.update(id, (current) => {
    if (
      current.archivedAt !== record.archivedAt ||
      current.branch !== planned.branch ||
      current.mainRepoRoot !== planned.source ||
      current.worktreeRoot !== path
    )
      throw Error("Archive changed");
    return { ...current, pendingTaskBranch: journal };
  });
  return () => resumeBranchRemoval(registry, id, Date.now());
}

export async function resumeBranchRemoval(registry: BranchRegistry, id: string, now: number) {
  const record = await registry.get(id);
  const job = record?.pendingTaskBranch;
  if (!job) return;
  const { source, root, branch, head, tip } = job;
  let retry = false;
  try {
    if (
      record.archivedAt !== job.archivedAt ||
      record.branch !== branch ||
      record.mainRepoRoot !== source ||
      record.worktreeRoot !== root ||
      record.workspacePurpose !== "task" ||
      !record.isPaseoOwnedWorktree ||
      !branch.startsWith("task-") ||
      record.untrustedSource ||
      !sha.test(tip)
    )
      return;
    const absent = await lstat(root).then(
      () => false,
      (err: NodeJS.ErrnoException) => {
        if (err.code === "ENOENT") return true;
        throw err;
      },
    );
    if (!absent) return;
    const current = (
      await read(source, [
        "for-each-ref",
        "--format=%(objectname)%(symref)",
        "refs/heads/" + branch,
      ])
    ).trim();
    if (current !== head) return;
    await removeIntegratedBranch(source, branch, head, tip);
  } catch (err) {
    retry = job.attempts < 3;
    throw err;
  } finally {
    await registry.update(id, (current) => {
      const pending = current.pendingTaskBranch;
      if (
        !pending ||
        pending.archivedAt !== job.archivedAt ||
        pending.head !== head ||
        pending.attempts !== job.attempts
      )
        return current;
      return {
        ...current,
        pendingTaskBranch: retry
          ? { ...job, attempts: job.attempts + 1, retryAfter: now + 60000 * 2 ** job.attempts }
          : undefined,
      };
    });
  }
}
