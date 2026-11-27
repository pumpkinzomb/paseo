import { lstat, realpath } from "node:fs/promises";
import path from "node:path";
import type {
  ExternalProjectPlacement,
  PinnedExternalTaskPlacement,
} from "./project-worktree-volume.js";

const baseLockReason = "Paseo managed external storage";
function lockReason(nonce?: string): string {
  if (nonce === undefined) return baseLockReason;
  if (!/^[0-9a-f-]{36}$/.test(nonce)) throw Error("Invalid external worktree ownership nonce");
  return baseLockReason + " " + nonce;
}
export type ExternalTaskGitRunner = (
  args: string[],
  options: { cwd: string; timeout: number },
) => Promise<{ stdout: string }>;

export interface ExternalTaskEnrollmentInput {
  placement: ExternalProjectPlacement;
  /** Derived hashed project directory; already created on the selected volume. */
  projectParent: string;
  /** Trusted exact primary repository root and common Git directory. */
  repository: string;
  commonGitDir: string;
  slug: string;
  branch: string;
  /** Exact approved base commit, not an arbitrary revspec or system command. */
  baseCommit: string;
  ownershipNonce?: string;
}

async function assertMissing(target: string) {
  try {
    await lstat(target);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return;
    throw error;
  }
  throw Error("Selected external worktree path already exists");
}

async function verifyEnrollment(
  placement: ExternalProjectPlacement,
  projectParent: string,
  worktreeRoot: string,
  repository: string,
  branch: string,
  commit: string | null,
  reason: string,
  git: ExternalTaskGitRunner,
) {
  await placement.assertCurrent(projectParent, worktreeRoot);
  const { stdout } = await git(["worktree", "list", "--porcelain", "-z"], {
    cwd: repository,
    timeout: 15_000,
  });
  const matches = stdout
    .split("\0\0")
    .map((record) => record.split("\0"))
    .filter((fields) => fields[0] === `worktree ${worktreeRoot}`);
  if (
    matches.length !== 1 ||
    !matches[0]!.includes(`locked ${reason}`) ||
    !matches[0]!.includes(`branch refs/heads/${branch}`) ||
    (commit !== null && !matches[0]!.includes(`HEAD ${commit}`))
  )
    throw Error("Git did not report the exact locked worktree registration");
  await placement.assertCurrent(projectParent, worktreeRoot);
}

/** Isolated enrollment seam. Never reselect or fall back here. Git creates
 * and locks the registration in one operation, not a separate late lock. The
 * caller must still persist the returned pin and bind verified dependencies
 * before allowing the workspace to run. */
export async function enrollExternalTaskWorktree(
  input: ExternalTaskEnrollmentInput,
  git: ExternalTaskGitRunner,
): Promise<PinnedExternalTaskPlacement> {
  const { placement, projectParent, repository, commonGitDir, slug, branch, baseCommit } = input;
  if (
    !/^[A-Za-z0-9][A-Za-z0-9._-]{0,99}$/.test(slug) ||
    !/^[a-f0-9]{40}([a-f0-9]{24})?$/.test(baseCommit) ||
    !branch ||
    branch.startsWith("-") ||
    branch.length > 256
  )
    throw Error("Invalid external worktree identity");
  if (
    !path.isAbsolute(repository) ||
    !path.isAbsolute(commonGitDir) ||
    path.join(repository, ".git") !== commonGitDir ||
    (await realpath(repository)) !== repository ||
    (await realpath(commonGitDir)) !== commonGitDir ||
    !(await lstat(commonGitDir)).isDirectory()
  )
    throw Error("External worktree requires the exact physical primary Git repository");

  const gitOptions = { cwd: repository, timeout: 15_000 };
  const info = await git(
    ["rev-parse", "--path-format=absolute", "--git-common-dir", "--show-toplevel"],
    gitOptions,
  );
  if (info.stdout.trimEnd() !== `${commonGitDir}\n${repository}`)
    throw Error("Primary repository identity changed");
  await git(["check-ref-format", `refs/heads/${branch}`], gitOptions);
  const resolved = await git(["rev-parse", "--verify", `${baseCommit}^{commit}`], gitOptions);
  if (resolved.stdout.trim() !== baseCommit) throw Error("The selected base commit changed");

  const worktreeRoot = path.join(projectParent, slug);
  const reason = lockReason(input.ownershipNonce);
  await placement.assertCurrent(projectParent);
  await assertMissing(worktreeRoot);
  await placement.assertCurrent(projectParent);
  try {
    // Spawn inside the exact verified parent with a simple relative child.
    // Do not mkdir or use the internal working directory for this dispatch.
    await git(
      [
        `--git-dir=${commonGitDir}`,
        `--work-tree=${repository}`,
        "worktree",
        "add",
        "--lock",
        "--reason",
        reason,
        "-b",
        branch,
        "--",
        slug,
        baseCommit,
      ],
      { cwd: projectParent, timeout: 120_000 },
    );
    await verifyEnrollment(
      placement,
      projectParent,
      worktreeRoot,
      repository,
      branch,
      baseCommit,
      reason,
      git,
    );
  } catch (cause) {
    // After dispatch, failed or uncertain proof must not unlock, prune, delete
    // or retry elsewhere. The caller can inspect exact registration on reconnect.
    throw Error(
      "External worktree enrollment could not be verified; reconnect or review the exact locked registration before retrying",
      { cause },
    );
  }
  return { storage: { ...placement.profile }, projectParent, worktreeRoot };
}

/** Re-attest an exact recorded lock and source commit without creating anything. */
export async function inspectEnrolledExternalTaskWorktree(
  input: ExternalTaskEnrollmentInput,
  git: ExternalTaskGitRunner,
): Promise<PinnedExternalTaskPlacement> {
  const { placement, projectParent, repository, slug, branch, baseCommit } = input;
  const worktreeRoot = path.join(projectParent, slug);
  const reason = lockReason(input.ownershipNonce);
  await verifyEnrollment(
    placement,
    projectParent,
    worktreeRoot,
    repository,
    branch,
    baseCommit,
    reason,
    git,
  );
  return { storage: { ...placement.profile }, projectParent, worktreeRoot };
}

/** Read-only lifecycle proof. A retained task may have legitimately advanced its branch. */
export async function inspectRetainedExternalTaskWorktree(
  input: ExternalTaskEnrollmentInput,
  git: ExternalTaskGitRunner,
): Promise<{ ino: string }> {
  const { placement, projectParent, repository, commonGitDir, slug, branch } = input;
  const root = path.join(projectParent, slug);
  await placement.assertCurrent(projectParent, root);
  const { stdout } = await git(
    ["rev-parse", "--path-format=absolute", "--git-common-dir", "--show-toplevel"],
    { cwd: root, timeout: 15_000 },
  );
  if (stdout.trimEnd() !== `${commonGitDir}\n${root}`)
    throw Error("External task no longer uses the exact registered Git worktree");
  await verifyEnrollment(
    placement,
    projectParent,
    root,
    repository,
    branch,
    null,
    lockReason(input.ownershipNonce),
    git,
  );
  const identity = await readRetainedRootIdentity(root);
  await placement.assertCurrent(projectParent, root);
  return identity;
}

export async function readRetainedRootIdentity(root: string) {
  const observed = await lstat(root, { bigint: true });
  if (!observed.isDirectory() || (await realpath(root)) !== root)
    throw Error("External task checkout is not a physical directory");
  // Device numbers can change on genuine reattachment. The surrounding
  // native placement check binds the current device to the durable APFS UUID.
  return { ino: observed.ino.toString() };
}
