import type { PluginSessionOpenRequest, PluginSettings } from "@getpaseo/plugin/server";
import { preferences } from "../shared/preferences.js";
import { connectionServers } from "../shared/servers.js";

export async function openConnections(
  settings: Pick<PluginSettings<typeof preferences.schema>, "read">,
  request: PluginSessionOpenRequest,
  oauth?: Pick<ReturnType<typeof import("./oauth.js").registerMcpOAuth>, "open">,
): Promise<PluginSessionOpenRequest | undefined> {
  if (request.purpose !== "interactive") return;
  const state = await settings.read();
  if (state.status !== "ready") return;
  const servers: PluginSessionOpenRequest["mcpServers"] = {};
  if (oauth && !request.attachmentReplay && request.capabilities?.mcpServers !== false) {
    for (const c of state.values.connections) {
      if (!c.oauth || !c.enabled || !c.providers.some((provider) => provider === request.provider))
        continue;
      const endpoint = await oauth.open(c, request.agentId, request.provider);
      if (endpoint) servers["external-" + c.id] = endpoint;
    }
  }
  return {
    ...request,
    mcpServers: {
      ...request.mcpServers,
      ...servers,
      ...connectionServers(state.values.connections, request.provider, request.purpose),
    },
  };
}
