import type { PluginServerContext, PluginSettings } from "@getpaseo/plugin/server";
import { realpath } from "node:fs/promises";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { oauthRpc } from "../shared/oauth-rpc.js";
import type { Connection, preferences } from "../shared/preferences.js";
import { bridgeSessionSchema } from "./google-host.js";

interface Service {
  control(c: Connection, action: string): Promise<unknown>;
  open(c: Connection, agent: string, provider: string): Promise<unknown>;
  close(agent: string): void;
  dispose(): Promise<void>;
  blockers(): readonly string[];
}
const endpointSchema = bridgeSessionSchema.omit({ expiresAt: true });
export function registerMcpOAuth(
  server: PluginServerContext,
  settings: Pick<PluginSettings<typeof preferences.schema>, "read">,
) {
  const host = server.builtinHost;
  let service: Service | undefined;
  let loading: Promise<Service> | undefined;
  async function lookup(id: string) {
    const state = await settings.read();
    return state.status === "ready" ? state.values.connections.find((c) => c.id === id) : undefined;
  }
  async function load(): Promise<Service> {
    if (!host) throw Error("Builtin required");
    const root = await realpath(host.pluginDirectory);
    const entry = path.join(root, "oauth", "service.mjs");
    if ((await realpath(entry)) !== entry) throw Error("Invalid module");
    const mod = await import(pathToFileURL(entry).href);
    service = mod.createOAuthService(host, lookup) as Service;
    return service;
  }
  function get() {
    return (loading ??= load());
  }
  server.handle(oauthRpc, async (input) => {
    try {
      const c = await lookup(input.id);
      if (!c?.oauth || input.url !== c.url) throw Error("Connection changed");
      return oauthRpc.output.parse(await (await get()).control(c, input.action));
    } catch {
      throw Error("MCP_OAUTH_UNAVAILABLE");
    }
  });
  return {
    async open(c: Connection, agent: string, provider: string) {
      try {
        const raw = await (await get()).open(c, agent, provider);
        if (!raw) return;
        const { url, headers } = endpointSchema.parse(raw);
        return { type: "http" as const, url, headers };
      } catch {
        return undefined;
      }
    },
    close: (id: string) => service?.close(id),
    blockers: () => service?.blockers() ?? [],
    dispose: () => loading?.then((s) => s.dispose()).catch(() => undefined),
  };
}
