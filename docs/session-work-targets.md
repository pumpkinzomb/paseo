# Work targets are independent of sessions

## Problem in 0.21.2

- A conversation and its provider process retain a default working directory.
  That is useful context, but it must not stand for every repository the Lead
  can work with.
- Files-panel connections are renderer-local bookmarks. They do not create
  a shared, daemon-verified reference that the editor and Lead can both use.
- The existing Git folder recovery opens a destination workspace or browses its
  files. It does not move a running provider session. Directory recovery has
  deliberately narrower rules and is not a substitute.
- Connected hosts can list another workspace but access can still fail when the
  existing Lead link or exact read grant is absent. The existing chat grant
  parser recognizes narrow explicit sentences; free-form replies are not
  connected to the concrete pending target. Product-gap routing is separate.

## Proposed contract

Use three separate concepts:

1. The **session** provides conversation history, Lead identity and the default
   process cwd. Connecting or selecting another target never moves it.
2. The **target** is a daemon-resolved host, project and workspace ID, or an
   owner-selected folder resolved on that host. One session can remember
   multiple targets. The display path and branch are current observations, not
   identifiers or authority. A renamed folder or offline host does not erase
   history or silently point the target elsewhere.
3. The **operation** identifies the target for one file or Git request. Agent,
   Files and Git consumers use the same identity. Reads reuse existing
   access. Writes and Git changes use the existing authorized target operations,
   not the original session cwd or a global shell allowlist. An owner-directed
   request about a known target should not have to become a second delegation
   command or a new Lead. A bookmark alone grants no access.

The right pane shows a target switcher, the resolved host and repository, and
the current branch or worktree. Switching does not stop the Lead. Saving a
file continues to use the file's expected revision and does not overwrite an
unread change. Agent requests carry the resolved target, not merely a label
or the pane's last selected tab. Before commit or branch changes, the UI
and tool result show the repository and worktree they affect. Disconnecting
removes the association, not files, branches, sessions, or saved history.

## Delivery and verification

- First share target selection between the Files pane and daemon for exact
  registered targets. Keep current renderer bookmarks as bookmarks until
  their identities are resolved; do not auto-register or migrate old paths.
- Prove one Lead stays in its original cwd while using two checked-out
  repositories, including one on a connected host with a same-named sibling.
- Editor and agent must use the same selected target for read and save. A
  successful write in one repository must not change the other.
- Capture a denied exact read target from the daemon, so an authenticated
  owner reply can address that pending request without guessing from assistant
  prose. Changed target, revoked link, unresolved names or offline host must
  not silently redirect work.
- Prove that branch/commit operations affect the selected worktree and
  that rebinding, disconnecting or restarting leaves the original
  conversation and existing branches intact.
- Folder moves and Git worktree moves remain explicit repository
  operations, not side effects of selecting a target.

## Current implementation

- Files remembers multiple host-and-directory connections for the current room.
  Their selection is not a provider cwd, Git checkout or permission change.
- A connected folder's Changes view passes that folder's host and directory to
  existing Git actions. It does not reuse the room's original checkout.
- “Ask Lead to read/edit” resolves one registered workspace on that host and
  adds a visible exact-target header to the current Lead draft. It does not send
  the draft. On send, the owner's normal chat admission resolves the three IDs
  again and grants only scoped file operations. Do not parse the request body as
  authorization, and do not infer authority from folder display names.
- A folder without a unique registered target is still browsable through Files
  when already accessible. It is not implicitly registered or granted to a Lead.
  This path does not yet bind a short reply to a previous denied target.
