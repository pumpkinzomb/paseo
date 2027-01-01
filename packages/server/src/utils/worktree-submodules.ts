import { join } from "path";
import { stat, readdir, readFile } from "fs/promises";
import { runGitCommand } from "./run-git-command.js";
import { parseGitRevParsePath } from "./git-rev-parse-path.js";
import { pathExists, READ_ONLY_GIT_ENV } from "./worktree-io.js";
// Each worktree has its own copy of a submodule's repository, so removing the worktree also
// removes the commits that were only made there.
export async function countUnpushedSubmoduleCommits(checkoutPath: string): Promise<number> {
  const { stdout } = await runGitCommand(["rev-parse", "--absolute-git-dir"], {
    cwd: checkoutPath,
    envOverlay: READ_ONLY_GIT_ENV,
  });
  const checkoutGitDir = parseGitRevParsePath(stdout);
  if (!checkoutGitDir) throw new Error("Git could not locate the repository of the worktree.");
  // Find every repository before starting a count. A count that fails while the search is still
  // running would be an unhandled rejection, and that ends the daemon.
  const gitDirs: string[] = [];
  // Includes submodules that are not checked out, as after `git submodule deinit`.
  for await (const gitDir of storedSubmoduleRepositories(join(checkoutGitDir, "modules"))) {
    gitDirs.push(gitDir);
  }
  for await (const gitDir of embeddedRepositories(checkoutPath)) gitDirs.push(gitDir);
  const counts = await Promise.all(gitDirs.map(countUnpushedCommits));
  return counts.reduce((total, count) => total + count, 0);
}

// A repository that was added in place keeps its Git directory in its own folder. It may be
// missing from .gitmodules, and `git submodule` fails for the whole checkout then.
async function* embeddedRepositories(checkoutPath: string): AsyncGenerator<string> {
  const { stdout } = await runGitCommand(["ls-files", "--stage", "-z"], {
    cwd: checkoutPath,
    envOverlay: READ_ONLY_GIT_ENV,
    // The default would cut the list short at about 200,000 files.
    maxOutputBytes: 256 * 1024 * 1024,
  });
  for (const entry of stdout.split("\0")) {
    if (!entry.startsWith("160000 ")) continue;
    const path = join(checkoutPath, entry.slice(entry.indexOf("\t") + 1));
    const gitPath = join(path, ".git");
    if (!(await pathExists(gitPath))) continue;
    if ((await stat(gitPath)).isDirectory()) yield gitPath;
    yield* embeddedRepositories(path);
  }
}

// A submodule name can contain slashes, and a submodule can have submodules of its own.
async function* storedSubmoduleRepositories(modulesPath: string): AsyncGenerator<string> {
  if (!(await pathExists(modulesPath))) return;
  for (const entry of await readdir(modulesPath, { withFileTypes: true })) {
    if (!entry.isDirectory()) continue;
    const path = join(modulesPath, entry.name);
    if (await pathExists(join(path, "HEAD"))) {
      yield path;
      yield* storedSubmoduleRepositories(join(path, "modules"));
    } else {
      yield* storedSubmoduleRepositories(path);
    }
  }
}

// These reflog entries only move to a commit that exists already. The others made their commit.
const MOVES_TO_EXISTING_COMMIT = /^(?:branch|checkout|clone|fetch|reset):/i;

async function countUnpushedCommits(gitDir: string): Promise<number> {
  const git = async (args: string[], options?: { input?: string; acceptExitCodes?: number[] }) => {
    const { stdout } = await runGitCommand(
      // The checkout may be gone, as after `git rm`, and Git refuses to run without it.
      [`--git-dir=${gitDir}`, `--work-tree=${gitDir}`, ...args],
      { cwd: gitDir, envOverlay: READ_ONLY_GIT_ENV, ...options },
    );
    return stdout.split(/\r?\n/).filter(Boolean);
  };
  const readReflog = async (...refs: string[]) =>
    (await git(["log", "--walk-reflogs", "--format=%H %gs", ...refs])).map((entry) => {
      const separator = entry.indexOf(" ");
      return { commit: entry.slice(0, separator), action: entry.slice(separator + 1) };
    });

  // HEAD has no commit yet when the submodule was added from an empty repository.
  const head = await git(["rev-parse", "--quiet", "--verify", "HEAD"], {
    acceptExitCodes: [0, 1],
  });
  const headReflog = head.length > 0 ? await readReflog("HEAD") : [];
  const reflog = [...headReflog, ...(await readReflog("--branches", "--glob=refs/stas[h]"))];
  const madeHere = new Set(
    // The stash tip survives reflog expiry. Count the stash once, without its index parent.
    await git(["for-each-ref", "--format=%(objectname)", "refs/stash"]),
  );
  for (const { commit, action } of reflog) {
    if (!MOVES_TO_EXISTING_COMMIT.test(action)) {
      madeHere.add(commit);
    }
  }

  // Git can fetch a pinned commit that no remote branch has. It must not count as made here.
  const shallowPath = join(gitDir, "shallow");
  const fetched = (await pathExists(shallowPath))
    ? (await readFile(shallowPath, "utf8")).split(/\r?\n/).filter(Boolean)
    : [];
  // Entries expire oldest first. While the clone is still there, no commit made since is missing,
  // so whatever was only moved to came from the remote.
  const reflogIsComplete = headReflog.at(-1)?.action.startsWith("clone:") ?? false;
  if (reflogIsComplete) {
    fetched.push(...reflog.map(({ commit }) => commit).filter((commit) => !madeHere.has(commit)));
  }

  const lines = (commits: Iterable<string>, prefix = "") =>
    Array.from(commits, (commit) => `${prefix}${commit}\n`).join("");
  const [unpushed, reachable] = await Promise.all([
    git(["rev-list", "--ignore-missing", "--stdin", "--not", "--remotes"], {
      input: lines(madeHere),
    }),
    // Without a complete reflog, this finds the commits that a branch, a tag or the checkout still has.
    git(
      [
        "rev-list",
        "--ignore-missing",
        "--stdin",
        ...head,
        "--branches",
        ...(reflogIsComplete ? [] : ["--tags"]),
        "--not",
        "--remotes",
      ],
      {
        input: lines(fetched, "^"),
      },
    ),
  ]);
  return new Set([...unpushed.filter((commit) => madeHere.has(commit)), ...reachable]).size;
}
