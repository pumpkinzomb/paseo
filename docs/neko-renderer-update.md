# Neko Agent updates without interrupting work

Scope: signed, local macOS builds. Never stop a remote host to update this UI.

## Update paths

- **Renderer only:** stage a verified renderer generation compatible with the installed
  main process, preload, protocol and daemon. Keep the installed signed app and the
  daemon launch paths unchanged. Restart only the UI, reconnect and retain the previous
  renderer generation until a successful startup. No agent/terminal/monitor idle gate
  belongs on this path. A normal user quit keeps its existing shutdown semantics.
- **Runtime change, or compatibility unknown:** keep the current installed update path.
  Stage and authenticate first, queue the authorized update while there is active work
  and revalidate the exact installation and candidate at cutover. Do not terminate
  running work to satisfy the queue. This does not migrate live provider processes.
- **Failed renderer launch:** go back to the previous renderer generation, not a daemon
  rollback or replacement. Never switch the right-pane browser to a different profile.

## Local command

After installing a native build that includes the local UI updater, an assistant or operator
can start an already approved renderer offer without opening Settings:

```sh
paseo update-ui <exact-renderer-digest>
```

Use the digest of the intended signed UI-only offer. The local macOS app has to be running;
this command does not target a remote daemon or download a release. It uses a Unix socket in
the private local update directory. The app still verifies the exact offer, signature, and
runtime compatibility before reopening only its UI. The command reports success only once
the exact renderer is no longer a trial. It cannot request a native or daemon update.

The installation and verification notes below describe the earlier implementation checkpoint.

## Implementation checkpoint

The physical signed-bundle inspection now emits renderer/runtime fingerprints. It
compares content and modes, recognizes only the exact app-dist subtree, and rejects a
missing entrypoint, links and executable files in that subtree. The signature verification
and original full-tree digest are unchanged. A runtime difference cannot select the UI
path; matching fingerprints do not authorize an installation. An unknown signing or
format difference must conservatively select a full update. Ordinary signed Electron
rebuilds can change app.asar metadata and signature bytes, so this conservative comparison
is deliberately not a promise that all UI source edits can already ship renderer-only.

The main-only generation store now stages a verified content identity, claims a single
trial boot, promotes only after an explicit health acknowledgement, and rolls back once
on an interrupted trial. Its signed-artifact resolver requires both the exact approval
and the same runtime fingerprint; the renderer can supply neither a path nor a signature
exception. The main lifecycle has a separate renderer relaunch intent that does not stop
the daemon or start the full updater. These pieces passed the 33 focused tests. The native
Electron fixture also proved that the UI can change process ID while an independent
fixture background process stays alive. The real installed path is not yet wired.

The browser fix changes main/preload and app code, so it must be in the normal combined
bootstrap build first. Its native Electron fixture attaches an actual webview and renders
a local test page, with workspace ownership on the displaying host and a separate,
verified network session. It does not use the user's Mac Mini.

## Remaining integration

1. Produce a renderer artifact with a signed descriptor binding the actual renderer
   files to the installed runtime. Keep the previous runtime's trust root and verification
   unchanged. For a dedicated renderer artifact, attest the approved base runtime rather
   than assuming that a rebuild of the entire Electron application is byte-identical.
2. Extend the main-process installed-update coordinator with an explicit renderer lane
   and a durable active/previous-generation pointer. Verify exact candidate approval and
   sealed payload, then set the pointer atomically. Main loads one generation for the
   entire process lifetime; asset URLs from old and new renders must not mix.
3. Add a verified internal UI-relaunch intent that skips the daemon stop and does not
   trigger a downloaded full updater. Do not flip a user preference or fake an idle
   daemon. If the UI startup health signal fails, restore the old pointer and retry the
   UI once without restarting the daemon.
4. Reuse the installed runtime coordinator's cancellable idle queue for the real package
   path; verify that no polling loop starts agent turns. Work that persists indefinitely
   must leave the host running and the update visibly waiting/cancellable.

Before installing on a real device, exercise the packaged path in isolation: preserve the
exact daemon supervisor and worker identities, an open PTY and output sequence, an active
agent turn and a registered monitor across a UI update; prove that the new renderer
appears and the update is visible in Help. Then exercise a failing UI boot and a mixed
UI+daemon build. No tests in this pass exercise an installed UI switch.

### Full macOS deployment cleanup

After a healthy full update, run the managed MacBook finalizer. It checks the enrollment
receipt even if notarization already created a verification directory. On a Mac mini
deployment, run `bash scripts/signing/finish-mini.sh` from the deployment Mac after
restoring services. Both operators use the same local renderer retirement code. They
inspect only renderer artifacts, skip pending trials and compatible runtimes, and verify
the signed tree against its approval before removing unused older payloads. A stale
generation record for a different runtime cannot activate the old app. Keep the receipts.

Check the retired app and transfer ZIP separately on each host. A terminal worker can
survive a daemon restart. Verify service health on the new worker before retiring its
predecessor. Recheck remaining app bundles and ZIPs and report any deferred cleanup.
