# Conversation-linked development review

Files shows the viewed conversation's outputs and its directly delegated tasks.
The default inventory uses the canonical lead and logical conversation identity,
with creator provenance or an explicitly declared task association. Room ancestry,
shared paths and retained source links do not establish conversation ownership.
Source, preparation and planned workspaces stay outside this inventory; open original
projects explicitly through the existing project explorer. Workspace IDs define
ownership; workspaces sharing a path remain separate. Captured reviews stay under
their task's History row. Removing registrations does not delete source files.
Selecting conversation outputs returns Changes to that directory; a non-Git
conversation never borrows a task's diff.

Delegated managed-worktree creation records associations to registered source
workspaces under the existing creation admission fence. The host verifies the
source directory and managed main-repository placement against the task's canonical
Git repository. Source roots are not selected by renderer paths or arbitrary
workspace browsing. Existing approved links retain their pinned repository identity;
a replacement repository does not silently overwrite it.

Legacy groups can be derived from registered parent chains and verified managed
main-repository placement. List/read discovery does not write registry data, so it
remains safe while update admission is sealed. An unrelated sibling is excluded
even when it shares a repository. Untrusted sources and symlink aliases cannot
establish an association. Reads require `workspace.read`; creation, explicit
reviewed association and capture keep their existing mutation permissions. No
association changes an agent's cwd or grants file writes, execution or another
host's authority.

## Review evidence

New managed worktrees pin their starting commit in Git administration metadata.
The guarded SDK/lead workflow captures already committed content before the task
directory is removed; it does not create Git commits. It retains base/head commit
IDs, source workspace ID and repository identity in the workspace registry. Repeated captures retain
previous evidence; they do not rewrite an open file's pinned revision.

Legacy worktrees have a moving comparison ref rather than a pinned base. The
capture RPC/SDK accepts an explicitly reviewed full `baseSha` for those tasks;
it verifies that the commit exists and is an ancestor of the task head. It does
not guess a historical base from today's main. Missing evidence is reported rather
than invented. Ordinary Files/Changes has no capture action.

**Committed** means the captured objects are available. **Integrated** additionally
means the captured head is an ancestor of the selected retained source's current
HEAD. Agent completion, an empty uncommitted diff, or a removed branch does not
prove integration. Commit diff and historical file reads use the retained source
and captured SHAs after task branch/directory removal. Missing objects, records,
or a replaced repository produce an unavailable result. Review does not create,
remove or rewrite Git refs, branches, source, authentication or session history.
Keep unintegrated commits reachable separately; this feature does not prevent Git
object pruning or preserve a deleted workspace record.

Normal Files inventories exclude verified retired tasks, including their captured
commit groups. An integrated task that continues working stays visible. Existing
pinned evidence still resolves through its retained source after checkout and
branch removal; a removed live scope is unavailable and never redirects to a
sibling. See [task finalization](agent-lifecycle.md#development-subtask-isolation).

## Client scope and limits

Associations and evidence are durable. Active tree work lasts for the app session
and is scoped by host and conversation. The primary Changes view follows that
active work rather than pinning the selection at the time it opened. File tabs
and explicitly focused/historical diff tabs retain their own immutable source
identity. Switching the tree cannot reinterpret them. Missing work stays unavailable
instead of falling back to another directory.

Conversation output browsing keeps the ordinary explorer's toolbar, sorting,
menus and file actions. Connected development roots use the same tree row pattern
and read-only source/diff renderers; they do not expose save or revert actions.

Visible active panels on a connected host refresh expanded live directories and
selected live content every five seconds. The related-group inventory refreshes
every ten seconds under the same activity gates. Collapsed development directories
unmount their demand; hidden, backgrounded and disconnected panels stop refresh.
Only related roots are inspected, with no host-wide repository candidate scan or
new daemon watcher. Individual reads validate the requested scope.

Text reads and total diff output are limited to 4 MiB, with at most 100 untracked
files per diff. Binary files retain their inventory/status alongside text diffs;
opening a binary file in the source viewer reports unsupported. Oversized reads
and aggregate diffs report an error rather than silently presenting a complete review. Historical directory
entries have no working-file size or modification time. Image/document previews,
editable development source tabs, and automatic final capture at task retirement
are not provided by this surface.

The optional `developmentReview` capability gates the RPCs.
`developmentReviewConversationScope` gates the default task inventory; older hosts
keep conversation outputs without presenting their broader source list. Hosts without
`developmentReview` keep ordinary conversation Files/Changes without development requests.
An already opened development tab on an older host shows update guidance; no
alternate path-based request is attempted.

## Integrating concurrent task branches

- Keep development parallel. Each worker commits only its own task changes in its assigned
  worktree. Report the full candidate SHA, changed files and known overlaps, test commands
  and results, and any checks not run. Workers do not merge into the shared target.
- The owning lead, within the user's authorization, reviews the pinned commit and serializes
  integration **per target branch**. Fetch the configured remote first if the target tracks one.
  In a separate integration worktree based on the exact current target SHA, merge the reviewed
  candidate by full SHA and run the affected tests on the combined tree. Do not reset or clean
  anyone else's checkout to resolve a conflict; return it to the worker or resolve it in the
  lead's integration worktree and test that result.
- Publish only the tested integration commit. Check both SHAs before promotion and start again
  with a new test if either input changed. Use ordinary non-force push only; a concurrent
  divergent advance is rejected by Git. For exact stale-base rejection on a shared remote,
  use its protected merge queue with required tests on the actual merge candidate. Do not
  bypass branch protection or Git's update locks. The daemon's ordinary Merge action pins
  its source commit and serializes merges into the same target in that daemon; it does not
  attest that a candidate and target were tested together or prevent other shell/daemon writes.
  This workflow is not an OS control over direct shell access.
- Report the integrated commit, target branch and checks run, or the exact blocker and the
  candidate SHA. Do not report integration or release based only on a finished worker turn.

Example for a lead using a remote branch with ordinary fast-forward-only updates. Here `candidate`
is the full reviewed commit SHA, and `task_ref` is the full local task branch ref that points
to it. Set `integration_dir` to a new disposable worktree path. Run in the lead's checkout
with the correct remote and target, and replace the test-command placeholder before use.
Never use the primary working tree for the test merge.

```sh
git fetch origin main || exit 1
base=$(git rev-parse FETCH_HEAD) || exit 1
git worktree add --detach "$integration_dir" "$base" || exit 1
git -C "$integration_dir" merge --no-edit "$candidate" || exit 1
tested=$(git -C "$integration_dir" rev-parse HEAD) || exit 1
(cd "$integration_dir" && run_affected_tests) || exit 1 # replace run_affected_tests
test "$(git -C "$integration_dir" rev-parse HEAD)" = "$tested" || exit 1
git merge-base --is-ancestor "$base" "$tested" || exit 1
git merge-base --is-ancestor "$candidate" "$tested" || exit 1
test "$(git rev-parse --verify "$task_ref")" = "$candidate" || exit 1
remote_ref=$(git ls-remote --exit-code origin refs/heads/main) || exit 1
test "$(printf '%s' "$remote_ref" | cut -f1)" = "$base" || exit 1
git push origin "${tested}:refs/heads/main"
```

After a failed or rejected integration, preserve the worker branch. Report the reason; retry only
after reviewing and testing the new inputs. Remove only the lead's disposable integration
worktree after it is no longer needed.
