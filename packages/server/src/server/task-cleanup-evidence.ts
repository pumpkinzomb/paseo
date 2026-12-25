import { taskIntegrationRef } from "../utils/worktree-base-ref.js";
import { createHash } from "node:crypto";
import { lstat } from "node:fs/promises";
import path from "node:path";
import type { PersistedWorkspaceRecord } from "./workspace-registry.js";
import { runGitCommand } from "../utils/run-git-command.js";

function digest(value: unknown) {
  return createHash("sha256").update(JSON.stringify(value)).digest("hex");
}
function scopeFields(record: PersistedWorkspaceRecord) {
  const {
    taskFinalization: _journal,
    taskCompletion: _completion,
    taskCompletionReview: _review,
    updatedAt: _updated,
    ...scope
  } = record;
  return scope;
}
export function revision(record: PersistedWorkspaceRecord) {
  return digest(scopeFields(record));
}
export function matchesCompletionScope(record: PersistedWorkspaceRecord, expected: string) {
  if (revision(record) === expected) return true;
  // v0.21 worktrees predate owned directories. Only the new false default
  // may be omitted, never a change of ownership or any other field.
  if (
    record.kind !== "worktree" ||
    !record.isPaseoOwnedWorktree ||
    record.isPaseoOwnedDirectory !== false
  )
    return false;
  const { isPaseoOwnedDirectory: _default, ...legacy } = scopeFields(record);
  return digest(legacy) === expected;
}

export function legacyReview(record: PersistedWorkspaceRecord, head: string, sourceId: string) {
  const intent = record.taskCompletion;
  return (
    intent?.state === "invalidated" &&
    intent.reason === "Completion scope changed; declare the reviewed task again" &&
    intent.task.headSha === head &&
    intent.task.sourceWorkspaceId === sourceId &&
    record.developmentEvidence?.id === intent.task.evidenceId &&
    revision(record) !== intent.scopeRevision &&
    matchesCompletionScope(record, intent.scopeRevision)
  );
}

// Only an exact, ordinary, non-executable untracked file can match a retained Git blob.
// Re-read local main on every inventory, including the last check before retirement.
export async function retainedTaskConfig(root: string, signal?: AbortSignal) {
  const read = async (...args: string[]) => {
    signal?.throwIfAborted();
    const result = await runGitCommand(["--no-optional-locks", "--no-replace-objects", ...args], {
      cwd: root,
      timeout: 5000,
      maxOutputBytes: 65536,
      envOverlay: { GIT_NO_LAZY_FETCH: "1", GIT_TERMINAL_PROMPT: "0" },
    });
    if (result.exitCode !== 0 || result.stderr || result.signal || result.truncated)
      throw Error("Config proof unavailable");
    return result.stdout.trim();
  };
  try {
    const stat = await lstat(path.join(root, "paseo.json"));
    if (!stat.isFile() || stat.nlink !== 1 || stat.size > 1048576 || stat.mode & 0o111) return;
    const blob = await read("hash-object", "--no-filters", "--", "paseo.json");
    if (!/^(?:[a-f0-9]{40}|[a-f0-9]{64})$/.test(blob)) return;
    const main = await taskIntegrationRef(root);
    if (
      (await read("ls-tree", main, "--", "paseo.json")) ===
      "100644 blob " + blob + "\tpaseo.json"
    )
      return { blob, config: "current_main" as const };
    const history = await read(
      "log",
      "-128",
      "--format=",
      "--raw",
      "--no-abbrev",
      "--no-renames",
      "--no-ext-diff",
      "--no-textconv",
      main,
      "--",
      "paseo.json",
    );
    if (
      history
        .split("\n")
        .some(
          (line) =>
            /^:[0-7]{6} 100644 [0-9a-f]+ /.test(line) &&
            line.split(" ")[3] === blob &&
            line.endsWith("\tpaseo.json"),
        )
    )
      return { blob, config: "main_history" as const };
  } catch {
    signal?.throwIfAborted();
    // A missing ref or an incomplete history is never evidence of a copy.
  }
  return undefined;
}
