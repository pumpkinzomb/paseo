# Neko Agent Lead-to-worker workflow checks

Release checks must use the same initiating actor, host route and provider adapter as the user. A worker archiving another fixture does not prove that a Lead can directly archive that worker.

For approval policy across all tool routes, use the [Neko tool approval release checklist](neko-tool-approval-release-checklist.md).

## One management workflow

Use the same workflow whether the executor is a child agent or an independent Lead, local or connected:

1. List the work already assigned to the managing Lead. Use the persisted assignment and exact host and agent IDs; do not infer assignment from a matching title, chat message, or a turn merely being queued.
2. Show queued, accepted, blocked, and finished work in one list. Use the same completion and permission-event categories in each route. A delivery receipt is not execution, and receiving a result is not handling it.
3. Reuse the owner's existing work scope. Do not ask for another approval based only on Lead type, route, or tool name. Confirm an action against the existing resource policy only when actually executing it; checking status does not grant execution.
4. Expose the original unresolved request once and retire that same request when resolved. A read, outcome acknowledgement, or event from another host must never grant permission. The durable list must let the manager reach results after the first page, even if items on that page have since been handled.
5. Test this exact flow for a direct worker, a connected independent Lead, and the same two routes from another host. Verify revoked/out-of-scope cases separately from successful in-scope work. Do not infer remote coverage from the local fixture.

| User action                           | Routes to exercise                                                                    | What must be observed                                                                                                                                   |
| ------------------------------------- | ------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Start a worker                        | Local and connected host; regular launch and owner-delegated project launch           | Exact workspace, requested provider/model and effective mode; one worker on retry; no silent read-only fallback                                         |
| Read progress                         | Local and connected host                                                              | Status, activity and session history come from the selected host/agent, including identical titles and offline recovery                                 |
| Send follow-up and receive completion | Local and connected host                                                              | Prompt delivered once, visible response and correct owning Lead notified; no duplicate finish reports                                                   |
| Handle a worker request               | Local and connected host; Cursor, Claude and Codex adapters                           | Exact live request only; allowed scoped action resolves once, no nested approval; unrelated or revoked request stays pending                            |
| Soft-archive from the Lead            | Local and connected host; running, pending, stopped, completed, and unloaded fixtures | Only the selected inactive managed worker is archived, never cancelled by the archive; preserve conversation and files; retries return the same archive |
| Soft-archive from a delegated worker  | Project Workspace mode                                                                | Existing same-project archive remains available; nested unrelated project is excluded; no user approval card for authorized archive                     |
| Explicit Stop and permanent cleanup   | Treat separately from soft archive                                                    | Never replace a missing route with Stop, shell, or delete; report unavailable routes separately rather than treating an archive test as coverage        |
| Mixed host versions                   | New caller/old destination; old manual owner client/new destination                   | Older destination cannot fall back to unrestricted archive; the existing manual owner workflow still works                                              |

In the connected-host fixture, test all combinations needed to verify wrong host, non-owning or unauthenticated caller, active/pending worker, revoked grant and hydrated versus persisted worker records. Native tests must prove zero permission cards, one completed exact tool call, preserved transcript, and the unchanged outside-project fixture. Never use live sessions as disposable fixtures.

## Codex linked checkout release check

On macOS run the server test `project-git-roots.test.ts` with
`NEKO_TEST_CODEX_SANDBOX=1` and the installed Codex executable on PATH.
The isolated linked checkout must reproduce both lock errors with empty
roots, then fast-forward, stage and commit using the generated roots.
Check that main and local config writes still fail. The object store and
packed-refs lock are shared, so enable this only for trusted project workers.
Check `list_pending_permissions` as the bound parent and linked supervisor.
Live provider tools with a verified one-time decision must reach both the
coordinator and independent Leads. Codex additional permissions expire at
turn end. Check that copied requests and user input forms cannot grant access.
A tool without verified decision provenance must remain visible without raw
arguments. Verify management after changing role and provider.

Disable worker delegation on the destination and repeat the management test
through both workspace file tools, including dotfiles. Check the native editor,
Git commit and registered script paths. A worker must not inherit management
access. Keep host permissions, active session checks, read-only and plan modes,
path containment, file identity and stale hash checks in place.

Verify the same registered task checkout with explicit auto, auto-review,
and inherited workspace-write settings. A Lead and a Worker in that checkout
use the same verified Git paths. Recheck the registry on each turn and keep
the extra paths out of thread defaults. Read-only sessions stay read-only.
A conflicting untracked file still needs reconciliation before fast-forward.
