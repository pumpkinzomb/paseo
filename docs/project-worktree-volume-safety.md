# External project worktree placement: staged safety contract

This branch introduces authenticated project-scoped **configuration** and a
native verification/registry guard, not an enabled placement or migration
feature. The server still creates tasks under its current configured worktree
root. No operation here creates, copies, moves or deletes a task directory.

The host advertises `projectStorageManagementRpc` for the SDK’s
`manageProjectStorage(projectId, operation)` method. List returns a revision,
preferred location ID, at most four saved locations and their mount status.
Registration takes two owner-picked existing roots and obtains the native
volume identity from macOS, not the caller. Register, prefer and remove require
the last observed revision; stale changes are rejected. Removing a location
referenced by a workspace is rejected, including archived workspaces. The
response always says `placementEnabled: false` until the creation and migration
transactions are actually implemented. It is safe to stage preferences, not to
treat them as active routing.

- A future owner-facing action supplies existing user-selected worktree and
  dependency-release directories, not a device name or UUID. The native
  preflight derives the canonical mounted APFS volume, checks the reported
  UUID and device identity, and verifies both directories are physically on
  it. The dependency-release directory check does not substitute for the
  existing sealed donor content/digest verification.
- A staged new-task planner applies only to an authorized project-owned
  creation. Per-request `internal` overrides the saved preference without
  probing the mount. Automatic mode defaults to the project’s exact saved
  UUID; unconfigured or genuinely absent selected storage may use the
  existing internal allocator before intent/dispatch. A present but
  incorrect, redirected, inaccessible, or incomplete mount is an error.
  Once a new placement starts, reconnect or fail the operation; never retry
  against the internal location under the same task identity. The planner
  is not wired to the active daemon entry or UI yet.
- A future placement workflow must write the exact physical storage binding
  with the workspace record. A bound task whose storage disappears does not
  become an internal task. The current guard rejects it before scoped archive,
  restore, normal task dependency preparation and runtime/finalization paths.
  A bound task without its original checkout cannot be recreated by the
  legacy scalar restore path.

## Required before enabling the feature

1. Wire the authenticated native registration API into the owner-side folder
   picker. Continue to verify the registered roots on every use, separately from
   the preflight that happens before committing the preference.
2. Integrate the isolated enrollment seam into managed creation. It checks
   the exact commit and physical primary Git directory, dispatches from the
   verified project parent with no mount-directory creation, atomically locks
   the new registration with `git worktree add --lock`, and rechecks the
   mount and exact Git record before returning. Detachment at or after
   dispatch leaves a possibly locked record for scoped recovery, not an
   internal fallback or a speculative rollback. This seam is not called by
   the current worktree workflow. An isolated journal seam now fsyncs a
   private immutable intent (project, workspace, donor, mount, branch and
   exact commit) before dispatch. Read-only recovery can recognize the
   exact existing nonce-locked task after reconnect but never redispatches
   or silently adopts it. A staged registry adoption seam accepts only the
   complete durable outcome, native authority, sealed donor revalidation and
   an atomically unclaimed exact workspace ID and checkout. It leaves the task
   unprepared. This is not called by the active daemon creation workflow.
   Integrate approved intent, adoption and dependency/worker admission before
   enabling it. Other projects and existing internal tasks must keep their
   present behavior.
3. The native recipe resolver now preserves old internal fingerprints and
   returns the exact registered external location for a durably pinned task,
   provided the configured project donor ID/digest matches its recorded seal.
   It rejects unregistered and ambiguous placements and never chooses an
   internal donor after a disconnect or preference change. Before enabling,
   ensure creator reservation, worker admission and durable recovery are
   ordered across the actual new-task orchestration. Today the generic
   workspace workflow can schedule setup before the new task creator is
   allocated; a trusted external enrollment cannot use that ordering.
4. Daemon deletion and recovery no longer run repository-wide
   `git worktree prune`. Recovery may remove only its exact unlocked, missing
   internal registration after verifying the recorded path and branch. Before
   enrollment, also protect external registrations from Git's own background
   maintenance and user-invoked prune (for example, use explicit Git locks
   with guarded unlock). Audit reconcile/repair/finalization and restore for
   detached, changed-volume and genuinely deleted-checkout cases.
5. Move an existing worktree only through an explicit migration transaction
   that preserves the source until verified and coordinates Git registration,
   workspace path and its active references (agent, setup, terminal, scripts
   and preview). The preference control alone is not a migration transaction.

## Narrow native creation entry

For the first real integration, use the agent-scoped Git development branch in
`agent/tools/paseo-tools.ts:provisionDevelopmentTask`, through the
`bootstrap.ts:createPaseoWorktreeForTools` service adapter. Do not enable it for
generic checkout, PR, top-level/no-caller, or local-directory requests. The
existing `workspaceBackgroundIntent` binds the authenticated current caller
and its parent workspace; `creatorAgent` is that caller, not the new child
agent created later. Read and validate the caller/lead/project before emitting
an enrollment intent and again before committing the workspace record.

The staged `enrollProjectOwnedDevelopmentTask` orchestrates this binding with
the planner, real Git enrollment journal and scoped registry adoption. It
returns an unprepared record. Its internal branch delegates to the normal
allocator only before external intent, and external failures cannot get
converted into internal retries. To wire the adapter safely:

- The native provisioning service now supports a side-effect-free workspace
  record candidate using existing caller/lead derivation, plus normal
  delegation/lifecycle publication only after its exact external registry
  record has been committed. An authenticated adapter must supply that
  candidate to the atomic enrollment transaction, reserve the workspace ID
  and journal before Git dispatch, and ensure publication/recovery are
  replay-safe. Existing ordinary worktree creation uses the same publication
  helper.
- Reuse the normal pre/post worktree hooks, comparison-base metadata, config
  seed, delegation evidence and worktree invalidation, but refuse changes
  to the selected path/repository after native validation. Scope the first
  integration to fresh branch-off from one exact commit.
- Call the existing worktree setup workflow only after successful registry
  enrollment and preserve its runtime dependency gate. The prepared receipt
  must be issued for this new physical root and sealed selected donor; neither
  a locked Git checkout nor registered metadata means setup is done.
- Generic worktree deletion now refuses Git-held worktrees and requires
  fresh proof the exact registration is absent before residual directory
  deletion. A bound external archive fails before workspace records or task
  files change. Before activating external routing, add its distinct,
  authority-checked archive/lock-release/recovery lifecycle instead of leaving
  users with a create-only path.
- Add a runtime capability only after mounted, absent, wrong-volume, midflight
  detach, process interruption, reconnect and caller-revocation cases pass
  through the actual creation adapter. A UI choice simply carries the choice
  for new tasks; it cannot alter a live or disconnected task.

## Relocating an existing linked worktree

There is no supported production operation in this branch to relocate an
existing workspace. The preferred new-task location is not a relocation
command. A disposable fixture demonstrated only Git's relink primitive:
when the destination is a verified copy of a linked worktree including its
actual admin pointer, `git worktree repair` can relink the admin directory
and preserve HEAD, index, untracked files and lock, with reverse repair as
rollback. That test used a single physical volume; it is not production
cutover evidence or a recipe for running against live paths.

Expose relocation only as a separate native preview/commit/recovery
transaction. It must inventory and fence exact task agents, providers,
runtime services and dependency writers, preserve the internal source and
Git index, stage fresh source on the exact UUID without partial dependency
trees, journal the old/new checkout and path bindings, relink Git and validate
the registered agent/workspace/service destinations, issue a fresh dependency
generation, and verify service readiness before finishing. An interruption
must resume or reverse the exact cutover from verified journal state. It never
creates a new internal instance of a disconnected task.

## Exact 0.16.22 owner-created task entry

The normal graphical request is `workspace.create.request` on a native
`Session`, through `handleWorkspaceCreation`, `handleWorkspaceCreateWorktree`
and its session-local `createPaseoWorktreeWorkflow`. This path has a native
idempotency reservation for actual workspace IDs. It is distinct from the
bootstrap tool wrapper and generally has no agent/parent provenance. Do not
derive managed native agent provenance from renderer-supplied caller fields.

Trusted owner authority is available at authenticated WebSocket admission:
`SessionAdmission.principalId` (not the client-provided hello ID), established
owner permissions, and reconnectable rather than plugin or Hub lifecycle.
An owner route must carry a dedicated server-minted admission to the
reservation and revalidate it at dispatch and before registry commit. Do
not rely on default `SessionOptions.sourceId`, which can be missing and may
default to `owner` elsewhere or be reformatted for routed sources. Record a
separate authenticated owner provenance instead of forging an agent ID.
The managed dependency preparation authorizer, stored record and receipt
then need a separately scoped owner-origin recipe and recovery case.
Preserve the ordinary no-parent semantics and existing owner session
creation; imported change requests/checkouts remain outside this path.

`prepareExternalBranchOff` is the narrow pre-Git planning step on this
lineage. It uses the same canonical project/default-ref resolution and
offers the actual external path to the existing before hook. A veto
propagates; any hook rewrite of the approved enrollment identity is
rejected. It captures the exact resolved base commit and does not mutate
Git. The future owner adapter must use that captured plan when it journals
and enrolls. This step is not exposed as a task router and does not enable
placement; the native owner provenance, managed preparation, post-hooks
and resumable external archive/restore still need one integrated proof.

The exact native owner source is now carried by a server-local,
nonserializable reservation admission from trusted WebSocket transport to
the normal worktree workflow. It is mintable only for an attached resolved
owner socket (not a routed virtual source or plugin), and ceases to validate
when the physical source disconnects or owner permissions change. The
external planning adapter consumes that exact admission and rechecks it
after profile, donor and branch preparation. There is no privileged
enrollment consumer in the actual workflow yet, so this change cannot
activate placement or change where ordinary tasks are created.

The staged owner writer uses the revocable admission to journal durable
owner/host origin, not a synthetic parent or agent. It enrolls one locked
Git path, runs the post-Git lifecycle adapter, reattests owner/selected
profile/donor and exact Git, then adopts the registry record and only then
calls publication. Owner-specific setup recipe identity is domain-separated
from existing agent and internal fingerprints and bound to the canonical
approved host, donor and pinned volume. This is not an issued dependency
receipt; raw dependency execution still rejects an owner-only task until
its native worker and receipt authorization adapters prove the whole setup
lifecycle. No production service binds these writer ports, and no external
task runtime or archive is enabled here.

The owner enrollment can now build the standard uncommitted native
workspace candidate and publish the ordinary workspace lifecycle against
the actual FileBacked project/workspace registries. The optional disposable
registry fixture proved Git and donor enrollment plus reopen of the exact
owner-origin record from disk, and confirmed no early lifecycle or setup
publication. The bound dependency identity recognizes this host's
owner-origin record only if it has a mounted pin and sealed donor; issuing
or validating any preparation additionally requires a project-scoped
recipe fingerprint, never the legacy source lineage. The fixture proves
no recipe, wrong-host and nonnative volume fail before issuance. It did
not launch the actual dependency worker on a native external disk or start
a daemon; live setup/runtime enablement remains unavailable.

The common worktree service accepts a private owner allocator only if the
host binds it; production has no such binding while external archive is
disabled. The disposable exact owner writer exercises this common entry,
normal pre-adoption base metadata and `worktree.create.after`, atomic
registry commit followed by `workspace.create.after`, and registry reopen.
For a resulting owner-origin task the normal setup runner refuses to
substitute arbitrary setup commands when managed setup or runtime proof is
absent; it also never auto-renames the branch bound by its enrollment
journal. The separate checked-in native worker fixture passed real sealed
donor preparation and verified-receipt recovery on a disposable local
checkout. Neither fixture claims successful host-managed setup on a
physical external owner task; the registry fixture uses a mock mount and
is explicitly rejected by the actual native volume check.

### Owner allocator and physical test handoff

`createOwnerWorktreePlacementAdapter` joins the production-shaped parts:
exact checkout identity, project/profile/donor selection, the existing
before hook and frozen base, private journal, locked native Git,
pre-adoption metadata/post-hook/config seed, and normal provisioning
publication after real registry adoption. The host does not install this
allocator in its Session while archival is incomplete. Host activation
must bind the exact configured project dependency recipe, existing verified
project-parent directory, authenticated owner reservation and per-request
storage choice; the adapter does not inherit arbitrary recipe data from a
renderer or create a project directory on a potentially detached volume.

The optional tiny physical-owner fixture is in
`external-worktree-enrollment-journal.test.mjs`. It should run only in a
prepared matching isolated checkout with its own verified independent
closure. Node may use a source-only resolver to map repository-relative
`.js` source imports to matching `.ts` files inside that same checkout;
never resolve missing vendor modules from another checkout. Set
`PASEO_TEST_NATIVE_REGISTRY=1`, `PASEO_TEST_NATIVE_OWNER_FIXTURE` to a fresh
owner-private empty `paseo-owner-worker-fixture.<suffix>` under the verified
external mount's existing `Paseo` directory, and provide exact
`PASEO_TEST_NATIVE_OWNER_MOUNT` and `PASEO_TEST_NATIVE_OWNER_UUID`. Use the
test filter `real project/workspace persistence`. A pass requires exact
created Git worktree, owner-origin registry record, invoked native worker,
`prepared` with writer `closed`, correct receipt and sealed dependency
bytes. Send only the verified tiny fixture to recoverable Trash after
recording results. Skip if the matching independent closure or native
filesystem authority is missing.

### Why archive/restore gates activation

Generic workspace archive/remove rejects all Git-locked external tasks
before changing records or stopping setup. That is intentional; enabling
creation alone would leave users with tasks that cannot be archived or
deleted. A valid external archive transaction needs credentials and a
durable receipt for the exact registry binding, real current mounted
volume, native Git common directory, current path/root identity, the
journal nonce in Git's lock reason, and validated writer shutdown. This
must allow newer task commits: the enrollment starting HEAD is not an
archive ownership proof and must not be required to remain current.
Never remove/unlock with a loose project-global Git command. Disconnect
must stop before metadata teardown or a second local restore. Recovery
must distinguish archive-only (preserves worktree/lock) from an authorized
Git removal, and restore only the exact registered binding. Test post-task
commits, a foreign/replaced lock, detach during recovery, and working
sibling registrations before enabling. The current setup-worker proof,
even when passing, cannot substitute for these lifecycle checks.

The isolated archive-only/restore transaction now keeps the Git nonce lock,
files and history. It validates the durable owner journal and original
checkout inode within the recorded volume UUID, current device and mount and retained Git checkout
without requiring the creation SHA, then compare-and-swaps only this
workspace's archive state while the caller's writer fence is held. It
never unlocks or removes directories, prunes registrations or falls back
to a new checkout. A replaced directory with the same Git pointer is not
the task. Current proof is disposable real Git/journal with injected
mount and quiescence; production has no authenticated lifecycle binding
or dependable scoped daemon drain yet. Destructive delete would need a
separate exact recoverable removal protocol and is not covered by this
archive-only transaction.

The retention adapter can reconstruct the parked owner's original
enrollment from the exact registry record and private journal after restart:
the request supplies only a workspace ID and operation, not storage paths,
branch or commit. For a conservative first activation, require idle-only
archive/restore. The existing task-finalization gate can hold a committed
workspace-specific admission while an exact inventory certifies zero live
agents, PTYs, services and setup; it does not stop unrelated or target
processes. This idle guard is not proof that production supplies that
inventory or every writer is fenced. Legacy archive can log terminal
enumeration and cleanup failures and continue, so its teardown is not an
appropriate implementation of this proof.

Archive-only and restore do not launch workers or preview services.
Reactivation is only of the exact mounted registry record. Future commands
must revalidate the actual dependency receipt and current task identity;
if APFS assigned a different current device number to the same UUID, do
not silently adopt the prior issued ctx/receipt or start an old preview.
An explicit verified worker-closed remediation path is needed to rebuild
that receipt without overwriting files. Physical matching owner-worker
fixture, prepared package build, actual session activation/lifecycle
operations and strict complete runtime inventory remain release checks.

### Remaining owner activation review (exact .22 lineage)

Leave the capability false; the remaining acceptance is two bounded
production adapter changes, not another independent storage primitive.

1. **Native session creation adapter.** Bind
   `createOwnerWorktreePlacementAdapter` at `Session.createPaseoWorktree`
   only for a native authenticated owner's immutable idempotent reservation
   and a supported foreground branch-off, passing the server-approved
   project recipe, exact registered physical parent and native
   per-request storage choice. Run the actual workflow through the existing
   prepare/runtime receipt gates. From the prepared candidate closure,
   verify an owner request creates one exact mounted task with ordinary
   hooks, that external absence/explicit internal route to the old allocator
   before journaling, and that detach/revocation after dispatch creates
   no second task. A standalone adapter or injected mock allocator is not
   a substitute for exercising the authenticated session path.
2. **Native archive-only / restore adapter.** Add explicit archive-only
   handling under `handleArchiveWorkspaceRequest` (normal wire message
   `archive_workspace_request`) and matching verified owner restore under
   `restoreWorkspaceAndEmit`; do not route this through the current
   destructive generic archive, archive-undo, or automatic legacy agent
   refresh. Secure the exact physical session source; run with the
   existing scoped task-finalization gate and real idle ownership evidence.
   Track agent registration admissions across the full provider
   create/import/reattach/history-upgrade publication or verified close;
   the current process-wide `agentRegistrationTasks` set tracks settlement
   but cannot prove this workspace is free of a racing registration.
   Watch all relevant target agent IDs before entering the gate. Terminal
   inventory must obtain ready worker proof, stable enumeration of
   incumbent and draining workers, and no target PTY: currently the pool
   may return an empty array with no responding worker and
   `getUnavailableError` covers only incompatibility. Include managed
   services/preview launches and in-flight dependency setup under the same
   admission. A failed inventory, an unknown local/external PHP/Node or
   other unconstrained writer, or lack of scope proof is a refusal; never
   infer all filesystem processes are idle from daemon API lists.
   Prove genuine worker/registration failures keep the task active,
   unrelated workspace operations still work, exact lock/work is retained
   across park/reopen, and no process restarts merely by reconnecting.

When the same APFS UUID reappears under a different device number, keep
runtime admission offline until the existing recipe can explicitly issue
a new verified generation after closing the old writer and evaluating the
old receipt/dependency tree. Never amend the old context's device/inode
in place and never start a preview or agent shell from a stale receipt.
This recovery behavior is not a reason to add automatic worker restarts
or move old tasks.

The isolated daemon can now exercise the ordinary authenticated
`Session.createPaseoWorktree` composition with an injected, host-only
`isolatedOwnerStorageProjectIds` allowlist dependency. This is not a config
setting, is never asserted by production startup, and does not advertise
placement. The private native journal must already exist with mode 0700
under the daemon home. Each registered project's existing external
parent is the exact project-ID child of its configured worktrees root; the
creator does not create missing external directories or use a disk label.

The ordinary worktree request has an optional, compatibility-safe
`source.storageChoice`. `internal` bypasses external probing and normal
workspace creation handles it; absence/default uses `automatic`. Existing
workspace bindings never pass through this route. The user's original
choice survives plugins and a plugin change to the selected project
cannot carry external owner authority. Privileged placement proof
requires an actually authenticated and still-attached physical socket:
an unprotected connection can retain ordinary owner permissions without
gaining this new privilege. Run the authenticated ordinary New Task
cases in `workspace-create-worktree-source.e2e.test.ts` after building the
matching prepared protocol/server/client closure. For physical worker
acceptance, use the independently prepared fixture; for detach and
durable nonce handling, run the enrollment/placement suites. Production
archive/restore and physical Session tests remain separate acceptance.

The host-only test opt-in is an exact set of disposable project IDs, not a
process-wide enable switch. The authoritative preference remains the native
verified record for that same project; no other project inherits it and
no renderer request can populate the host allowlist. Passwordless installed
Desktop uses its existing Desktop-main bridge and private target-matched
daemon token. The real Session regression matrix exercises local token
with a passwordless daemon, password auth, bare loopback that must not
gain placement privilege, and an unrelated project that remains on the
normal internal allocator. There is no need for another password prompt.

**Production activation remains blocked by one necessary lifecycle
adapter:** a reliable native scoped writer-inventory fence at normal
archive/restore ingress. It must hold provider registration and setup
admissions across their asynchronous lifetimes and require authoritative
ready terminal-worker and service inventory for the exact workspace;
the current empty fallback is not an idle result. While it is missing,
do not derive an active allowlist from persisted profiles or advertise
the setting as effective. After the lifecycle adapter passes exact
archive-only/restore including offline refusal, production can admit
only the project whose owner-selected verified profile and donor cover
the current action. Existing registered workspace locations are always
unchanged by that decision.

The isolated daemon writer-proof slice now holds the existing scoped
admission from provider create/import/reattach/upgrade (after resolving the
exact workspace) until publication or error cleanup. An explicitly failed
unregistered-session close poisons that workspace's closure evidence
rather than becoming idle. Terminal inventory uses a fresh native worker
list instead of the ordinary mirror, checks ready current and draining
members and matches their PID and durable record IDs before and after
the query. Unowned or differently stamped terminals within the exact
checkout are counted, never killed. The inventory also reads target
service state, pending restore and the setup runtime.

This is still not blanket filesystem quiescence. A provider/shell can
have spawned a process that escaped the tracked terminal/daemon tree, and
a user's independent process can access a worktree without an open
managed terminal. Production currently has no reliable exact native
attestation for those unmanaged writers. The composition refuses absent
attestation; do not pass a no-op callback or assume an empty daemon list
is proof. Keep normal archive/restore routing and placement dormant until
this precise evidence or a reviewed explicit product confinement contract
exists. Prepared-package acceptance includes the real worker response
test for exact scope, provider failure/cleanup tests, and actual
authenticated archive-only/restore through the daemon.

### Verify the production-shaped project opt-in before deployment

The installed-mode candidate permits project preference placement only
on the native macOS Desktop-managed daemon and only after a positively
authenticated Desktop socket selected that project. It does not start
using external storage for an unconfigured project. Project settings
show availability only to that native owner when the exact project
has the host's configured donor recipe. Selecting an external APFS drive
previews `Paseo/worktrees` and `Paseo/dependency-releases` without writing
anything. Only the installed desktop owner's explicit Register action
creates missing default directories and the exact project parent, after checking
the native mount identity and rejecting redirected paths. Custom registration
still requires the two selected roots to exist under `Paseo` and prepares only
the exact project parent when absent. Registration never changes the placement
preference or installs dependencies. The native task creator does not create
external directories during dispatch; it initializes its private internal
journal only on an admitted mounted attempt. Absent/explicit internal creation therefore does not
write an external intent. No disk label is an authority.

`workspace.external.park` is an authenticated, separately advertised
metadata-only RPC. Parking hides a workspace in Paseo: it does not
delete or move any files, stop independent editors, unlock Git, launch a
preview, or restart workers. The normal destructive/legacy recovery
paths cannot act as park/unpark for owner-origin records. Native parking
requires idle managed writers with fresh terminal and provider evidence
for the exact worktree; unknown managed state is not idle. Reopening
requires the exact mounted receipt and directory and does not resume
runtime. Managed commands continue to enforce their preparation proof.
A changed current device can genuinely identify the same APFS UUID and
allow metadata reactivation, but cannot adopt an old dependency receipt;
check Setup/revalidate explicitly. Destructive Delete remains unsupported
on a pinned external worktree. Verify the prepared exact build, authenticated
new-task and park RPC, mounted/absent/internal choices and reconnect
before any local deployment or live preference change.
