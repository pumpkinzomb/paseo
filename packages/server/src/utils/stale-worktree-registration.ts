import { lstat, realpath } from "node:fs/promises";
import path from "node:path";

type GitRunner = (
  args: string[],
  options: { cwd: string; timeout: number },
) => Promise<{ stdout: string }>;

function isLocked(fields: readonly string[]): boolean {
  return fields.some((value) => value === "locked" || value.startsWith("locked "));
}

async function exactRegistration(cwd: string, worktreePath: string, git: GitRunner) {
  const { stdout } = await git(["worktree", "list", "--porcelain", "-z"], { cwd, timeout: 30_000 });
  const records = stdout
    .split("\0\0")
    .filter(Boolean)
    .map((part) => part.split("\0"));
  if (!records.length || records.some((fields) => !fields[0]?.startsWith("worktree ")))
    throw Error("Git worktree registration could not be verified");
  const matches = records
    .map((fields, index) => ({ fields, primary: index === 0 }))
    .filter(({ fields }) => fields[0] === `worktree ${worktreePath}`);
  if (matches.length > 1) throw Error("Git worktree registration is ambiguous");
  return matches[0] ?? null;
}

export async function assertUnheldGitWorktreeRemoval(
  cwd: string,
  worktreePath: string,
  git: GitRunner,
) {
  const record = await exactRegistration(cwd, worktreePath, git);
  if (record?.primary) throw Error("Refusing to remove the primary Git checkout");
  if (record && isLocked(record.fields))
    throw Error(
      "This Git worktree is locked and requires a verified lock-release operation before removal",
    );
}

/** A failed targeted Git remove is not permission to delete the worktree's
 * files. The caller may invoke its owned legacy residual-dir cleanup only
 * after a fresh authoritative inventory shows that exact registration absent. */
export async function removeUnheldGitWorktree(cwd: string, worktreePath: string, git: GitRunner) {
  await assertUnheldGitWorktreeRemoval(cwd, worktreePath, git);
  let cause: unknown;
  try {
    await git(["worktree", "remove", worktreePath, "--force"], { cwd, timeout: 120_000 });
  } catch (error) {
    cause = error;
  }
  if (await exactRegistration(cwd, worktreePath, git))
    throw Error("Git still owns this worktree after removal; its directory was kept", { cause });
}

async function isMissing(target: string): Promise<boolean> {
  try {
    await lstat(target);
    return false;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return true;
    throw error;
  }
}

/** Release just the missing old internal registration of an owned task before
 * restoring it. A repository-wide prune could erase unrelated disconnected
 * external worktree registrations. Never run a force remove or guess a target. */
export async function releaseMissingWorktreeRegistration(
  input: { cwd: string; worktreePath: string; branchName: string },
  git: GitRunner,
): Promise<boolean> {
  const { cwd, worktreePath, branchName } = input;
  if (
    !path.isAbsolute(worktreePath) ||
    path.normalize(worktreePath) !== worktreePath ||
    worktreePath === cwd ||
    worktreePath === "/Volumes" ||
    worktreePath.startsWith("/Volumes/")
  )
    return false;
  const parent = path.dirname(worktreePath);
  // An absent or redirected parent may itself be an unavailable storage root.
  if ((await realpath(parent).catch(() => null)) !== parent || !(await isMissing(worktreePath)))
    return false;

  const registration = await exactRegistration(cwd, worktreePath, git);
  if (!registration || registration.primary) return false;
  const fields = registration.fields;
  if (
    !fields.includes(`branch refs/heads/${branchName}`) ||
    !fields.some((value) => value.startsWith("prunable ")) ||
    isLocked(fields)
  )
    return false;
  if (!(await isMissing(worktreePath)) || (await realpath(parent).catch(() => null)) !== parent)
    return false;

  await git(["worktree", "remove", worktreePath], { cwd, timeout: 30_000 });
  return true;
}
