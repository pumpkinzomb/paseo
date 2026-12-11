# Scoped agent delegation: operator CLI

Run the command as the native daemon owner **on the destination host**. The origin
must already be reachable via a trusted SSH alias with a verified host key and
noninteractive owner login. The updated `paseo` CLI must be on the origin's
noninteractive SSH PATH, using the origin daemon's usual owner home. This does
not use a virtual host link, standard password login, or the agent's approval card.

```sh
paseo permit delegation grant --origin macbook-owner --minutes 60 --scope '{
  "subject":{"originServerId":"ORIGIN_ID","originAgentId":"LEAD_ID"},
  "target":{
    "destinationServerId":"DESTINATION_ID","projectId":"PROJECT_ID",
    "workspaceId":"WORKSPACE_ID","agentId":"TARGET_AGENT_ID"
  },
  "action":"agent.model.update"
}'
```

The example requires exact registered IDs, not names or filesystem paths. The
only successful output is the grant ID and expiration, after the origin
confirms custody. The delegation credential crosses only the authenticated
SSH connection's stdin; it isn't printed or placed in shell arguments or files.
If origin adoption fails, the destination attempts to revoke the issued grant.
If an issuance RPC times out before the reply arrives, treat the result as
unconfirmed; the daemon, if it received the request, can retain an unadopted
grant only until expiry.

Revoke on the same destination host:

```sh
paseo permit delegation revoke GRANT_ID --server DESTINATION_ID
```

`removed: true` confirms revocation; `removed: false` means the daemon had no
active grant for that ID. Revocation stops future use of the grant (not work that
already completed). Any retained origin custody cannot authorize new work once
the destination revokes. Daemon restart clears this in-memory grant state.
Use `--home` for a non-default destination instance only. These commands are
for a trusted owner OS account, not for an agent shell, and do not change daemon,
agent, or project trust policy. A graphical or chat-based enrollment flow is
not part of this CLI.
