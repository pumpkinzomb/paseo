# Session-owned generated outputs

Generated handoff patches, logs, screenshots, reports and document preview copies
have a lifecycle separate from source code and authoritative user documents.
`prepare_task_artifacts` obtains a marked output directory below the agent's
recorded project/workspace cwd:

```
.paseo-task-artifacts/<sha256(workspaceId)>/
  .paseo-owner.json
  ...generated output...
  .paseo-document-previews/...
```

The host supplies the workspace identity, never a renderer/tool-selected cleanup
path. Model segments in one workspace share an owner; separate workspaces remain
separate even when their cwd is identical. Preview tools select this directory
automatically. Their local source files are still resolved against the original
workspace, not the cache directory. The Files sidebar can browse the normal
nested directory, and existing file citations/preview viewers retain their paths.

Lead instructions require the preparation tool before writing disposable task
outputs. Arbitrary shell writes outside that directory are **not** automatically
adopted, attributed or deleted. This is lifecycle ownership, not a filesystem
sandbox. The tool does not grant permissions. Source changes still belong in
reviewed development worktrees and Git commits, not disposable output directories.

## Removal

Permanent deletion of a complete, confirmed session group (or project groups)
closes its idle runtimes and verifies exact membership before considering cleanup.
The manager preflights every owned tree before native deletion, then revalidates
and removes those trees before deleting Paseo records. A cleanup failure in the manager is
reported before local records are removed. Final group cleanup failure keeps the
workspace visible for review; partial results must be checked before retry. If native deletion already
succeeded, its existing durable receipts prevent repeating an uncertain deletion.

Archive, restoration and individual-agent deletion do not remove group output.
Ordinary destructive UI operations remove native originals only when explicitly
selected. Reviewed task finalization and exact worker recovery use the separate
ownership-checked paths below. No source root, worktree, installed app, auth/settings
home, shared parent directory, other workspace output, attachment store or legacy
unmarked output is recursively removed by task cleanup. Missing old workspaces
are a no-op. Ownership mismatch, unmarked directories, symbolic links, hard-linked
files and nonregular entries fail closed for operator review.

Removing a temporary output file manually or running arbitrary concurrent native
writers is outside this ownership protocol. Do not put documents intended to
survive session deletion in this directory. Archive the session or save those
documents to their project instead.

## Legacy shared output

Old root-level `artifacts/` and `.paseo-document-previews/` have no reliable
workspace owner and are never automatically swept. Review exact contents,
source integration and open-file usage before an explicitly authorized cleanup.
The November 11 browser/creation/microphone handoffs were already represented by
main commits 6a30b94ad, 03d07b6f4 and 6eaa6683a. Their reviewed shared-folder copies
and November 13 local test-preview copies were removed separately; Git source,
current conversation, provider histories and remote Google documents were kept.

Conversation-linked source files and pinned task commits have a separate
[development review](development-review.md) association. Their source and Git
evidence are not disposable task output and are never adopted by output cleanup.

## Completed task sessions and exact recovery

When reviewed task finalization has verified the checkout and branch retirement,
Paseo cleans owned Codex and Claude worker sessions through their provider
adapters. After confirming provider deletion, it durably records the exact
worker IDs pending local cleanup before removing their Paseo records and
timelines. A restart or local write failure retries local cleanup without
repeating an acknowledged provider deletion. Unsupported providers, independent
Leads, and records without a matching native deletion receipt remain intact.
An existing archived record is not evidence of whole-task completion.

For a missed cleanup, the authenticated owning Lead can use
`list_owned_archived_worker_sessions` to review exact target IDs, then
`delete_owned_worker_session` after user authorization. It accepts one full
archived owned worker ID or up to 20 exact IDs in leaf-first order and an explicit permanent-deletion
confirmation. Older sessions lacking a parent host label qualify only when the
recorded parent chain identifies the current local Lead and workspaces joined
by a legacy link are registered to the same project. A preview does not imply that an archived task is complete.
The daemon rejects other Leads' workers, workers with linked sessions or
pending work, and unsupported or uncertain native deletions. The tool does not
delete the workspace, project files or other records; `archive_agent` and
`kill_agent` still do not delete conversation history.

Account rollover creates a new native segment only for an independent Lead,
not a worker. Neither a rollover predecessor nor its successor is a worker
cleanup target. This recovery path does not transfer archived worker ownership
to another Lead segment; logical room membership alone is not deletion authority.

## Turn scratch and task retirement

Use `prepare_task_artifacts` with `lifetime: "turn"` for disposable intermediate files.
A successful turn removes only its own verified scratch directory. Keep deliverables
in session storage (the default) or the requested project destination. Interrupted
turns and existing files elsewhere in the workspace remain available for recovery.

Standalone projects accept an exact replay when ancestry fails. The last 512
first-parent integration commits must contain the consecutive raw changes of the
linear task (up to 64 commits), including paths, modes and both blob IDs.
Squashes and conflicting edits can require review. Signed releases still require
ancestry. Integration does not replace completion. If a process holds the checkout,
the retry probes for open handles before repeating retirement.

Both automatic retirement and explicit archive of a verified, merged task remove
the local task branch without creating a recovery ref. The Git transaction checks
both the integration tip and the reviewed task tip. Only a successful checkout
removal permits branch cleanup. An interrupted manual archive resumes from its
pending record, with at most three delayed retries on Git errors. A retained
checkout, a changed task tip or an unproven merge leaves the branch intact.

## Private assistant storage

The first page of inspect_workspace_cleanup includes assistantStorage for a
registered private assistant directory, even with no task worktrees. Select the
assistant workspace itself, not a nested Git project. Groups count allocated
file bytes by up to two directory levels. A group covers files at that level
or deeper at the two-level limit. Only the largest 12 groups are returned.
Check partial, skipped and omittedGroups before claiming a complete inventory.
Nested Git checkouts, linked files and managed artifact directories are excluded.
These groups never authorize deletion. Keep original or resumable media and
active work. Use turn storage for new intermediate files.
