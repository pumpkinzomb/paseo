import type { PluginServerContext } from "@getpaseo/plugin/server";
import { discoverRouter, fetchRouterUsage, routerInput } from "./server/router.js";
import { inputSchema } from "./shared/input.js";
import { discover, discoverSession, fetchUsage } from "./server/usage.js";

export default function contribute(server: PluginServerContext) {
  server.registerUsageSource({
    id: "opencode-go",
    label: "OpenCode Go",
    icon: "icon.svg",
    providers: ["opencode"],
    locatorEnvKeys: ["OPENCODE_CONFIG_DIR", "OPENCODE_DB"],
    input: inputSchema,
    discover: (scope) => (scope.kind === "global" ? discover() : discoverSession(scope)),
    fetch: fetchUsage,
  });
  server.registerUsageSource({
    id: "opencode-openrouter",
    label: "OpenRouter",
    providers: ["opencode"],
    input: routerInput,
    discover: (scope) => discoverRouter(scope),
    fetch: (input) => fetchRouterUsage(input),
  });
  return () => {};
}
