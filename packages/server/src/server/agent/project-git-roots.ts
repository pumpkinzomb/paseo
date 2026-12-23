import { lstat, readFile, realpath } from "node:fs/promises";
import { join, dirname, basename, resolve } from "node:path";
import type { WorkspaceRegistry } from "../workspace-registry.js";
import { permitsWorkspaceWrite } from "./project-worker-delegation.js";

// Only derive paths from a daemon-owned checkout. Never accept Git paths supplied
// by a model, a saved provider profile or a worktree's .git pointer alone.
async function physical(file: string, kind: "file" | "directory", optional = false) {
  const stat = await lstat(file).catch((error: NodeJS.ErrnoException) => {
    if (optional && error.code === "ENOENT") return null;
    throw error;
  });
  if (!stat) return;
  if (
    (kind === "directory" ? !stat.isDirectory() : !stat.isFile() || stat.nlink !== 1) ||
    (await realpath(file)) !== file
  )
    throw Error("Unexpected Git path");
}
async function line(file: string) {
  await physical(file, "file");
  if ((await lstat(file)).size > 8192) throw Error("Oversized Git pointer");
  return (await readFile(file, "utf8")).trimEnd();
}
async function checkoutRoots(cwd: string, main: string, branch: string) {
  const common = join(main, ".git");
  const marker = join(cwd, ".git");
  const pointer = await line(marker);
  if (!pointer.startsWith("gitdir: ")) return [];
  const dir = resolve(cwd, pointer.slice(8));
  if (
    dirname(dir) !== join(common, "worktrees") ||
    !new RegExp("^" + branch + "[0-9]*$").test(basename(dir))
  )
    return [];
  await physical(dir, "directory");
  if (
    resolve(dir, await line(join(dir, "gitdir"))) !== marker ||
    resolve(dir, await line(join(dir, "commondir"))) !== common ||
    (await line(join(dir, "HEAD"))) !== "ref: refs/heads/" + branch
  )
    return [];
  const ref = join(common, "refs/heads", branch);
  const log = join(common, "logs/refs/heads", branch);
  const objects = join(common, "objects");
  const files = [ref, ref + ".lock", log, join(common, "packed-refs.lock")];
  await Promise.all([
    physical(objects, "directory"),
    physical(dirname(ref), "directory"),
    physical(dirname(log), "directory"),
    ...files.map((f) => physical(f, "file", true)),
  ]);
  return [dir, objects, ...files];
}
export async function projectGitRoots(
  registry: Pick<WorkspaceRegistry, "get">,
  workspaceId: string,
  cwd: string,
  grants: Readonly<Record<string, boolean>> | undefined,
  active: (id: string) => Promise<boolean>,
  managed = false,
): Promise<string[]> {
  try {
    const w = await registry.get(workspaceId);
    if (
      !w ||
      w.workspaceId !== workspaceId ||
      w.archivedAt !== null ||
      w.untrustedSource ||
      !w.isPaseoOwnedWorktree ||
      w.kind !== "worktree" ||
      w.workspacePurpose !== "task" ||
      !w.projectId ||
      !w.parentWorkspaceId ||
      w.cwd !== cwd ||
      w.worktreeRoot !== cwd ||
      !w.mainRepoRoot ||
      !w.branch ||
      !/^task-[a-f0-9-]{36}$/.test(w.branch)
    )
      return [];
    if (!permitsWorkspaceWrite(grants, w.projectId, managed) || !(await active(w.projectId)))
      return [];
    return await checkoutRoots(cwd, w.mainRepoRoot, w.branch);
  } catch {
    return [];
  }
}
