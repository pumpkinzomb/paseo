import type { PaseoToolCatalog, PaseoToolRuntimeContext } from "./tools/types.js";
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
const PASEO_MCP_PATHNAMES = new Set(["/_internal/mcp/agents", "/mcp/agents"]);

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

// Native tools have no HTTP token. Bind only catalogs issued for an interactive
// agent launch, never a server name or data loaded from saved configuration.
const nativeBindings = new WeakMap<PaseoToolCatalog, PaseoToolRuntimeContext>();
export function bindNativePaseoCatalog(
  catalog: PaseoToolCatalog,
  callerAgentId: string,
  paseoToolPolicy: PaseoToolRuntimeContext["paseoToolPolicy"],
) {
  nativeBindings.set(catalog, { callerAgentId, agentCallerBound: true, paseoToolPolicy });
}
export function nativePaseoBinding(catalog: PaseoToolCatalog) {
  return nativeBindings.get(catalog);
}

// Both launch-time grants and one-shot review must verify the same live source.
// A configured server sharing the built-in name cannot borrow the native binding.
function authenticatedToolSource(
  config: AgentSessionConfig,
  nativeCatalog?: PaseoToolCatalog,
): boolean {
  const server = config.mcpServers?.[PASEO_MCP_SERVER_NAME];
  return nativeCatalog
    ? !server && nativeBindings.has(nativeCatalog)
    : !!server && authenticatedRuntimePaseoServers.has(server);
}

/** Native Codex prompts separately for MCP tools even in workspace-write mode. */
export function runtimePaseoApprovalTools(
  config: AgentSessionConfig,
  modeId: string,
  nativeCatalog?: PaseoToolCatalog,
): string[] {
  if (!authenticatedToolSource(config, nativeCatalog)) return [];
  const writableSetup = ["agent", "project-write", "auto", "auto-review"].includes(modeId);
  const permitsSetup = (permission: string) => permission === "workspace.write" && writableSetup;
  const readable = (group: string, permission: string) =>
    (group === "orchestration" && permission === "workspace.read") ||
    (group === "schedules" && permission === "automation.manage");
  const tools = Object.keys(capabilities).filter((tool) => {
    if (nativeCatalog && !nativeCatalog.tools.has(tool)) return false;
    const cap = capabilities[tool];
    if (!cap || cap.scope === "top-level") return false;
    if (isReadOnlyDiscovery(tool)) return true;
    // These direct calls are already filtered to the authenticated session by the
    // daemon. This does not make them eligible for reviewing another agent's request.
    if (cap.runtimeApproval === "session_scoped_read")
      return cap.scope === "agent" && readable(cap.group, cap.permission);
    if (cap.runtimeApproval === "daemon_authorized_read")
      return readable(cap.group, cap.permission);
    if (cap.runtimeApproval === "daemon_authorized_collaboration")
      return cap.group === "orchestration" && cap.permission === "workspace.write";
    if (cap.runtimeApproval === "task_setup") return permitsSetup(cap.permission);
    if (cap.runtimeApproval === "sandboxed_workspace")
      return modeId === "agent" && cap.permission === "workspace.write";
    // These handlers check live owner scope or store only a passive message.
    // Neither class includes arbitrary commands or starting a general agent turn.
    return cap.runtimeApproval === "owner_delegated" || cap.runtimeApproval === "scoped_delivery";
  });
  if (!config.toolPolicy?.preapproved.length) return tools;
  return tools.filter((tool) =>
    config.toolPolicy?.preapproved.some(
      (grant) =>
        grant.kind === "mcp" && grant.server === PASEO_MCP_SERVER_NAME && grant.tool === tool,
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

// Provenance is independent of automatic grants. A manager can still review
// a live prompt for a tool that was not preapproved.
function authenticatedBuiltin(
  config: AgentSessionConfig,
  server: string,
  tool: string,
  nativeCatalog?: PaseoToolCatalog,
): boolean {
  const cap = Object.hasOwn(capabilities, tool) ? capabilities[tool] : undefined;
  return (
    server === PASEO_MCP_SERVER_NAME &&
    authenticatedToolSource(config, nativeCatalog) &&
    (!nativeCatalog || nativeCatalog.tools.has(tool)) &&
    !!cap &&
    cap.scope !== "top-level"
  );
}

export function isOwnerLinkedPaseoTool(
  config: AgentSessionConfig,
  server: string,
  tool: string,
  modeId = config.modeId ?? "",
): boolean {
  if (!authenticatedBuiltin(config, server, tool)) return false;
  if (
    config.toolPolicy?.preapproved.length &&
    !config.toolPolicy.preapproved.some(
      (grant) => grant.kind === "mcp" && grant.server === server && grant.tool === tool,
    )
  )
    return false;
  const cap = capabilities[tool]!;
  return (
    cap.ownerLinkedApproval === "caller_bound" ||
    isRuntimePaseoApprovalTool(config, server, tool, modeId)
  );
}

/** The SDK contract exposes only MCP grants. Native grants never match an MCP request. */
export function hasRegisteredRuntimeMcpGrant(
  config: AgentSessionConfig,
  registeredServers: readonly string[],
  server: string,
  tool: string,
): boolean {
  return hasExactMcpGrant(
    { preapproved: preapprovedMcpTools(config.toolPolicy) },
    registeredServers,
    server,
    tool,
  );
}

export function isOwnerLinkedToolReviewable(
  config: AgentSessionConfig,
  registeredServers: readonly string[],
  server: string,
  tool: string,
  modeId = config.modeId ?? "",
): boolean {
  const connection = config.mcpServers?.[PASEO_MCP_SERVER_NAME];
  return Boolean(
    connection &&
    authenticatedRuntimePaseoServers.has(connection) &&
    registeredServers.includes(server) &&
    (server === PASEO_MCP_SERVER_NAME
      ? isOwnerLinkedPaseoTool(config, server, tool, modeId)
      : hasRegisteredRuntimeMcpGrant(config, registeredServers, server, tool)),
  );
}

// A live manager can decide one provider prompt for an authenticated built-in.
// No persistent grant. The daemon still checks the original caller at execution.
const verifiedReadRequests = new WeakSet<AgentPermissionRequest>();
export function isVerifiedManagerRead(request: AgentPermissionRequest) {
  return verifiedReadRequests.has(request);
}
const managerToolReviews = new WeakMap<
  AgentPermissionRequest,
  Partial<Record<"allow" | "deny", string>>
>();
// Only live adapter callbacks can bind a decision. Never authorize from display
// text, serialized metadata or a previous session's copy of a request.
export function bindManagerReview(
  request: AgentPermissionRequest,
  once: Partial<Record<"allow" | "deny", string>>,
) {
  if (request.kind !== "tool" || !once.allow) return;
  managerToolReviews.set(request, Object.freeze({ ...once }));
  request.metadata = {
    ...request.metadata,
    nekoToolReview: "manager_once",
    ...(isVerifiedManagerRead(request) ? { nekoVerifiedRead: true } : {}),
  };
}
// Native prompts and configured MCP servers support the same one-shot review.

export function markManagerMcpReview(
  request: AgentPermissionRequest,
  config: AgentSessionConfig,
  allow: string,
  deny: string,
  nativeCatalog?: PaseoToolCatalog,
) {
  const identity = request.mcp;
  if (
    identity?.server === PASEO_MCP_SERVER_NAME &&
    !authenticatedBuiltin(config, identity.server, identity.tool, nativeCatalog)
  )
    return;
  if (identity?.server === PASEO_MCP_SERVER_NAME && isReadOnlyDiscovery(identity.tool))
    verifiedReadRequests.add(request);
  bindManagerReview(request, { allow, deny });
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
  if (request.kind !== "tool" || !(once.allow || once.deny)) return;
  const actions = Object.freeze({ ...once });
  if (
    registeredServers.includes(server) &&
    (server === PASEO_MCP_SERVER_NAME
      ? authenticatedBuiltin(config, server, tool)
      : Object.hasOwn(config.mcpServers ?? {}, server) &&
        request.mcp?.server === server &&
        request.mcp.tool === tool)
  ) {
    if (server === PASEO_MCP_SERVER_NAME && isReadOnlyDiscovery(tool))
      verifiedReadRequests.add(request);
    bindManagerReview(request, actions);
  }
  if (isOwnerLinkedToolReviewable(config, registeredServers, server, tool, modeId)) {
    linkedLeadToolReviews.set(request, actions);
  }
}

export function linkedLeadToolReview(request: AgentPermissionRequest, management = false) {
  return (management && managerToolReviews.get(request)) || linkedLeadToolReviews.get(request);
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
}): AgentSessionConfig {
  const stored = stripInternalPaseoMcpServer(params.config);
  if (
    params.purpose !== "interactive" ||
    !params.mcpBaseUrl ||
    (!params.generalEnabled && !params.voiceActive) ||
    stored.mcpServers?.[PASEO_MCP_SERVER_NAME]
  )
    return stored;
  const token = params.tokens.issue(params.agentId);
  return withRuntimePaseoMcpServer({
    config: stored,
    mcpBaseUrl: params.mcpBaseUrl,
    mcpAuthToken: token,
  });
}

function isInternalPaseoMcpServer(config: McpServerConfig): boolean {
  if (config.type !== "http" && config.type !== "sse") {
    return false;
  }

  try {
    return PASEO_MCP_PATHNAMES.has(new URL(config.url).pathname);
  } catch {
    return false;
  }
}
