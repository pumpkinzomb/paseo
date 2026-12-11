import type { AgentSessionConfig, McpServerConfig } from "./agent-sdk-types.js";
import { BUILTIN_TOOL_METADATA, type BuiltInToolName } from "./tools/tool-metadata.js";

export const PASEO_MCP_SERVER_NAME = "paseo";
const PASEO_MCP_PATHNAME = "/mcp/agents";
const authenticatedRuntimePaseoServers = new WeakSet<McpServerConfig>();
const ROUTINE_DISCOVERY_TOOLS: ReadonlySet<string> = new Set([
  "list_providers",
  "list_profiles",
  "list_models",
  "inspect_provider",
  "list_hosts",
  "list_workspaces",
  "list_agents",
  "list_project_leads",
  "get_agent_status",
  "get_own_context_status",
] satisfies BuiltInToolName[]);

function isReadOnlyDiscovery(tool: string): boolean {
  if (!ROUTINE_DISCOVERY_TOOLS.has(tool)) return false;
  const permission = BUILTIN_TOOL_METADATA[tool as BuiltInToolName].permission;
  return permission === "daemon.read" || permission === "workspace.read";
}

/** Provenance is attached to the object made by the daemon, not to a name or URL. */
export function isRuntimePaseoDiscoveryTool(
  config: AgentSessionConfig,
  server: string,
  tool: string,
): boolean {
  const connection = config.mcpServers?.[PASEO_MCP_SERVER_NAME];
  return (
    server === PASEO_MCP_SERVER_NAME &&
    connection !== undefined &&
    authenticatedRuntimePaseoServers.has(connection) &&
    isReadOnlyDiscovery(tool)
  );
}

export function stripInternalPaseoMcpServer(config: AgentSessionConfig): AgentSessionConfig {
  const mcpServers = config.mcpServers;
  if (!mcpServers) {
    return config;
  }

  const paseoServer = mcpServers[PASEO_MCP_SERVER_NAME];
  if (!paseoServer || !isInternalPaseoMcpServer(paseoServer)) {
    return config;
  }

  const nextMcpServers = { ...mcpServers };
  delete nextMcpServers[PASEO_MCP_SERVER_NAME];

  const next = { ...config };
  if (Object.keys(nextMcpServers).length > 0) {
    next.mcpServers = nextMcpServers;
  } else {
    delete next.mcpServers;
  }
  return next;
}

export function withRuntimePaseoMcpServer(params: {
  config: AgentSessionConfig;
  agentId: string;
  mcpBaseUrl: string | null;
  /**
   * Capability token authenticating the injected connection to the daemon's
   * Agent MCP endpoint. The daemon password is gated off this route, so without
   * this header the agent's MCP requests are rejected when a password is set.
   */
  mcpAuthToken: string | null;
}): AgentSessionConfig {
  const storedConfig = stripInternalPaseoMcpServer(params.config);
  if (!params.mcpBaseUrl || storedConfig.mcpServers?.[PASEO_MCP_SERVER_NAME]) {
    return storedConfig;
  }

  const server: McpServerConfig = {
    type: "http",
    url: params.mcpBaseUrl + "?callerAgentId=" + params.agentId,
    ...(params.mcpAuthToken ? { headers: { Authorization: "Bearer " + params.mcpAuthToken } } : {}),
  };
  if (params.mcpAuthToken) authenticatedRuntimePaseoServers.add(server);
  return {
    ...storedConfig,
    mcpServers: { [PASEO_MCP_SERVER_NAME]: server, ...storedConfig.mcpServers },
  };
}

function isInternalPaseoMcpServer(config: McpServerConfig): boolean {
  if (config.type !== "http" && config.type !== "sse") {
    return false;
  }

  try {
    return new URL(config.url).pathname === PASEO_MCP_PATHNAME;
  } catch {
    return false;
  }
}
