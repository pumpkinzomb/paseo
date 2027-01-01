# Local installed application (work in progress)

`packages/desktop/electron-builder.local.cjs` builds a local macOS directory bundle.
It reuses the worktree's verified Electron distribution, uses `sh.paseo.local`,
ad-hoc signs with hardened runtime, and does not notarize or publish. This does
not disable macOS security checks or claim Developer ID/notarization. The existing
Paseo bundle/executable name is retained because helper/CLI paths depend on it.

The package embeds `paseoDistribution` with `local-only` updater policy and source
revision. Upstream updater entry points reject this distribution before initializing
any network updater. Missing/invalid package reads fail closed; existing upstream
packages without the marker retain their own upstream policy.

Build only in a configured independent lab, from committed source:

1. `node scripts/isolated-lab.mjs check`
2. `node scripts/isolated-lab.mjs build`
3. `pnpm run build:app-deps`
4. In `packages/app`: `PASEO_WEB_PLATFORM=electron npm exec -- expo export --platform web`
5. `pnpm --filter @getpaseo/desktop run build:main`
6. `npm exec --workspace=@getpaseo/desktop -- electron-builder --config electron-builder.local.cjs --dir --mac --publish never`

Output is `.lab/packaged`, not Applications or the active runtime. Do not install
or overwrite the running app merely to test the bundle. Packaged startup loads
`paseo://app` from static `Resources/app-dist` and the bundled daemon runner; it
must not require Metro or the source checkout.

For verification, use a newly created isolated HOME, PASEO_HOME, userData and free
loopback daemon port. Do not copy provider credentials, sessions, browser profiles
or user configuration. Disable relay/MCP injection in that test-only daemon config.
Keep the normal application sandbox and signing checks. Close only the test app
normally and confirm its daemon exits. Live migration remains a separate step.

Still pending: versioned bundle manifests, trusted local candidate acceptance,
installed-app replacement/rollback and UI update action. The dev-runtime controller
contract is not an installed `.app` updater. No user-facing update action is enabled.

## Current verification result

The first arm64 local package was created and passed `codesign --verify --deep
--strict`, but **did not launch**. macOS library validation rejected the ad-hoc
main executable/framework combination (both have no Team Identifier). No daemon
or UI reached readiness. No library-validation exception, hardened-runtime change,
Gatekeeper bypass or operating-system security change was applied. The failed
reproducible bundle was removed; small logs remain in the lab. No currently valid
code-signing identity was available on the build host. A normal same-Team-ID Apple
development signing path must be established and checked before another real
application launch or any deployment. Paid distribution is not assumed necessary;
Personal Team development signing and public notarized distribution are different.

## Inert installed-update core

`src/local-update/candidate.ts` requires a pinned base, local distribution, matching
bundle/platform/architecture, real Team ID, same app/daemon version, exact observed
payload digest, an independent signed-code observation, a no-dev-server smoke
receipt, and a uniquely identified explicit approval. An approval alone is not a
signature or a smoke result. These observations are supplied only by a trusted
future host verifier; renderer data cannot create them.

`transaction.ts` is disabled by default and has **no production driver**. Its
injected interface requires an exclusive process lock, durable journal, fixed
managed directories, atomic compare-and-swap activation, an ingress fence and
normal shutdown. The transaction rechecks the candidate after shutdown, verifies
both UI and daemon readiness, and rolls back on failure. Lost activation
acknowledgements are reconciled by observing the current digest. Unknown ownership
or failed rollback remains `recovery_required`, never a blind retry or forced kill.

`ipc.ts` exposes only status and an opaque 64-hex offer token, requires a trusted
sender-frame validator, strips candidate actions unless `productionReady` is
explicitly true, prevents duplicate/replayed requests and redacts driver failures.
It is **not registered in main or exposed in preload**. The UI likewise defaults
to `productionReady=false` and does not render an apply button. `adapter.ts` connects
the interfaces only for tests/future trusted integration.

Tests use temporary fake bundle directories and an atomic pointer file. They do
not launch, replace or sign any actual `.app`. They verify eligibility, tampering,
active work, candidate mutation, duplicate requests, startup failure, uncertain
swap acknowledgement, interrupted recovery and IPC integration. Passing these
fixtures is not evidence that installed-app cutover or production state continuity
works. Real signed-app launch, real durable driver, interruption/rollback and
end-to-end UI/daemon migration remain required before enabling the button.

## Personal Developer ID preparation

Paseo is a personal project, separate from the NekoChat organization. Do not
hardcode either team or a person's certificate name. The additional
`electron-builder.developer-id.cjs` configuration requires local
`PASEO_SIGNING_TEAM_ID` and the exact `PASEO_SIGNING_IDENTITY` certificate name.
These identify a certificate; neither is a password or private key.

Before building, the configuration checks `security find-identity -v -p codesigning`
for a valid matching **Developer ID Application** identity. Missing credentials,
ad-hoc signing, Apple Development identities, and mismatched teams fail closed.
Electron-builder retains its normal nested-code signing order. After signing,
verification checks the complete sealed bundle and every Mach-O's Developer ID
and Team ID, and requires hardened runtime on the main executable. Existing
entitlements are unchanged; library validation is not disabled. This configuration
also rejects automatically launching the app as a signing side effect.

Build prerequisites after the owner prepares the personal team:

1. Use the personal Apple Developer account, not an organization's team. Obtain
   a Developer ID Application certificate using Apple's supported Xcode/account
   procedure. Its private key must remain on the Mac; a downloaded certificate
   without its matching private key is insufficient.
2. Verify that Keychain Access shows the certificate with its private key and
   that `security find-identity -v -p codesigning` lists it as valid. Set the two
   non-secret identifiers locally only after comparing the actual team.
3. For a new production offer, use the trusted host operator's
   `prepareRegisteredProjectRelease` adapter with the authenticated project
   ID and an isolated producer provisioner. Use the project's registered
   `releases` folder when available; a new build without that storage uses
   `~/workspaces/Paseo Releases/<projectId>`. Do not use an arbitrary
   checkout as a new production producer. Existing exact lab attempts keep
   their ownership and may be prepared or recovered with the local command:

   ```sh
   node scripts/prepare-managed-local-release.mjs prepare RELEASE_VERSION BUILD_VERSION INSTALLED_PREDECESSOR_COMMIT
   # After an independent read-only scratch check and separate exact enrollment authority:
   node scripts/prepare-managed-local-release.mjs enroll-extract ATTEMPT_ID TOKEN
   node scripts/prepare-managed-local-release.mjs review-inputs ATTEMPT_ID TOKEN
   ```

   If a canceled signer left an exact unsealed attempt, the operator can run
   `node scripts/prepare-managed-local-release.mjs retain-interrupted-signing ATTEMPT_ID BUILD_VERSION`
   from the owning checkout. This keeps the incomplete output and checkpoint
   for audit, refuses live or publication-referenced attempts, and does not
   attest to a signing result. Prepare again with a **new** build number; all
   normal signing and verification requirements still apply.

   Preparation takes one explicit shared semantic workspace release version and
   a distinct macOS build number, such as `20261120.3.0`. It synchronizes only
   first-party version metadata and internal lock pins, runs normal git hooks
   on the exact metadata-only commit, then builds production artifacts from
   that clean versioned source with the existing isolated dependencies.
   It uses the managed Developer ID profile to sign, packages one fixed ZIP,
   verifies both bundles' signing/timestamps and signed versions, runs each
   in private windowless smoke state, and compares every physical ZIP payload
   file with the signed original. It checks the lab's disk reserve before
   signing and before creating the ZIP/extract. Before production starts, it
   registers one private producer attempt for the compiled build's logs and
   temporary files, signing output, ZIP, parity extract and smoke homes.
   Generated source-side distributions still live in the prepared isolated
   checkout; that checkout is not a publication root and is never swept with
   the attempt. Preparation does not write the updater root, publish, notarize
   or start the installed app. The proof is still not a release approval.

   **After applying a local update, check disk retention separately.** Before
   preparation and again after cleanup, record filesystem free space and the
   producer attempt and isolated checkout sizes separately. First verify the
   exact installed build and a reachable daemon, and check that existing
   sessions were preserved. Only then inspect older build IDs for duplicate
   archives, extracted bundles, packaging caches and checkout dependencies.
   Remove generated copies only when no active process or updater reference
   uses them. Do not remove project files, session history, the installed app
   or an in-flight installer. Only the post-publication retirement lease may remove the released installer after live verification. Record actual free space after cleanup; directory
   sizes alone do not measure reclaimed blocks.

   Enrollment is a separate exact-scope action: it checks the prepared
   archive and scratch identity, moves the same verified bundle inode into
   the attempt's own `.paseo-installed/retention-scratch-v1/<token>` spool,
   and records ownership there. The enrollment result supplies the physical
   `verificationRoot` to pin alongside the approved mount and independent
   operator when assembling the exact native proposal. `--legacy-internal`
   selects the historical spool only for existing receipts without the new
   layout tag; a new release cannot fall back to it. It never copies another large extract, adopts
   older content, modifies approval state, or installs the app. A different
   filesystem or uncertain move fails closed.

   Use the exact `approvalToken` and paths/hashes from `review-inputs` for the
   independent private offer proposal. The assembler must not mint a second
   token. New receipts include `zipIdentity`, the exact source inode observed
   with both digests and length from one physical file descriptor. This is
   input for a separately authorized transfer to the configured deployment
   root, not a producer-side copy or authority to retire the original and
   extract. Legacy attempts remain reviewable without that transfer witness.
   Bind the full offer using `assertOfferUsesManagedInputs` before the usual
   separate exact normal review and registration; no approval or live
   updater record is written by this command.

   After canonical registration, `publishFixedManagedLocalOffer` verifies the
   one internal ZIP, its committed reference and the unchanged installed app.
   Under the producer and archive leases it inventories and quarantines the
   whole attempt, then removes it only after recording exact quarantine
   proof. The internal ZIP and compact receipt stay usable without the
   producer volume. An interrupted exact cleanup can resume without
   republishing; in-use, contradictory or unproven contents remain for
   diagnosis. Shared tool caches, dependencies and the checkout are outside
   this cleanup scope.

   Use the managed prepare command for every local production signing. It
   takes one local product-wide producer lease before the version checkpoint,
   independent of the checkout and producer volume. A second caller does not
   start work while the lease is held. Sealing checks older registered producer
   jobs across workspaces, including older versions. Unregistered scratch and
   jobs referenced by the updater are outside that terminal cleanup. A retry with an exact sealed input
   reuses its original receipt and token after verifying the artifact; it
   never signs a second copy for that build. A crashed pre-sign attempt is
   reclaimed only after its exact scratch and stopped writers are proved.
   A recorded nonzero builder exit or proven clean failure of the complete
   verification extract can retire its owned attempt, immediately or on the
   next prepare. A signed attempt whose verification failed keeps its build
   number reserved in the compact producer journal. An unconfirmed signing
   outcome, incomplete extraction, or offer referenced by the updater is
   retained and reported, not restarted or swept. The former direct
   signing-only command no longer creates bundles.

4. Use the operator wrapper in the isolated producer checkout. It holds an
   idle-sleep assertion only for the duration of the command. Screen locking
   remains enabled. Closing the lid or forcing sleep can interrupt the job.

   ```sh
   bash scripts/signing/release.sh check
   bash scripts/signing/release.sh prepare RELEASE_VERSION BUILD_VERSION PREDECESSOR
   # Separate authorized Apple submission using the returned attempt ID and token
   bash scripts/signing/release.sh notarize ATTEMPT_ID TOKEN
   ```

   The first two commands check the pinned Developer ID identity, exercise
   private-key access with codesign in dry-run mode and check Apple authentication
   before a lengthy build. They do not submit an app. The existing direct
   prepare command also remains available for offline signing.

   For a persistent team key, store owner-only files in the private directory
   `~/.config/neko/notary` (0700). Use `AuthKey_<keyId>.p8` and a `team.json`
   containing only `teamId`, `keyId` and `issuer` (both files 0600). The wrapper
   matches the team to `PASEO_SIGNING_TEAM_ID`. Explicit notary settings take
   precedence. A missing key for a configured team stops the run.

   For unattended use set `NEKO_NOTARY_KEY` to an absolute, owner-only (0600)
   App Store Connect .p8 path outside source and build directories, and set
   `NEKO_NOTARY_KEY_ID`. Set `NEKO_NOTARY_ISSUER` only for team keys. Never use
   a Sign in with Apple key. The alternative is a local `NEKO_NOTARY_PROFILE`
   (default `Paseo-Notary`) and optional absolute `NEKO_NOTARY_KEYCHAIN`.
   A configured API key failure stops the run. Never paste private key material,
   passwords or recovery credentials into source, logs, shell history or chat.

   Code signing still needs an accessible Developer ID private key. Set
   `CSC_KEYCHAIN` to an absolute path for a dedicated signing keychain.
   Provision it in Keychain Access and authorize codesign before unattended use.
   Run the check under the same macOS account and execution context as the build.
   The wrapper never changes keychain lock settings or stores an unlock password.

5. Repeat the same notarize command after interruption. The wrapper reads
   the private build directory's submission record, including legacy
   submitted.json, and retries transient status lookups. If upload outcome
   is unknown, check Apple history and append the confirmed submission UUID
   to the command. No automatic duplicate upload is attempted. Apple must
   return Accepted with the matching job ID and archive SHA-256 before
   stapling, verification and Gatekeeper assessment. Inspect notary-log.json
   for warnings before any separate deployment. The operator initializes
   the attempt's private verification directory without enrolling an extract.
   The shared notary client can serve other apps with their own release
   adapters. This wrapper verifies the Neko Agent bundle and producer proof.

`notarizationPlan` returns argument arrays for review and does not execute them.
The profile is a reference to locally stored credentials, not those credentials.
Both local configurations retain `publish: null` and the `local-only` update
policy. Public release hosting and automatic downloading are not enabled.
Fixture tests do not establish that a real signed or notarized app launches.

Sources: [Apple Developer ID certificates](https://developer.apple.com/help/account/certificates/create-developer-id-certificates),
[notarization requirements](https://developer.apple.com/documentation/security/notarizing-macos-software-before-distribution),
and [Keychain credential profiles](https://developer.apple.com/documentation/technotes/tn3147-migrating-to-the-latest-notarization-tool).

### Retain diagnostics without keeping unsigned build payloads

Only future builds created by the managed command above are eligible. If the
builder exits nonzero normally and macOS reports the **exact main executable is
unsigned**, the wrapper records the physical identity and filesystem metadata of
that fresh private bundle. An interrupted build, a signed-but-failed-verification
bundle, ambiguous signature diagnostics, or a legacy package stays untouched.
An ownership record is never a publish, activation, or notarization receipt.
A failed output must not be used as an input or reference for another release.

The build command automatically attempts to reclaim just that new unsigned
bundle after the failed child exits, and returns the original failed exit status.
An active process, ambiguous ownership, or failed cleanup retains the output
and logs. For previously retained eligible attempts, wait at least 24 hours,
then preview or explicitly reclaim **one** exact owned bundle:

```sh
node scripts/local-signing-attempts.mjs dry-run ATTEMPT_ID
node scripts/local-signing-attempts.mjs prune ATTEMPT_ID DRY_RUN_DIGEST
```

Dry-run makes no writes. Explicit prune is a destructive maintenance operation,
never a scheduled default. Its caller must authorize that exact
scope. Both the immediate managed cleanup and explicit retry recompute the plan,
check active commands and open files, refuse
changed/shared/cross-device/outside paths and serializes competing prune calls.
A failure after detaching the bundle leaves a tombstone for review, not automatic
recovery. Only the failed `Paseo.app` is removed; the log and evidence remain.

Signed packages, ZIPs, extracted verification copies from existing releases,
rollback sources, and the installed application are outside this command.
The producer contract `scripts/owned-verification-extract.mjs` can allocate
one new private `retention-scratch-v1/<token>/extracted/Paseo.app` and issue
an ownership receipt only after the caller's full signed ZIP validation and
isolated smoke succeed. It does not adopt historical extractions, validate
installed state, or delete anything. The receipt identifies an extracted
verification duplicate, not its authoritative signed archive, and has no
caller-selected relative path. Before moving an explicitly retired duplicate,
a consumer must revalidate the current signed app and live daemon finalization,
no pending startup/rollback/offer references, exact retired ZIP/source identity,
private path ownership and current tree identity, and absence of active users.
After a committed Apply and live app/daemon verification, the installed-app
finalizer follows the archived predecessor chain and checks every proven
historically applied version at or below the installed version. A higher
version in a rollback history is preserved, and does not prevent checking
earlier lower versions. The current build, unknown or unowned copies, and
signed archives are outside the sweep. For each exact reproducible duplicate,
it claims the directory under private quarantine, repeats authoritative and
process checks, and removes only that extraction. A busy or uncertain entry
does not prevent checking other proven entries.
A later desktop-only relaunch can retry this sweep if the finalization receipt
still binds the exact live daemon. A replacement daemon without that receipt
does not inherit cleanup authority; a later successful Apply can retry.
An uncertain interruption retains its quarantine and lock for explicit review.
A filename, current version string, or age alone is never sufficient. Existing
release extractions have no ownership receipt; the managed enrollment stage
moves only its own newly verified scratch duplicate into this lifecycle.

## Durable executor handoff

`mailbox.ts` adds a disabled-by-default handoff between the app and a separately
owned updater. The app queues an exact verified offer token and immediately
reports applying; it does not wait inside a process that must exit for an update.
The executor-side adapter reuses the transaction's candidate verification,
normal shutdown, UI/daemon readiness and rollback contracts.

The host supplies one canonical, owner-private control directory. Records are
bounded, owner-private, single-link files opened without following symlinks.
Writes use fsync plus atomic rename; an exclusive directory lock prevents two
executors from consuming the same job. Receipts prevent token replay after an
app restart. A changed/withdrawn candidate is rejected again by the executor.
There are no renderer-selected paths, shell commands, credentials or download URLs.

A crashed/uncertain transaction leaves a running record. Recovery is a separate
executor operation; stale locks are never removed by a timeout. An operator must
first establish executor ownership before resolving an abandoned lock. This is a
fail-closed boundary, not yet an unattended recovery service. Tests use temporary
files and fresh mailbox instances to verify persistence, duplicate requests,
approval changes, rollback receipts, IPC queueing and malformed/aliased storage.

No real helper process/service is installed or launched, no production bundle
verifier/activation driver is supplied, and main/preload/UI remain disconnected.
A signed persistent executor, fenced work ingress, real fixed-root activation and
signed UI/daemon smoke tests are still required before production readiness can
be enabled. Mailbox fixture success is not installed-app update validation.

### Versioned archive storage

Version-aware builds use the legacy private updater archive when no exact
version reference exists. Do not enable versioned publication until compatible
readers are installed and both layouts have passed the signed update tests.
The versioned storage layout is
`versions/<version>/<AppleBuild>--<token>/candidate.zip` with immutable
`owner-v1.json` in the same directory, beneath the canonical private internal
updater root. A compact `version-references-v1/<token>.json` contains only the
exact artifact tuple, not an arbitrary filesystem path. An absent reference
alone permits verified legacy lookup. A present unsafe reference fails closed.
The producer stage can copy a verified ZIP from another filesystem, but the
internal stage is not an offer or an install trigger.

The desktop coordinator, Squirrel feed and daemon finalization use the shared
verification path. Before removing any legacy payload, confirm these separate
consumers against the installed build:

- Desktop coordinator: detection/queue/Apply lookups and archive validation,
  including paths that run again after runtime quiescence.
- Squirrel: the native feed reopens `candidate.zip`; pass the verified directory
  and verify the exact bytes at reopen. For versioned archives, acquire the
  private archive lease under the existing official handoff before stopping
  the daemon, and hold it through native download and exact HTTP/FD closure.
  The native installer has only its downloaded copy, so on success release the
  archive lease before asking it to replace/relaunch the app. The stopped
  handoff still protects replacement. An interrupted or uncertain reader
  remains fenced; do not infer safe recovery from a PID or lease age.
- Daemon finalization: current ZIP verification for installed service restart
  and current plus historical ZIP verification for verification-extract
  retirement. Derive each lookup from its own finalized identity, and retire
  each historical extract before retiring the archive it needs.
- Signed headless maintenance and failed-update recovery additionally use
  separate `candidates/<token>/Neko Agent.app`, transaction-owned backup bundles,
  and their release fencing records. A ZIP storage change is not permission to
  remove those, especially before finalization or while recovery is pending.
- Publication and cleanup must use the same trusted updater root, a separately
  reviewed token-reference CAS, and per-operation checks of live installed,
  pending, rollback, provisioning, native update, and recovery ownership.
  The staged publisher and retirement executor acquire that same archive lease
  after their existing official authority. Do not enable the producer or
  retirement coordinator until their real authority and signed installed
  update tests pass. Finalized handoffs and maintenance journals are control
  evidence, not archives.

The resolver only verifies local bytes against already authenticated approval
or handoff digests. It does not grant signature, update, or deletion authority.

The packaged post-Apply retirement coordinator starts from the exact finalized
signed bundle and matching live daemon registration, not a build-folder scan.
It waits for the current archive without holding any update locks so a direct
installer can register the ZIP before cleanup acquires those locks.
For strictly older versioned archives, it admits at most eight verified
historical entries per batch, releases the provision, handoff and archive
leases between batches, and revalidates the exact approved offer on each pass.
An ordinary restart under the same verified authority can safely replay:
already reclaimed slots are skipped, without advancing past a corrupt lineage
link. Same-version, newer, current, pending, legacy, unknown, in-use and
interrupted slots remain protected. A historical ZIP is eligible only when its
exact producer-owned verification extract was reclaimed and recorded durably;
an empty or missing directory alone does not prove that. Successful retirement
retains compact control evidence, not the old ZIP bytes.

### Bootstrapping version-reference storage

A legacy installed app cannot consume `version-references-v1`. Build the
reader-aware transition normally, review its exact signed bytes, and register
it through the **existing legacy offer** (`candidates/<token>/candidate.zip`).
Do not simultaneously publish a versioned reference for that bootstrap token.
The owner still uses Update in the installed app. A signed candidate, a build
receipt or a legacy offer alone does not certify an installed reader.

After Apply succeeds, verify the newly running official daemon, the finalized
installed handoff and exact signed installed bundle (version, build, source,
ASAR and the reader/Squirrel/lease modules). That installed evidence, and not
semantic version order or a flag in an editable config, chooses the new path.
Only the next independently reviewed candidate may use the versioned offer:
stage its exact ZIP and ownership receipt in the fixed private vault, inspect
the fixed operator packet, and issue a separate one-use exact review arm. The
adapter uses the existing shared provision fence and immutable publish journal.
It never adds an Apply route, prepares an arm, copies a legacy candidate, adopts
a dangling reference, or replays an uncertain publication. An interrupted
publication must be reviewed against its exact retained fence/evidence.

The first versioned offer from a legacy install must bind its **direct legacy
predecessor**. The fixed proposal adds the pair `legacyPredecessor` and
`legacyPredecessorWitness` to the independently reviewed packet; neither accepts
an archive path. The read-only capture derives the old token, revision, version
and both archive hashes from the official installed approval and exact finalized
receipt. The writer rechecks the pinned witness under the official provision and
archive leases and seals only that predecessor's ZIP inode, without moving its
ZIP or creating a legacy version reference. Later versioned-to-versioned offers
omit the pair only when the current approved archive already verifies in the
versioned vault.

A confirmed versioned successor may remove only that ZIP after its own durable
finalization, the exact direct lineage and extraction retirement proof, native
and archive fences, no open archive consumer, and the current signed bundle
attestation. Older or unenrolled legacy archives, control metadata, and backup bundles
are not inferred or removed. An uncertain interruption retains quarantine for
separately reviewed recovery; it cannot authorize another transition.

The fixed versioned publisher can supersede a still-pending first versioned
offer with a newly signed build of the same version. The replacement must
have a fresh token and source revision and a higher Apple build number. Its
independently reviewed packet pins the previous committed publisher journal;
the finalized installed app and the pending offer remain separate authorities.
Under the existing publication and archive fences it rechecks both, carries
only the already enrolled direct legacy witness, and compares-and-swaps the
pending approval after the new reference is durable. It does not withdraw
the pending offer first, remove its archive/history, or request Apply.

Historical catch-up is separate from the direct predecessor migration. The
main process can run a bounded pass under current signed finalization and
both native and archive fences. A candidate must be strictly older than the
current version and on its exact finalized lineage, with a physical legacy
slot containing only the archived-approval SHA256-matching ZIP, and no
verification extraction enrollment, versioned reference, or process use.
Only that slot is quarantined; a compact intent and completion witness stay
outside it. Unknown process/recovery/ownership is not an invitation to
retry. A verified cursor identifies only what to inspect in the next pass;
every pass reacquires authority for the same signed installed version.

An already enrolled legacy ZIP can also finish after a later versioned Apply.
The signed current runtime rechecks the exact archived predecessor/successor
edge, both finalized transcripts, the original enrollment's ZIP inode and
hashes, and the durable owned-extract completion marker under both leases.
An invalid or incomplete enrollment does not fall back to the bare ZIP path;
an active or uncertain reader blocks removal. The archived successor's own
old ZIP need not be retained to prove its finalized transition.

### Disposable producer placement

The trusted host operator uses `prepareRegisteredProjectRelease` to resolve
registered storage and provision a fresh isolated build workspace. The
underlying placement planner accepts authority from native project and
workspace readers. Missing preference or a genuinely absent preferred
disk permits internal scratch for new work only. An existing external task
keeps its pinned volume; a different device is an error. Both the source and
canonical installed ZIP/app remain in place. This entry does not persist
registration or publish; older exact-root invocations remain unchanged.
