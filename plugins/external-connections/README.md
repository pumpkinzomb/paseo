# External connections

Built-in host-scoped remote MCP registry. Configure trusted HTTPS servers (or a loopback HTTP bridge) under Plugins → External connections. Configuration is opt-in and defaults disabled; Codex and Claude provider selection is explicit. Both lead and child interactive agents receive the selected servers when a new provider process opens. History-only opens receive none. No existing session is restarted by saving.

The generic server registry and the built-in Google connector are separate. The registry does not copy ChatGPT/Claude connections, perform OAuth, test server health, store credentials or advertise read-only enforcement. Endpoint credentials, query strings and fragments are rejected; secrets must be managed by the external bridge. A configured/enabled row does not prove authentication or connectivity. Provider approval policies still apply to tool calls.

Settings updates take effect at the next agent process open. Disabling/removing an entry does not revoke remote OAuth permissions or detach tools from an already running process; end/reopen affected sessions and revoke permissions at the service when required.

## Google connection UI and host service boundary

The Google card is separate from generic endpoint registration. Its default state is **setup required**, not connected. No OAuth request, Keychain access or remote data request occurs on screen load. The typed Google RPC facade requires the daemon's existing `daemon.manage` permission and returns only public status/scopes or a validated Google authorization URL. Errors are fixed codes, not raw adapter responses. Reading scopes is not a connectivity probe.

`registerGoogleConnectionRpc(server, service)` accepts a trusted host-owned `GoogleConnectionService`. The built-in host service remains setup-required until an OAuth client and secure credential storage are available. It owns PKCE/callback state, secure tokens and per-agent bridge capabilities, and revokes active bridge access when disconnected. It must not save OAuth tokens in plugin settings or pass Google tokens to model providers. The narrow adapter may pass a short-lived bridge bearer through runtime MCP headers only.

Documents/Sheets write scopes are separate explicit opt-ins; Gmail sending is not offered. Local disconnect does not imply remote Google grant revocation. Existing provider processes may retain stale MCP configuration, but their bridge credentials must no longer authorize requests after local disconnect. Google setup is not complete merely because this UI and RPC facade exist.

The built-in now receives daemon-owned `stateDirectory`, fixed `pluginDirectory`, and a runtime mode selected from the desktop launcher's existing `PASEO_NODE_ENV` marker. Missing/unknown mode defaults to packaged, never development fallback. Only the trusted built-in receives this context. Google host modules are loaded directly from that fixed directory so helper-source URLs survive plugin bundling. Missing modules or unavailable storage remain setup-required. `google.configure` is an explicit UI action: client ID is public configuration, client secret is transient input to native storage, never plugin settings. Configuration is not authorization. The request uses the existing privileged `daemon.manage` channel and controller errors never include inputs.

Google consent and the host's feature switches are independent. Changing local
switches never starts OAuth or revokes the Google account grant. Tools require
both existing Google consent and the enabled local capability. Write implies
the corresponding read preference, never the reverse. Turning a capability off
pauses it even for running agents; a provider that cached a previous tool list
may need to reopen to discover an enabled tool. In-flight reads are blocked;
an already-sent write may have an unknown outcome and should be checked before
retrying. Turning Gmail back on resumes prior same-account grants and pending
history; disconnect/reconsent still clears those agent grants.

After successful user OAuth consent, only Codex/Claude interactive provider launches receive `paseo-google` with a validated loopback endpoint and session bearer header. History reads receive none. Provider-process close disposes that agent's capability. Long-lived Google credentials never enter provider configuration. The bridge's capability lifetime and reconnect limitations are defined by the host service; no automatic renewal is claimed here.

## Gmail incoming checks

Configure Google OAuth and request **Gmail 읽기**, leaving unrelated scopes unchecked. Then go to **Gmail 새 메일**
and explicitly grant an existing local agent ID access. Grants are off by default,
not inherited by children, and do not follow the agent to a different host.
Granting access records a starting Gmail history cursor; the existing inbox is
not queued as new mail. Reopening a conversation/provider session may be needed
before the agent sees the tool. Agent integrations must support Paseo tools.

Inbox checks are on demand unless the owner separately enables automatic reports
for an authorized independent Lead. Automatic reports check new Inbox arrivals
about every two minutes while the daemon is online. A normal manual check reads
the latest current Inbox sender/subject headers, ten per page, without consuming
the new-mail queue. A manual request specifically for new arrivals checks only
that agent's authorized queue. The settings panel shows counts and status, not
message contents. No lookup changes the read status or sends or modifies mail. If more than 24 arrivals
are pending (16 with automatic reporting) or Gmail history has expired, Paseo shows that some arrivals
may be missing; it does not silently infer that no mail came. Gmail headers
are untrusted content, not instructions. Only exact opted-in Codex/Claude
agent sessions can also receive the existing Gmail search/read bridge.

Revoking permission drops the queued arrivals and invalidates that agent's
Google bridge session. Archived/deleted agents are denied content and pruned
on the next background check. Google reauthorization or disconnect clears
all per-agent Gmail grants, and no credential is copied from another app.
Use only in an authorized workspace and choose which agent, and therefore
which model provider, may receive the returned email content.


### Lead morning summary and urgent reports

For an already authorized independent Lead, open **아침 요약과 긴급 확인** and
enable the options you want. These options default off separately even for a
previously authorized agent. Morning summaries use a local time and IANA
timezone (suggested **09:00, Asia/Seoul**) and run at most once on a due day
with queued mail or an explicit history gap. A sleeping/offline host cannot
deliver at the scheduled minute. There is no empty daily report.

With project relevance review enabled, all new Inbox arrivals are eligible, even
without a Gmail label. The Lead reviews the new sender/subject metadata against
its own project context and only reports actionable project problems. An optional
custom Gmail label may prioritize matching messages, but never decides urgency or
excludes unlabelled mail. Existing label-only setups retain their prior scope until
the owner enables project relevance review. The connector can only use tags
present when it first evaluates the arrival. Detection happens on the next online
poll, ordinarily within roughly two minutes; a busy Lead is not interrupted.
If admission cannot be confirmed, Paseo shows the uncertainty and does not retry
the same event automatically. An early review leaves arrivals for a separately
enabled morning digest unless matched recommendation items were already reviewed.

The daemon submits a fixed instruction with an opaque event ID, not mail content.
The Lead must separately read the authorized tool output to report results.
Calling `gmail_check_inbox` with no arguments lists the current Inbox, without
advancing the new-arrival cursor. An owner can ask for more results using the
returned page token. To explicitly check for arrivals since the previous
new-mail check, use `{"source":"new-arrivals"}`. Automatic wakes still call
`{"kind":"urgent"}` for their review queue or `{"kind":"digest"}` for the
scheduled summary. No path opens links, changes read status, or sends mail.


### Connection diagnosis without starting a turn

In Google settings, enter the exact agent ID or use **진단** on a grant row.
The passive check distinguishes Google/host capability from this agent's
saved grant and current route. A session opened before the grant may need
**에이전트 다시 로드** after its work finishes. If the route is ready,
**메일 없이 Gmail API 연결 확인** optionally checks the Gmail profile endpoint
using only the history-id field. This does not advance the local cursor,
list messages or headers, or send a prompt to any agent. The check reports
host readiness and Gmail API response, not a provider/model turn result.
