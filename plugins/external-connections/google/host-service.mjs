import { createGmailInbox } from "./gmail-inbox.mjs";
import { googleReadScopes } from "./rest.mjs";
import { observeService, downstreamBlockers } from "./update-snapshot.mjs";
import { createGoogleTokenBroker } from "./token-broker.mjs";
import { createGoogleMcpBridge } from "./mcp-bridge.mjs";
import { startGoogleOAuthCallback } from "./oauth-callback.mjs";

/** Construct only in trusted host code. Never return the extra host methods over RPC. */
export function createGoogleConnectionService({
  clientId,
  store,
  getClientSecret,
  request = fetch,
  openCallback = startGoogleOAuthCallback,
  createBridge = createGoogleMcpBridge,
  isAgentActive = async () => true,
  clock = Date.now,
} = {}) {
  const account = "paseo-google";
  let phase = null;
  let lastError;
  let login = null;
  const oauthFlows = new Set();
  let disposed = false;
  let grantRevision = 0;
  let inboxAbort = new AbortController();
  const revokedInboxAgents = new Set();
  function abortInbox() {
    inboxAbort.abort();
    inboxAbort = new AbortController();
  }
  let bridgeStarted = false;
  let startingBridge = null;
  let reason = null;
  if (!clientId) reason = "oauth-client-missing";
  else if (!store) reason = "secure-store-unavailable";
  const broker = reason
    ? null
    : createGoogleTokenBroker({
        clientId,
        store,
        getClientSecret,
        request,
        onInvalidated: () => {
          abortInbox();
          bridge.revokeAll();
        },
      });
  const inbox = !broker
    ? null
    : createGmailInbox({
        store,
        request,
        clock,
        getAccessToken: (scope) => broker.getAccessToken({ account, scope }),
      });
  // A bridge wrapper exposes no credentials through status/begin RPC.
  const rawBridge = reason
    ? null
    : createBridge({
        request,
        sessionTtlMs: 86400000,
        authorizeAgentScope: ({ agentId, scope }) =>
          scope !== googleReadScopes.gmail ||
          (!phase &&
            !disposed &&
            !revokedInboxAgents.has(agentId) &&
            isAgentActive(agentId)),
        getAccessToken: ({ scope }) =>
          broker.getAccessToken({ account, scope }),
      });
  const agents = new Set();
  const bridge = {
    revokeAll() {
      grantRevision++;
      for (const agent of agents) rawBridge.revokeAgent(agent);
      agents.clear();
    },
  };

  function ready() {
    if (disposed) throw new Error("GOOGLE_SERVICE_STOPPED");
    if (reason) throw new Error("GOOGLE_SETUP_REQUIRED");
  }

  async function endLogin() {
    const current = login;
    if (!current) return;
    if (!current.cancel()) await current.completion.catch(() => {});
    login = null;
    phase = null;
  }

  return observeService(
    {
      async status() {
        if (reason) return { status: "setup-required", scopes: [], reason };
        ready();
        if (phase) return { status: phase, scopes: [] };
        const state = await broker.status(account);
        return lastError ? { ...state, lastError } : state;
      },
      async begin(scopes) {
        ready();
        if (phase) throw new Error("GOOGLE_AUTH_ALREADY_ACTIVE");
        lastError = undefined;
        phase = "authorizing";
        abortInbox();
        let flow;
        try {
          flow = await openCallback({
            clientId,
            scopes,
            onExchange: async (exchange) => {
              phase = "exchanging";
              abortInbox();
              bridge.revokeAll();
              // Never carry agent authorization or history across a possibly different account.
              await inbox.clear();
              return broker.acceptAuthorization({
                account,
                exchange,
                requestedScopes: scopes,
              });
            },
          });
        } catch {
          phase = null;
          throw new Error("GOOGLE_AUTH_START_FAILED");
        }
        if (disposed) {
          flow.cancel();
          throw new Error("GOOGLE_SERVICE_STOPPED");
        }
        login = flow;
        oauthFlows.add(flow);
        flow.completion
          .then(() => {
            // Reconsent may change account/grants. Existing capabilities must not survive.
            bridge.revokeAll();
            return null;
          })
          .catch(() => {
            if (login === flow) lastError = "authorization-failed";
          })
          .finally(() => {
            oauthFlows.delete(flow);
            if (login === flow) {
              login = null;
              phase = null;
            }
          });
        return { authorizationUrl: flow.authorizationUrl };
      },
      async cancel() {
        ready();
        if (!login) return false;
        const cancelled = login.cancel();
        if (cancelled) {
          login = null;
          phase = null;
        }
        return cancelled;
      },
      async forget() {
        ready();
        if (phase && !login) throw new Error("GOOGLE_AUTH_STARTING");
        abortInbox();
        bridge.revokeAll();
        await endLogin();
        await inbox.clear();
        await broker.forget(account);
      },
      async openAgent({ agentId, provider }) {
        ready();
        if (phase) throw new Error("GOOGLE_AUTH_IN_PROGRESS");
        const revision = grantRevision;
        const state = await broker.status(account);
        if (state.status !== "credentials-stored")
          throw new Error("LOGIN_REQUIRED");
        const scopes = state.scopes.filter(
          (scope) => scope !== googleReadScopes.gmail
        );
        if (
          state.scopes.includes(googleReadScopes.gmail) &&
          !revokedInboxAgents.has(agentId) &&
          (await isAgentActive(agentId)) &&
          (await inbox.allowed(agentId))
        )
          scopes.push(googleReadScopes.gmail);
        if (!scopes.length) throw new Error("GOOGLE_NO_AGENT_SCOPES");
        if (!bridgeStarted) {
          if (!startingBridge)
            startingBridge = rawBridge
              .start()
              .then(() => {
                bridgeStarted = true;
                return null;
              })
              .finally(() => {
                startingBridge = null;
              });
          await startingBridge;
        }
        if (disposed) throw new Error("GOOGLE_SERVICE_STOPPED");
        if (phase || revision !== grantRevision)
          throw new Error("GOOGLE_GRANTS_CHANGED");
        // Grant scopes are derived from host storage, never supplied by the agent.
        const session = rawBridge.openSession({
          agentId,
          provider,
          scopes: scopes.filter(
            (scope) =>
              scope !== googleReadScopes.gmail ||
              !revokedInboxAgents.has(agentId)
          ),
        });
        agents.add(agentId);
        return session;
      },
      async gmailAccess() {
        ready();
        if (phase) throw new Error("GOOGLE_AUTH_IN_PROGRESS");
        const state = await broker.status(account);
        if (!state.scopes.includes(googleReadScopes.gmail)) return [];
        return inbox.list();
      },
      async changeGmailAccess({ agentId, allowed }) {
        ready();
        if (phase) throw new Error("GOOGLE_AUTH_IN_PROGRESS");
        if (!allowed) {
          revokedInboxAgents.add(agentId);
          grantRevision++;
          abortInbox();
          rawBridge.revokeAgent(agentId);
          agents.delete(agentId);
        } else {
          const state = await broker.status(account);
          if (
            !state.scopes.includes(googleReadScopes.gmail) ||
            phase ||
            !(await isAgentActive(agentId))
          )
            throw new Error("GMAIL_SCOPE_NOT_GRANTED");
        }
        const result = await inbox.change(agentId, allowed);
        revokedInboxAgents.delete(agentId);
        return result;
      },
      async canReadGmail(agentId) {
        ready();
        if (
          phase ||
          revokedInboxAgents.has(agentId) ||
          !(await isAgentActive(agentId))
        )
          return false;
        const state = await broker.status(account);
        return (
          state.scopes.includes(googleReadScopes.gmail) &&
          inbox.allowed(agentId)
        );
      },
      async checkGmail({ agentId, signal, kind }) {
        ready();
        const guard = AbortSignal.any([
          ...(signal ? [signal] : []),
          inboxAbort.signal,
          AbortSignal.timeout(20000),
        ]);
        if (
          phase ||
          revokedInboxAgents.has(agentId) ||
          !(await isAgentActive(agentId))
        )
          throw new Error("GMAIL_AGENT_NOT_AUTHORIZED");
        guard.throwIfAborted();
        const result = await inbox.check(agentId, guard, kind);
        guard.throwIfAborted();
        if (!(await isAgentActive(agentId)))
          throw new Error("GMAIL_AGENT_NOT_AUTHORIZED");
        guard.throwIfAborted();
        return result;
      },
      async configureGmailWake({ agentId, wake }) {
        ready();
        const guard = AbortSignal.any([
          inboxAbort.signal,
          AbortSignal.timeout(20000),
        ]);
        if (
          phase ||
          revokedInboxAgents.has(agentId) ||
          !(await isAgentActive(agentId))
        )
          throw new Error("GMAIL_AGENT_NOT_AUTHORIZED");
        const state = await broker.status(account);
        if (!state.scopes.includes(googleReadScopes.gmail))
          throw new Error("GMAIL_SCOPE_NOT_GRANTED");
        guard.throwIfAborted();
        return inbox.configureWake(agentId, wake, guard);
      },
      async gmailWakes() {
        ready();
        const state = await broker.status(account);
        return phase || !state.scopes.includes(googleReadScopes.gmail)
          ? []
          : inbox.wakes();
      },
      async authorizeGmailWake(event) {
        ready();
        const guard = inboxAbort.signal;
        if (
          phase ||
          revokedInboxAgents.has(event.agentId) ||
          !(await isAgentActive(event.agentId))
        )
          return false;
        const state = await broker.status(account);
        if (
          phase ||
          revokedInboxAgents.has(event.agentId) ||
          !state.scopes.includes(googleReadScopes.gmail)
        )
          return false;
        const current = await inbox.authorizedWake(event);
        return (
          !guard.aborted &&
          !phase &&
          !revokedInboxAgents.has(event.agentId) &&
          current
        );
      },
      async settleGmailWake(event, outcome) {
        if (disposed || phase) return;
        return inbox.settleWake(event, outcome);
      },
      async pollGmail(signal) {
        ready();
        if (phase) return;
        const guard = AbortSignal.any([
          signal,
          inboxAbort.signal,
          AbortSignal.timeout(15000),
        ]);
        const state = await broker.status(account);
        if (!state.scopes.includes(googleReadScopes.gmail)) return;
        guard.throwIfAborted();
        return inbox.poll(guard);
      },
      closeAgent(agentId) {
        if (rawBridge) rawBridge.revokeAgent(agentId);
        agents.delete(agentId);
      },
      async dispose() {
        if (disposed) return;
        disposed = true;
        abortInbox();
        await endLogin();
        if (startingBridge) await startingBridge.catch(() => {});
        if (rawBridge) await rawBridge.stop();
        agents.clear();
        if (broker) broker.clearCache();
      },
    },
    () => [
      ...(phase || login || oauthFlows.size
        ? [`google OAuth pending: ${oauthFlows.size}`]
        : []),
      ...(startingBridge ? ["google bridge starting"] : []),
      ...downstreamBlockers(rawBridge, "google MCP bridge"),
    ]
  );
}
