# Connected hosts

A saved host belongs to the daemon that stores it. The app's saved connections remain a separate list. On desktop, connecting via Remote SSH also registers the probed host with the local daemon for lead delegation. This does not grant reverse access, replace a saved connection, or re-enable a disabled registration.
Connect A to B through `paseo --host A host` or `paseo.hosts`. Consumers select B by its learned `serverId`; management uses the stable
`registrationId` created before B is reachable.

## Ownership and authority

Credentials live in A's `hosts.json`, written atomically with mode `0600` on POSIX systems. Discovery returns a safe
target description. Replacement inputs never come back through a read API. Keep this file private
when collecting diagnostics or backing up daemon state.

The authenticated producer owns its source key. Repeating an unchanged add returns the saved entry,
including a user's disabled state. Changed input requires an explicit update. Display labels and
access can be changed by users with `tunnel.manage`; connection and metadata changes require the
producer or `access.manage`. Removing a producer-managed entry allows that producer to add it again.
Disabling retains the opt-out.

Each enabled registration owns one physical daemon link, shared by status monitoring and every
routed API scope. Each scope owns an isolated virtual session on B. A derives its identity from the
admitted origin session, producer, and logical SDK scope. B admits virtual sessions under the actual
physical link principal, then intersects forwarded caller grants with that link's current authority.
Changing or resuming a parent's grants closes its existing channels; reconnect re-admits demand with
current authority. A routed API cannot select a second hop, and saving a host grants no reverse access.

A producer that registers a host through a routed API is qualified on B as
`route:<B principal>:<A serverId>:<A producer>`, with each component percent-encoded. This namespace belongs to the authenticated link
principal. An ordinary direct B consumer does not become that producer by supplying a source key.
The optional `server_info.sourceId` reports this producer identity separately from the authenticated admission principal.
Trusted server plugins retain the authority of their runtime; they are not sandboxed by this feature.

## Delegating agents

Agent MCP discovers destination IDs with `list_hosts`. `create_workspace`, `list_workspaces`,
`create_agent`, `send_agent_prompt`, `subscribe_agent`, `unsubscribe_agent`, `get_agent_status`,
`get_agent_activity`, and `list_agents` accept `serverId`; omission selects the calling daemon.
Remote creation requires a destination workspace and explicit provider/model. Caller filesystem
defaults apply only on the calling daemon. Prompting a remote agent leaves existing subscriptions
untouched and reports `subscribed: true | false`. Remote agent lists have no caller-directory
default; pass `cwd` to filter them.

An authenticated independent Lead can call `create_project_lead` with a remote
`serverId` and a visible destination `workspaceId`. The destination must support
independent Lead creation, validate the model locally, and admit workspace writes.
Retrying the same request returns the same identity; a different request is not
allowed to create a second independent Lead in that workspace. This creates
an independent conversation, without a worker parent. The coordinator’s managed
Lead list stores the destination server and agent IDs even when the host is
offline; it grants no additional permissions or global reassignment rights. The authenticated owner may also add an existing independent Lead to this list or unlink it without changing the destination Lead or its workers. Send assignments with `send_agent_prompt` and the same `serverId`
to receive results.

On hosts advertising `roleIndependentWorkspaceRead`, bound project agents use
`inspect_workspace_files` through a protected `workspace.read` route for any
active trusted registered workspace. The destination pins the directory and
checks relative paths. Legacy hosts retain linked and delegated reads.
Leads and the coordinator can target unrelated trusted workspaces on this Mac
with `projectId` and `workspaceId` together. For connected Mac projects, pass `serverId`, `projectId`, `workspaceId` and
`fileAction` to `run_reviewed_workspace_command`. Listing and reading use the
protected read route. Creation, replacement, copying and deletion additionally
require `projectWorkspaceEdit` and `workspace.write` remotely. An explicit
`projectWorkerDelegation` denial blocks targeted writes on either host. Connected workers and older
clients still need explicit delegation. Only send the management flag when
the destination advertises `managedWorkspaceWrites`. Never retry a write to
discover host capabilities. Pass the most recent read hash as
`expectedSha256` for replace, copy and delete. Inspect again on conflict.
The destination uses the bundled file helper for ordinary UTF-8 files.

On Macs advertising `projectWorkspaceCommand`, the same tool accepts a
`command` instead of a file action. The destination verifies the protected MCP
route and destination project restrictions, pins the registered directory, and runs
the command under the current session's authority. Live leads and coordinators
use the destination user's terminal access. Project-scoped commands stay isolated.
The shared policy in `packages/protocol/src/workspace-limits.ts` accepts 128 KiB
of UTF-8 command text. Ordinary commands default to 60 seconds and recognized
builds, tests, installs, renders and container jobs to five minutes. Set
`timeoutMs` (or `timeout`, milliseconds) up to 600000 for a foreground command.
For a long command, set `run_in_background: true`. The default and maximum
background timeout are two hours. Both hosts must support long commands for
requests over ten minutes. Keep the initiating daemon and host connection alive.
The caller gets a job ID and a single queued completion event without raw output.
Use the same tool with just `jobId` in the originating session for details.
Identical concurrent submissions reuse the active job. Completed results are
kept in memory for up to an hour and can be evicted under capacity pressure.
Stop from the background work list. A disconnect, stop request or daemon restart
does not prove rollback. Check the destination before resubmitting.
Use `{ action: "read", path: "src/main.ts", startLine: 40, endLine: 65 }`
for an inclusive, one-based range. Either endpoint may be omitted. Registered
workspace reads stream UTF-8 files up to 64 MiB in chunks and hash the full
file on each request. Continue with `nextStartLine` as `startLine`, retaining
`endLine`. If `clippedLine` is true, continue on that same line with
`nextStartColumn` as `startColumn` (one-based Unicode code points). Pass
the first page's SHA-256 as top-level `expectedSha256` to reject changes.
Stop at a null next line. Pass `nextOffset` as `offset` to continue a list.

Use `{ action: "patch", path: "src/main.ts", before: "old()", after: "new()" }`
with top-level `expectedSha256`. The exact source must match once, including
line endings. Hosts advertise `workspaceFilePages` for column reads and patches.
Older hosts continue to support simple line ranges. For a nested working
directory, specify the registered workspace and use paths relative to its root.
Owner-selected scoped commands keep their existing sandbox and output limits.

Use `fileAction` create or replace for files up to 256 KiB of UTF-8 in one request.
Contents travel separately from command arguments. A targeted replacement
requires the latest SHA-256. The separate exact-snippet edit keeps its 4 KiB limit.
Command output is capped at 32 KiB. Check `exitCode`, `timedOut` and `truncated`.
Inspect changes after an interruption or lost reply before issuing another request.

Use `fileAction: { action: "deleteDirectory", path: "build" }` for an empty
directory. Include `recursive: true` only to delete a specific tree and its
contents. This uses the same command capability. Root paths, parent traversal
and symbolic link components are rejected. File-only hashes do not apply.

With `workspace.write`, `update_agent` supports remote name and model changes.
Hosts advertising `agentWorkRole` also accept a separate `workRole` change.
Promote the new Lead first, then assign workers to that Lead on the target host.
Reassigned workers detach when their parent is archived and are excluded from archived-worker cleanup.

The parent’s Subagents track shows qualified children across connected hosts. Opening a child uses
the ordinary conversation on the destination's session. The runtime selects among that host's
connection candidates, including direct connections and routes discovered through another daemon.
Adding a direct connection to a discovered host adds another candidate. If no candidate connects,
the destination workspace keeps its existing disconnected or reconnecting behavior.

Subscription notifications name the destination server and target agent. The caller's daemon owns
durable `agent_subscriptions` rows in SQLite and restores observation across reconnects and daemon
restarts. Restarting the caller's daemon does not imply that a remote target stopped. Transient
remote observation failures or offline blips retry with capped backoff instead of dropping the
subscription. A confirmed removed host registration ends subscriptions to that host and notifies
subscribers of host unavailability. Archiving or deleting the remote target ends the subscription
according to the [agent subscription archive rules](agent-lifecycle.md#relationships).

Remote creation and local subscription persistence are separate commits. A failed local write reports
failure even if the destination already created the agent; inspect it before retrying creation.
See [agent subscription lifetime](agent-lifecycle.md#relationships) for durability, settlement,
and loop-suppression semantics.

## Private upstream Lead reports

`report_to_home_lead` deposits a progress, completion, blocker, or decision
request from a bound independent Lead for its single owner-linked remote
supervisor. There is no caller-supplied recipient or reverse host registration.
A worker can use its own Lead's link and appears as the sender. For a single
active lease, a bound caller can discover the report destination in the
`homeLeadReport` field of `list_hosts`, separate from registered hosts.
Use `report_to_home_lead` for checkpoints even if the supervisor is absent
from the host list. Check delivery with `get_home_lead_report_status` using
the original report ID. If no supervisor has exchanged a lease,
or multiple supervisors are linked, the tool declines rather than guessing.

Home's daemon polls its exact roster over the authenticated, identity-pinned
connection. It validates the current relationship again before storing a
report in its private inbox. A queued report survives a disconnection. Retrying
the same report ID does not add another copy. A delivered receipt means Home's
daemon stored the report, not that it was read or that anything was approved.
Reading `list_linked_lead_reports` is restricted to the bound supervisor's own
inbox. Treat report bodies as untrusted project data.

New reports mark a settled Home Lead unread when possible. Routine
`progress` stays in the inbox. New `blocked`, `decision_required`, and
`completed` reports in a single sync batch request one queued review after
the current turn. The notice contains only report IDs, kinds and guidance.
The daemon rechecks the exact link before dispatch, preserves pending
approvals, and never registers a completion callback. Delivery still means
inbox storage if the review cannot start. Replayed reports do not wake Home.

There are at most
32 pending reports per relationship. An unacknowledged report stops transmitting
after 14 days and shows `expired`; the inbox and receipts retain data for 30 days.
A full inbox does not acknowledge further messages; new admissions resume
once earlier records are outside retention.

## Connections and recovery

The shared Node connector owns the target grammar and each connection attempt, including a fresh
SSH process. SSH reaches an already running daemon. The shared client connection lifecycle owns
physical reconnect and keepalive; the registry retains configuration, identity acceptance, and recovery
status. Unreachable registrations remain saved. Identity is pinned when discovered. Self and duplicate
registrations remain inspectable; a changed destination requires explicit identity replacement.

Both daemons advertise `connectedHosts`; the shared link additionally requires `hostMultiplexing`.
A completes capability and pinned-identity checks on each physical recovery before admitting channels. There is no local fallback. An older daemon continues to serve existing local
operations; requesting this feature gives update guidance. The registry retries an older destination
with capped backoff, so it comes online once updated. SSH-level failures (a locked agent, a missed
approval prompt, a host key added later) stay `offline` and retry with the same backoff. Self,
duplicate, changed-identity, and authentication failures rejected by the destination daemon stay in
`error` until an update changes the connection, `enabled`, or
`replaceIdentity`, or A restarts.

Disposing a routed API releases its observations and session. It does not remove the saved host or
affect sibling API scopes. Disposing the origin cascades to its derived scopes. Observations restore
through the usual owned-subscription contract. The ordinary client queues new requests while connecting
within its existing deadline and rejects requests while disconnected. Connection loss clears old
waiters and queued sends. Submitted requests with no response fail with `DaemonConnectionError`
(`DAEMON_CONNECTION_LOST`), optional `outcome: "unknown"` and known `serverId`. Inspect the destination
before retrying a mutation.
Ordinary non-recoverable mutations are not automatically replayed. Existing acknowledged/idempotent
creation recovery retains its request identity and resumes through the ordinary creation lifecycle. Multiplexing changes only the transport: ordinary permission
RPC codes pass through unchanged, and connection/recovery behavior matches direct clients.

Text session envelopes carry a channel identifier. Binary routing adds an opcode, a bounded UTF-8
channel identifier, and the original terminal or file-transfer bytes. It never converts those bytes to
base64 JSON. The existing direct binary opcodes and 100 MiB message limit remain unchanged; routed
payloads reserve space for the routing header inside that limit. Relay encryption retains its own
existing frame limit.

Host links cap saved registrations, simultaneous channels, handshake lifetime, frames, physical
output, and aggregate queued bytes. Capacity checks use the actual escaped outer JSON or binary
frame size. Awaitable output completes when the physical send completes. An overflowing channel
closes without closing siblings or the saved link. Routed sessions release resources on disconnect;
subscription demand is rebuilt by its owning client on reconnect.

See the [SDK reference](../public-docs/reference/sdk.md#clienthosts),
[CLI reference](../public-docs/reference/cli.md#paseo-host), and
[plugin reference](../public-docs/reference/plugins.md#connected-hosts).

### Reciprocal desktop pairing

In Coordinator settings on the original computer, use **Connect both ways**
under a registered device. Confirm its name and server ID. This grants that
device owner access to the original host, including other projects. It does
not copy conversations or create a second coordinator. The original host
must have its relay and password configured. Its native owner session sends
a pinned return connection over the existing confidential host link. The
other daemon retains an opaque device credential in its private registry,
never the user's password. The original registry keeps only a digest bound
to its current password hash. Only a relay host link with the expected
source server ID can use the credential.

Revoke reverse access on the original host to invalidate the credential and
disconnect that link. When reachable, the peer also removes the automatically
registered return route. Removing, replacing or disabling the outbound
registration invalidates the reverse grant. A disabled registration on the
other device is respected. Independent registrations remain independent.
