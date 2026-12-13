# Neko Agent Lead-to-worker workflow checks

Release checks must use the same initiating actor, host route and provider adapter as the user. A worker archiving another fixture does not prove that a Lead can directly archive that worker.

For approval policy across all tool routes, use the [Neko tool approval release checklist](neko-tool-approval-release-checklist.md).

| User action | Routes to exercise | What must be observed |
| --- | --- | --- |
| Start a worker | Local and connected host; regular launch and owner-delegated project launch | Exact workspace, requested provider/model and effective mode; one worker on retry; no silent read-only fallback |
| Read progress | Local and connected host | Status, activity and session history come from the selected host/agent, including identical titles and offline recovery |
| Send follow-up and receive completion | Local and connected host | Prompt delivered once, visible response and correct owning Lead notified; no duplicate finish reports |
| Handle a worker request | Local and connected host; Cursor, Claude and Codex adapters | Exact live request only; allowed scoped action resolves once, no nested approval; unrelated or revoked request stays pending |
| Soft-archive from the Lead | Local and connected host; running, pending, stopped, completed, and unloaded fixtures | Only the selected inactive managed worker is archived, never cancelled by the archive; preserve conversation and files; retries return the same archive |
| Soft-archive from a delegated worker | Project Workspace mode | Existing same-project archive remains available; nested unrelated project is excluded; no user approval card for authorized archive |
| Explicit Stop and permanent cleanup | Treat separately from soft archive | Never replace a missing route with Stop, shell, or delete; report unavailable routes separately rather than treating an archive test as coverage |
| Mixed host versions | New caller/old destination; old manual owner client/new destination | Older destination cannot fall back to unrestricted archive; the existing manual owner workflow still works |

In the connected-host fixture, test all combinations needed to verify wrong host, non-owning or unauthenticated caller, active/pending worker, revoked grant and hydrated versus persisted worker records. Native tests must prove zero permission cards, one completed exact tool call, preserved transcript, and the unchanged outside-project fixture. Never use live sessions as disposable fixtures.
