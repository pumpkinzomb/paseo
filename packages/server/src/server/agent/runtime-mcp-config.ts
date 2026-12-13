import type {
  AgentPermissionRequest,
  AgentSessionConfig,
  McpServerConfig,
} from "./agent-sdk-types.js";
import { BUILTIN_TOOL_METADATA, type PaseoToolMetadata } from "./tools/tool-metadata.js";

export const PASEO_MCP_SERVER_NAME = "paseo";
const PASEO_MCP_PATHNAME = "/mcp/agents";
const authenticatedRuntimePaseoServers = new WeakSet<McpServerConfig>();
const capabilities: Readonly<Record<string, PaseoToolMetadata | undefined>> = BUILTIN_TOOL_METADATA;

function isReadOnlyDiscovery(tool: string): boolean {
  const cap = Object.hasOwn(capabilities, tool) ? capabilities[tool] : undefined;
  return (
    cap?.runtimeApproval === "scoped_read" &&
    (cap.permission === "daemon.read" || cap.permission === "workspace.read")
  );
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

/** Only for authenticated daemon-injected tools with server-side project/lineage checks. */
export function isRuntimePaseoApprovalTool(
  config: AgentSessionConfig,
  server: string,
  tool: string,
  modeId = config.modeId ?? "",
): boolean {
  return (
    server === PASEO_MCP_SERVER_NAME && runtimePaseoApprovalTools(config, modeId).includes(tool)
  );
}

/** Native Codex prompts separately for MCP tools even in workspace-write mode. */
export function runtimePaseoApprovalTools(config: AgentSessionConfig, modeId: string): string[] {
  const server = config.mcpServers?.[PASEO_MCP_SERVER_NAME];
  if (!server || !authenticatedRuntimePaseoServers.has(server)) return [];
  const tools = Object.keys(capabilities).filter((tool) => {
    const cap = capabilities[tool];
    if (!cap || cap.scope === "top-level") return false;
    if (isReadOnlyDiscovery(tool)) return true;
    // These direct calls are already filtered to the authenticated session by the
    // daemon. This does not make them eligible for reviewing another agent's request.
    if (cap.runtimeApproval === "session_scoped_read")
      return (
        cap.scope === "agent" &&
        ((cap.group === "orchestration" && cap.permission === "workspace.read") ||
          (cap.group === "schedules" && cap.permission === "automation.manage"))
      );
    // Exact daemon-owned handlers enforce the existing tool catalog and host
    // permissions. These calls are not evidence for reviewing another agent.
    if (cap.runtimeApproval === "daemon_authorized_read")
      return (
        (cap.group === "orchestration" && cap.permission === "workspace.read") ||
        (cap.group === "schedules" && cap.permission === "automation.manage")
      );
    if (cap.runtimeApproval === "daemon_authorized_collaboration")
      return cap.group === "orchestration" && cap.permission === "workspace.write";
    if (cap.runtimeApproval === "project_write_read")
      return modeId === "project-write" && cap.permission === "workspace.read";
    if (cap.runtimeApproval === "sandboxed_workspace")
      return modeId === "agent" && cap.permission === "workspace.write";
    // These handlers check live owner scope or store only a passive message.
    // Neither class includes arbitrary commands or starting a general agent turn.
    return cap.runtimeApproval === "owner_delegated" || cap.runtimeApproval === "scoped_delivery";
  });
  if (!config.toolPolicy?.preapproved.length) return tools;
  return tools.filter((tool) =>
    config.toolPolicy?.preapproved.some(
      (grant) => grant.server === PASEO_MCP_SERVER_NAME && grant.tool === tool,
    ),
  );
}

// Keep provenance in process: a tool payload, display title or persisted JSON
// cannot manufacture an eligible permission.
const delegablePermissions = new WeakSet<AgentPermissionRequest>();

export function markRuntimePaseoDelegablePermission(
  request: AgentPermissionRequest,
  config: AgentSessionConfig,
  server: string,
  tool: string,
): void {
  if (
    request.kind === "tool" &&
    server === PASEO_MCP_SERVER_NAME &&
    isRuntimePaseoDiscoveryTool(config, server, tool)
  ) {
    delegablePermissions.add(request);
  }
}

// Only the Codex adapter creates this plan request. Accepting it does not
// change the pinned workspace sandbox, and no resume-mode option is exposed.
export function markBoundedCodexProjectPlan(request: AgentPermissionRequest, modeId: string): void {
  if (
    request.kind === "plan" &&
    request.name === "CodexPlanApproval" &&
    modeId === "project-write"
  ) {
    delegablePermissions.add(request);
  }
}

export function isRuntimePaseoDelegablePermission(request: AgentPermissionRequest): boolean {
  return delegablePermissions.has(request);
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
