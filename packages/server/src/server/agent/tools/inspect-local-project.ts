import { lstat, readdir, realpath, stat } from "node:fs/promises";
import { sep, join } from "node:path";
import { runGitCommand } from "../../../utils/run-git-command.js";
import { PaseoToolInputError } from "./types.js";

const ignored = new Set([
  "node_modules",
  ".git",
  "dist",
  ".next",
  "target",
  "__pycache__",
  ".dev",
  ".lab",
  "build",
  "coverage",
]);
const exactLeaf = /^(?!\.)(?!.*[\\/])[\p{L}\p{N} _.-]{1,120}$/u;
export async function inspectLocalProject(input: {
  workspacesRoot: string;
  project: string;
  signal?: AbortSignal;
  maxEntries?: number;
}) {
  if (!exactLeaf.test(input.project) || input.project !== input.project.trim())
    throw new PaseoToolInputError("Choose one exact project folder name, not a path.");
  const max = Math.min(Math.max(input.maxEntries ?? 60, 1), 120);
  let root: string;
  let project: string;
  try {
    root = await realpath(input.workspacesRoot);
    const requested = join(root, input.project);
    if (!(await lstat(requested)).isDirectory()) throw Error("not a project folder");
    project = await realpath(requested);
    if (!project.startsWith(root + sep) || !(await stat(project)).isDirectory())
      throw Error("outside project area");
  } catch {
    throw new PaseoToolInputError(
      "That exact project folder could not be opened under local workspaces.",
    );
  }
  const paths: string[] = [];
  const queue = [{ path: project, relative: "", depth: 0 }];
  let truncated = false;
  let bytes = 0;
  let examined = 0;
  while (queue.length && paths.length < max && examined < 240) {
    input.signal?.throwIfAborted();
    const next = queue.shift()!;
    let entries;
    try {
      entries = await readdir(next.path, { withFileTypes: true });
    } catch {
      continue;
    }
    examined += 1;
    entries.sort((a, b) => a.name.localeCompare(b.name));
    for (const e of entries) {
      if (e.name.startsWith(".") || ignored.has(e.name) || e.isSymbolicLink()) continue;
      const relative = next.relative ? next.relative + "/" + e.name : e.name;
      const cost = Buffer.byteLength(relative, "utf8") + 8;
      if (paths.length >= max || bytes + cost >= 4200) {
        truncated = true;
        break;
      }
      bytes += cost;
      if (e.isDirectory()) {
        paths.push(relative + "/");
        if (next.depth < 2 && queue.length < 120)
          queue.push({ path: join(next.path, e.name), relative, depth: next.depth + 1 });
        else truncated = true;
      } else if (e.isFile()) paths.push(relative);
    }
  }
  const git = await (async () => {
    const metadata = await lstat(join(project, ".git")).catch(() => null);
    if (!metadata) return { kind: "not_git" as const };
    if (!metadata.isDirectory()) return { kind: "unavailable" as const };
    const args = [
      "--no-optional-locks",
      "--no-pager",
      "-c",
      "core.fsmonitor=false",
      "-c",
      "core.untrackedCache=false",
      "status",
      "--porcelain=v1",
      "--branch",
      "--untracked-files=no",
      "--ignore-submodules=all",
    ];
    try {
      input.signal?.throwIfAborted();
      const result = await runGitCommand(args, {
        cwd: project,
        timeout: 3500,
        maxOutputBytes: 4500,
        envOverlay: { GIT_OPTIONAL_LOCKS: "0", GIT_TERMINAL_PROMPT: "0", GIT_NO_LAZY_FETCH: "1" },
      });
      if (result.exitCode !== 0) return { kind: "unavailable" as const };
      const [branch, ...changes] = result.stdout.trimEnd().split("\n");
      return {
        kind: "git" as const,
        branch,
        trackedChanges: changes.length,
        truncated: result.truncated,
      };
    } catch {
      return { kind: "unavailable" as const };
    }
  })();
  input.signal?.throwIfAborted();
  return { project: input.project, paths, truncated: truncated || queue.length > 0, git };
}
