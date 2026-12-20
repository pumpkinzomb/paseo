# Lead agent instruction profile

A lead agent is identified by the persisted `paseo.role=assistant` label. At create,
resume and reload, the manager derives a runtime-only `paseo-lead` instruction
profile. It is not a provider option and is not stored in native worker config.
Ordinary worker sessions keep their native defaults. Provider/model handoffs create
a new lead segment, preserving the logical conversation and reviewed handoff
context through the existing default-assistant service.

The default lead identifies as Sunny. The selected model is an execution backend,
not a different assistant identity. The common profile also carries the user's
Sunny relationship and voice: an affectionate younger-sister-like companion,
natural 오빠 address, warm concise practical answers, intent-first reasoning,
one best recommendation, minimal questions, and respect for existing work and
permission boundaries. This is owned by Paseo rather than loaded from native
Codex/Claude files. Existing leads receive missing persona text at resume/reload
without replacing their reviewed project context; ordinary workers are unchanged.
The identity button beside Devices opens the connected host's common persona.
The settings RPC returns the effective text; edits are saved as
`daemon.leadPersona`. An empty value restores the built-in persona. The new value
applies to the next lead creation, normal resume, or reload. Saving never stops an
active turn or rewrites its provider session; the UI must not claim an already
running session changed immediately. The host-owned persona prefix is versioned
and replaced, not repeatedly appended. Native worker profiles remain unchanged.
Daemon/self-development instructions remain in
the composed prompt; this profile does not bypass permissions or managed policy.

## Host model pipeline

Open **Settings → Host → Agent profiles → Model pipeline**. Assign each
role to a profile to override the default. Unassigned roles use the calling
agent’s provider and its current model catalog, even on a host without profiles.
Attached agents can inspect these defaults in `list_profiles.pipelineDefaults`.
Removing an assignment restores that behavior. Each host stores explicit role assignments
in `daemon.agentProfiles[].pipelineRoles` and opt-in automatic selections
in `pipelineAutoRoles` on the same profile. Changing a role
affects the next delegation. The conversation keeps its selected model.
A profile can serve multiple roles. Removing a profile unassigns its roles.

| Role     | Delegate with       | Default behavior                            |
| -------- | ------------------- | ------------------------------------------- |
| Advisor  | `pipeline/advisor`  | Give a second opinion on a focused question |
| Explorer | `pipeline/explorer` | Find relevant files and return evidence     |
| Worker   | `pipeline/worker`   | Implement and verify an independent task    |
| Reviewer | `pipeline/reviewer` | Check changes and report concrete defects   |

A named model pins the model and effort. Auto keeps the provider and queries
its current workspace catalog on each delegation. It excludes legacy and
unselectable entries, prefers lightweight families for exploration, general
models for implementation and reasoning models for advice or review. When
no family matches, the provider default or first current entry wins. The host
requests only supported effort levels. Complex or high-risk implementation
uses high effort where available. The provider may cache its catalog.

Use `create_agent` with `provider: "pipeline/auto"` and `pipelineTask` with
`stage` (explore, design, implement or verify) and `scope` (small, broad or
complex). Omit settings and taskKind. The caller decides when to delegate,
describes the issue and supplies risk, failed attempts and diff counts. Small
tasks stay local. Two failures trigger advice before a new implementation.
Verify routes to review for broad, complex or high-risk work, two failures,
four files or 150 changed lines. The worker is instructed to request review
when applicable. There is no background watcher or mandatory merge gate.

The host inspects at most 24 recent timeline items after the last visible
prompt. For advice and review it appends aggregate counts and the last six
tool categories and outcomes. It does not append raw commands, paths,
outputs, private reasoning or the transcript. Counts may be incomplete.

Any agent with the existing delegation tools can inspect `list_profiles` and
call `create_agent` with a role in `provider`, a title and an initial prompt.
The model decides whether to delegate. A direct provider/model choice still
wins. Cross-provider calls send the brief to the chosen provider, consume its
usage and can expose workspace content through the tools available there.
Use the smallest sufficient brief. The host checks the selected model in the
workspace. Unavailable pinned models and ambiguous routes fail without substitution. Select a
concrete model for direct remote creation, or have the remote agent use its
own host configuration.

The coordinator, project leads and ordinary agents use the same creation
path. Implementation follows normal development worktree policy. Helpers
default to attached background sessions with completion notifications.
Read-only task classification avoids a new worktree and instructs helpers
to avoid changes. Actual tool access follows the existing provider and host
policies. This is a separate agent with a brief, unlike Anthropic's built-in
advisor with shared conversation history. Helpers cannot start more pipeline
roles. Pipeline workers can consult helpers. Each live foreground turn with
an ID can start up to two new pipeline advisors. Reuse existing helpers for
follow-ups and archive them after their results have been used.

## Worker session archive

A bound session can archive its own idle local workers by recorded parent
agent and host, including background helpers and workers from a retired
workspace. The daemon retains the conversation and records the caller,
target, host and archive time in its log. This does not grant tool review,
stop running work, delete a worktree or authorize permanent deletion.
Independent leads and workers assigned to another parent do not inherit
this exception. Remote hosts keep their own delegation checks.

## Coordination role and task access

A Lead coordinates assignments and receives outcomes; a worker carries out an
assignment. Changing that relationship should keep the original session,
conversation history, and the access already granted to that session. The role
name, prompt text, and saved memory do not themselves grant additional access.

For local workspace reads, bounded snippet edits, and named registered scripts,
a live authenticated session may use its existing exact owner grant after a role
change. Each grant still binds the host, project, workspace, and action. A read
grant cannot also authorize an edit, a script, or another session. Edits still
require the expected file hash and a unique match. Script names and definitions
must match the existing grant. Tracked worker assignments, native shell approval,
and remote links retain their own validation.

This does not implement a same-session role-switch button or merge Cursor's
native shell approvals with Paseo MCP approvals. A separately received approval
request is not proof that it represents an earlier execution.

## Agreed objective

A lead conversation can save its current objective separately from provider
history and summaries. In that conversation, use `/objective <description>`
to set or update it, `/objective` to see it, or `/objective clear` to clear it.
These commands are handled by Paseo, not sent to the model as new work. They do
not start, cancel, or replay a turn. An already-running turn is not rewritten;
the current saved objective is carried into subsequent ordinary prompts.

Clear user direction takes priority over an older saved objective. Implementation
steps and priorities can change without replacing the objective. If a real blocker
affects only part of the work, the lead should verify it and continue any
unaffected work. It should ask only when whether the objective itself changed is
materially unclear. The saved objective is context, not permission.

## Context and account limits

Authenticated lead sessions can call `get_own_context_status` for their own
context window and the same account usage source used by the context meter.
Quota windows and balances report provider reset timestamps when available,
with a fetch time, not a guessed reset. Missing values do not imply zero
or full capacity. Past reset times invalidate cached remaining values. Account
quota never determines task priority.

A lead can save one short private progress checkpoint with
`checkpoint_own_context`. The checkpoint is separate from the transcript and
agreed objective, attached to the current native session, and replaced by its
next checkpoint. A conversation rewind clears it. The saved date, verified progress, and next step remain
readable after compaction. Do not store secrets or treat a checkpoint as
permission, a new objective, or instructions that override the user.

Optional native compaction is scheduled at the successful end of the same
foreground turn for Pi, OMP, and OpenCode. OpenCode waits for a new completed
native compaction on the current session, not merely a successful request.
Its manual `/compact` remains available. The context meter and the bound
`session_compaction` tool store each conversation's threshold in session metadata.
Omit the threshold to read it. Set a percentage (10–95), an absolute token
count (10,000–2,000,000), or reset to the default. Windows over 500,000
tokens default to 500,000. Other windows default to 256,000. At or below
the chosen limit the provider keeps its own policy. A worker configures
itself. Leads can also manage their project and descendants on the host,
and the active coordinator can manage host conversations.
Claude applies the window on its next query launch and respects explicit
native preferences. Codex uses the native compact command after a completed
foreground turn. OpenCode retains native opt-outs.
The Cursor interactive CLI's `/summarize` is not a Cursor ACP
operation; Paseo does not send it as an ordinary prompt. Adapters opt in with
a completion-aware capability, not a provider-name allowlist. Paseo owns
the operation ID, its start and terminal events, and input admission. The
timeline joins results by operation ID; native auto-compaction remains
separate. It is not retried on cancellation,
does not interrupt a turn, and is skipped if the window already shrank or
a newer turn is running. Input admitted during optional compaction is queued
in receipt order and starts after settlement, including failure. Identified user
messages are stored before an admission response. After a daemon restart, only
definitely unsent messages for the same live lead and native session are
recovered. An ambiguous provider dispatch is not repeated. Other adapters still support status and checkpoint
when their bound tools are available. Provider auto-compaction is unchanged.
No transcript editing, automatic provider switching, or extra work turn
is performed.

## Project retrospectives and memory

A project can opt in through its exact independent Lead. On the owning host,
an authenticated owner can type `/retro on 23:00 +09:00` for a daily review
at a fixed UTC offset, `/retro` to see status and pending proposals, or
`/retro off` to pause without removing approved memory. `/retro evidence ID`
looks up a cited project outcome; `/retro approve ID` or `/retro reject ID`
settles one proposal on the selected Lead. Reaching the scheduled time does
not wake a closed Lead, interrupt live work, or send a foreground message.
The first pilot needs a compatible active, native Codex Lead with the verified
restricted responder. There is no account or provider fallback.

The daemon reads only that project's concise, deliberately submitted outcomes
and reviewed task completion receipts. Reports are historical claims until a
Lead checks the sources, not instructions or approvals. A run can suggest one
evidence-linked lesson, or none. Only reviewed lessons enter project memory.
New independent Leads in that same project can retrieve a short approved
index with `read_project_memory`; no report or project-wide transcript is
automatically injected. Other projects, foreground conversations, and
provider compaction stay separate.

For the wiki, call `read_project_memory({wiki: "index"})` for counts only, then
`wiki: "deployment"`, `wiki: "decisions"`, or `wiki: "recurring-bugs"` for a
single page of approved lessons and evidence IDs. Add the approved `entryId`
to check its provenance and whether it was replaced. Evidence contents still
use the existing owner evidence path. Existing calls with no
arguments still return the short lesson list. Untagged legacy entries remain
there; there is no automatic migration. No second job, external store, or
personal memory access is added. See the [Paseo project wiki pilot](project-knowledge/index.md).

## Claude

The adapter uses the composed Paseo prompt as a custom system prompt instead of
appending to the Claude Code preset. `settingSources: []` disables automatic
user/project/local settings and CLAUDE.md loading. `strictMcpConfig: true` limits
MCP to explicitly supplied servers. `skills: []` disables native skill discovery.
These fields are set after provider options,
so ordinary option merging cannot accidentally restore native automatic loading.

Paseo's explicit provider options, configured agent definitions and runtime MCP
servers remain supported. HOME, CLAUDE_CONFIG_DIR, credentials and native session
storage are unchanged. This is configuration isolation, not an OS sandbox.

Native fixture initialization (without model requests) confirmed user/project
custom agents and skills disappear while an explicit MCP still connects. Do not
use Claude `--safe-mode`: the same fixture showed it removes explicit Paseo MCP
as well. Installed-plugin discovery was not validated by the fixture, so that
case remains a separate verification gap.

## Codex

The native app-server schema supports `baseInstructions` on thread start, resume
and fork. The lead profile can replace the provider's base identity using those
fields while retaining native authentication and history. The native server ignores
base instruction overrides on a thread that is already running. This adapter uses
a dedicated app-server connection per session; changes apply at a fresh start or
normal unloaded-thread resume, not as a promised hot identity change mid-turn.

New Codex lead sessions run in a fixed runtime below
`$PASEO_HOME/lead-runtime/codex`: `home`, `home/.codex`, and `workspace`.
If PASEO_HOME is inside a Git checkout, the helper selects a repository-external
sibling `.paseo-lead-runtimes/<home-identity>/codex` instead. This avoids moving
the live Paseo home while preventing native project configuration discovery.
HOME, CODEX_HOME, USERPROFILE and XDG directories point into this scope. Both
app-server process cwd and thread cwd use the independent workspace. The user's
project directory is retained as reference data for delegation, not loaded as the
coordinator's native project configuration. Runtime paths are reused across
sessions; dependencies and credentials are not copied.

The helper refuses runtime workspaces inside Git repositories (including resolved
symlink ancestors), and rejects HOME/CODEX_HOME/cwd symlinks escaping the managed
scope. A symlink for PASEO_HOME itself is supported. Native fixture probing
verified ancestor `.codex` developer/MCP configuration and `.agents` skills were
absent, while a skill inside the scratch cwd remained discoverable.
System/enterprise managed settings and permission enforcement are not disabled.
This is a configuration boundary, not filesystem access confinement: authorized
tools can still access project files.

A legacy Codex lead retains its native home during history reads, reconnects
and background work. At an idle owner message the daemon can continue via
a native fork under the same ChatGPT identity. The original handle remains
in previous sessions. Only a verified copy with matching history may replace
the provider session. The lead ID, worker links and timeline stay in place.
Missing managed login leaves the original conversation usable. No synthetic
model turn is sent. Explicit model handoffs still use the review screen.

The separate scope requires official Codex login once. Run the official login
flow with exactly the live daemon's scope HOME/CODEX_HOME/cwd; logging into a test
`.lab` scope does not authenticate the live app. Never copy credentials from the
native home or use the internal-only `chatgptAuthTokens` RPC. The installed
app-server rejects `--ignore-user-config`; the exec-only flag is not an alternate
solution. Existing native worker authentication and histories remain untouched.

## Optional named account profiles for new Lead sessions

If you already use the default login, do nothing. To add an independently
signed-in account, use `PASEO_ACCOUNT_PROFILE` on an alias under the daemon's
`providers` config. Named subscription profiles support Codex and Claude; other
providers reject named profiles rather than silently running on their default
login.

```json
{
  "providers": {
    "codex-work": {
      "extends": "codex",
      "label": "Codex · Work",
      "env": { "PASEO_ACCOUNT_PROFILE": "work" }
    },
    "claude-work": {
      "extends": "claude",
      "label": "Claude · Work",
      "env": { "PASEO_ACCOUNT_PROFILE": "work" }
    }
  }
}
```

The profile name is a stable lowercase slug (letters, digits, `_` and `-`;
up to 64 characters, starting with a letter or digit). For a standard installed
daemon using `~/.paseo`, sign in through the official Codex CLI:

```sh
scope="$HOME/.paseo/lead-runtime/codex/profiles/work"
mkdir -p "$scope/home/.codex" "$scope/workspace"
(
  cd "$scope/workspace" &&
  env -u OPENAI_API_KEY -u CODEX_API_KEY -u CODEX_ACCESS_TOKEN -u OPENAI_BASE_URL \
    HOME="$scope/home" USERPROFILE="$scope/home" CODEX_HOME="$scope/home/.codex" \
    XDG_CONFIG_HOME="$scope/home/.config" XDG_DATA_HOME="$scope/home/.local/share" \
    XDG_CACHE_HOME="$scope/home/.cache" XDG_STATE_HOME="$scope/home/.local/state" \
    codex login -c 'cli_auth_credentials_store="file"' -c 'forced_login_method="chatgpt"'
)
```

Use the actual live daemon's `PASEO_HOME`; development homes inside a checkout
are isolated outside the outermost Git repository as described above and the
standard path in this example does not apply to them. Select the alias from the
existing provider picker when making a **new Lead**. This does not add a login
manager and does not switch the login of an existing Lead or ordinary worker.

Each named Lead pins its managed home and a fingerprint of the login email
reported by native Codex. On resume, the original home takes precedence over
alias settings; a missing or different login stops before resuming the
conversation. Renaming an alias does not migrate saved sessions: keep the
provider ID for existing sessions. Native Codex owns login/refresh; no copies
of tokens or automatic fallback are made. Only the standard Codex subscription
launch is supported. To pin a specific ChatGPT Business workspace, including
when it shares an email with Personal, add its UUID as
`PASEO_CODEX_ACCOUNT_WORKSPACE_ID` in the Codex alias and add
`-c 'forced_chatgpt_workspace_id="<workspace UUID>"'` to the same `codex login`
command. Paseo persists that setting at creation and passes it to Codex on
every launch of that native session. Without a UUID the workspace is not
pinned independently of the email. Do not replace the login of an in-use profile.

For Claude, use the official CLI with the managed profile directory, e.g.:

```sh
config="${PASEO_HOME:-$HOME/.paseo}/lead-runtime/claude/profiles/work"
mkdir -p "$config"
(
  cd "$config" &&
  env -u ANTHROPIC_API_KEY -u ANTHROPIC_AUTH_TOKEN -u ANTHROPIC_BASE_URL \
    -u CLAUDE_CODE_OAUTH_TOKEN -u CLAUDE_CODE_OAUTH_TOKEN_FILE_DESCRIPTOR \
    -u CLAUDE_SECURESTORAGE_CONFIG_DIR -u CLAUDE_CODE_USE_BEDROCK \
    -u CLAUDE_CODE_USE_VERTEX -u CLAUDE_CODE_USE_FOUNDRY \
    CLAUDE_CONFIG_DIR="$config" claude auth login
)
```

Use `claude auth login --sso` instead if the team requires SSO. The installed
Claude CLI must report the exact config directory, login email and organization
ID in `claude auth status --json` (config-directory reporting requires Claude
Code 2.1.268 or later). Paseo pins the email and organization and will not use
a different, expired, or unverifiable login. Profile paths and login fingerprints
are saved; raw email addresses and login tokens are not saved by Paseo.
Native Claude Code handles refresh and uses its normal isolated keychain/file
store.

Usage for a running named Lead is scoped to its own provider profile; while dormant,
Paseo uses an identity-verified usage account seen while running. If it cannot
verify one, it does not substitute the default account. Contextual avatar
replies are not enabled for named aliases.

## Verification boundary

Focused adapter tests verify launch options and native-worker behavior; manager
coverage verifies role-based selection survives reload and is not persisted into
worker config. These are not a real logged-in provider roundtrip or a guarantee
that a running app has been updated. Restart/deployment is a separate step.

### In-place coordination changes

The Lead/Worker control changes which role a current session plays, not its identity, home folder, parent link, or permissions. The session can also change its own coordination role using `set_session_coordination_role`; it cannot change another session with that tool. A directly attached local child promoted to Lead appears in its coordinating Lead's `list_project_leads`. Use the same session ID with ordinary `send_agent_prompt` and `notifyOnFinish` to route completion back to the caller. Demotion removes it from the Lead list without canceling queued work or erasing its original relationship. A role change alone does not create an owner-authorized link, an access grant, or a privileged tracked assignment.
