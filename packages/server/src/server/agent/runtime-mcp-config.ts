import { hasExactMcpGrant } from "@getpaseo/plugin/server/provider";
import type {
  AgentPermissionRequest,
  AgentResumePurpose,
  AgentSessionConfig,
  McpServerConfig,
} from "./agent-sdk-types.js";
import type { AgentMcpTokenRegistry } from "./mcp-token-registry.js";
import { preapprovedMcpTools } from "./tool-policy.js";
import { BUILTIN_TOOL_METADATA, type PaseoToolMetadata } from "./tools/tool-metadata.js";

export const PASEO_MCP_SERVER_NAME = "paseo";
const PASEO_MCP_PATHNAME = "/mcp/agents";
const authenticatedRuntimePaseoServers = new WeakSet<McpServerConfig>();
type OwnerLinkedToolApproval = (stillCurrent: () => boolean) => Promise<boolean>;
const ownerLinkedToolApprovals = new WeakMap<McpServerConfig, OwnerLinkedToolApproval>();

export function approveOwnerLinkedTool(
  config: AgentSessionConfig,
  stillCurrent: () => boolean,
): Promise<boolean> {
  const server = config.mcpServers?.[PASEO_MCP_SERVER_NAME];
  return (server && ownerLinkedToolApprovals.get(server)?.(stillCurrent)) ?? Promise.resolve(false);
}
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
      (grant) => grant.kind === "mcp" && grant.server === PASEO_MCP_SERVER_NAME && grant.tool === tool,
    ),
  );
}

// Keep provenance in process: a tool payload, display title or persisted JSON
// cannot manufacture an eligible permission.
const delegablePermissions = new WeakSet<AgentPermissionRequest>();
// A separate owner-linked capability: existing worker and remote approvers are unchanged.
const linkedLeadToolReviews = new WeakMap<
  AgentPermissionRequest,
  Partial<Record<"allow" | "deny", string>>
>();

/** Provider prompts are redundant only for exact built-ins whose daemon handlers
 * enforce scope, mode or a separate owner grant. A connector can only use
 * an existing exact grant; unknown effects and opaque mutations stay manual. */
export function isOwnerLinkedPaseoTool(
  config: AgentSessionConfig,
  server: string,
  tool: string,
  modeId = config.modeId ?? "",
): boolean {
  const connection = config.mcpServers?.[PASEO_MCP_SERVER_NAME];
  const cap = Object.hasOwn(capabilities, tool) ? capabilities[tool] : undefined;
  if (server !== PASEO_MCP_SERVER_NAME || !connection ||
      !authenticatedRuntimePaseoServers.has(connection) || !cap || cap.scope === "top-level")
    return false;
  if (config.toolPolicy?.preapproved.length &&
      !config.toolPolicy.preapproved.some((grant) => grant.kind === "mcp" && grant.server === server && grant.tool === tool))
    return false;
  return cap.ownerLinkedApproval === "caller_bound" ||
    (cap.runtimeApproval === "project_write_read" && cap.permission === "workspace.read") ||
    isRuntimePaseoApprovalTool(config, server, tool, modeId);
}

/** The SDK contract exposes only MCP grants. Native grants never match an MCP request. */
export function hasRegisteredRuntimeMcpGrant(
  config: AgentSessionConfig,
  registeredServers: readonly string[],
  server: string,
  tool: string,
): boolean {
  return hasExactMcpGrant({ preapproved: preapprovedMcpTools(config.toolPolicy) }, registeredServers, server, tool);
}

export function isOwnerLinkedToolReviewable(
  config: AgentSessionConfig,
  registeredServers: readonly string[],
  server: string,
  tool: string,
  modeId = config.modeId ?? "",
): boolean {
  const connection = config.mcpServers?.[PASEO_MCP_SERVER_NAME];
  return Boolean(connection && authenticatedRuntimePaseoServers.has(connection) &&
    registeredServers.includes(server) &&
    (server === PASEO_MCP_SERVER_NAME
      ? isOwnerLinkedPaseoTool(config, server, tool, modeId)
      : hasRegisteredRuntimeMcpGrant(config, registeredServers, server, tool)));
}

export function markLinkedLeadToolReview(
  request: AgentPermissionRequest,
  config: AgentSessionConfig,
  server: string,
  tool: string,
  once: Partial<Record<"allow" | "deny", string>>,
  modeId?: string,
  registeredServers: readonly string[] = Object.keys(config.mcpServers ?? {}),
): void {
  if (request.kind === "tool" && (once.allow || once.deny) &&
      isOwnerLinkedToolReviewable(config, registeredServers, server, tool, modeId)) {
    linkedLeadToolReviews.set(request, Object.freeze({ ...once }));
  }
}

export function linkedLeadToolReview(request: AgentPermissionRequest) {
  return linkedLeadToolReviews.get(request);
}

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

export function hasInternalPaseoMcpServer(config: AgentSessionConfig): boolean {
  const paseoServer = config.mcpServers?.[PASEO_MCP_SERVER_NAME];
  return paseoServer !== undefined && isInternalPaseoMcpServer(paseoServer);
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
  mcpBaseUrl: string | null;
  /**
   * Per-agent capability token authenticating the injected connection to the
   * daemon's `/mcp/agents` endpoint and binding the caller identity server-side.
   */
  mcpAuthToken: string | null;
  ownerLinkedToolApproval?: OwnerLinkedToolApproval;
}): AgentSessionConfig {
  const storedConfig = stripInternalPaseoMcpServer(params.config);
  if (!params.mcpBaseUrl || storedConfig.mcpServers?.[PASEO_MCP_SERVER_NAME]) {
    return storedConfig;
  }

  const server: McpServerConfig = {
    type: "http",
    url: params.mcpBaseUrl,
    ...(params.mcpAuthToken ? { headers: { Authorization: "Bearer " + params.mcpAuthToken } } : {}),
  };
  if (params.mcpAuthToken) {
    authenticatedRuntimePaseoServers.add(server);
    if (params.ownerLinkedToolApproval)
      ownerLinkedToolApprovals.set(server, params.ownerLinkedToolApproval);
  }
  return {
    ...storedConfig,
    mcpServers: { [PASEO_MCP_SERVER_NAME]: server, ...storedConfig.mcpServers },
  };
}

/** Attach MCP only for an interactive runtime with an enabled tool surface. */
export function withBoundAgentRuntimeMcp(params: {
  config: AgentSessionConfig;
  agentId: string;
  purpose: AgentResumePurpose;
  mcpBaseUrl: string | null;
  generalEnabled: boolean;
  voiceActive: boolean;
  tokens: Pick<AgentMcpTokenRegistry, "issue" | "get">;
  ownerLinkedToolApproval?: OwnerLinkedToolApproval;
}): AgentSessionConfig {
  const stored = stripInternalPaseoMcpServer(params.config);
  if (
    params.purpose !== "interactive" || !params.mcpBaseUrl ||
    (!params.generalEnabled && !params.voiceActive) ||
    stored.mcpServers?.[PASEO_MCP_SERVER_NAME]
  ) return stored;
  const token = params.tokens.issue(params.agentId);
  const approve = params.generalEnabled ? params.ownerLinkedToolApproval : undefined;
  return withRuntimePaseoMcpServer({
    config: stored,
    mcpBaseUrl: params.mcpBaseUrl,
    mcpAuthToken: token,
    ...(approve ? {
      ownerLinkedToolApproval: async (stillCurrent) => {
        const current = () => params.tokens.get(params.agentId) === token && stillCurrent();
        return current() && await approve(current) && current();
      },
    } : {}),
  });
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
