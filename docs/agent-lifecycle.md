# Agent lifecycle

How an agent is created, runs, becomes a subagent, gets archived, and disappears from the UI. The model spans the daemon (lifecycle, archive) and the client (tabs, the subagents track).

## States

```
initializing → idle → running → idle (or error → closed)
                 ↑        │
                 └────────┘  (agent completes a turn, awaits next prompt)
```

Each live agent in `AgentManager` carries a `lastStatus` of `initializing`, `idle`, `running`, or `error`. `closed` is the persisted, resumable state for an agent record that has no live provider runtime. State transitions persist to disk and stream to subscribed clients via WebSocket.

## Daemon restart recovery

Restart recovery is off by default. Enable `agents.resumeOnStartup` in host config or
Settings → Host → Daemon to resume interrupted agents after graceful shutdown or a crash. The daemon
reopens the saved provider conversation and settings, then sends `Resume working.`. Customize
the prompt with `agents.resumePrompt` or the same settings page.
Disabling recovery consumes pending intent; enabling it later does not revive old work.

Only agents recorded as running qualify. Idle and initializing agents stay inactive. Archived
agents or workspaces, private helpers and Hub-owned executions retain their own lifecycle.
Explicit creation environment overrides are saved with the agent and reapplied when reopening.

Startup chooses candidates before anything else reads or repairs persisted running state, then
opens connections and resumes every candidate in the background. A provider that is slow to reopen
holds back only its own agent; a failed reopen is logged. Graceful shutdown records intent before
closing runtimes.

This is best-effort continuation. A crash between saving intent and dispatching a prompt can lose
or repeat a continuation. Provider resume owns conversation restoration; there is no recovery retry
loop or exactly-once turn guarantee.

## Runtime residency

An unarchived agent may be `closed` without being deleted or archived. Closing releases its provider
processes and subscriptions while retaining its Paseo identity, persistence handle, timeline,
workspace, labels, title, usage, attention, timestamps, and parent relationship. Opening or prompting
the agent runs through `ensureAgentLoaded()`, which resumes the durable provider session under the
same Paseo agent ID. Resume does not read provider history when the agent already has a timeline;
see [owned history](timeline-sync.md#owned-history).

Reload releases the old runtime before resuming its durable session: an idle provider process can
still own an exclusive writer. A close failure retains that runtime for cleanup and blocks the
replacement. Once closure succeeds, a failed resume leaves the durable agent closed and retryable.

Settled resumable runtimes (`idle` or `error`) without pending work are collected after one hour
without activity, checked once a minute. Collection releases the process and preserves the agent's
persisted record, error attention and details, timeline, relationships, and resumable provider
session. The next prompt resumes that session. Set `agents.idleRuntimeCleanup: false` in host
config to disable automatic collection. The host setting applies immediately; config-file edits apply
on reload. Disabling invalidates pending safety checks and close admission. A close already started
finishes. Re-enabling keeps the existing idle timestamps.

Foreground runs, permissions and responses, queued deliveries, lifecycle operations, and working
managed or native descendants prevent collection. Outstanding local or remote finish subscriptions
also protect their caller, including registration, recovery and notification dispatch acknowledgment.
A settled managed child can still own background work.

The daemon baseline always applies. An optional provider `canStopRuntime()` adds a veto: false,
errors and timeouts retain ownership, while true cannot override daemon blockers. Without a provider
check, the baseline decides collection after the same one-hour idle period. Once protected work
finishes, a fresh idle hour starts. There is no deadline that overrides a veto.

The `idle-runtime-cleanup/` module owns the clocks, eligibility policy and sweep lifetime.
AgentManager supplies captured runtime capabilities and owns atomic revalidation and shutdown.
Finish subscriptions expose caller protection through their public capability; the collector never
reads their watches or durable records.

The collector rechecks daemon state after asynchronous probes and event draining, in the existing
close/load lifecycle lane. A prompt admitted before closure prevents collection. A prompt arriving
after closure starts waits for release and resumes the saved session.

Provider checks follow the signals their runtimes expose:

- Claude uses its process-local background roster and pending completion notifications. A fresh
  process starts empty. CLI 2.1.292 or newer is known to support the roster; older binaries must
  demonstrate support by emitting one. Unknown versions stay resident until then.
- Codex queries background terminals for loaded threads, including native children, and protects
  pending provider requests. App servers without the terminal-list RPC stay resident.
- OpenCode checks active executions and descendants. V1 checks PTYs; v2 also checks shell and
  inbox inventories. The shared server remains leased while a session vetoes collection. V2 lets
  another session's execution veto only when releasing the lease would stop the server; the shared
  server stays up after its last lease goes.
- Pi checks streaming, compaction, pending replies, and adapter-owned operations. Known native
  subagent signals also protect their parent through the daemon's subagent store.
- OMP additionally requires `get_state.isSettled: true` and `hasPendingAsyncWork: false`.
  These protect jobs with unsuppressed completion delivery, pending deliveries, queued result
  injection, and admitted or scheduled continuations that can re-wake the session. Older OMP
  runtimes without either field stay resident. These signals are not an inventory of arbitrary
  processes.
- ACP checks adapter-owned foreground turns, permissions, buffered user messages, and running
  ACP terminals, including quiet terminals. Exited or failed-to-spawn terminal records do not
  prevent collection. This does not inspect processes launched internally by the provider.

These checks do not discover arbitrary detached processes or work hidden by third-party
extensions. A provider plugin adds its own veto through the [runtime safety contract](../public-docs/plugins/providers.md#permit-idle-runtime-cleanup).

A provider runtime can still die on its own — crash, OOM kill, host suspend. Work the agent parked
inside that process dies with it: Claude Code's background Bash shells, `Monitor` watches, and
workflows all live in the CLI process, and the completion notification that would have woken the
agent never arrives. A runtime that dies mid-turn is reported by whatever is draining its stream, but
between turns nothing is watching, so the agent sits at `idle` looking healthy while its background
work is gone. Report that exit as a turn failure so the agent lands in `error` with a timeline entry.
Claude and OMP report exits between turns. OMP relaunches from its session file on the next prompt;
the unfinished turn is lost.

### Cancellation

Provider interruption is idempotent at the `AgentSession` boundary. It resolves when the prior
foreground turn can no longer run, including when the provider reports that it is already idle. It
rejects only when the provider may still own the turn. Provider adapters translate native errors
into that contract; lifecycle callers do not interpret provider-specific errors.

After an acknowledged interrupt, the manager settles the captured run even when no terminal event
arrives or the run was still waiting for its provider turn id. The captured run token prevents an
older cancellation from settling a newer turn. If interruption is rejected or times out, the agent
keeps its active foreground turn and replacement, reload, rewind, and Stop report the failure.
Accepting new work after an ambiguous interruption would create a split-brain session.

## Relationships

Agents launch other agents through the agent-scoped `create_agent` MCP tool. Agent-scoped creation is always asynchronous. By default (`detached: false`), Paseo stamps `paseo.parent-agent-id` (and `paseo.parent-server-id` on remote hosts) pointing back at the caller. Pass `detached: true` to create an independent agent with no parent link, UI nesting, or archive cascade. Omit `workspaceId` to use the caller's workspace, or pass an existing workspace ID returned by `create_workspace`. Placement never changes parentage.

- **Subagents** — created attached (`detached: false`), appear in the creating agent's subagent track, and are archived with it.
- **Detached agents** — created with `detached: true` or detached later in the UI/CLI; they stand on their own, do not appear in a parent's subagent track, and are not archived with a parent.

Parent archive detaches a subagent instead of archiving it when either condition holds:

- The child belongs to another workspace.
- The child is currently open in an agent tab.

All other children archive with the parent. After the workspace layout hydrates, the client marks
every managed subagent present in its tabs with `paseo.open-agent-tab.<client-id>=true` through the
generic agent metadata update. This includes background and restored tabs; navigation does not own
the marker. Closing a tab sets that client's label to `false`. Any `true` client label keeps the child
open. Detach clears the parent and every open-tab label. The surviving child therefore becomes a
normal root agent immediately, and closing its still-open tab archives it.

Agent-scoped workspace creation records the caller's workspace as `parentWorkspaceId`.
This is informational ancestry for future workspace grouping. It does not change placement,
visibility, status, or archive behavior. Archiving a parent workspace preserves its children's
records and parentage. Unscoped creation and existing workspaces have no parent; ancestry is
never inferred from directories, projects, or Git branches.

Runtime ownership is resolved from explicit workspace ID and caller context, never from `cwd`. Workspace creation is a separate operation with `local | worktree` isolation; agent creation reuses that workspace unless a new workspace is explicitly requested.

Setup belongs to the workspace, including combined workspace-plus-agent creation and the supported agent `worktree` request. Run setup through the workspace workflow before launching configured terminals or scripts. Setup output is read in the Setup panel from per-command snapshots; never produce setup chat timeline rows or concatenate command logs. Legacy agent `git`/`worktreeName` inputs and hidden MCP worktree placement are rejected with workspace-creation guidance. Existing wire schemas retain an empty combined-log string for parsing compatibility.

Users can also detach an existing subagent from the subagents track. Detach is a manual lifecycle gesture, not an agent-facing MCP tool. It clears `paseo.parent-agent-id`, `paseo.parent-server-id`, and every `paseo.open-agent-tab.*` label, and eagerly deletes parent-bound subscriptions (`boundToParent: true`) while preserving explicit peer subscriptions (`subscribe_agent` or `create_agent({ detached: true, subscribe: true })`). Detach does not stop, archive, move, or restart the agent.

Agent-scoped `create_agent` defaults `subscribe` to `true` when attached (`detached: false`) and `false` when `detached: true`; pass `subscribe` explicitly to override either default. `send_agent_prompt` never adds or removes subscriptions; it returns `subscribed: true | false` with guidance. Manage subscriptions explicitly with `subscribe_agent`, `unsubscribe_agent`, and `list_agent_subscriptions`.

Agent-originated messages and automatic notifications share a recipient-daemon delivery module. The daemon saves a queued message, then acknowledges it with a receipt, before provider dispatch. The module keeps one ordered queue per recipient, and the recipient reads its prompts in the order the daemon admitted them. Nothing overtakes an older queued message. A prompt takes its place when the daemon admits it, even while the provider is still starting an earlier turn, and a message stays in the queue until the turn that carries it starts. The turn has started when the agent manager acknowledges the run start; a turn that fails after that point is not delivered again.

Any sender picks `queue`, `steer`, or `interrupt` with `activeTurnBehavior`. Agent senders and finish notifications default to `steer` (falling back to `queue` on providers without `steerActiveTurn`); non-agent senders (app, CLI, plugins, Hub, top-level MCP) default to `interrupt` (or `steer` in composer settings). Each kind of prompt is released this way:

- **`queue`** waits for any running or starting turn (including compaction) to end on its own or fail, then delivers the queued prompts together. The daemon releases it when it observes the recipient settle; a two-second timer also retries. On an idle recipient, agent messages wait two quiet seconds (steady arrivals cannot hold that window open past ten seconds); a non-agent queued message skips that quiet window and starts a turn at once. A non-agent queued message is sent unwrapped when dispatched alone, and in a `kind="user-message"` envelope when it shares a prompt with other messages.
- **`steer`** from an agent sender enters the running turn without cutting it, carrying earlier agent-queued messages ahead of it while leaving human-queued items untouched in the queue. Finish notifications batch across the two-second quiet window before steering so parallel completions arrive together. If the provider cannot steer (`canSteer` is false, e.g., ACP agents) or rejects steering mid-turn without ending the turn, the daemon keeps the message queued until the turn ends rather than interrupting it.
- **`interrupt`** is dispatched at admission the same way, replacing the running turn and carrying earlier non-human-queued messages ahead of it.
- **A person's direct prompt** (`steer` or `interrupt` from app, CLI, plugins, Hub, or top-level MCP) runs immediately by itself and does **not** sweep queued messages. Queued messages stay intact in the queue track and dispatch once the turn settles, unless the queue is behind a staged provider switch (where the switch queues behind items meant for the current provider). When a non-command, non-resume direct human prompt succeeds on a held queue (after Stop or a refused start), it reopens the held queue so remaining queued items resume after the turn ends.
- **Stop** (the stop button, Escape, `cancel_agent`, a Hub interrupt) starts nothing. Messages admitted before the Stop are held, not dropped, including an interrupt whose turn had not started yet. Held items wait until reopened by a direct non-command prompt, a newly admitted message, or explicit Send now (`promote`). A queue step or dispatch decided before the Stop is void, and the queue is held again when the message that reopened it is withdrawn. A replacing prompt, a reload, and a rewind are not a Stop. Neither is `cancel_agent` on a recipient with no running or starting turn: it stops nothing, reports that it canceled no run, and a queued message keeps its quiet window.

The queued receipt carries the applied behavior and guidance text for the sender. The text comes from two facts known at admission: whether the recipient has a running turn, and whether its provider can steer (`AgentManager.canSteer`, which is true when the session offers `steerActiveTurn`). It does not wait for the outcome. Guidance for a message queued behind a running turn tells the sender to send a short `steer` or `interrupt` follow-up instead of resending, because an agent follow-up carries earlier agent-queued messages ahead of it. On non-steering providers, queued `steer` reports as `queue` and notes that `steer` waits until the turn ends. The MCP tool, the WebSocket `send_agent_message_response`, the CLI, and the connected-host path all relay this one text.

Older CLIs and connected hosts send an explicit `steer` for every default agent send. The daemon reads an agent sender's `steer` as `queue` unless the client advertises the `agent_active_turn_behaviors` capability. A new client talking to a daemon without `server_info.features.agentActiveTurnBehaviors` sends no behavior for `queue` and refuses a `steer`. A new client talking to a daemon without `server_info.features.nonAgentMessageQueue` refuses a non-agent `queue` before sending.

A command the provider accepts out of band is the one exception to admission order: it runs alone without ending the turn. A queued command runs ahead of older messages, and a `steer` or `interrupt` that runs this way takes no queued message along. A person's command leaves the queue where it is. A prompt is a command when it starts with a slash and a name that has no second slash, so `/compact` is one and `/tmp/build.log is stale` is plain text.

One provider prompt has one session mode. A batch released by a steer, an interrupt, or a person's prompt uses the latest explicit choice in it, the person's own first. Queued messages with conflicting choices keep separate ordered dispatches.

A provider switch can wait in the queue too (`agent.provider.switch.request` with
`activeTurnBehavior: "queue"`). The message carries the target provider and settings, shares a prompt
with nothing, and divides the queue: what is ahead of it goes to the current provider, and it and
what follows go to the target. A direct provider switch queues right behind any items queued for
the current provider so those items dispatch first. Promoting the switch cuts the running turn once the target is known to be usable. A chat
already on the target takes the message and its settings as a plain prompt. A switch that fails keeps
the message and holds the queue; the reason is in the daemon log.

The queue is saved in `$PASEO_HOME/paseo.db` ([data model](data-model.md#agent-message-queues)),
and a message is saved before its receipt is sent. Inline images are first saved as uploads, so the
queue holds references. An empty message is refused, and a recipient holds at most 100
messages.

A message is marked `dispatching` before the provider can receive it and removed when the provider
admits it. A dispatch that fails transiently (busy/non-steering turn, run-start timeout, mode/RPC
error, or rejected start) returns the batch to the queue rather than deleting it; non-busy failures
also hold the queue until the next prompt reopens it. Only pre-dispatch unresolvable payloads (such
as missing local attachments) or rejected out-of-band commands are discarded so they do not block later messages.

Shutdown does not send the queue. It waits only for dispatches already in flight, and everything
else stays saved, held messages included. Closing an idle runtime keeps the queue. Archiving or
deleting the agent clears it.

Bootstrap restores queues before restart recovery resumes agents, and before agent subscriptions,
change-request watches, and ingress start. A held queue stays held. Other queues are sent, after the
resume prompt for an agent that restart recovery resumes. A crash can leave a message marked
`dispatching`, so the daemon looks for it in the recipient's history: a message found there is
removed, and one not found, or whose history cannot be read, is sent again.

A client that retries a queued message with the same `messageId` is acknowledged again at once. The
completed send receipt is written after dispatch, and a different request under that `messageId`
conflicts. Completion waits cover queued admission within their original timeout and cancellation
scope, and return at permission checkpoints and when the queue is held.

Agent lifecycle subscriptions have their own daemon-owned lifetime in `$PASEO_HOME/paseo.db`
(`agent_subscriptions`, [data model](data-model.md#agent-subscriptions)). Subscriptions are durable
across turns and daemon restarts until explicitly removed via `unsubscribe_agent`, deleted on
detachment (when `boundToParent: true`), or cleared when the subscriber or target is archived or
deleted (or a remote host registration is removed). Unloading an idle runtime (`closeAgent`) keeps
subscriptions intact. Ordinary prompts reuse an existing lifecycle subscription for completion
delivery. Tracked management assignments retain their separate receipts. Only the one-shot
follow service owns `$PASEO_HOME/finish-subscriptions.json`, including remote prompts without a message ID.
An explicit worker reassignment moves the automatic watch to the new local parent at the
current settled turn. Promotion and detach clear the automatic watch. Model and provider switches
keep the session ID, parent labels and completion cursor.
Remote recovery compares settled turn IDs. With an older timestamp cursor or a peer lacking
turn IDs, an idle reconnect establishes a baseline silently. Metadata changes never prove a new turn.

Bootstrap restores subscriptions after repairing stale running records to `closed` and before opening
ingress. Restart reconciliation checks `lastNotifiedTurnId` so an already-reported settled turn does
not replay after a restart. A target chosen for restart recovery is observed after its resume is sent
so subscribers do not hear a transient `closed` state in between. Remote host loss follows the
[connected-host observation policy](connected-hosts.md#delegating-agents).

Settled `finished` notifications unify with `waitingOn`. A turn end emits `finished` only when the
target settles to `idle` with `waitingOn === 0` — meaning no active turn, no pending permissions, no
provider background work or pending wake-up, no active `change-request-watch` (or other
`countsAsRunning` daemon background work), no queued prompts, and no awaited targets with reachable
work. Heartbeats (`countsAsRunning: false`) do not hold settlement. A child watching a PR via
`subscribe_change_request` stays `waiting`, keeps its parent's `waitingOn` elevated, and notifies
subscribers once the watch clears and the child settles (or on error/permission/close).

Subscriptions count toward a subscriber's `waitingOn` only when the target can reach real root work
without cycling back through the subscriber, preventing idle subscriptions or mutual watches from
inflating `waitingOn`.

Loop and noise controls:

- A turn triggered solely by an `agent-notification` from subscriber `S` (with no other prompt
  batched or steered in) does not emit `finished` back to `S`.
- If a target already reported directly to a subscriber via `send_agent_prompt` during a turn and ran
  no further non-reporting tool calls afterward, the redundant `finished` notice is skipped while the
  durable subscription stays active. Errors, permission requests, and active closures are never
  suppressed.
- Error notifications include the failure detail from `turn_failed`.
- Archiving or deleting a target removes its subscriptions: self-initiated archive/delete by the
  subscriber is silent; archiving/deleting an already-idle target (no active turn, no `waitingOn`, no
  queued prompts) is silent; archiving/deleting an active, waiting, or queued target sends a `closed`
  notice to other subscribers. Independently of subscriptions, an unsubscribed sender whose queued
  `send_agent_prompt` is dropped by archive/delete still receives an undelivered-message receipt.

Permission requests are notification checkpoints, not the end of that subscription. The caller is notified again after a permission response when the child finishes, errors, or requests another permission.
The permission notification includes the normalized request plus the child and request IDs, so the caller can inspect it and respond without fetching agent status.
A watched child that closes before its finish event also notifies the caller so delegated work cannot disappear silently during archive or workspace teardown.

### Independent project leads

Supervision links between project leads are separate from worker ownership. Each linked lead
keeps its own conversation, workspace, sidebar position and workers. An independent lead can
create an already-linked lead with `create_project_lead`, or propose an existing different lead as
`supervisor` or `subordinate` using `request_project_lead_link`. The proposal is not a link.
Only its addressed lead can accept or decline; the requester can withdraw it. A missed wakeup
does not lose the request: both participants can discover pending requests after a daemon restart
with `list_project_lead_requests`.

The owner can set an exact link directly from the Project Leads track or by sending
`/lead-link supervisor <lead ID>` or `/lead-link subordinate <lead ID>` in the relevant lead chat.
The command is handled by the authenticated host, not interpreted by a provider. A lead cannot
move an already-supervised lead to a new coordinator: the owner must unlink the old relationship
first. The host rechecks cycle and supervisor constraints when accepting, not just when proposing.

## Provider-managed child agents

Some providers can create their own child sessions inside one provider runtime. OMP's task tool reports these with `child_session` events; `AgentManager` imports the live provider handle, stamps `paseo.parent-agent-id`, and surfaces the result as a normal subagent in the parent's subagents track.

The provider still owns the underlying runtime. Paseo keeps an agent record so the child can be opened, tracked, archived, and cascaded with the parent, but prompts and history hydration route through the provider adapter for that native child handle.

## Background visibility

An agent is effectively background when it or its workspace is background:
`agent.background || workspace.background`. Background controls discovery only. Background agents
and the agents in background workspaces are ordinary durable agents: provider history, plugin
hooks, parentage, finish notifications to a caller, archive, and restart recovery keep their
normal behavior. Both flags are fixed at creation.

- **Agent.** `create_agent_request.background` marks the agent. Use it for helpers the user does
  not watch, such as a plugin's classifier in the user's open workspace. A background agent never
  raises attention, adds nothing to its workspace's status bucket or Last prompt time, and stays
  out of tabs, the parent's subagent track and agent lists in the app. A tab opened by id still
  works.
- **Workspace.** `workspace.background` hides the workspace from the sidebar unless **Show
  background** is on.
- **Inheritance.** When `background` is omitted, an agent created by a caller agent takes the
  caller's own `background`. A new workspace takes the caller's effective background. A request
  that creates its workspace applies `background` to both the agent and the workspace. Explicit
  true or false always wins.

`AgentDirectory` (`packages/server/src/server/agent/directory.ts`) owns visibility for lists.
Default workspace and agent lists, including History requests, exclude background work;
`includeBackground` includes it. Exact-ID operations bypass discovery filtering. The app
replicates inclusively and filters at each surface.

Sources without the `background_agents` hello capability get workspace-only visibility on
inclusive reads and subscriptions: agents in background workspaces, but no agent-level background
agents. Older apps replicate inclusively and auto-open a tab for every root agent, so a classifier
run would otherwise open a tab each turn. That visibility has its own directory sync generation.

Sequenced directories keep complete canonical collections. A filtered read must never replace
those collections with its subset. Inclusive and default observations have distinct cursor
scopes, so changing scope requires a fresh snapshot rather than reusing an incomplete cache.
Clients gate background workspaces and inclusive discovery on `features.backgroundWorkspaces`.
They gate a background agent placed in an existing workspace or under a caller on
`features.backgroundAgents`.

### Private daemon helpers

Branch-name and commit-message generators still use private disposable internal runtimes.
`AgentManager` does not persist them or their provider sessions, excludes them from public
discovery and plugin hooks, and drops their timelines on archive. An archived helper retains
its exact-ID result briefly to cover completion before a waiter attaches. This internal
lifecycle is separate from public workspace visibility and is not a public creation option.

## Archive

Archive is a **soft delete**: the agent record stays on disk with `archivedAt` set, the runtime is closed, and the agent disappears from active lists. Archive is **global** — it lives on the server and propagates to every connected client.

Archive sets `archivedAt`, invokes the provider's native archive hook, and cascades to managed
children. The timeline and the provider children stay, so an archived chat reads them without its
provider; deleting the agent removes them.

`create_agent_request` can opt an agent into `autoArchive`. In that mode the daemon archives the agent after the first terminal turn event (`turn_completed`, `turn_failed`, or `turn_canceled`). When the agent owns an isolated workspace, auto-archive archives that workspace too; the managed worktree is removed when its final workspace reference is gone.

Archiving runs through `AgentManager.archiveAgent` (`packages/server/src/server/agent/agent-manager.ts`):

1. Snapshot the current session into the registry
2. Set `archivedAt` and normalize `lastStatus` away from `running`/`initializing`
3. Notify subscribers
4. Close the runtime (kills the process if still running)
5. **Resolve children** — detach cross-workspace and open-tab children; cascade-archive the rest recursively

Cascade is what keeps subagent fleets from outliving their orchestrator.

Workspace archive is a separate lifecycle. Archiving or removing a worktree can close a surviving
agent record without setting the agent's `archivedAt`, while its `workspaceId` still points at the
archived workspace. Agent navigation must not infer workspace lifecycle from `agent.archivedAt`
or mutate either lifecycle. The workspace route asks the daemon for authoritative recovery state;
the route exposes explicit Unarchive and Restore actions.

Workspace archive is undoable from the archived toast, or with Cmd/Ctrl+Z, while the toast is up.
The daemon runs one archive lane per workspace, shared by every connection
(`packages/server/src/server/workspace-archive-operations.ts`):

| A request arrives while  | Result                                                    |
| ------------------------ | --------------------------------------------------------- |
| an archive runs: archive | joins the running archive                                 |
| an archive runs: undo    | aborts the archive, waits for it to settle, then restores |
| an undo runs: archive    | waits for the undo, then archives                         |
| an undo runs: undo       | joins the running undo                                    |

A request takes its place in the lane before its first `await`. Arrival order decides, so an undo
sent right behind its archive still cancels it.

An aborted archive stops at its next checkpoint and reports `canceled`; the undo unarchives only
the agents that archive itself archived. Deleting the worktree directory is the point of no
return: an undo after it recreates the worktree through workspace recovery. The client shows or
hides the row by the latest local intent, so a late remove or upsert from a superseded request
does not flip it back. Tabs and layout are purged only once the undo window closes with the
archive committed.

A workspace with no project owns its folder, `$PASEO_HOME/workspaces/<workspaceId>`, and archiving
it deletes that folder. An empty folder goes silently and Restore or Undo recreates it, always
before the record is unarchived: the reconciler archives an active managed workspace whose folder
is missing, so the other order would archive it again. A folder with any entry, including `.git`,
blocks a non-forced archive with `directory.not_empty`, and a forced archive deletes it
permanently. Restore brings back an empty folder, so a workspace that had become a git checkout
returns as a plain directory. Clients without `workspace_archive_warnings` skip the check and the
daemon removes the folder with `rmdir`, which refuses a non-empty one and leaves it on disk.

Opening an archived agent shows it without changing either archive state. Workspace
**Unarchive**, **Restore**, Undo, and reopening the directory recover the agents closed by that
workspace archive, including
after a daemon restart or after the toast expires. Agents archived individually beforehand stay
archived. A failed worktree recreation leaves the workspace and its agents archived for retry.
Each recovered agent runs the provider's native unarchive hook before interactive resume and
history hydration.

### Archive heads

The host keeps the latest archives in memory as two synced collections
(`packages/server/src/server/archive/`), so the app lists and searches them without a request:

| Collection          | Holds                                                                                                                     |
| ------------------- | ------------------------------------------------------------------------------------------------------------------------- |
| `workspace.archive` | The host's latest 100 archived workspaces and its latest 100 archived in the background, each with up to 50 titled agents |
| `agent.archive`     | The latest 100 archived agents of one workspace                                                                           |

Each head says whether it is `complete`. A search over a complete head is the whole answer. Past a
cut head, a typed search asks the host (`workspace.archive.list`, `fetch_agent_history`), and the end
of the list pages on from the head's last row. A workspace row carries the agent titles the host
matches on, so a local match and a host match agree. A typed search matches the heads on the
keystroke. With nothing typed, the heads answer like a host that replied at once, so Archived lands
its agents above its workspaces whichever head arrived first.

The heads rebuild only on changes that touch a row: a workspace or project mutation, an archived
agent that changed, or a changed title on an agent of an archived workspace. A streaming agent
writes its record on every turn; those writes must not read the heads, and `archive-heads.test.ts`
holds that.

The app holds every host's workspace head and the open workspace's agent head while it is in the
foreground. A reconnect resumes from the cursor and keeps the last head readable meanwhile. Hosts
without `server_info.features.archiveHeads` are asked on every search.

Opening an agent is a navigation choice, independent of whether its details are cached. The
layout retains that choice across reload while the panel fetches the agent from the daemon.
Once the daemon reports the agent active, its tab follows normal archive propagation again.
An empty active list cannot cancel an explicit agent selection. Agent-detail loading does
not own selection or release the explicit open.

Persisted resume, native restore, and both live and stored-only archive enter the same per-agent
lifecycle queue. Resume chooses its history or interactive purpose from the durable record after
entering that queue. Shutdown must finish before the manager releases runtime ownership; a failed
close retains the runtime for cleanup and blocks replacement through that close operation.

Authoritative timeline catch-up can use a runtime-only `history` resume purpose. The retained
history session contains only the read results and must release its provider process once replay
finishes. Codex reads the persisted thread and child histories on a temporary app-server and never
loads, resumes, or unarchives a native thread, including legacy records whose native archive failed.
ACP providers spawn the CLI, replay the session through `session/load`, and terminate the process
before returning. Interactive resume remains responsible for repairing a provider session archived
outside Paseo while its Paseo agent is active.

Provider session connection owns every process it spawns until the session is registered with
`AgentManager`. If initialization, persisted-session resume, or initial history hydration fails,
`connect()` must dispose that process before rethrowing; the manager cannot clean up a session it never
received.

## Tabs vs archive

These are two distinct concepts that used to be conflated:

| Concept                    | Scope      | Triggers                   |
| -------------------------- | ---------- | -------------------------- |
| **Tab** (workspace layout) | Per-client | User opens/closes a view   |
| **Archive** (lifecycle)    | Global     | Explicit lifecycle gesture |

Closing a tab on a **root agent** still archives — the tab is the agent's home, so closing it means "I'm done with this agent." A confirm dialog protects against archiving a running agent by accident.

Closing a tab on a **subagent** (any agent with `parentAgentId`) is **layout-only**. The app clears the current client's open-tab label before removing the tab. Another client's open tab remains protected. The agent stays unarchived and stays in its parent's track, so a later parent archive cascades to it when no client still has it open. The user can re-open the tab from the track at any time. Single and bulk tab close apply the same policy.

The asymmetry is intentional: a subagent's persistent relationship lives in the parent's track. Same-workspace subagents are not auto-opened as tabs; the user opens one from that track when needed. A cross-workspace subagent is also auto-opened as a tab in its own workspace so opening that workspace does not appear empty. It remains in the parent's track until it is actually detached.

## Workspace activity

Agent lifecycle status stays literal: a parent agent is `idle` when its own turn is idle, even if a child is running.

Workspace status is an aggregate activity signal computed **per `workspaceId`**. Ownership is never derived from `cwd` — many workspaces may share one directory, and same-`cwd` siblings do not clump under one status. Root agents and cross-workspace subagents contribute their normal state bucket to their own workspace. Same-workspace descendants contribute `running` to the nearest ancestor in that workspace; their non-running attention, permission, and error states stay in the parent's subagents track. This makes a cross-workspace subagent behave like a detached agent for workspace visibility and status without removing its parent relationship.

Running provider-native subagents contribute `running` to the workspace owned by their parent agent. Their completed, failed, and canceled states stay in the parent's subagents track.

Only the parent's current runtime makes a provider child running. A child's stored status is the last report about it, and that report can come from provider history or from a runtime an earlier daemon ran, so a stored `running` child does not make the workspace running or keep the parent's runtime alive. It counts again once the live session reports it running. Closing a runtime cancels the children that runtime reported running; children it never reported keep their stored status.

A finished or failed workspace can be marked unread after it has been reviewed. The daemon restores
attention on its newest eligible workspace-root agent, `error` for an agent whose lifecycle is
`error` and `finished` otherwise, without sending a new notification. Opening a workspace restores
its selected tab; attention on another agent remains unread until that agent is focused or the
workspace is explicitly marked read.

Attention is set by the agent finishing or failing and acknowledged by deliberate focus or
interaction with its chat, including repeat clicks in an already focused pane. A completion
arriving while focused stays unread until the next interaction; leaving does not acknowledge it. Loading an agent's runtime is
neither, so resuming carries the stored attention and the stored last-activity time through
untouched. Forging either makes a background resume look like the user read a workspace and like the
agent worked in it just now, which rewrites the sidebar timestamp permanently — persisted
`updatedAt` is what workspace `statusEnteredAt` is re-derived from on the next daemon start.

The `failed` bucket follows unread `error` attention, not lifecycle status. An agent stays `error`
until its next turn starts, so reading the chat dismisses the red dot the same way it dismisses the
green one. For the same reason every new failure raises `error` attention, including a failed reload
that leaves the lifecycle at `error`, and replaces unread `finished` attention; otherwise the failed
agent would show the green dot or none. Subagents track marks are the exception: they follow the
child's lifecycle, because the track is where a failed child stays visible.

## The queue track

The queue track is the list above the composer of the messages the host holds for the open agent
(`packages/app/src/composer/queue/`). One list covers every sender, in the order the host sends
them: your queued prompts, agent messages, finish notifications, and change-request updates.

The host owns the [queue](#relationships). `packages/app/src/agent-queue/` reads it as the open
agent's `agent.queue` synced collection through `packages/app/src/sync/`, subscribed while the
agent's panel is visible. A hidden panel keeps its last rows and releases the subscription. When you
return or the host reconnects, the client sends its cursor and gets back only the rows added,
changed, or removed since. A queued message therefore survives a reload, is sent with
every client closed, and shows on every client that views the agent. Files upload to the host before
the message is queued, so any device can open a row's attachments.

Rows take these commands:

- **Send now** promotes the row as `interrupt` when your send behavior setting is `interrupt`, and as `steer` otherwise (including `queue`, where the row is already waiting and Send now should not cancel the turn).
- **Edit** is offered on your own messages only. It withdraws the row, then replaces the composer
  draft with its text and attachments, and stages the row's provider switch again. If the host
  already started sending the row, the draft stays as it is.
- **Cancel** withdraws the row.

A message you send directly (`steer` or `interrupt`) runs right away without sweeping the queue track;
queued rows stay visible in place and dispatch after the turn ends (unless held by Stop).

A message sent mid-turn with a staged provider switch is queued whatever the send behavior, and its
row names the target.

A row the host is `dispatching` takes no command. A held queue shows a paused notice. The notice
does not name Stop, because a refused turn start holds the queue too.

A host without `server_info.features.agentMessageQueue` has no queue track. The composer offers no
Queue action there, and a `queue` send behavior sends as `steer`, so it does not cut the running
turn.

## The subagents track

The track is a pill at the foot of an agent's pane (`packages/app/src/subagents/track.tsx`): a count you can read at a glance, and a panel behind it — a popover on wide screens, a sheet on compact ones — holding the rows. It floats over the transcript rather than sitting in a band above the composer, so the timeline scrolls underneath it; `packages/app/src/panels/agent-tracks.tsx` owns that placement, and the pill frame is shared with the task list in `packages/app/src/composer/tracks.tsx`.

The rows combine two kinds of children:

- **Paseo subagents** are full managed agents. Their membership rule (`packages/app/src/subagents/select.ts`) is:

```
parentAgentId === thisAgent.id  AND  !archivedAt
```

- **Provider subagents** are child executions owned by Claude, Codex, or OpenCode. They are not inserted into `AgentManager` as managed agents. Providers emit a separate descriptor and timeline stream through `agent.provider_subagents.*`; the client keeps that state outside the normal agent store and merges only the presentation rows into the track. A descriptor's optional `parentSubagentId` identifies its direct provider-subagent parent; an absent value identifies a direct child of the managed agent.

Clicking either kind opens a workspace tab. On compact layouts it opens in a [sheet](explorer-sidebar.md#sheets) instead, replacing the subagents list in place (Back returns to the list); the sheet hides the composer and shows the agent's model and thinking as one line in its place (`PaneSubtitle`, the row provider subagents already use), and a Paseo subagent's sheet offers **Open as tab** (the full-screen glyph in the header) to get the composer back. A Paseo subagent tab is a normal interactive agent pane. A provider subagent tab is a read-only timeline pane with no composer, archive, detach, rewind, or fork actions. It shows its own direct children in a subagents track. Every subagent pane links back to its parent (`packages/app/src/subagents/parent/`): a pill above the composer when there is one, a parent box in the composer's place when there is not. Both panes use `AgentStreamView`, so message, reasoning, tool-call, and layout rendering stay identical.

Provider timelines use the same structural timeline item format but deliberately have a separate lifecycle and transport. A provider thread/session identifier is not a Paseo agent identifier, and closing its tab is always layout-only.

Provider descriptors may include one compact subtitle. The provider owns its contents and formatting; clients display and truncate it without interpreting provider-specific model, thinking, or usage fields.

### Claude provider subagents: the task protocol

Claude Code announces subagent lifecycle on the SDK stream (`task_started` / `task_updated` / `task_notification` / `task_progress`), and Paseo reads those announcements rather than reconstructing them from sidechain frames. The live source (`subagents/live-source.ts`) and the replay source (`subagents/replay-source.ts`) both translate into one observation vocabulary (`subagents/observation.ts`), so a fact is derived once for both paths instead of once per path. Gotchas that are not obvious from the SDK types:

- **Not every announced task belongs in the track.** Task subagents announce as `local_agent` and workflows as `local_workflow`; a backgrounded shell announces as `local_bash` with the same `tool_use_id` shape, and ambient housekeeping sets `skip_transcript`. The Claude provider normalizes a workflow to a generic provider-subagent descriptor titled `Workflow`, using Claude's summary as its description and timeline opener. Shared storage, protocol, and UI do not distinguish it from another provider subagent.
- **A task that was never declared gets no descriptor, by any route.** Filtered tasks still emit `task_notification`s carrying a `tool_use_id`, and still emit frames carrying `parent_tool_use_id`. Attributing either produces a descriptor with no identity and a defaulted `running` status — a nameless row that never finishes. Status, presentation updates, and sidechain frames all route through the declaration table.
- **Task ids are session-scoped, not turn-scoped.** Cancelling a turn must not clear the routing table: a backgrounded child settles after the interrupt and needs its descriptor to still exist. Cancellation instead terminalizes the declared children that were running in the foreground, and a later `task_notification` is free to correct that guess. Backgrounded children are identified by `is_backgrounded` on `task_started` (set at spawn; a resumed subagent is always background) or, when moved there later, on `task_updated.patch`.
- **A resumed task can be announced again with a new `tool_use_id`.** The first Task tool id remains the canonical descriptor and later ids are routing aliases for the same session-scoped task. The resumed prompt is added to that child timeline.
- **Effort is only reachable through hooks.** It appears nowhere on the message stream at any depth, and the level Paseo requests is not necessarily the level that runs — a model that does not support it is silently downgraded. A hook firing inside a subagent reports the active post-downgrade level next to its `agent_id`, which is the same id `task_started` calls `task_id`.
- **Backgrounded subagents emit no frames carrying `parent_tool_use_id` at all.** Everything keyed off that field sees nothing for one; they are visible only because the task protocol announces them.
- **Only `system/init` and `result` bracket a main-session turn.** Background subagents emit neither on the main stream, while their task frames, their own background jobs' `task_notification`, and `rate_limit_event` arrive with no `parent_tool_use_id`, the same shape as main-session work. `session_state_changed` stays `running` for as long as any background subagent lives (Claude Code 2.1.280), so it cannot open a turn; its `idle` can close one.
- **Nested ownership comes from the launching sidechain, not `spawn_depth` alone.** A sidechain's Agent or Bash tool call records the direct owner of that `tool_use_id`; the following `task_started` inherits it. This routes a grandchild descriptor and child-owned background notifications without relying on labels or flattening them into the managed parent.
- **On replay, `<session>/subagents/` holds every descendant beside the root.** Resolve the tree one proven generation at a time: the root transcript admits direct children, then each admitted sidechain transcript admits its children by `toolUseId`. `spawnDepth` orders candidates but does not establish ownership. Unresolved sidecars remain excluded as ambient or unrelated work.
- **Replay `totalTokens` is a context-size reading, not cumulative spend.** Claude Code finalizes a subagent by summing the _last_ assistant message's usage block and shipping that as `usage.total_tokens`. Summing per-entry usage instead multiplies the cached prefix by the turn count and reports a number several times larger than the live path.

Archived Paseo subagents disappear from the track, by design. To remove one from the track without closing its tab, use the **archive button** on the row — it opens a confirm dialog and archives the subagent on confirm. Provider-owned rows have no individual Paseo lifecycle controls.

The **Archive finished** row at the foot of the panel covers every finished row. It archives idle or errored managed Paseo subagents one at a time, and hides completed, failed, or canceled provider-owned rows in the current app session. Native sessions and timelines are untouched. Running and initializing children remain in the track. If a hidden provider child starts running again, the app brings it back to the track.

To keep the agent alive but remove it from the parent's track, use **detach**. The daemon clears the relationship lifecycle labels, emits the normal agent update, and every client reclassifies the agent from subagent to root/sibling from that updated snapshot.

## Why this shape

The decision was to **decouple "close tab" from "archive" only for subagents**, rather than universally:

- **Closing a tab on a root agent still archives** — preserves the existing UX users are trained on
- **Closing a tab on a subagent is layout-only** — fixes the lossy "click to read, close to dismiss view, lose the row" flow
- **Archive button on track rows** — gives subagents an explicit lifecycle gesture in their home surface
- **Detach button on track rows** — lets a subagent continue independently without killing its work
- **Cascade archive on parent** — keeps subagents from leaking when the parent is archived

We considered universal decoupling (no tab close ever archives, archive is always explicit) but rejected it: it changes a behavior root-agent users rely on.

## Limitations

### Subagent accumulation under long-lived parents

A parent that spawns many subagents will see the panel's list grow; the pill only counts them. Managed Paseo subagents can be archived individually or with **Archive finished**. That action hides finished provider-owned rows locally; this presentation state resets when the app restarts.

### Cross-client tab dismissal

Closing a subagent's tab on one client doesn't affect other clients' layouts. This is the expected behavior of decoupled tabs and is consistent with how layouts have always worked. Archive remains the global gesture for cross-client cleanup.

## Storage

```
$PASEO_HOME/agents/{cwd-with-dashes}/{agent-id}.json
```

`{cwd-with-dashes}` is derived from the agent's filesystem `cwd`. It is not the workspace id; agent storage stays cwd-keyed while workspace identity is the opaque workspace id.

Each agent is a single JSON file. Fields relevant to this doc:

| Field                                        | Type          | Meaning                                                                            |
| -------------------------------------------- | ------------- | ---------------------------------------------------------------------------------- |
| `id`                                         | `string`      | Stable identifier                                                                  |
| `archivedAt`                                 | `string?`     | Soft-delete timestamp (ISO 8601)                                                   |
| `labels["paseo.parent-agent-id"]`            | `string?`     | Parent agent ID, set automatically for agent-scoped creation and removed by detach |
| `labels["paseo.open-agent-tab.<client-id>"]` | `string?`     | `"true"` protects an open tab on that client; detach clears every matching label   |
| `lastStatus`                                 | `AgentStatus` | `initializing` / `idle` / `running` / `error` / `closed`                           |

See [`docs/data-model.md`](./data-model.md) for the full agent record.

> **Neko Agent integration reference:** The sections below describe the fork’s pre-merge behavior. During the 0.19.1 integration, treat them as regression requirements, not as claims about the merged build. See [the merge ledger](./neko-0191-merge-ledger.md) for verification status.

## Change the model of an existing linked remote lead

An authenticated coordinator can call `update_agent` with the linked lead's `serverId`,
`agentId`, and `settings: { model: "<model ID>" }`. Obtain the IDs from
`list_project_leads`. The model must be selectable for the lead's current provider on
the destination host. The tool reads back the model on the same session and does not
send a new prompt. If verification fails or the connection drops, check the lead's
current model before retrying.

An owner using the CLI can run `paseo agent update <id> --model <id> --host <host>` to
apply the same model-only change. Moving to a different provider is a different action.

## Local provider sessions and manager model selection

The global `/local-sessions` route browses recent native Codex/Claude coding sessions without a workspace filter. It is not a complete archive or a browser for ordinary ChatGPT/Claude chats. Already connected entries open their existing Paseo agent. Unconnected entries require an explicit confirmation that the original app/CLI is idle, then reuse the original provider session ID and cwd. External ownership cannot be reliably detected; this is not a cross-application lock. Import can load substantial history, so listing never automatically resumes a session.

The manager can use `list_provider_sessions` and `connect_provider_session`, with `externalSessionIdleConfirmed: true` required for connection. Connection preserves native identity and does not automatically send a prompt or reparent the agent. Subsequent delegation uses the returned agent ID with existing agent messaging tools.

Manager model selection lists every selectable model from each ready provider's current catalog, deduplicated by ID. OpenCode models with explicit free pricing are excluded; unclassified pricing remains selectable with a warning. Ready/catalog availability is not proof of authentication, balance, or successful inference. The top-level new-conversation model picker creates a new manager conversation; the previous conversation is preserved and its context is not automatically transferred. The active manager composer supports the separate switching flow described below. Unavailable explicit selections fail without replacing the current default. An ordinary new conversation without an explicit model/provider uses the catalog's advanced Codex frontier choice and supported high reasoning, honoring an existing configured default where available. Reopening a conversation never changes its model. Explicit model/provider choices are preserved; high reasoning can consume more time and usage than lower settings.

### Reviewed cross-provider handoff

In the manager composer's model menu, selection within the current provider uses the existing in-place model control when idle. Selection of another provider opens an editable handoff review. The draft contains only bounded recent user/assistant prose, excludes tool/reasoning/internal messages, and omits messages matching common secret patterns. This is not comprehensive secret detection: the user must review the exact text before sending it to the named destination provider. At most 12,000 characters are accepted; older history, attachments and tool details are not automatically transferred. The approved handoff is retained as reference data on the new segment. A subsequent provider switch carries that reference into the editable draft and requires approval again for the new destination; it never recollects omitted raw history or exposes provider system instructions. Segments created before reference retention do not retroactively recover their handoff.

The server validates the source is the active, idle segment of its logical conversation and its updatedAt still matches the reviewed snapshot. An older logical conversation can be resumed without first sending a message; inactive segments within a conversation cannot initiate a handoff. The new native session retains source-ID metadata and a UI link to the original conversation. Only the approved text is stored as a JSON-quoted reference-context section in its system prompt; it is explicitly not new authority or copied permissions. Session creation sends no model prompt, and the approved context is first used on a subsequent user message. The context persists for that new session. This is a linked successor, not a unified transcript or a native cross-provider session migration. External applications still cannot be atomically locked by Paseo.

The top-level "New conversation with model" action deliberately starts a separate conversation without a handoff. It is distinct from changing the model of the active manager through its composer.

### Logical manager conversations

The default-assistant state now persists logical conversations with ordered native session segments. Existing managers are lazily registered as a single segment without rewriting their records. A successful cross-provider handoff appends a segment and changes activeAgentId; failures and retries do not create a new logical conversation. New handoff segments reuse the source workspace. A normal new conversation remains separate.

The first segment remains the app's stable tab/workspace anchor. Its panel resolves the active segment before exposing the composer, approvals, stop controls and current stream. Earlier segments are available as paginated read-only user/assistant history in the same pane; tools and attachments are not merged into that presentation. Native transcripts remain intact. This is a single app conversation container, not identical native state or invisible transfer of all context between models.

A room can own several independent logical lead conversations. Its sidebar children and top tabs
refer to the same first-segment anchors: selection, names and open-tab ordering stay in sync.
Provider segments belong to their existing lead; they do not become additional sidebar leads.
Explicit parent labels identify delegated work even when an agent carries the assistant role.

**New lead agent** opens a draft. The first submission persists the lead in that room; an empty
draft is only client layout. Closing a lead tab leaves it available in the sidebar for reopening,
including after reload. Archive and Delete are separate logical-conversation lifecycle actions;
see [Tabs vs archive](#tabs-vs-archive).

Each lead has its own collapsible delegated-work tree and Done group. The collapse preference is
scoped to host, room and logical conversation, so changing provider or reopening a tab keeps it.
The lead's status follows its current provider segment; the separate work count summarizes only
its delegated tasks, including while collapsed. An idle lead with running children remains idle.

Workspace creation through an authenticated agent tool retains its creator address through archive
and folder cleanup. Intended lead association is separate: a lead can prepare planned or source
workspaces for another lead before any agent starts. Provider continuation keeps that logical
association. Legacy records without an association can use unambiguous parent-address evidence
from their exact stored agents. Paths, names, session counts and selected tabs never establish
ownership. Conflicting or missing evidence leaves workspaces visibly room-scoped.

Planned, source, task and preparation purpose is explicit; missing purpose stays unknown. A zero
registered Paseo session count does not imply planned work or absence of external native history.
The assistant tree shows actual child sessions and explicitly planned **Not started** tasks under
their lead. Retained sources stay in Files/development scopes; empty preparation records are
internal workspace storage, not session history. Ordinary project workspace navigation remains
available. Source links and pinned review identities in Files stay independent. Actual sessions
with missing or conflicting ownership show an explicit recovery state instead of being assigned
to a neighboring lead. Each lead's Done group contains actual completed sessions only.

**Remove record** uses the existing protected deletion lifecycle for actual sessions and explicit
planned items. A scoped preview freezes the exact item, room, intended owner, ancestry, record
revision and session inventory; changes require another preview. Retained sources are protected
by declared purpose and actual source references. Removal marks the retained registry record;
safety and review evidence remain. Session-record deletion removes confirmed Paseo records and
timelines, preserving provider originals, generated outputs and preview copies, project/worktree
files, user documents, attachments and unrelated records. The workspace records-only preview
also freezes attached descendants and the sessions that are running. Only reviewed running
sessions may be stopped, and the confirmed group is hidden only after its sessions are gone.
Explicit native deletion and project/artifact cleanup are separate protected actions. Empty preparation folders do not
appear as sessions merely to expose a delete action. Ordinary archived workspace views can remove
their records through the same guarded lifecycle.

Navigation consolidates native segment tabs in client layout only. It does not archive or delete agents. Legacy segments in other workspaces are not moved or hidden automatically. A second client can refresh the logical record after assistant events/focus; there is no cross-application native-session ownership lock.

### Message controls across providers

The common timeline controls target an exact agent segment, message and timeline version, not
the provider selected in a model picker or a child currently running. The active segment can
offer edit, remove and regenerate based on separate capabilities of its native runtime. Prior
segments shown in the same lead panel stay read-only. Regenerating in a different provider is
a reviewed handoff, not an implicit retry or a transfer of the original native session.

Edit and Regenerate are actions on the AI answer. Editing opens the current answer text and
changes the same Paseo tab's future context only after an explicit save. It does not send a
new prompt, rerun tools, or rewrite the original provider transcript. Removing an answer
also affects context only, not files or past tool effects. A provider
must positively attest that it supports the operation, and the server still verifies message
origin, timeline position and whether the session is idle. General rewind availability does not
prove that a provider can remove a particular answer or regenerate it without invoking tools.

A native answer alternative must use the exact originating provider connection, leave the same
original conversation untouched until the user chooses the alternative, and never dispatch a
work turn or tool action while preparing the preview. Recheck the exact native session and
timeline before accepting a preview. If the adapter or target cannot meet those guarantees,
leave the original alone and explain the limitation rather than retrying against a different
provider. A cross-provider handoff continues to require a review of the specific context it sends.

### Project removal with confirmed session deletion

`project.remove.inspect.request` previews all registered workspaces in a project,
including archived records, and their explicit `parentWorkspaceId` descendants.
The client shows the workspace/session counts before sending the exact inventory
as `project.remove.request.deleteSessions`. This opt-in path permanently removes Paseo session records and timelines using
the same deletion path as session-group deletion; it has no in-app undo. It preserves provider-native
history and project/worktree source files. Busy records, cycles, or inventory changes
reject removal; an error after mutation explicitly requires refreshing and reviewing
the partial result before retrying. Workspace mutation gates and repeated inventory
checks protect the selected records; this is not a global project-creation transaction.

Requests without `deleteSessions` keep the legacy remove-project behavior (archive
active workspaces, then remove the project registry entry). Ordinary workspace/worktree
archive and its filesystem reference-count/undo contracts are unchanged. An old daemon
cannot mistake the new inspect endpoint for a destructive remove request.

### Resuming after managed artifact reclamation

Interactive provider creation/resume/reload, a new turn on an already loaded agent,
and terminal creation check for the nearest managed dependency receipt, stopping at
a repository boundary. A `state: retired` receipt requires the trusted daemon setup
helper to recreate verified dependencies before execution starts. The helper receives
the managed worktree root, never an arbitrary shell command; there is no install or
build fallback. Ordinary repositories and history-only reads do not prepare anything.
Concurrent requests for one canonical worktree share the preparation promise. Aliased
paths/receipts, unavailable helpers/donors, and incomplete restoration block execution.

## Development subtask isolation

Agent-scoped `create_agent` in a Git project defaults to a fresh managed branch and
worktree. `workspaceId` selects the source, not a shared editing destination.
Canonical calls and legacy subagent placement follow the same rule. Each task
branches from the source checkout's committed HEAD; uncommitted parent edits are
not copied. The existing managed workspace lifecycle preserves project-relative
cwd, runs dependency setup/reuse, and registers dependencies for reclamation.
Provisioning failure does not silently fall back to the shared checkout.

Set `taskKind: "read-only"` for research/review without edits. This is workflow
guidance, not an OS write sandbox. Non-Git conversations remain shared unless
explicit development was requested, which requires a Git project. Top-level and
resumed sessions are not moved. A cwd-locked caller cannot create an out-of-scope
worktree through this path.

Children report committed changes and test evidence. The lead reviews the exact
committed tip and source, then accepts the whole task once with the SDK's
`finalization.complete(headSha, {sourceWorkspaceId})` or the owning lead's
`complete_task` tool (`workspaceId`, `headSha`, `sourceWorkspaceId`,
`declareComplete: true`). The host atomically stores matching review evidence and
accepted intent; an existing capture must match and is never overwritten. Omitting
the source keeps the existing captured-evidence path. An optional `evidenceId`
pins that capture explicitly. Acceptance is durable before disposable-file inspection,
integration or release application. Unknown user files leave one persisted blocked
intent rather than losing the parent's acceptance. Repeating the same accepted
source, tip and capture returns its current state, including after folder removal;
a different reviewed scope is refused. It does not complete a continuing task
merely because a turn finished. Never infer or automatically declare completion
from idle or a finished turn. The child cannot declare its own task complete.
Report source work ready or merged with finalization pending until
`finalization.status()` reports `phase: retired`; only then report the whole task
complete. Include the persisted blocker when retirement is pending.

The sidebar keeps managed tasks in current work until verified retirement, even
when their provider is idle. Completion attempts, retry time and persisted blockers
travel with the task's workspace identity into Files. Retired work stays out of
normal workspace and Files inventories; its existing archived conversation can
appear once under the collapsed completed handoff list, opened read-only. Archived task
records without a completion, review or finalization status are historical only:
keep them in the collapsed archive-history group, not inline current work or
verified Done. Their provider history is not presumed deleted.

A captured task already integrated into local main and meeting any release requirement can
still lack that declaration. The same maintenance service records `review-needed`
in workspace status and logs without waking the lead or adding a chat message.
Use `inspect_workspace_cleanup` with pagination for a project-wide review.
The conversation archive status still checks remote tracking refs. For task recovery,
`taskReview.localMain` independently checks local main even with a dirty checkout.
`legacy_recheck` identifies an invalidated declaration matching the previous
directory default, source and tip. The owning lead reviews continuing work and
reconfirms each finished task with `complete_task` using the returned workspace,
source and exact tip. Missing declarations also require explicit acceptance.

An untracked root `paseo.json` can pass ordinary inventory only as a regular
non-executable single-link file up to 1 MiB matching a local main blob or one of
the last 128 path revisions. The inventory pins that blob and checks it again
before retirement. Unverified copies, changed files and links remain blocked.
The issued dependency recovery path retains its stricter checks.
No reminder declares completion or retires
anything. Missing ownership prevents a reminder; active work leaves a pending review
with its liveness blocker. The existing maintenance pass rechecks pending reviews.
Settled reminders create no further model turns.

Daemon maintenance rechecks pending declarations every five seconds, with per-task
retry backoff capped at five minutes. Restart resumes pending and blocked intents.
Cleanup uses the existing finalizer only after local main contains the captured tip,
any required release is verified, and all runtime/delivery/terminal/consumer gates
pass. Status exposes the declaration, attempt count, next retry and blocker reason.
A new prompt or queued work cancels approval; changed tip, ownership or reviewed
scope requires a fresh declaration. Maintenance never adopts an advanced tip.
Unknown files remain blocked for review; do not substitute shell deletion. Validate inspection against the
entire ignored inventory after the real build, including generated package outputs.
A fixture covering one cache does not establish that a built task can retire.

For fresh trusted delegated tasks on macOS, the host requests copy-on-write clones
of matching tracked media in docs directories on the same volume. Each checkout
keeps its own files. Git still materializes a full checkout first, so allow room
for the initial copy. Different bytes, links and unsupported filesystems keep
their normal Git contents.

Standalone tasks can retire with a recognized Cargo cache or Vite build. The host
checks the committed build inputs and the ignored inventory. Cargo requires its
cache tag, profile lock and recognized compiler files. Vite requires a hashed
entry point, matching Git blobs for public copies and matching decompressed
sidecars. Additional outputs, including mixed .cache directories, can still
block the whole checkout. Preserve data such as local databases outside disposable
worktrees. An explicit workspace archive without a finalization journal stops
automatic retries and keeps the branch. The daemon still resumes interrupted
finalization journals.

Keep persistent daemon, GUI and provider temp outside task/controller scratch.
A process can still depend on an inherited temp directory without an open file.
Attachments created there can also outlive the process through history links;
retain the task and report cleanup pending while those references remain.

Use `paseo workspace finalize <workspace-id> --inspect` for a read-only preview,
`--status` for the persisted result, or the interactive command without either
flag to review and confirm the full tip immediately. The SDK retains
`finalization.inspect()`, `apply(token)` and `status()` for this manual path.
Interactive inspection and application share one connection; preview tokens
cannot be carried to a new invocation. `retired` is the cleanup completion proof.

A never-started task with no task-local sessions can finalize only through its persisted
creator, whose parent chain must resolve to the canonical owning lead conversation.
Empty legacy tasks without creator provenance still fail closed. Empty inventory does
not skip exact capture, integration, applicable release checks, idle or consumer checks.

A failed setup does not need a successful install just to retire its owned task. A server-issued
preparation with a confirmed closed writer can finalize before dependency publication when
its exact root/repository/branch/host still match. That path permits only the task's lab
manifest and exact private writer-fence bookkeeping. Dependency receipts, dependency/build
trees and unknown scratch or user files remain blocked for review/recovery; they are not
adopted as successful preparation or silently discarded.

The configured release repository (PASEO_RELEASE_REPOSITORY, default ~/workspaces/paseo)
and checkouts with the managed release producer on main require an exact installed-release
receipt containing the reviewed tip. Standalone projects have no Neko release requirement.
The final receipt records the verified local main SHA in appliedRevision for standalone tasks.
An empty appliedRevision in the earlier completion declaration is normal. Check the persisted
state and reason for the actual blocker. Maintenance logs transitions and every twelfth
retry. Ignored build links named node_modules, target, dist or .audio-cache are removed
as links only. Their targets are never traversed by this classification. Missing creator provenance additionally requires an explicitly
reviewed host-managed lead association and task purpose. Mutable parent labels
only corroborate that declaration. Sources, planned work and preparation records
are ineligible. Supported new activity invalidates pending approval; admission is
fenced during archive. Unknown external consumers block removal, but filesystem
and process snapshots cannot lock out uncooperative external writers.

The reviewed operation closes eligible idle task runtimes, archives the exact
owned checkout and verifies its removal before nonforced deletion of the
unchanged merged local branch. Its preview includes the generated output roots
that leave with that checkout. Conversation/native history and immutable review
evidence remain; permanent session deletion is separate. Retired tasks leave the
normal session and Files inventories. General dependency-registry repair and
retained build/updater-candidate policies remain separate maintenance work.

### Failed clone scratch during whole-task retirement

An issued, positively closed preparation may retain its private partial clone. The
finalizer must verify that exact preparation's original host-issued context and
external scratch owner, original kernel-writer inode and scratch binding, sealed donor
manifest, and every remaining payload/link as a donor subset. Unknown files, foreign
owners, changed bytes, in-use trees, pending reclaim or publication intents remain
blocked. This is read-only inventory proof, not setup retry or dependency adoption;
normal finalization rechecks it before guarded whole-worktree retirement. External
owner/context audit history remains retained. Never remove scratch by shell to make
finalization pass.

Failed scratch may predate subsequent reviewed source commits. Retirement verifies
the original external writer/scratch bindings and donor payload, not a newly derived
binding from current package metadata. This never proves dependencies ready or
permits setup/adoption; current source remains subject to exact reviewed Git scope.
