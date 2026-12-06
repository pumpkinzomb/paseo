import type { PluginServerContext } from "@getpaseo/plugin/server";
import { preferences } from "./shared/preferences.js";
import { registerGoogleConnectionRpc } from "./server/google-controller.js";
import { deferredGoogleService } from "./server/google-host.js";
import { openConnections } from "./server/open.js";
import { gmailInboxTool, startGmailInbox } from "./server/gmail.js";

export default function contribute(server: PluginServerContext) {
  const google = deferredGoogleService(server.builtinHost);
  const removeUpdateProbe = server.builtinHost?.registerUpdateProbe?.(
    () => google?.getUpdateBlockers?.() ?? ["google service snapshot unknown"]
  );
  registerGoogleConnectionRpc(server, google);
  const stopGmail = startGmailInbox(server, google);
  const settings = server.registerSettings(preferences);
  const removeOpen = server.addHook(
    "agent.open.before",
    async ({ request }) => {
      let next = (await openConnections(settings, request)) ?? request;
      if (!google || request.purpose !== "interactive") return next;
      try {
        const isAgentActive = server.builtinHost?.isAgentActive;
        if (isAgentActive && (await isAgentActive(request.agentId)) && (await google.canReadGmail(request.agentId)))
          next = { ...next, tools: [...next.tools, gmailInboxTool(google, isAgentActive)] };
      } catch {
        // An unavailable Gmail grant must not prevent an agent from opening.
      }
      // The official attachment refresh can rebuild tools without launching a provider.
      // Issue a native bridge capability only for a real open, not a speculative replay.
      // A changed native MCP launch causes the running provider to reopen.
      if (request.reason === "refresh" || !["codex", "claude"].includes(request.provider))
        return next;
      try {
        if ((await google.status()).status !== "credentials-stored")
          return next;
        const session = await google.openAgent({
          agentId: request.agentId,
          provider: request.provider,
        });
        return {
          ...next,
          mcpServers: {
            ...next.mcpServers,
            "paseo-google": {
              type: "http",
              url: session.url,
              headers: session.headers,
            },
          },
        };
      } catch {
        return next;
      }
    }
  );
  const removeClose = server.addHook("agent.close.after", async ({ agent }) => {
    google?.closeAgent(agent.id);
  });
  return () => {
    stopGmail();
    removeUpdateProbe?.();
    removeOpen();
    removeClose();
    void google?.dispose();
  };
}
