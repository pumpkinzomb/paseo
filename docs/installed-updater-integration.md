# Installed updater integration

This integration starts from main 81670544d, which contains remote main 1de1ebaed. It selects the installed updater runtime validated at c1455479b without merging that experimental branch history.

Included: signed local-only packaging, version/header UI, private approved update IPC, native Squirrel replacement, exact registered daemon ownership, split durable shutdown/start handoff and registration CAS, truthful admission/quiescence and normal shutdown drainage.

Excluded: migration planners/apply/recovery commands, migration activation-mode writer lease, migration-native replacement/rebuild helper, disposable app entrypoints and smoke harnesses. The passive fixed pending-marker startup refusal remains; this code does not create or resolve migration markers.

No approved private update manifest means no actionable update button. General registered daemon controls remain connection-only. The daemon must be explicitly started with PASEO_INSTALLED_UPDATE_CONTROL=1 for coordinated update admission.

This source integration does not migrate historical projects, change live homes, publish a build or restart the operating app. Existing signed c145 verification is evidence for its runtime; this reduced source selection still requires its own targeted validation.

## Completed-handoff maintenance bootstrap

An older installed coordinator cannot begin another transaction while the completed
hold remains. The candidate's signed executable has a windowless operator mode:
`--paseo-installed-maintenance=inspect` reads the next approval from stdin and
prints an exact plan and digest. Inspection uses a fresh temporary Electron profile,
verifies the running original identity and both signed bundles, and changes no
installed records. The candidate can be inspected in its build output before
publication into the fixed private candidate directory.

After reviewing that exact plan, stage the same signed tree at
`~/.paseo-installed/candidates/<token>/Neko Agent.app` and the canonical plan at
`~/.paseo-installed/maintenance-transactions-v1/<token>/approved-plan.json`.
The candidate derives this token from its own canonical private candidate path and
checks it against the approved plan. Preserve the older `maintenance-v1` tree
unchanged: it is completed historical proof, not the next transaction’s control.
A read-only inspection checks the next control destination before any normal quit
or publication; an existing token requires exact recovery/replay. For the normal
Apply entry point, use `node scripts/launch-signed-maintenance-in-login-session.mjs <token> <digest>`
from the verified source checkout, after the normal shutdown described below. This
opens the exact staged signed app via macOS LaunchServices and waits for the exact
native completion result. Do not invoke its Mach-O directly from a terminal or
automation worker: the same Claude Code binary can see a different authentication
context when its server is started that way. The native controller continues to
own the signed approval and verification; no renderer-selected path or shutdown
request is accepted. If completion is uncertain inspect the journal, never retry
Apply merely because launch or the response failed.

### Queue an approved install from a running Lead

Once the exact signed candidate and reviewed plan are staged, use
`node scripts/queue-signed-maintenance.mjs queue TOKEN PLAN_SHA256`. The
queue starts a separate macOS login-session job. A successful queue response
only means that job was registered; finish the requesting turn and check
the job's JSONL status for the exact installed revision.

External deployment runners should use `queue-and-wait TOKEN PLAN_SHA256`.
It waits on the job status file. During the exchange, even a read-only
`daemon status` invocation can load the installed app and block registration.
Wait for the exact completion receipt before invoking the bundled CLI.
A timeout leaves the job running. Inspect its status before recovery.

The job waits for active turns, pending approvals and workspace terminals
before requesting normal app quit. A remaining terminal is a preflight
blocker, not something to leave running through `--keep-terminals` or close
automatically. Close only the task's own reviewed idle terminal before asking
for the install; leave unrelated or unknown terminal work alone.
The job rechecks the same daemon and plan, then uses an unforced normal daemon
stop and the exact signed launcher. It reports completion only after the
signed install receipt, daemon response and preserved session IDs agree. An
ambiguous native result is never retried automatically.

### Finalize a managed release after the app is back

Verify the exact installed revision and released transaction before launching the
normal app for the final check. Registration alone does not mean release. Verify
the real workspace window is usable, not merely that a GUI process exists: a
startup-error window may have a live daemon and the expected binary version.
Recheck the existing session and terminal inventories after startup.

The maintenance identity check uses `daemon status --no-providers`. It still
requires the exact daemon and worker identity, published registration and
authenticated readiness. Provider availability is checked separately; a slow
provider executable must not turn a reachable, correctly identified daemon into
an update failure.

For an owned managed signing attempt, reopen the installed app and verify the
live daemon and prior session IDs first. Then run the post-Apply finalizer from
the same producer checkout:

```sh
node scripts/finalize-managed-local-apply.mjs TOKEN REVIEWED_PLAN_SHA256 ATTEMPT_ID
```

Do not copy a second updater ZIP alongside the staged app in this flow. The
finalizer waits for exact released maintenance and live-daemon authority,
publishes one byte-verified canonical archive, and retires only independently
proved producer scratch after publication readback. Compact proof records
remain. It does not touch the installed app, live repair/rollback copies, or
maintenance journals. It never opens the staged application. If retention
is deferred, retry just this command with the same tuple, not Apply.

After scratch retirement the MacBook finalizer takes a separate retirement lease.
It preserves the current versioned ZIP and active recovery files. Once the
installed app, running daemon, release journal and canonical ZIP match, it
unregisters the signed staging app and removes only that private bundle.
The installed app is registered again. Busy installers are retried without
invoking Apply. Historical payloads are matched against the released chain
even when a prior cleanup already removed the corresponding app. Do not move old
Mac mini apps to Rollbacks. Remove verified transfer ZIPs and displaced apps
after health checks, deferring any in-use app until its terminal worker exits. Check stderr for `Local release cleanup`
counts, bytes and deferrals. Ordinary launch and reconnect never enumerate history.

Shutdown belongs to the user. Finish/save active work, normally Quit the app, then
use the supported normal `paseo daemon stop --home <registered-home> --timeout 20
--json` command when no work or terminals remain. Do not add `--force`. The helper
only observes actual app/runtime and daemon absence; an expiring inventory lease
cannot authorize its shutdown. A changed original identity requires a new inspect.
The helper must run independently of the daemon being stopped.

The GUI singleton, official PID reservation, provision/handoff locks and durable
`.home-activation-lease-v1` installed-maintenance purpose exclude cold starts during
replacement. Old binaries refuse this marker with the legacy “pending home
migration” error. Preserve it and use exact-plan recovery; deleting it defeats the
crash fence. An existing migration or foreign activation marker blocks maintenance.
Startup requires a fresh signed response from the exact live helper in addition to
the bound source, home/server, plan and lock identities. Keep the helper alive
through readiness; persisted keys alone cannot resume startup. The listener is
private loopback, has no renderer API and only answers grants issued in that process.

Acquisition publishes durable staged-inode evidence before native exclusive lock
publication. This maintenance helper supports macOS arm64 and x64; universal builds
are refused. Recovery preserves uncertain staged or published directories.

The offline transaction retains the prior signed app and all completed records,
then publishes the next handoff/approval, replaces the app by same-volume rename,
starts through the official lifecycle, verifies registration CAS and SDK readiness,
and durably records verified completion before a separately journaled barrier-release
phase. Provision and handoff inodes remain stable across CAS and archival. It never rolls user data,
history or authentication back. Reopen the installed app normally after completion.

`--paseo-installed-maintenance=recover:<digest>` explicitly re-enters the same plan.
Unknown owners, changed identities, foreign locks and torn records fail closed with
evidence retained; recovery never infers ownership from age. A dead known startup
can receive a fresh authenticated generation only after actual process absence is
proven. Its prior receipt, acquisition and registration bytes remain in immutable
generation records. Registration CAS uses the exact captured registration snapshot
and its retained receipt history, because the latest receipt may never have registered.
Kernel text-image inventory and the inspected worker PID cover Node processes whose
titles hide their executable paths. Focused tests cover crash reconciliation,
loopback ownership and native rename primitives separately. They do not establish
a signed external owner or an installed application. Signed isolated validation and exact live-plan review remain separate
operator gates.

## Shutdown and restart ownership

Shutdown seals new admission before closing message delivery. Delivery close must
still drain messages it already owns, await in-flight acknowledgments and remain
idempotent without reopening that fence. A cleanup failure is not evidence that
an update was applied.

`paseo daemon restart --home <registered-home>` asks the existing supervisor to
replace its worker and confirms the replacement identity/readiness. It does not
replace the installed app or update its daemon binary. Do not substitute a shell
sequence of daemon stop, bundle copy and daemon start inside the agent being
stopped: that caller is not a durable owner of the transition.

For an installed app and daemon update, use the approved-candidate desktop
coordinator and its persisted split handoff. The development runtime controller
is not an installed-app fallback. If no approved candidate is available, report
that state rather than issuing shutdown and claiming an automatic restart.

## Rejected update requests and retry

The renderer shows only public failure categories, never native paths, runtime
IDs, or raw exceptions. Admission rejection before any stop invocation may return
to idle only after releasing this attempt's exact lock and independently
revalidating the signed approval, archive and unchanged original daemon identity.
The IPC layer then permits replay of that exact offer token; the UI reads fresh
status and restores the action only when the trusted host explicitly permits it.

Once stop is attempted, or hold/stopped/native-commit evidence exists, failures
remain non-retryable and consumed. Unknown status/read errors do not restore the
button. Recovery-required failures remain visible and require operator review;
a timestamp is never authority to remove a handoff lock.

## Signed preparation provenance

A future local candidate can carry an exact predecessor revision through
`PASEO_LOCAL_UPDATE_PREDECESSOR_REVISION` at packaging. The declaration is
optional for older packages. It is read from the physical ASAR only after
the existing pinned Developer ID and bundle checks; malformed or unknown
declarations provide no preparation evidence and leave ordinary signed-bundle
admission unchanged. This is a signed source claim, not a grant to publish or
apply. In particular, it does not authenticate an enclosing ZIP or create an
update offer. Existing owner Apply, daemon binding, and hold checks are unchanged.

The detached manifest module defines a separate display-only signature contract
over exact predecessor and candidate revisions, a physical signed-bundle digest
and the completed ZIP's SHA-256. The ZIP digest therefore is not part of the ZIP
itself. The app must supply a pinned verification key and independently observed
bytes; the candidate's own verified ASAR must carry the same predecessor. Neither
the manifest nor its verified result carries an Apply token or permission.
The trusted status IPC can project this as a non-actionable prepared label
through an optional main-owned discovery input. That input is not reachable
through the Apply request and is not provisioned in production yet. Until a
trusted key issuer, fixed inbox and default-off owner opt-in are wired, neither
an offer nor a prepared display is discovered through this path.

## Explicit precommit-only maintenance supersession

The signed windowless helper has separate `inspect-precommit`,
`apply-precommit:<digest>` and `recover-precommit:<digest>` operations. This
exception is for an explicitly selected next signed install when the current
offer never committed. It is not used by routine publication or the Update
button. It requires the actual signed running predecessor and its committed,
released archive, the exact live registration and daemon-control generation,
and an active transaction containing at most its matching staged approval.
Outstanding request files, unexpired leases, shutdown/commit evidence, foreign
locks or unresolved terminals block this mode.

As with the existing signed maintenance mode, separate ordinary app and daemon
shutdown must already complete before the helper claims its offline fences. It
does not stop, interrupt or replay work. Under those fences the abandoned offer
and any staged approval are durably copied into a private immutable audit
record before the new handoff is published. No prior completed archive or old
candidate is removed. Recovery accepts only the reviewed successor's exact
publication prefix and that same audit; any unknown state fails closed.

Verified daemon preparation closes ingress before pausing lead-owned work. Its normal
cancellation must use the host-only serialized stopping lane, not the public cancellation
path: public foreground mutation requests are themselves new ingress and reject the
closed fence. Never reopen admission to make that stop succeed; shutdown sealing must
also keep rejecting the preparatory lane.

## Live offer discovery

The main-process IPC driver remains available when no approval exists at startup.
The existing renderer status poll (15 seconds, plus window focus) re-reads the
fixed private approval record. A changed offer constructs and verifies a fresh
coordinator, including signature, revision, private-file and archive checks;
no app quit, daemon restart, admission request or startup handoff recovery is
performed to discover an offer. Missing approval withdraws an idle offer.

Selection/application is serialized. Applying or recovery-required coordinators
are pinned; replacing a manifest cannot reset their fences or consumed tokens.
Stale button clicks are revalidated against the current offer before application.
Malformed/untrusted approvals fail closed, not back to a stale actionable offer.
Startup handoff recovery still runs once, before normal daemon connection.

Candidate publication must still preserve completed transaction evidence and must
never clear an unfinished handoff. This change does not authorize deleting locks
or bypassing the native updater. Builds installed before live discovery need a
one-time UI reload to bootstrap this implementation; subsequent approved offers
do not require a pre-update restart.

## Successive installed offers

Completed transaction archival was not wired in the original integration. A
completed `hold.json` therefore suppressed later offers even though its matching
receipt and registration were current. Do not delete the hold to expose a button.

Trusted main now finalizes only a complete, matching approval/hold/stop/native
commit/receipt/registration-preimage chain for the signed running revision and
exact live registered daemon. Pending maintenance, unknown files, any pre-existing
lock, and mismatched or incomplete records fail closed. The provision and handoff
locks serialize reconciliation with admission and registration CAS. All transaction
records move together into `completed-daemon-updates-v1/<token>`; a private atomic
`applied-handoff-v1.json` points to that retained proof. The daemon verifies that
proof against its current registration and controller before task finalization.
Interrupted finalization retains a private immutable intent and its exact filesystem
scope. Resume requires that intent's reviewed digest, exact former process identity
and an exclusive host idle/consumer proof; ordinary polling never resumes it.
The completed intent stays with its archived chain so replay remains bound to
that transaction. Unknown ownership or substituted files retain the fence for review.

Ordinary startup verifies the exact active or retained receipt, not process IDs
from unrelated released installs. A live executor for the current handoff still
blocks finalization. Before a next native maintenance attempt, the historical
records still prove that they released their fences, without treating recycled
historical process IDs as current execution authority.

If the exact signed, installed native app has a fully released handoff, but its
registered daemon exited before finalization, startup may archive that handoff
without editing the receipt or registering a fake process. It verifies the exact
release plan and registration, absent daemon, idle terminal state and vacant
registered port, and moves the completed records with the ordinary finalization
fences. The normal cold-start path then creates and verifies a real daemon
registration. Retention waits for the connection and does not inherit offline
authority. Unfinished, foreign or interrupted state still requires the existing
explicit recovery path.

Only a separately verified next approval/archive bound to the running daemon can
produce an offer. Polling may reconcile completed metadata but never admits work,
stops a process, installs a candidate or replays startup recovery. Replacement
still begins only through the existing user Update Apply action. Repeated startup
and completion checks are idempotent.

Bootstrap limitation: installed 0.15.11 reads applied authority only from the active
transaction directory. Moving that directory externally would break its task
finalization proof, and its compiled coordinator cannot perform the new archival.
Do not modify its live records merely to make a next offer appear. The source fix
requires a separately authorized bootstrap installation; staging a build cannot
change the already-running coordinator. No such installation is implied here.

### Explicit corrected 0.16.15 stranded recovery

A candidate whose signed startup verifier rejects its own reviewed maintenance
flag cannot be substituted in the stranded transaction: its original token,
source, ASAR and plan digest remain immutable. This exception is limited to the
0.16.12-to-0.16.15 precommit transaction with exactly the `00`–`06` journal,
an unacquired `starting` generation, no app or daemon consumer, and the
original signed predecessor, failed candidate, locks and approval proofs.

A separately signed corrected 0.16.15 operator exposes a read-only
`inspect-stranded:<interrupted-token>:<interrupted-digest>` operation, with
the corrected approved candidate on standard input. Its exact review and
digest must be staged at the private rollback control, and the same signed
corrected bundle at its distinct ordinary private candidate token. The
`roll-forward-stranded:<interrupted-token>:<interrupted-digest>:<reviewed-digest>`
operation requires that exact review. Only
`recover-stranded:<interrupted-token>:<interrupted-digest>:<reviewed-digest>`
may reenter an interrupted scope. No normal renderer or updater invokes them.

The operator preserves the failed signed bundle and all old raw control
evidence, temporarily rewinds the app tree offline without starting 0.16.12,
and retains the original activation marker through the rewind. It continuously
holds the installed GUI and native PID fences. After a fresh, explicitly
reviewed corrected maintenance claim, it replaces the activation marker
atomically while archiving the old exact state. Only the exact corrected
0.16.15 child can authenticate the new live owner and startup challenge.
Unknown acknowledgments, any other process, foreign identity, post-start
artifact, or proof mismatch prevent continuing; no manual rollback or lock
removal is required or authorized.

## Direct signed maintenance after completed GUI finalization

Normal `inspect` may bind the committed, released archived applied handoff when
GUI finalization has already emptied the active transaction. It requires the exact
current signed offer to equal the archived applied capability, an empty active
directory, fresh registration/worker/control evidence, and both signed bundles.
The reviewed plan explicitly marks this finalized predecessor; abandoned-offer
precommit authority cannot invoke it. Separate normal app/daemon shutdown remains
required. Under the existing native fences, successor publication retains the
entire prior archive and writes a distinct `successor-of-finalized-install` audit
in `finalized-maintenance-successors-v1`. Never restore archive files into active
state or register a fake offer merely to enter direct maintenance.

## macOS dependency checks

The signed candidate carries a standalone `Contents/Resources/neko-dependencies.cjs`.
Developer ID packaging checks the required files and executable permissions.
The signed maintenance queue runs the verified candidate helper on the target
Mac before waiting for idle. For the Mac mini, use the repository's
`bash scripts/signing/apply-mini.sh STAGE ZIP_SHA256 ASAR_SHA256 NEW_VERSION OLD_VERSION`
on that host with an approved private stage. It verifies the candidate, runs
the same helper and requires idle sessions and no terminals before stopping.
Use the normal health and retirement steps afterwards. Avoid per-release copies
of the installer. For native ZIP updates the running app checks the approved
archive inventory and prepares the host using its installed helper.

Apple silicon hosts verify Obscura ownership, mode, SHA-256 and version.
A missing or damaged binary is staged and verified before atomic replacement.
Failure stops the update before shutdown. The packaged daemon also checks
after listening for first installs and repairs outside the updater.
