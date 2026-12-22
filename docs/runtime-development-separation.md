# Runtime and development separation

## Purpose

An agent improving Paseo must not rewrite the files used by its own running UI,
daemon, or dependency tree. A separate branch alone is insufficient if both
processes consume the same `dist`, `node_modules`, Metro source, ports, or state.

## Local layout

- Original checkout: retained as a preserved in-progress source set. It contains
  user browser changes and unfinished manager isolation work. Do not build it
  into the running app, discard it, or reset it to match the new lab.
- Development lab: a separate Git worktree from the reviewed main checkpoint.
  Dependencies are independent APFS copies (not a shared node_modules link).
  Builds affect this checkout only.
- Stable release: separately staged source and compiled artifacts, plus its own
  independent dependencies. Agents do not develop against this directory.
- Production state: kept at its existing path until a deliberate data migration.
  Release switches should change code, not copy auth or session data.

Local absolute paths are in ignored `.lab-config.json`, not in Git.

## Lab commands

Use Node 22.20.0, then:

```
node scripts/isolated-lab.mjs check
node scripts/isolated-lab.mjs build
node scripts/isolated-lab.mjs desktop
```

The lab uses daemon 6778 and Metro 8092, never 6767/6768/8082/8084. Its Paseo home
and Electron user data live under its own `.lab`. No live-data seeding is allowed.
An occupied port is an error, never an instruction to kill another process.
The helper does not isolate provider credentials or the OS filesystem. Agent
model isolation is a separate, still-unverified feature and is not enabled here.

## Release procedure

1. Finish changes in the lab. Run focused tests plus type/lint/build checks.
2. Stage a new versioned release; do not overwrite the active release in place.
3. Verify internal workspace links resolve within that release, not the lab or
   original checkout. Record code/artifact hashes and the exact test result.
4. Require no running/approval/background agent tasks before daemon cutover.
   Preserve an exact old-release pointer and backup current durable metadata.
5. Switch launcher only to the verified release, reusing the same live data.
6. Verify session IDs, current workspace, expected model and basic navigation.
   If startup fails, restore the previous release pointer; never delete data.
7. Keep previous release until rollback is no longer needed. A native provider
   migration or schema change may need a distinct rollback plan.

Both the UI and daemon must consume independent runtime copies; separating only
the recovery UI is insufficient. The opt-in supervised development updater below
automates relaunch, but never forces an active daemon or window to stop.

## Verification scope

`isolated-lab.test.mjs` uses temporary filesystem fixtures to exercise path,
port, dependency-link and inherited-environment rejection. It does not launch
real providers. A successful lab build proves output separation, not browser,
provider, authentication, migration or security equivalence.

## Self-development policy

`isolated-lab.mjs` now sets `PASEO_SELF_DEVELOPMENT_POLICY` to JSON with
`labRoot` and `protectedRoots`. The server validates real paths, including symlink
aliases and nonexistent descendants. AgentManager rejects new agent creation in
protected roots before deleting/creating state. This covers Paseo-managed parent
and child creation, not native provider subagents or arbitrary shell commands.
All provider launch configurations receive daemon guidance to perform Paseo
self-development and delegation in the lab. Existing native session cwd is never
silently moved. An existing record with no native session needs a fresh creation,
so a protected cwd will be rejected in that case too.

Other project paths remain allowed. The policy is opt-in; unrelated installations
without this environment setting are unchanged. The stable launcher must also set
the policy for its daemon; setting it only in the lab does not protect agents
running in the stable application. Autonomous promotion remains a separate
approved operation with complete work checks, backup and hash-verified rollback.
Local cutover scripts are one-shot operations, not general deployment commands.
The opt-in update supervisor below can promote validated renderer releases.
This development policy itself does not provide OS-level write/process restrictions.

Explicit user operations, including restart, are evaluated against their scope
and effects rather than refused by the autonomous-development default. Check
running work and saved state, then use the supported operational path. Explain
concrete interruptions and obtain only a missing decision or required approval.
A restart request does not authorize unrelated deployment, discarded work or
forced termination of unknown processes. Tool permissions and access denials
still apply. This guidance does not install a restart supervisor or make an
unfinished deployment path safe.

## Stable launcher

`scripts/launch-stable-runtime.mjs` is the maintained version of the installed
Desktop shortcut target. It reads local `workspaces/paseo/.dev/runtime-control/active.json`,
verifies release/UI hashes and allows a separately versioned `daemonRelease`.
`selfDevelopmentPolicy` contains the absolute lab path and protected roots, and
is passed to a cold-started daemon. Existing daemons are not silently restarted
by the launcher; policy changes require the approved promotion procedure above.
`--check` verifies files without starting processes. Do not commit active.json,
local data, auth, or machine-specific paths. The installed copy must be updated
only through the operator deployment path, not an agent development task.

## Supervised development updates

`scripts/dev-update.mjs` is an opt-in development-runtime launcher and updater.
It is separate from the packaged Electron updater and does not patch Metro source
in place. Installing it is a deliberate launcher change: existing launchers and
running apps are not adopted or modified by `init`.

The supported behavior is conservative:

- A validated release can be queued while the application is in use.
- If only renderer source/assets changed, the desktop automatically hands off
  after every app window and browser guest has already closed. It retains the
  daemon and verifies its identity across handoff. It never closes a window,
  reloads a browser form, or assumes an unsent draft was saved.
- Native, dependency, configuration or daemon changes wait for a normal app quit
  and confirmed daemon exit. The supervisor then starts the new release without
  another launch click. A surviving daemon, including `Keep running after quit`,
  blocks full replacement. Active agents, terminals and background work are not
  interrupted to make an update happen.
- The default remains update-on-exit. An additional renderer-only opt-in below
  can automatically restart safe open windows while retaining the same daemon.
  Full daemon/native/dependency replacement still requires normal quit.
  Local releases can be queued explicitly or by the independent discovery watcher.
  There is no model-callable deployment endpoint.

### Stage and validate

Commit changes in an independent development lab. Stage with:

```
node scripts/dev-update.mjs stage --source /absolute/lab \
  --releases /absolute/releases --id update-<commit> --state-preserving \
  --dependency-release <verified-base-id> --dependency-digest <base-digest>
```

The source commit is frozen in a new staging directory before validation. When
all tracked dependency manifests, lockfiles, install configuration, patches and
the reviewed install hook match the verified donor, staging independently
copy-on-write clones its dependency payload, including Electron. It does not run
`pnpm install --frozen-lockfile` or download Electron again. Nested workspace dependencies are included;
throwaway dependency caches are not. Hardlinks and shared dependency directories
are never used. Unsupported CoW, collisions or insufficient disk reserve stop the
stage rather than falling back to a full copy or reinstall. The exact donor commit
must be present in the frozen Git history; import that approved commit first if
it is missing. Generated build manifests are not install inputs.

For the first install, or an intentional dependency change, explicitly add
`--install-dependencies`. This permits a clean lockfile install only when there is
no compatible donor. It does not turn a failed compatible clone into an install.
Full discovery supplies the current verified release as donor and allows a clean
install for a declared dependency change. New install lifecycle commands require
that clean path rather than guessed script compatibility.

Server/app/desktop builds, repository typecheck/lint/format and focused updater
tests run in the frozen snapshot. Reused dependency bytes and the donor are
checked again afterward. The stage refuses dirty source and never copies live
state, authentication or ignored `.env` files. New scratch trees live in the
private sibling `.paseo-build-scratch` directory. A failed dependency clone before
any installer/build/test command may automatically prune only exact duplicate
files backed by its verified donor; source, logs, unmatched files and recovery
receipts remain. Post-build failures remain unselected for diagnosis because a
failed command is not proof that all its descendants stopped. Successful releases
retain every runtime dependency. Nothing is deleted based merely on age or name.
Successful staging emits the release ID and digest for `init` or `queue`.

Full staging runs `node scripts/dev-update-validation.mjs --preflight /absolute/lab`
before product builds, after dependencies are available. You can run the same
command in a prepared lab. It checks Node 22.20+, lab isolation, and the existing
packaged smoke contract with the real persisted configuration schema resolved
from source. Its JSON summary records duration and input/environment/test failures.
It starts no Electron or daemon and does not replace the later launch validation
or signed bundle verification. A failed preflight stops the stage before builds;
it never reuses an earlier successful result.
The preflight child has a 30-second deadline. Cancellation or timeout requests
SIGTERM only for that child and allows five seconds to close. An unknown lifetime
retains its fixture and the full-stage lock; no output reclamation runs.

`--state-preserving` is an operator assertion made after reviewing the changes:
there must be no incompatible state migration. The updater cannot infer that from
tests and does not support data/schema rollback. The complete staged tree is
hashed, including dependencies, links and executable bits. npm-created hardlinks are detached into independent files before hashing.
Escaping symlinks and any remaining shared hardlinks are refused. Only Metro's `.expo`, generated `expo-env.d.ts` type stub, and dependency cache
directories are mutable. Versioned releases must not be edited after registration.

### First installation

Create a configuration JSON outside the source/release/state directories:

```
{
  "schemaVersion": 1,
  "releases": "/absolute/releases",
  "home": "/absolute/existing-paseo-home",
  "userData": "/absolute/existing-electron-profile",
  "serverId": "existing-server-id",
  "daemonPort": 6768,
  "metroPort": 8084,
  "selfDevelopmentPolicy": {
    "labRoot": "/absolute/lab",
    "protectedRoots": ["/absolute/releases", "/absolute/control"]
  }
}
```

`enableLocalInspection: true` preserves an already-authorized local debugging
workflow by assigning an ephemeral loopback DevTools port. It is off by default.
Do not enable it as a new security setting without the user's approval.

Use the same existing home/profile/server identity; do not copy sessions or auth.
Managed daemon launches intentionally ignore listen/CORS environment overrides.
The existing home's persisted `daemon.listen` must exactly match the configured
loopback port, and `daemon.cors.allowedOrigins` must permit the Metro localhost
origin. Startup validates these without modifying them. Any required security
setting change needs the user's approval through the supported settings flow.
Choose non-overlapping, canonical absolute paths. The control directory must be
owned by the user with mode 0700. `init` creates it with that mode if absent; it
never changes permissions on an existing directory.

```
node scripts/dev-update.mjs init --control /absolute/control \
  --config /absolute/config.json --release update-<commit> --digest <digest>
node /absolute/control/controller/dev-update.mjs start --control /absolute/control
```

For an explicitly reviewed first installation that must retain the existing
managed daemon, `init --retain-current-daemon` captures its actual identity from
the configured home. It is a one-use bootstrap grant bound to the selected digest,
not permission to adopt a future PID or a replacement daemon. Use it only after
reviewing UI/daemon compatibility and arranging for the old desktop to quit without
stopping that daemon. The new desktop receives a private generation-bound identity
handoff and restores normal quit ownership. Startup requires the desktop to acknowledge
the exact adopted identity before consuming bootstrap or reporting success. A retained daemon is never automatically
restarted for a version mismatch. Never assume empty/unavailable work inventory.

Without that explicit bootstrap option, before the **first start**, normally quit the previous app and stop its daemon
through the existing supported flow when the user is ready. The new supervisor
refuses an existing daemon or occupied Metro port, rather than guessing ownership
or killing it. Repoint the user's launcher separately after startup verification.
`start` launches a detached supervisor, so an updating agent can finish its turn
without owning the restart process. A launch PID is not a success confirmation.

### Safe automatic renderer restart

After installing a matching controller, desktop, renderer and daemon, opt in with
`"automaticUpdates": {"enabled": true, "mode": "renderer"}` in the private
supervisor configuration. Installing only an app release does not upgrade the
external controller or add a lease capability to an already-running older daemon.
The first adoption therefore needs one reviewed normal quit/start. The control
path and existing home/profile stay unchanged; do not copy credentials or state.

A compatible renderer-only queued release can then restart automatically, without
asking the user to close the window. Before normal UI quit, it requires all of:

- An authoritative short-lived lease from the same daemon generation. Active or
  unknown agent/provider work, pending deliveries, uploads and other mutations
  defer the update. The lease is renewed across restart; the daemon is not killed.
- A focused, restorable workspace with strictly persisted draft and selection
  checkpoints. Recent input, pending UI operations and unsaved/unknown form state
  defer it. A five-second native countdown supports cancellation, and final input
  sealing closes the gap between saving drafts and committing the restart.
- Fresh browser-frame evidence with no editing surface, capture, media, download
  or automation in progress. Static browser pages can restore; arbitrary forms,
  including search pages and unknown frames, are deliberately not treated as safe.
- Matching generation/digest/prepare-token receipts and the same retained daemon
  before and after replacement startup. Unsupported capability, uncertainty or
  timeout never becomes a force-stop fallback.

Cancellation suppresses that exact pending digest across supervisor restarts.
The release remains pending and can still apply after the user's normal quit.
Unsafe open-window updates remain pending and are retried with a cooldown, not
forced. Native, server, configuration and dependency changes use the normal-quit
path even when this option is on. `mode: "full"` is rejected.

This is a bounded safe renderer restart, not seamless active-job migration or
preservation of arbitrary browser forms. It does not claim full daemon hot swap.
A failed or uncertain relaunch follows the recovery procedure below and preserves
both the selection history and current user data.

### Opt-in update discovery

The separate watcher adds source detection and validation. It only queues a
release; the supervisor applies the configured normal-quit or safe-renderer policy.
The watcher itself does not close a window or stop a daemon.
Create private `control/update-discovery.json` after reviewing the source channel:

```json
{
  "enabled": true,
  "remoteUrl": "https://github.com/OWNER/paseo.git",
  "ref": "refs/heads/main",
  "sourceRepository": "/absolute/development-checkout",
  "cacheRoot": "/absolute/private-update-cache",
  "pollIntervalMs": 300000
}
```

The cache must be outside source, release, control and user-state directories.
Use a controller containing the discovery modules; installing a source change in
an app release does not replace an older independently installed controller.

```
node /absolute/controller/dev-update.mjs check-updates --control /absolute/control
node /absolute/controller/dev-update.mjs start-update-watch --control /absolute/control
```

`check-updates` performs one check. `start-update-watch` starts an independent
background process; verify `status` for its first result, not merely its launch
PID. It polls the pinned fork's main branch and only queues fast-forward releases
with a reviewed content-bound preservation declaration after validation. See
[the release declaration workflow](dev-update-discovery.md). Arbitrary main
commits, diverged history, missing declarations and failed validation stay unapplied.

Queued changes use the configured supervisor policy above. The watcher does
not install an OS login service, force an open app to exit, or implement full-daemon
hot replacement. Its lock is not automatically cleared after an uncertain exit.

### Queue and inspect

```
node /absolute/control/controller/dev-update.mjs queue --control /absolute/control \
  --release update-<new-commit> --digest <new-digest>
node /absolute/control/controller/dev-update.mjs status --control /absolute/control
```

One pending update is supported. Repeating the exact request is idempotent; a
new request cannot overwrite a pending or interrupted deployment. Status reports
waiting-for-windows, waiting-for-app-quit, waiting-for-daemon-stop, automatic-update
(with preparation, cancellation or blocker details), or a recovery error. The
command/status output is the operator feedback surface; the native automatic
restart countdown is not a general discovery/build progress UI. The daemon's normal auto-start setting must be enabled
for readiness to complete.

### Failure and recovery

The supervisor owns only its spawned Metro/Electron children. It never signals
a discovered daemon, force-kills a timeout, or rolls stored messages/drafts back.
Selection changes only after Electron's first document finishes loading,
bootstrap completes, and the daemon reports the configured identity/listen address.
This checks startup, not React rendering, provider behavior or the user's complete
workspace state.

A failed or uncertain launch retains the old committed selection and a durable
transition/lock. An alive candidate is left for inspection instead of being killed
for rollback. Never delete a lock based on its age or PID alone. Operator recovery
must first reconcile the recorded generation/processes, normally close surviving
owned windows and stop their daemon when safe, inspect the failure, then choose
the retained previous or candidate release. Restore only code selection, never old
user-data snapshots. There is no automatic force-clear or automatic data rollback.

The implementation has focused filesystem and real child-process coverage; the
desktop handoff is also exercised in the existing isolated Electron startup suite.
A successful test does not install this controller or prove a live cutover.

## Completed full-build scratch retention

A successfully staged and launch-validated full release now removes its private
`full-build-*` source checkout, temporary home and cache. The sealed release is
kept separately. `last-full-stage.json` retains one completion receipt and at
most 64 KiB of build-log tail, rather than a second full build tree.

Failed, timed-out, identity-changed or unexpectedly modified fixtures remain
for diagnosis. This does not sweep old `.lab` folders, arbitrary worktrees or
user sessions; those require separate review. Dependencies still use verified
copy-on-write reuse when inputs match. This cleanup does not restart the app.

### Failed builds and legacy lab copies

When a build command has closed, its newly-created private staging sandbox checks
for processes still using it, verifies root identity and Git revision, and removes
untracked dependency/output directories created by that build. This includes
fresh-install failures, root/nested `node_modules` and known `packages/*/dist`
outputs. Tracked files, source changes and diagnostics remain. A compact rebuild
recipe is retained instead of keeping gigabytes of reinstallable binaries.
Timeouts/unknown active workers are not a completion signal and remain blocked.
This creator-owned cleanup is never applied to arbitrary existing developer
checkouts. Legacy candidates use the stricter exact-donor adoption below.

Old `.lab` folders are not silently adopted. Inspect a single direct child first:

```
node scripts/cleanup-legacy-lab.mjs --lab /absolute/lab --candidate old-test \
  --control /absolute/control --releases /absolute/releases \
  --donor RELEASE_ID --digest RELEASE_DIGEST
```

Adding `--apply` explicitly adopts only that owned, inactive child's exact donor
copies, tightens scratch directory access to owner-only, and leaves source and
unknown files alone. The default is read-only. It does not delete the entire lab
or infer that a folder is obsolete from its date/name. Existing session and
provider data are outside the deletion scope. Changed or missing restore donors
stop reclamation.

Managed worktrees may now qualify after cherry-pick integration, but only if all
unique linear nonempty patches and final affected file contents/modes match both
main and the running release. Squash/merge ambiguity, dirty worktrees and active
sessions still prevent automatic retirement.

### Dependency ownership for managed lab tasks

Server-created project tasks use the registered project and their own canonical Git
worktree identity for preparation ownership. Source-workspace inventory is not a
preparation prerequisite: archiving, deleting or unlinking an old source registration
does not invalidate a project recipe or a newly issued project-scoped task receipt.
The project registration itself must still exist and be active. Setup persists an
issued record before starting the fixed, build-emitted preparation entry. Only successful
verified CoW preparation can publish the matching prepared receipt into that
server record. Whole-task finalization validates those bytes and file identity
locally, then uses its existing ownership, review, applied-release and consumer
checks before the single checkout archive. It does not invoke dependency purge.
A host's `labRoot` or optional legacy helper does not authorize this project scope.
Native tasks prove their root/source and closed prepared writer through the
server-issued record and exact receipt; they do not need legacy `.lab-config.json`.
Task purpose alone grants no preparation or cleanup authority. Legacy tasks without
receipts keep their existing manifest-based finalization behavior.

Preparation needs an explicit sealed donor recipe compatible with the project's
tracked inputs. Register `daemon.projectDependencyRecipes[projectId]` through the existing
host config API, bound to the server, project, canonical project root and repository
identity. Patches add or replace only the supplied entries. A per-project `null`
removes the recipe and masks the old single recipe for that project. Omitted entries
may still use `daemon.projectDependencyRecipe`, only if its server and project match. `sourceWorkspaceId` remains accepted as a compatibility/provenance field.
For project-scoped generations it is not resolved as authority, hashed into the
recipe binding, or compared during in-flight revalidation. The task must still
be host-owned, have a local creator, match its canonical registered Git worktree
and branch, and belong to the exact registered project and Git common directory.
The supervisor's environment-only legacy context is only considered when neither
config field is present. A missing matching recipe never borrows another project's
donor; the project must have a sealed donor compatible with its own tracked inputs.
An invalid binding never falls back. Source/release paths are recipe data; the
registered project/task and host-owned protection roots grant scope.
MCP and session workspace setup use the same daemon-owned preparation port.
Without a verified recipe, setup stops before cloning or running repository installer
commands. Existing dependency trees are never adopted. A changed donor or project
binding blocks publication; it cannot replace an issued generation. Setup gives
distinct guidance when the project is archived or missing, the task belongs to a
different host/project, the Git worktree identity changed, or the donor is unavailable.
Earlier source-bound receipts still require their exact original source registration
and recipe. If that registration cannot be restored, start a new task from the
same registered project; the old checkout and proof are retained, not converted or
deleted. The environment-only compatibility recipe still requires its old active
source relationship. Project-scoped receipt validation grants no integration,
review association, release or cleanup authority; the independent whole-task
finalizer still applies.
A failed receipt publication retries the same generation and private transaction,
with donor, inputs and the exact dependency tree reverified. The existing Run setup
action can explicitly retry failed or blocked native tasks; completed setup does not
run again. Running setup or unconfirmed writer closure rejects retry.
A consumer-check failure after quarantine retains its private claim and tree.
Only the original preparation holding its kernel fence may resume that claim;
writer closure alone is insufficient. Resume revalidates the owner, binding,
quarantine inode, donor subset and current consumers before reclaiming anything.
Changed or unrecorded data stays blocked. Consumer probe failures retain an
allowlisted command/reason (`ps` or `lsof`, timeout/permission/process error);
raw command output does not cross the daemon boundary.
Cancellation waits for the native writer to close. An unconfirmed writer keeps
the setup admission and a durable cleanup hold across restarts; retry cannot
replace that hold or infer closure from the parent process exiting.

An agent can call `ensure_task_dependencies` for only its bound, registered
task. It joins a running preparation up to a bounded wait. If setup never ran
or failed and the previous writer is known to be closed, it can make one
recorded retry using the same protected native worker and a verified donor.
The retry and its first failure survive daemon restarts. The tool does not run
user setup scripts, grant consent, affect a pending completion or overwrite an
existing unverified dependency tree. Ready means the server receipt, frozen
inputs and task-local paths still verify; it does not periodically hash all
package contents. If setup is pending or blocked, continue source-only work
and do not substitute libraries from the source checkout. Keep the generated
`/.managed-dependencies.json` receipt ignored by Git so clean worktree removal
does not mistake it for unpublished work.

The packaged worker uses physical filesystem checks, even though the daemon is
loaded from Electron's virtual ASAR directory. The worker protects the real
Resources directory for that one known daemon path, without changing an issued
context or reinterpreting arbitrary protection paths. The managed desktop release smoke checks task preparation with the actual signed
Helper, not just standalone Node. To repeat that preflight by itself:

```sh
PASEO_TEST_SIGNED_APP=/absolute/Paseo.app node --test scripts/packaged-project-dependency-worker.test.mjs
```

The test uses a temporary Git task and donor; it does not start the installed
Paseo application or touch its state.

A receipt is also checked before a managed task's automatic terminal commands
or an explicit managed Workspace Script Start. The daemon revalidates the
server-issued prepared receipt and task identity. The read-only
`node scripts/verify-task-dependencies.mjs [--from RELATIVE_WORKSPACE] [--bin NAME]…`
command verifies the task-local package paths and recorded install inputs without
using a parent checkout's dependencies. Inherited `NODE_PATH` and unrecorded package
overrides block the check. Pass each executable as `--bin NAME` to obtain its
verified absolute task-local path instead of resolving it through ambient
`PATH`. A failed check does not trigger an install or use the parent checkout.
Paseo's own workspace `typecheck` command verifies the task-local compiler and
runner, builds the needed workspace declarations inside that same task, then
runs the normal typecheck. Other projects' scripts named `typecheck` use the generic
prepared-dependency check only. This is not a shell sandbox and does not block
manual source-only repair work.

Independent partial dependency maintenance retains its separate supervisor
registry contract. For direct isolated-lab preparation, supply that private
registry explicitly, or use `PASEO_MANAGED_DEPENDENCY_REGISTRY`:

```
node scripts/isolated-lab.mjs prepare-dependencies --root /absolute/task \
  --releases /absolute/releases --dependency-release VERIFIED_ID \
  --dependency-digest VERIFIED_SHA256 \
  --maintenance-registry /absolute/control/managed-worktrees
```

The control directory and its release-store configuration must already exist.
The source must match the supervisor's existing managed dependency context:
`selfDevelopmentPolicy.labRoot`. This field still names the development lab.
Direct preparation sourced from a different main checkout reports the missing
legacy host context before cloning. Server-registered project preparation above
does not require this host/source equality.
It does not infer permission from a shared Git repository or an ancestor path.
Protection comes from the host's home, user data, releases, control and policy
roots. Task configuration can add roots but cannot remove host protections.
The exact trusted configuration digest is bound to the receipt registration and
rechecked for reuse, inspection and detach. Changed configuration requires review.
Preparation verifies the exact registered task branch and Git administration
metadata before cloning. The source ancestor exemption applies only to that
managed task; it does not authorize the shared lab or source checkout for retirement.
Other protected roots still reject overlap.

Successful verified CoW preparation publishes the existing private
`.managed-dependencies.json` receipt and registers its digest. A failure after
receipt publication retains a private copy of the same receipt under `.lab`
until registration finishes. Retry requires that exact receipt or its registered
digest, root, donor, inputs and dependency tree; it never clones again. Missing receipts never adopt existing dependencies.
Metadata equivalence is re-proven against the same sealed donor on retry,
restoration and retirement; the diagnostic proof alone grants no ownership.
A changed or partial preparation requires review and never falls back to an installer.

Direct preparation's legacy receipt alone cannot create a server-issued task
record. Keep its partial-maintenance authority separate from normal task
finalization; do not backfill ownership for old dependency trees.

### Incremental type checks

App and server type checks keep small compiler caches under `.lab/typecheck`.
Stage copies only these known JSON files from a clean source at the exact frozen
revision. Missing, malformed or stale caches are optional; every typecheck command
still runs. The compiler checks file content, dependency declarations, options and
compiler version itself. Build, lint, formatting and runtime checks are unchanged.

This does not trust a prior successful hook as proof. The hook checks only staged
lint/format inputs, and generated declarations can differ after a clean build.
Caches are not code or rollback copies; they can be removed when a development
workspace is retired. They are removed with `.lab` before release promotion.

#### Automatic npm donor preparation

When a worker calls `ensure_task_dependencies` for its own registered task and
the project has no configured donor, the host can try offline npm preparation.
An explicit `false` for the project disables this fallback. To explicitly opt
the project into automatic npm donors, use Project storage management or patch
`daemon.automaticProjectDependencyDonors` with `{ "<project-id>": true }`.
A trusted registered task on the internal workspace volume can create one donor for its committed
dependency inputs and reuse it across tasks. Changes to dependency inputs use a
new cache entry; it cannot overwrite older donors or adopt existing
`node_modules`. This first automatic path uses the host's Homebrew npm, the
local package cache, an npm v3 lockfile, integrity-pinned public registry
packages, and no install scripts. It supports standalone npm packages only;
pnpm, other package managers, externally enrolled workspaces, custom installers,
and missing offline packages require a separately reviewed preparation path.
It does not change a project's lockfile or package manager.

A host update allows one fresh check of a previous setup failure or missing
setup module before a writer was issued. Changes to the project's recipe
also allow a fresh check of project mismatches and missing recipes. After
repairing a pre-install problem on the same host, call `ensure_task_dependencies`
with `recheck: true` once. Concurrent requests join the running attempt.
Manual workspace setup retries the same dependency phase for these failed tasks.
An empty bootstrap cannot mark a failed dependency check complete.
Interrupted claims, unconfirmed writers, existing trees and receipts stay
protected.

For `nested_project`, verify the selected task-local package's tools and lockfile.
Follow that package's documented workflow when no managed receipt is required.
A passing package check does not certify the entire checkout.
