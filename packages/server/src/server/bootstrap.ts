import { isIndependentLead } from "@getpaseo/protocol/project-lead-links";
import { prepareLeadOwnedRunsForInstalledUpdate } from "./installed-update-agents.js";
import { createAgentMcpCallerBinding } from "./agent/mcp-caller-binding.js";
import {
  UsageConnectionHistory,
  hasLegacyClaudeConnection,
} from "./plugins/usage-sources/connection-history.js";
import { recoverTaskCompletion } from "./workspace-task-finalization.js";
import { prepareTaskCompletionCancellations } from "./private-files.js";
import { WorkspaceLeadAssociations } from "./workspace-lead-association.js";
import { defaultAssistantSelection } from "./default-assistant/index.js";
import {
  observeInstalledUpdateControl,
  readInstalledAppliedRevision,
  type UpdateControlPublication,
} from "./installed-update-control.js";
import { homedir } from "node:os";
import {
  readActiveInstalledServiceRestartForReadiness,
  readFinalizedInstalledServiceRestart,
} from "./installed-update-finalization.js";
import { officialOwnerStorageAuthority } from "./official-owner-storage.js";
import { verifyInstalledUpdateApproval } from "./installed-update-approval.js";
import { assertNoPendingHomeMigration } from "./migration-startup-barrier.js";
import {
  createShutdownQuiescenceTracker,
  type ShutdownQuiescenceSnapshot,
} from "./shutdown-quiescence.js";
import { resolvePaseoNodeEnv } from "./paseo-env.js";
import { resolveLeadPersona } from "./default-assistant/persona.js";
import {
  UpdateAdmissionFence,
  createUpdateQuiescence,
  UpdateBlocked,
  type UpdateBinding,
  type UpdateTicket,
} from "./update-quiescence.js";
import {
  loadManagedDetachHelper,
  reclaimManagedDependencies,
} from "./managed-dependency-maintenance.js";
import { startUpdateControl } from "./update-control.js";
import { getPidLockInfo } from "./pid-lock.js";
import { createRestartRecovery } from "./agent/restart-recovery/index.js";
import { sendPromptToAgent } from "./agent/agent-prompt.js";
import { createIdleRuntimeCleanup } from "./agent/idle-runtime-cleanup/index.js";
import {
  createFinishSubscriptions,
  createFinishObservation,
  createJsonFinishSubscriptionStore,
} from "./agent/finish-subscriptions/index.js";
import { createWorkspaceRuntimeStore } from "./workspace-runtime-store/index.js";
import type { PluginRegistries } from "@getpaseo/protocol/plugin-registry";
import { describeHookWorkspace } from "./plugins/lifecycle/index.js";
import express from "express";
import { createServer as createHTTPServer, type IncomingMessage, type ServerResponse } from "http";
import { constants, existsSync, unlinkSync } from "fs";
import { open, rm, stat } from "fs/promises";
import { randomUUID } from "node:crypto";
import { getHostName } from "./host-name.js";
import path from "node:path";
import { StreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/streamableHttp.js";
import type { Logger } from "pino";
import { z } from "zod";
import { createBranchChangeRouteHandler } from "./script-route-branch-handler.js";

export type ListenTarget =
  | { type: "tcp"; host: string; port: number }
  | { type: "socket"; path: string }
  | { type: "pipe"; path: string };

function resolveBoundListenTarget(
  listenTarget: ListenTarget,
  httpServer: ReturnType<typeof createHTTPServer>,
): ListenTarget {
  if (listenTarget.type !== "tcp") {
    return listenTarget;
  }

  const address = httpServer.address();
  if (!address || typeof address === "string") {
    throw new Error("HTTP server did not expose a TCP address after listening");
  }

  return {
    type: "tcp",
    host: listenTarget.host,
    port: address.port,
  };
}

// Matches a Windows drive-letter path like C:\ or D:\
const WINDOWS_DRIVE_RE = /^[A-Za-z]:\\/;

export function parseListenString(listen: string): ListenTarget {
  // 1. Windows named pipes: \\.\pipe\... or pipe://...
  if (listen.startsWith("\\\\.\\pipe\\") || listen.startsWith("pipe://")) {
    return {
      type: "pipe",
      path: listen.startsWith("pipe://") ? listen.slice("pipe://".length) : listen,
    };
  }
  // 2. Explicit unix:// prefix
  if (listen.startsWith("unix://")) {
    return { type: "socket", path: listen.slice(7) };
  }
  // 3. Reject Windows absolute drive paths — they are not Unix sockets
  if (WINDOWS_DRIVE_RE.test(listen)) {
    throw new Error(`Invalid listen string (Windows path is not a valid listen target): ${listen}`);
  }
  // 4. POSIX absolute path (/ or ~) — Unix socket
  if (listen.startsWith("/") || listen.startsWith("~")) {
    return { type: "socket", path: listen };
  }
  // 5. Pure numeric — TCP port on 127.0.0.1
  const trimmed = listen.trim();
  if (/^\d+$/.test(trimmed)) {
    const port = parseInt(trimmed, 10);
    return { type: "tcp", host: "127.0.0.1", port };
  }
  // 6. host:port — TCP
  if (listen.includes(":")) {
    const lastColonIdx = listen.lastIndexOf(":");
    const host = listen.slice(0, lastColonIdx);
    const portStr = listen.slice(lastColonIdx + 1);
    const parsedPort = parseInt(portStr, 10);
    if (!Number.isFinite(parsedPort)) {
      throw new Error(`Invalid port in listen string: ${listen}`);
    }
    const cleanHost = host.startsWith("[") && host.endsWith("]") ? host.slice(1, -1) : host;
    return { type: "tcp", host: cleanHost || "127.0.0.1", port: parsedPort };
  }
  throw new Error(`Invalid listen string: ${listen}`);
}

export function formatListenTarget(listenTarget: ListenTarget | null): string | null {
  if (!listenTarget) {
    return null;
  }
  if (listenTarget.type === "tcp") {
    return `${formatHostForHttpUrl(listenTarget.host)}:${listenTarget.port}`;
  }
  return listenTarget.path;
}

export async function fanOutReconciledWorkspaceUpdates(input: {
  sessions: Iterable<{
    syncWorkspaceGitObserversForExternalWorkspaceIds(workspaceIds: Iterable<string>): Promise<void>;
    emitWorkspaceUpdatesForExternalWorkspaceIds(workspaceIds: Iterable<string>): Promise<void>;
  }>;
  workspaceIds: readonly string[];
  logger: Pick<Logger, "warn">;
}): Promise<void> {
  await Promise.all(
    Array.from(input.sessions, async (session) => {
      try {
        await session.syncWorkspaceGitObserversForExternalWorkspaceIds(input.workspaceIds);
      } catch (error) {
        input.logger.warn(
          { err: error },
          "Failed to sync workspace Git observers after reconciliation",
        );
      }
      try {
        await session.emitWorkspaceUpdatesForExternalWorkspaceIds(input.workspaceIds);
      } catch (error) {
        input.logger.warn({ err: error }, "Failed to emit workspace updates after reconciliation");
      }
    }),
  );
}

import { VoiceAssistantWebSocketServer } from "./websocket-server.js";
import { WorkspaceSetupRuntime } from "./workspace-setup-runtime.js";
import { createWorkspaceLabelService } from "./workspace-labels/index.js";
import { createGitHubService } from "../services/github-service.js";
import { createPaseoWorktree as createRegisteredPaseoWorktree } from "./paseo-worktree-service.js";
import { createWorkspaceProvisioningService } from "./session/workspace-provisioning/workspace-provisioning-service.js";
import { createPaseoWorktreeWorkflow } from "./worktree-session.js";
import { DownloadTokenStore } from "./file-download/token-store.js";
import { formatAttachmentContentDisposition } from "./file-download/content-disposition.js";
import type { OpenAiSpeechProviderConfig } from "./speech/providers/openai/config.js";
import type { LocalSpeechProviderConfig } from "./speech/providers/local/config.js";
import type { RequestedSpeechProviders } from "./speech/speech-types.js";
import { createSpeechService } from "./speech/speech-runtime.js";
import { createSpeechSettingsOwner } from "./speech/speech-settings.js";
import { AgentManager } from "./agent/agent-manager.js";
import { AgentStorage } from "./agent/agent-storage.js";
import { attachAgentStoragePersistence } from "./persistence-hooks.js";
import { createAgentMcpServer } from "./agent/mcp-server.js";
import {
  createPaseoToolCatalog,
  createPaseoAgentToolManifest,
  type PaseoToolHostDependencies,
} from "./agent/tools/paseo-tools.js";
import type { PaseoToolRuntimeContext } from "./agent/tools/types.js";
import { createAgentProviderRuntime } from "./agent/provider-runtime.js";
import { bootstrapWorkspaceRegistries } from "./workspace-registry-bootstrap.js";
import { WorkspaceReconciliationService } from "./workspace-reconciliation-service.js";
import {
  FileBackedProjectRegistry,
  FileBackedWorkspaceRegistry,
  type WorkspaceArchiveContext,
} from "./workspace-registry.js";
import { CheckoutDiffManager } from "./checkout-diff-manager.js";
import { ScheduleService } from "./schedule/service.js";
import { DaemonConfigStore, type MutableDaemonConfig } from "./daemon-config-store.js";
import { createOrchestrationSkills } from "./orchestration-skills/index.js";
import {
  resolveReloadableConfig,
  type ResolvedDaemonSettings,
  type CliConfigOverrides,
} from "./config.js";
import { isPaseoToolEnabled, resolvePaseoToolPolicy } from "./agent/paseo-tool-policy.js";
import { BrowserToolsBroker } from "./browser-tools/broker.js";
import { DaemonConfigBrowserToolsPolicy } from "./browser-tools/policy.js";
import { WorkspaceGitServiceImpl } from "./workspace-git-service.js";
import { resolveWorkspaceIdForPath } from "./resolve-workspace-id-for-path.js";
import {
  archiveByScope,
  archivePersistedWorkspaceRecord,
  killTerminalsForWorkspace,
  type ActiveWorkspaceRef,
} from "./workspace-archive-service.js";
import { setupAutoArchiveOnMerge } from "./auto-archive-on-merge/index.js";
import { wrapSessionMessage, type SessionOutboundMessage } from "./messages.js";
import type { TerminalManager } from "../terminal/terminal-manager.js";
import { startWorkerTerminalManager } from "../terminal/worker-terminal-manager.js";
import { applyTerminalAgentHookSetting } from "../terminal/agent-hooks/terminal-agent-hook-setting.js";
import { loadOrCreateDaemonKeyPair } from "./daemon-keypair.js";
import { createRelayRuntime, type RelayRuntime } from "./relay-runtime.js";
import { admitSecuredRelaySocket } from "./websocket/secure-relay-ingress.js";
import type { PushNotificationSender } from "./push/index.js";
import { getOrCreateServerId } from "./server-id.js";
import { resolveDaemonVersion } from "./daemon-version.js";
import type { AgentClient, AgentProvider } from "./agent/agent-sdk-types.js";
import type {
  AgentProfile,
  AgentSkillSelection,
  FirstAgentContext,
  PluginSource,
  TerminalProfile,
} from "@getpaseo/protocol/messages";
import type {
  AgentProviderRuntimeSettingsMap,
  ProviderOverride,
} from "./agent/provider-launch-config.js";
import { type PersistedConfig } from "./persisted-config.js";
import { createServiceProxySubsystem, type ServiceProxySubsystem } from "./service-proxy.js";
import { releaseWorkspaceServicePortPlan } from "./workspace-service-port-registry.js";
import { ScriptHealthMonitor } from "./script-health-monitor.js";
import { createScriptStatusEmitter } from "./script-status-projection.js";
import { WorkspaceScriptRuntimeStore } from "./workspace-script-runtime-store.js";
import { createWorkspaceScriptsService } from "./session/workspace-scripts/workspace-scripts-service.js";
import {
  createRetainedWorkspaceServicesIfSupported,
  createWorkspaceServiceRestartCheckpoint,
  filterPendingWorkspaceServiceRestores,
  type RetainedWorkspaceService,
  restartCheckpointedWorkspaceServices,
  restoreRetainedWorkspaceServices,
} from "./retained-workspace-services.js";
import { assertWorkspaceAutomationAllowedForWorkspace } from "./workspace-automation-gate.js";
import { assertManagedTaskRuntimeReady } from "./task-runtime-dependency-gate.js";
import { spawnWorkspaceScript } from "./worktree-bootstrap.js";
import {
  createManagedProcessRegistry,
  createSystemManagedProcessTable,
  type ManagedProcessRegistry,
} from "./managed-processes/managed-processes.js";
import { terminateWithTreeKill } from "../utils/tree-kill.js";
import { withTimeout } from "../utils/promise-timeout.js";
import { isHostnameAllowed, type HostnamesConfig } from "./hostnames.js";
import {
  createRequireBearerMiddleware,
  isAgentMcpRequestAuthorized,
  type DaemonAuthConfig,
} from "./auth.js";
import { deleteLocalCredential, writeLocalCredential } from "./local-credential.js";
import { createWebUiMiddleware } from "./web-ui.js";
import { WorkspaceAutoName } from "./workspace-auto-name.js";
import { createGitMutationService } from "./session/git-mutation/git-mutation-service.js";
import { workspaceIdsOnCheckout } from "./workspace-directory.js";
import { configureGitProcessPolicy } from "../utils/run-git-command.js";
import { resolveGitProcessPolicy } from "../utils/git-process-scheduler.js";
import { resolveFirstAgentPromptTitle } from "./agent/create-agent-title.js";
import {
  createAgentCommand,
  type CreateAgentCommandDependencies,
} from "./agent/create-agent/create.js";
import { archiveAgentCommand, cancelAgentRunCommand } from "./agent/lifecycle-command.js";
import { CreateAgentLifecycleDispatch } from "./agent/create-agent-lifecycle-dispatch.js";
import {
  HubRelationshipController,
  type HubRelationshipClock,
  type HubRelationshipRetryPolicy,
} from "./hub/relationship-controller.js";
import {
  DirectHubRelationshipRemote,
  type HubRelationshipRemote,
} from "./hub/relationship-remote.js";
import { DaemonExecutions } from "./hub/daemon-executions.js";
import { PluginService } from "./plugins/index.js";
import { BuiltinPluginLoader } from "./plugins/builtin/index.js";
import { ManagedPluginSources } from "./plugins/managed-source.js";

const MCP_DEBUG_BATCH_LIMIT = 10;
const MCP_DEBUG_SECRET = "[redacted]";
const DOWNLOAD_OPEN_FLAGS =
  process.platform === "win32" ? constants.O_RDONLY : constants.O_RDONLY | constants.O_NOFOLLOW;

function formatHostForHttpUrl(host: string): string {
  return host.includes(":") && !host.startsWith("[") ? `[${host}]` : host;
}

function resolveAgentMcpClientHost(host: string): string {
  if (host === "0.0.0.0") {
    return "127.0.0.1";
  }
  if (host === "::" || host === "[::]") {
    return "::1";
  }
  return host;
}

function createAgentMcpBaseUrl(listenTarget: ListenTarget | null): string | null {
  if (!listenTarget || listenTarget.type !== "tcp") {
    return null;
  }
  const host = resolveAgentMcpClientHost(listenTarget.host);
  return new URL(
    "/mcp/agents",
    `http://${formatHostForHttpUrl(host)}:${listenTarget.port}`,
  ).toString();
}

function createTerminalActivityUrl(listenTarget: ListenTarget | null): string | null {
  if (!listenTarget || listenTarget.type !== "tcp") {
    return null;
  }
  const host = resolveAgentMcpClientHost(listenTarget.host);
  return new URL(
    "/api/terminal-activity",
    `http://${formatHostForHttpUrl(host)}:${listenTarget.port}`,
  ).toString();
}

const TerminalActivityReportSchema = z.object({
  terminalId: z.string().min(1),
  token: z.string().min(1),
  state: z.enum(["running", "idle", "needs-input"]),
});

const TERMINAL_ACTIVITY_STATE_MAP = {
  running: "working",
  idle: "idle",
  "needs-input": "attention",
} as const;

const LOOPBACK_REMOTE_ADDRESSES = new Set(["127.0.0.1", "::1", "::ffff:127.0.0.1"]);

function isLoopbackRemoteAddress(remoteAddress: string | undefined): boolean {
  return remoteAddress !== undefined && LOOPBACK_REMOTE_ADDRESSES.has(remoteAddress);
}

export function createTerminalActivityRouteHandler(
  terminalManager: TerminalManager,
): express.RequestHandler {
  return async (req, res) => {
    if (!isLoopbackRemoteAddress(req.socket.remoteAddress)) {
      res.status(403).json({ error: "Forbidden" });
      return;
    }

    const parsed = TerminalActivityReportSchema.safeParse(req.body);
    if (!parsed.success) {
      res.status(400).json({ error: "Invalid terminal activity report" });
      return;
    }

    const validation = terminalManager.validateTerminalActivityToken(
      parsed.data.terminalId,
      parsed.data.token,
    );
    if (validation !== "valid") {
      res.status(403).json({ error: "Forbidden" });
      return;
    }

    try {
      const updated = await terminalManager.setTerminalActivity(
        parsed.data.terminalId,
        TERMINAL_ACTIVITY_STATE_MAP[parsed.data.state],
      );
      if (!updated) {
        res.status(403).json({ error: "Forbidden" });
        return;
      }
      res.status(204).end();
    } catch {
      res.status(500).json({ error: "Failed to update terminal activity" });
    }
  };
}

function describeMcpRequest(value: unknown): Record<string, unknown> {
  if (typeof value !== "object" || value === null || Array.isArray(value)) {
    return { shape: value === null ? "null" : typeof value };
  }
  const request = value as Record<string, unknown>;
  return {
    shape: "request",
    ...(typeof request.jsonrpc === "string" ? { jsonrpc: request.jsonrpc } : {}),
    ...(typeof request.method === "string" ? { method: request.method } : {}),
    hasId: "id" in request,
    hasParams: "params" in request,
  };
}

function describeMcpDebugPayload(value: unknown): Record<string, unknown> {
  if (!Array.isArray(value)) return describeMcpRequest(value);
  const sampled = value.slice(0, MCP_DEBUG_BATCH_LIMIT).map(describeMcpRequest);
  return {
    shape: "batch",
    count: value.length,
    sampled,
    ...(sampled.length < value.length ? { skipped: value.length - sampled.length } : {}),
  };
}

export type PaseoOpenAIConfig = OpenAiSpeechProviderConfig;
export type PaseoLocalSpeechConfig = LocalSpeechProviderConfig;

export interface PaseoSpeechSttLanguages {
  dictation: string;
  voice: string;
}

export interface PaseoSpeechConfig {
  providers: RequestedSpeechProviders;
  // Where local models live, whether or not a feature currently uses the local provider.
  localModelsDir: string;
  sttLanguages?: PaseoSpeechSttLanguages;
  local?: PaseoLocalSpeechConfig;
}

export type DaemonLifecycleIntent =
  | {
      type: "shutdown";
      clientId: string;
      requestId: string;
      reason: string;
      keepTerminals: boolean;
    }
  | {
      type: "restart";
      clientId: string;
      requestId: string;
      reason: string;
      keepTerminals: boolean;
    };

export interface PaseoDaemonConfig {
  listen: string;
  paseoHome: string;
  daemonVersion?: string;
  desktopManaged?: boolean;
  worktreesRoot?: string;
  corsAllowedOrigins: string[];
  allowedHosts?: HostnamesConfig;
  hostnames?: HostnamesConfig;
  trustedProxies?: true | string[];
  mcpEnabled?: boolean;
  mcpInjectIntoAgents?: boolean;
  usageEnabled?: boolean;
  browserToolsEnabled?: boolean;
  git?: {
    maxProcessesPerSecond: number;
    maxProcessConcurrency: number;
  };
  projectDependencyRecipe?: MutableDaemonConfig["projectDependencyRecipe"];
  projectDependencyRecipes?: MutableDaemonConfig["projectDependencyRecipes"];
  leadAccountPools?: MutableDaemonConfig["leadAccountPools"];
  maintenanceLeadRoute?: MutableDaemonConfig["maintenanceLeadRoute"];
  automaticProjectDependencyDonors?: MutableDaemonConfig["automaticProjectDependencyDonors"];
  autoArchiveAfterMerge?: boolean;
  enableTerminalAgentHooks?: boolean;
  appendSystemPrompt?: string;
  leadPersona?: string;
  terminalProfiles?: TerminalProfile[];
  agentProfiles?: AgentProfile[];
  skillSelection?: AgentSkillSelection;
  pluginsEnabled?: boolean;
  plugins?: Record<string, PluginSource>;
  pluginRegistries?: PluginRegistries;
  pluginRegistryUrl?: string;
  staticDir: string;
  mcpDebug: boolean;
  isDev?: boolean;
  agentClients: Partial<Record<AgentProvider, AgentClient>>;
  agentStoragePath: string;
  relayEnabled?: boolean;
  relayEnabledMutable?: boolean;
  relayRequireProtectedSecurity?: boolean;
  relayEndpoint?: string;
  relayPublicEndpoint?: string;
  relayUseTls?: boolean;
  relayPublicUseTls?: boolean;
  serviceProxy?: {
    publicBaseUrl: string | null;
    standaloneListen: string | null;
  };
  webUi?: {
    enabled: boolean;
    distDir: string | null;
  };
  appBaseUrl?: string;
  auth?: DaemonAuthConfig;
  openai?: PaseoOpenAIConfig;
  speech?: PaseoSpeechConfig;
  voiceLlmProvider?: AgentProvider | null;
  voiceLlmProviderExplicit?: boolean;
  voiceLlmModel?: string | null;
  dictationFinalTimeoutMs?: number;
  downloadTokenTtlMs?: number;
  agentProviderSettings?: AgentProviderRuntimeSettingsMap;
  idleRuntimeCleanup?: boolean;
  resumeOnStartup?: boolean;
  resumePrompt?: string;
  providerCatalogRefreshTimeoutMs?: number;
  metadataGeneration?: {
    providers?: Array<{
      provider: string;
      model?: string;
      thinkingOptionId?: string;
    }>;
  };
  providerOverrides?: Record<string, ProviderOverride>;
  log?: PersistedConfig["log"];
  onLifecycleIntent?: (intent: DaemonLifecycleIntent) => void;
  pushNotificationSender?: PushNotificationSender;
  managedProcesses?: ManagedProcessRegistry;
  configReload?: {
    env: NodeJS.ProcessEnv;
    cli?: CliConfigOverrides;
    overrideControlledPaths: string[];
    relayEnabledFallback: boolean;
    startupPersisted: PersistedConfig;
  };
}

export interface PaseoDaemon {
  config: PaseoDaemonConfig;
  agentManager: AgentManager;
  agentStorage: AgentStorage;
  terminalManager: TerminalManager;
  serviceProxy: ServiceProxySubsystem;
  scriptRuntimeStore: WorkspaceScriptRuntimeStore;
  browserToolsBroker: BrowserToolsBroker;
  start(): Promise<void>;
  /** Stops the daemon. Terminals keep running for the next daemon only with keepTerminals. */
  stop(options?: { keepTerminals?: boolean; restartManagedServices?: boolean }): Promise<void>;
  getListenTarget(): ListenTarget | null;
  getServerId(): string;
  /** Diagnostic only: returned stop does not establish writer quiescence. */
  getShutdownQuiescence?(): ShutdownQuiescenceSnapshot;
}

export interface PaseoDaemonDependencies {
  /** Private isolated lifecycle test port; not configurable by clients or production config. */
  isolatedOwnerStorageProjectIds?: readonly string[];
  builtinPlugins?: BuiltinPluginLoader;
  hubRelationshipRemote?: HubRelationshipRemote;
  hubRelationshipClock?: HubRelationshipClock;
  hubRelationshipRetryPolicy?: HubRelationshipRetryPolicy;
  createHubDaemonId?: () => string;
  serverFeatureOverrides?: {
    daemonStatusRpc?: boolean;
    relayConfig?: boolean;
  };
}

function resolveBuiltinPluginLoader(dependencies: PaseoDaemonDependencies): BuiltinPluginLoader {
  return dependencies.builtinPlugins ?? new BuiltinPluginLoader();
}

function createBootstrapManagedProcessRegistry(
  config: Pick<PaseoDaemonConfig, "paseoHome" | "managedProcesses">,
  logger: Logger,
): ManagedProcessRegistry {
  if (config.managedProcesses) {
    return config.managedProcesses;
  }

  return createManagedProcessRegistry({
    paseoHome: config.paseoHome,
    processTable: createSystemManagedProcessTable(),
    terminateProcess: terminateWithTreeKill,
    logger,
  });
}

async function reconcileManagedProcessLedger(
  managedProcesses: ManagedProcessRegistry,
  logger: Logger,
): Promise<void> {
  const reapResult = await managedProcesses.reapStale();
  if (reapResult.checked > 0 || reapResult.errors.length > 0) {
    logger.info(reapResult, "Managed helper process ledger reconciled");
  }
}

function mountWebUi(app: express.Application, config: PaseoDaemonConfig, logger: Logger): void {
  app.use(
    createWebUiMiddleware({
      enabled: config.webUi?.enabled ?? false,
      distDir: config.webUi?.distDir ?? null,
      label: getHostName(),
      logger,
    }),
  );
}

function resolveExpressTrustProxySetting(config: PaseoDaemonConfig): true | string[] {
  return config.trustedProxies ?? ["loopback"];
}

function createInitialRelayConfig(config: ResolvedDaemonSettings): MutableDaemonConfig["relay"] {
  return {
    enabled: config.relayEnabled ?? true,
    requireProtectedSecurity: config.relayRequireProtectedSecurity ?? false,
  };
}

function resolveReloadEnv(config: PaseoDaemonConfig): NodeJS.ProcessEnv {
  return config.configReload?.env ?? process.env;
}

function createInitialMutableDaemonConfig(config: ResolvedDaemonSettings): MutableDaemonConfig {
  const providers = config.providerOverrides ?? {};

  const initialConfig: MutableDaemonConfig = {
    relay: createInitialRelayConfig(config),
    mcp: {
      enabled: config.mcpEnabled ?? true,
      injectIntoAgents: config.mcpInjectIntoAgents ?? true,
    },
    ...(config.hostnames !== undefined ? { hostnames: config.hostnames } : {}),
    cors: { allowedOrigins: config.corsAllowedOrigins },
    trustedProxies: config.trustedProxies ?? ["loopback"],
    git: config.git ?? resolveGitProcessPolicy({ env: process.env }),
    app: { baseUrl: config.appBaseUrl ?? "https://app.paseo.sh" },
    ...(config.providerCatalogRefreshTimeoutMs !== undefined
      ? { catalogRefreshTimeoutMs: config.providerCatalogRefreshTimeoutMs }
      : {}),
    usage: { enabled: config.usageEnabled !== false },
    browserTools: { enabled: config.browserToolsEnabled ?? false },
    providers,
    metadataGeneration: {
      providers: config.metadataGeneration?.providers ?? [],
    },
    projectDependencyRecipe: config.projectDependencyRecipe,
    projectDependencyRecipes: config.projectDependencyRecipes,
    leadAccountPools: config.leadAccountPools,
    maintenanceLeadRoute: config.maintenanceLeadRoute,
    automaticProjectDependencyDonors: config.automaticProjectDependencyDonors,
    autoArchiveAfterMerge: config.autoArchiveAfterMerge ?? false,
    enableTerminalAgentHooks: config.enableTerminalAgentHooks ?? false,
    idleRuntimeCleanup: config.idleRuntimeCleanup !== false,
    resumeOnStartup: config.resumeOnStartup === true,
    resumePrompt: config.resumePrompt ?? "Resume working.",
    appendSystemPrompt: config.appendSystemPrompt ?? "",
    leadPersona: resolveLeadPersona(config.leadPersona),
    pluginsEnabled: config.pluginsEnabled ?? false,
    plugins: config.plugins ?? {},
    skills: { selection: config.skillSelection },
  };

  if (config.terminalProfiles !== undefined) {
    initialConfig.terminalProfiles = config.terminalProfiles;
  }

  if (config.agentProfiles !== undefined) {
    initialConfig.agentProfiles = config.agentProfiles;
  }

  return initialConfig;
}

export async function createPaseoDaemon(
  config: PaseoDaemonConfig,
  rootLogger: Logger,
  dependencies: PaseoDaemonDependencies = {},
): Promise<PaseoDaemon> {
  await assertNoPendingHomeMigration(config.paseoHome);
  return createPaseoDaemonInternal(config, rootLogger, dependencies);
}

async function configureTaskFinalization(
  paseoHome: string,
  agentManager: AgentManager,
  workspaceRegistry: FileBackedWorkspaceRegistry,
  agentStorage: AgentStorage,
  terminalManager: TerminalManager,
  workspaceSetupRuntime: WorkspaceSetupRuntime,
  logger: Logger,
) {
  terminalManager.setWorkspaceAdmission?.((id) => agentManager.taskFinalizationGate.admit(id));
  workspaceSetupRuntime.beforeStart = (id) =>
    agentManager.taskFinalizationGate.workspaceActivity(id);
  let cancellations: Awaited<ReturnType<typeof prepareTaskCompletionCancellations>> | undefined;
  try {
    cancellations = await prepareTaskCompletionCancellations(
      path.join(paseoHome, "task-completion-cancellations"),
    );
  } catch (error) {
    logger.warn(
      { err: error },
      "Durable task completion is unavailable; declarations will be refused",
    );
  }
  agentManager.taskFinalizationGate.assertCompletionSupport = () => {
    if (!cancellations)
      throw new Error("Durable task completion is unsupported or unavailable on this host");
  };
  agentManager.taskFinalizationGate.completionCanceled = async (id) => {
    if (!cancellations) throw new Error("Durable cancellation storage unavailable");
    return cancellations.has(id);
  };
  agentManager.taskFinalizationGate.onInvalidated = (workspaceId) => {
    const id = agentManager.taskFinalizationGate.completionId(workspaceId);
    if (id) {
      if (!cancellations)
        throw new Error("Durable task cancellation unavailable; work was not admitted");
      cancellations.cancel(id);
    }
    void workspaceRegistry
      .update(workspaceId, (record) => {
        if (record.taskCompletionReview?.state === "review-needed") {
          record = {
            ...record,
            taskCompletionReview: {
              ...record.taskCompletionReview,
              state: "suppressed",
              reason: "New task activity; retain for continuing work until a fresh review capture",
            },
          };
        }
        const completion = record.taskCompletion;
        if (completion && completion.state !== "retired" && completion.state !== "invalidated") {
          record = {
            ...record,
            taskCompletion: {
              ...completion,
              state: "invalidated",
              reason: "New task activity invalidated completion declaration",
            },
          };
        }
        const task = record.taskFinalization;
        if (!task || task.phase === "retired" || task.phase === "invalidated") return record;
        return {
          ...record,
          taskFinalization: {
            ...task,
            phase: "invalidated",
            reason: "New task activity invalidated completion approval",
            updatedAt: new Date().toISOString(),
          },
        };
      })
      .catch((error) =>
        logger.error({ err: error, workspaceId }, "Task finalization invalidation failed"),
      );
  };
  for (const record of await workspaceRegistry.listAll()) {
    await recoverTaskCompletion(
      record,
      workspaceRegistry,
      agentManager.taskFinalizationGate,
      cancellations,
    );
    if (record.taskFinalization || record.taskCompletion || record.taskCompletionReview) {
      const agents = await agentStorage.listByWorkspaces([record.workspaceId], {
        includeArchived: true,
      });
      agentManager.taskFinalizationGate.watch(
        record.workspaceId,
        agents.map((agent) => agent.id),
      );
    }
  }
}

function resolveOfficialOwnerStorage(input: {
  desktopManaged: boolean | undefined;
  hasRetainedWorkspaceWriters: boolean;
  home: string;
  hostId: string;
  version: string | null | undefined;
}) {
  if (input.desktopManaged || !input.hasRetainedWorkspaceWriters || !input.version)
    return undefined;
  return officialOwnerStorageAuthority({
    home: input.home,
    hostId: input.hostId,
    version: input.version,
  });
}

async function createPaseoDaemonInternal(
  config: PaseoDaemonConfig,
  rootLogger: Logger,
  dependencies: PaseoDaemonDependencies,
): Promise<PaseoDaemon> {
  configureGitProcessPolicy(config.git ?? resolveGitProcessPolicy({ env: process.env }));
  const logger = rootLogger.child({ module: "bootstrap" });
  const obsoleteTimelineDirectory = path.join(config.paseoHome, "agent-timelines");
  await rm(obsoleteTimelineDirectory, { recursive: true, force: true }).catch((error) => {
    logger.warn(
      { err: error, path: obsoleteTimelineDirectory },
      "Failed to remove obsolete agent timeline data",
    );
  });
  const bootstrapStart = performance.now();
  const elapsed = () => `${(performance.now() - bootstrapStart).toFixed(0)}ms`;
  const daemonVersion = config.daemonVersion ?? resolveDaemonVersion(import.meta.url);
  const initialMutableConfig = createInitialMutableDaemonConfig(config);
  const speechService = createSpeechService({
    logger,
    openaiConfig: config.openai,
    speechConfig: config.speech,
  });
  logger.info({ elapsed: elapsed() }, "Speech service created");
  const daemonConfigStore = new DaemonConfigStore(config.paseoHome, initialMutableConfig, logger, {
    relayEnabledMutable: config.relayEnabledMutable ?? true,
    startupPersisted: config.configReload?.startupPersisted,
    speech: createSpeechSettingsOwner({
      paseoHome: config.paseoHome,
      env: resolveReloadEnv(config),
      speechService,
    }),
    reloadSource: {
      resolve: (persisted) => {
        const reloaded = resolveReloadableConfig(persisted, {
          env: resolveReloadEnv(config),
          cli: config.configReload?.cli,
          relayEnabledFallback: config.configReload?.relayEnabledFallback,
        });
        return {
          mutable: createInitialMutableDaemonConfig(reloaded),
          overrideControlledPaths: reloaded.overrideControlledPaths,
        };
      },
    },
  });
  const orchestrationSkills = createOrchestrationSkills(daemonConfigStore);
  void orchestrationSkills.autoUpdate().catch((error) => {
    logger.error({ err: error }, "Failed to maintain orchestration skills at startup");
  });
  const browserToolsPolicy = new DaemonConfigBrowserToolsPolicy(daemonConfigStore);
  const updateAdmission = new UpdateAdmissionFence();
  const browserToolsBroker = new BrowserToolsBroker({ updateAdmission });
  let updateControl: { close(): Promise<void> } | null = null;
  let releaseUpdateLease: (() => void) | null = null;
  let cancelInstalledServiceRestart: (() => void) | null = null;
  const pluginRuntime: PluginService = new PluginService(logger, daemonConfigStore, daemonVersion, {
    usageConnections: new UsageConnectionHistory(
      path.join(config.paseoHome, "usage-connections.json"),
      async (sourceId) => {
        // A custom Claude config directory has a different metadata scope. Do not
        // infer its connection from the default user's historical metadata.
        return sourceId === "claude" && !process.env.CLAUDE_CONFIG_DIR
          ? hasLegacyClaudeConnection(path.join(homedir(), ".claude.json"))
          : false;
      },
    ),
    usageAgents: {
      hasAgent: (id) => agentManager.getAgent(id) !== null,
      hasStoredAgent: (id) => agentManager.hasStoredUsageAgent(id),
      dormantAccounts: (id) => agentManager.dormantUsageAccounts(id),
      configuredDormantUsage: (id) => agentManager.configuredDormantUsage(id),
      rememberAccounts: (id, key, accounts) =>
        agentManager.rememberUsageAccounts(id, key, accounts),
      usageSession: (id) => agentManager.usageSession(id),
    },
    managedSources: new ManagedPluginSources(config.paseoHome, {
      registries: config.pluginRegistries,
      defaultUrl: config.pluginRegistryUrl,
    }),
    builtinPlugins: resolveBuiltinPluginLoader(dependencies),
    builtinInspectGmailTool: (id) => {
      const agent = agentManager.getAgent(id);
      if (!agent?.session) return "not-open";
      const mcp = daemonConfigStore.get().mcp;
      if (mcp.enabled === false || mcp.injectIntoAgents === false ||
          !isPaseoToolEnabled(agentManager.getPaseoToolPolicy(id), "gmail_check_inbox"))
        return "blocked";
      return agentManager.getPluginTools(id).some((tool) =>
        tool.pluginId === "external-connections" && tool.name === "gmail_check_inbox")
        ? "attached" : "missing";
    },
    builtinIsGmailLead: async (id) => {
      const agent = await agentStorage.get(id);
      return Boolean(agent && !agent.owner && isIndependentLead(agent));
    },
    builtinWakeForGmail: async (input) => (await wsServer?.wakeForGmail(input)) ?? "retry",
    builtinIsAgentActive: async (id) => {
      const agent = await agentStorage.get(id);
      return Boolean(agent && !agent.internal && !agent.archivedAt);
    },
    settingsDirectory: path.join(config.paseoHome, "plugin-settings"),
    builtinRuntimeMode:
      resolvePaseoNodeEnv(process.env) === "development" ? "development" : "packaged",
  });
  pluginRuntime.setUpdateActivityListener(() => updateAdmission.interrupt());

  const serverId = getOrCreateServerId(config.paseoHome, { logger });
  const daemonKeyPair = await loadOrCreateDaemonKeyPair(config.paseoHome, logger);
  const managedProcesses = createBootstrapManagedProcessRegistry(config, logger);
  // Reconcile the helper-process ledger in the background so it never blocks the
  // daemon from coming up; terminating a live leftover can take a few seconds.
  // Best-effort, so a failure is logged here rather than crashing startup.
  void reconcileManagedProcessLedger(managedProcesses, logger).catch((error) => {
    logger.warn({ err: error }, "Failed to reconcile managed helper process ledger");
  });
  let relayRuntime: RelayRuntime | null = null;

  const staticDir = config.staticDir;
  const downloadTokenTtlMs = config.downloadTokenTtlMs ?? 60000;

  const downloadTokenStore = new DownloadTokenStore({
    ttlMs: downloadTokenTtlMs,
  });

  // Capability token authenticating the daemon's own agents to the loopback
  // Agent MCP endpoint (/mcp/agents). Random per daemon run, injected only into
  // local agent configs and the daemon's own MCP client — never sent to remote
  // clients — so it cannot be replayed off-box. This lets the injected MCP
  // authenticate even when the daemon password is set via the app (hash only,
  // no plaintext available). Mirrors the /api/files/download capability-token
  // pattern.
  const agentMcpAuthToken = randomUUID();
  const agentMcpCallerBinding = createAgentMcpCallerBinding();

  const listenTarget = parseListenString(config.listen);

  const app = express();
  app.set("trust proxy", resolveExpressTrustProxySetting(config));
  daemonConfigStore.onFieldChange("trustedProxies", (value) => {
    app.set("trust proxy", value ?? ["loopback"]);
  });
  let boundListenTarget: ListenTarget | null = null;
  let workspaceRegistry: FileBackedWorkspaceRegistry | null = null;
  const terminalManager = await startWorkerTerminalManager({
    paseoHome: config.paseoHome,
    paseoVersion: daemonVersion,
    logger,
    getTerminalActivityUrl: () => createTerminalActivityUrl(boundListenTarget),
  });
  applyTerminalAgentHookSetting({ store: daemonConfigStore, logger });

  const serviceProxyPublicBaseUrl = config.serviceProxy?.publicBaseUrl
    ? config.serviceProxy.publicBaseUrl
    : null;
  const serviceProxy = createServiceProxySubsystem({
    logger,
    publicBaseUrl: serviceProxyPublicBaseUrl,
  });
  const retainedWorkspaceServices = createRetainedWorkspaceServicesIfSupported(config.paseoHome);
  const scriptRuntimeStore = new WorkspaceScriptRuntimeStore(retainedWorkspaceServices);
  const serviceRestartCheckpoint = retainedWorkspaceServices
    ? createWorkspaceServiceRestartCheckpoint(config.paseoHome)
    : null;
  const workspaceSetupRuntime = new WorkspaceSetupRuntime();
  let configuredHostnames = config.hostnames ?? config.allowedHosts;
  let appBaseUrl = config.appBaseUrl ?? "https://app.paseo.sh";
  daemonConfigStore.onFieldChange("hostnames", (value) => {
    configuredHostnames = value as HostnamesConfig | undefined;
  });
  daemonConfigStore.onFieldChange("app.baseUrl", (value) => {
    appBaseUrl = typeof value === "string" ? value : "https://app.paseo.sh";
  });
  let wsServer: VoiceAssistantWebSocketServer | null = null;
  let serviceProxyListenTarget: ListenTarget | null = null;
  const scriptHealthMonitor = new ScriptHealthMonitor({
    serviceProxy,
    onChange: createScriptStatusEmitter({
      sessions: () =>
        wsServer?.listSessions().map((session) => ({
          emit: (message) => session.emitServerMessage(message),
        })) ?? [],
      serviceProxy,
      runtimeStore: scriptRuntimeStore,
      daemonPort: () => (boundListenTarget?.type === "tcp" ? boundListenTarget.port : null),
      resolveWorkspaceDirectory: async (workspaceId) =>
        (await workspaceRegistry?.get(workspaceId))?.cwd ?? null,
      logger,
      serviceProxyPublicBaseUrl,
    }),
  });
  const handleBranchChange = createBranchChangeRouteHandler({
    serviceProxy,
    onRoutesChanged: (workspaceId) => {
      scriptHealthMonitor.invalidateWorkspace(workspaceId);
    },
    logger,
  });

  // Service proxy classifies service hosts before daemon auth/route fallthrough.
  // Registered service hosts proxy directly; known service namespaces without a
  // route return 404 and never reach daemon APIs.
  app.use(serviceProxy.middleware());

  // Host allowlist / DNS rebinding protection (vite-like semantics).
  // For non-TCP (unix sockets), skip host validation.
  if (listenTarget.type === "tcp") {
    app.use((req, res, next) => {
      const hostHeader = typeof req.headers.host === "string" ? req.headers.host : undefined;
      if (!isHostnameAllowed(hostHeader, configuredHostnames)) {
        res.status(403).json({ error: "Invalid Host header" });
        return;
      }
      next();
    });
  }

  // CORS - allow same-origin + configured origins
  const fixedAllowedOrigins = [
    // Packaged desktop renderers use the custom paseo:// protocol scheme.
    "paseo://app",
    // For TCP, add localhost variants
    ...(listenTarget.type === "tcp"
      ? [
          `http://${listenTarget.host}:${listenTarget.port}`,
          `http://localhost:${listenTarget.port}`,
          `http://127.0.0.1:${listenTarget.port}`,
        ]
      : []),
  ];
  const allowedOrigins = new Set([...config.corsAllowedOrigins, ...fixedAllowedOrigins]);
  daemonConfigStore.onFieldChange("cors.allowedOrigins", (value) => {
    allowedOrigins.clear();
    for (const origin of [...((value as string[] | undefined) ?? []), ...fixedAllowedOrigins]) {
      allowedOrigins.add(origin);
    }
  });

  app.use((req, res, next) => {
    const origin = req.headers.origin;
    if (origin && (allowedOrigins.has("*") || allowedOrigins.has(origin))) {
      res.setHeader("Access-Control-Allow-Origin", origin);
      res.setHeader("Access-Control-Allow-Methods", "GET, POST, DELETE, OPTIONS");
      res.setHeader("Access-Control-Allow-Headers", "Content-Type, Authorization");
      res.setHeader("Access-Control-Allow-Credentials", "true");
    }
    if (req.method === "OPTIONS") {
      res.status(204).end();
      return;
    }
    next();
  });

  // Local, harmless, and token-gated; deliberately skips daemon auth.
  app.post(
    "/api/terminal-activity",
    express.json(),
    createTerminalActivityRouteHandler(terminalManager),
  );

  // Serve the bundled browser web UI when enabled. Mounted after service-proxy
  // classification and host/CORS handling, but before daemon bearer auth, so
  // static app files load without the daemon password while API/WebSocket calls
  // remain protected.
  mountWebUi(app, config, logger);

  let localCredential: string | null = null;
  const daemonAuth = { ...config.auth, localCredential: () => localCredential };
  app.use(
    createRequireBearerMiddleware(daemonAuth, (context) => {
      logger.warn(context, "Rejected HTTP request with invalid daemon password");
    }),
  );

  app.use(express.json());

  // Serve static files from public directory
  app.use("/public", express.static(staticDir));

  // Health check endpoint
  app.get("/api/health", (_req, res) => {
    res.json({ status: "ok", timestamp: new Date().toISOString() });
  });

  app.get("/api/status", (_req, res) => {
    res.json({
      status: "server_info",
      serverId,
      hostname: getHostName(),
      version: daemonVersion,
      listen: formatListenTarget(boundListenTarget ?? listenTarget),
    });
  });

  const handleFileDownload = async (req: express.Request, res: express.Response): Promise<void> => {
    const token =
      typeof req.query.token === "string" && req.query.token.trim().length > 0
        ? req.query.token.trim()
        : null;

    if (!token) {
      res.status(400).json({ error: "Missing download token" });
      return;
    }

    const entry = downloadTokenStore.consumeToken(token);
    if (!entry) {
      res.status(403).json({ error: "Invalid or expired token" });
      return;
    }

    let fileHandle: Awaited<ReturnType<typeof open>> | null = null;
    try {
      fileHandle = await open(entry.absolutePath, DOWNLOAD_OPEN_FLAGS);
      const fileStats = await fileHandle.stat();
      if (res.destroyed) {
        return;
      }
      if (!fileStats.isFile()) {
        res.status(404).json({ error: "File not found" });
        return;
      }

      res.setHeader("Content-Type", entry.mimeType);
      res.setHeader("Content-Disposition", formatAttachmentContentDisposition(entry.fileName));
      res.setHeader("Content-Length", fileStats.size.toString());

      const stream = fileHandle.createReadStream();
      fileHandle = null;
      res.once("close", () => stream.destroy());
      stream.on("error", (err) => {
        logger.error({ err }, "Failed to stream download");
        if (!res.headersSent) {
          res.status(500).json({ error: "Failed to read file" });
        } else {
          res.end();
        }
      });
      stream.pipe(res);
    } catch (err) {
      logger.error({ err }, "Failed to download file");
      if (!res.headersSent) {
        res.status(404).json({ error: "File not found" });
      }
    } finally {
      await fileHandle?.close().catch(() => undefined);
    }
  };

  app.get("/api/files/download", (req, res) => {
    void handleFileDownload(req, res);
  });

  const httpServer = createHTTPServer(app);

  // Script proxy WebSocket upgrade handler — must be registered before the
  // VoiceAssistantWebSocketServer attaches its own "upgrade" listener so that
  // script-bound upgrades are forwarded first. The handler is a no-op for
  // requests that don't match a registered script route.
  httpServer.on("upgrade", serviceProxy.upgradeHandler({ passthroughUnknown: true }));

  if (config.serviceProxy?.standaloneListen) {
    serviceProxyListenTarget = parseListenString(config.serviceProxy.standaloneListen);
  }

  const agentStorage = new AgentStorage(config.agentStoragePath, logger);
  const projectRegistry = new FileBackedProjectRegistry(
    path.join(config.paseoHome, "projects", "projects.json"),
    logger,
  );
  workspaceRegistry = new FileBackedWorkspaceRegistry(
    path.join(config.paseoHome, "projects", "workspaces.json"),
    logger,
  );
  await restoreRetainedWorkspaceServices({
    receipts: retainedWorkspaceServices,
    terminalManager,
    resolveTrustedWorkspace: async (workspaceId) => {
      const workspace = await workspaceRegistry?.get(workspaceId);
      if (!workspace || workspace.archivedAt || !workspaceRegistry) return null;
      await assertWorkspaceAutomationAllowedForWorkspace(workspaceRegistry, workspaceId);
      return workspace;
    },
    currentPublicBaseUrl: serviceProxyPublicBaseUrl,
    serviceProxy,
    runtime: scriptRuntimeStore,
    onUnavailable: () => logger.warn("Retained service proof unavailable; service not adopted"),
  }).catch(() => logger.warn("Retained service records unavailable"));
  const workspaceLabelService = createWorkspaceLabelService({
    paseoHome: config.paseoHome,
    workspaceRegistry,
  });
  const github = createGitHubService();
  const workspaceGitService = new WorkspaceGitServiceImpl({
    logger,
    paseoHome: config.paseoHome,
    worktreesRoot: config.worktreesRoot,
    deps: {
      forgeOverrides: { github },
    },
  });
  const workspaceRuntimeStore = createWorkspaceRuntimeStore();
  workspaceGitService.onSnapshotUpdated((snapshot) => workspaceRuntimeStore.set(snapshot));
  workspaceRegistry.subscribeToMutations(async (mutation) => {
    if (mutation.kind === "remove" && mutation.workspace) {
      const cwd = path.resolve(mutation.workspace.cwd);
      const workspaces = await workspaceRegistry.listActive();
      const hasActiveWorkspace = workspaces.some(
        (workspace) => !workspace.archivedAt && path.resolve(workspace.cwd) === cwd,
      );
      if (!hasActiveWorkspace) workspaceRuntimeStore.remove(cwd);
    }
    if (mutation.kind === "archive" && mutation.workspace) {
      pluginRuntime.emit("workspace.archive.after", {
        workspace: describeHookWorkspace(mutation.workspace),
      });
    }
  });
  const workspaceProvisioning = createWorkspaceProvisioningService({
    noteWorkspaceActivity: (id) => agentManager.taskFinalizationGate.workspaceActivity(id),
    resolveCallerLead: (agentId, workspaceId) =>
      workspaceLeadAssociations.forCaller(agentId, workspaceId),
    validateLeadIntent: (lead, purpose) => workspaceLeadAssociations.validateIntent(lead, purpose),
    lifecycle: pluginRuntime,
    serverId,
    projectRegistry,
    workspaceRegistry,
    workspaceGitService,
    isDirectory: async (target) => (await stat(target).catch(() => null))?.isDirectory() ?? false,
    logger,
  });
  const agentProviderRuntime = await createAgentProviderRuntime({
    paseoHome: config.paseoHome,
    logger,
    snapshotManager: {
      refreshTimeoutMs: config.providerCatalogRefreshTimeoutMs,
      runtimeSettings: config.agentProviderSettings,
      providerOverrides: config.providerOverrides,
      workspaceGitService,
      managedProcesses,
      isDev: config.isDev === true,
      extraClients: config.agentClients,
    },
  });
  const providerSnapshotManager = agentProviderRuntime.snapshotManager;
  daemonConfigStore.onFieldChange("catalogRefreshTimeoutMs", (value) => {
    providerSnapshotManager.setRefreshTimeoutMs(typeof value === "number" ? value : undefined);
  });
  daemonConfigStore.onFieldChange("git.maxProcessesPerSecond", () => {
    const git = daemonConfigStore.get().git;
    if (git) configureGitProcessPolicy(git);
  });
  daemonConfigStore.onFieldChange("git.maxProcessConcurrency", () => {
    const git = daemonConfigStore.get().git;
    if (git) configureGitProcessPolicy(git);
  });
  const initialAgentManagerState = providerSnapshotManager.getAgentManagerProviderState();
  const agentManager = new AgentManager({
    paseoHome: config.paseoHome,
    updateAdmission,
    pluginLifecycle: pluginRuntime,
    pluginAgentTools: pluginRuntime,
    clients: initialAgentManagerState.clients,
    providerDefinitions: initialAgentManagerState.providerDefinitions,
    registry: agentStorage,
    workspaceIsActive: async (workspaceId) => {
      const workspace = await workspaceRegistry.get(workspaceId);
      return Boolean(workspace && !workspace.archivedAt);
    },
    leadAccountRouting: {
      resolvePolicy: async (workspaceId, provider) => {
        const workspace = await workspaceRegistry?.get(workspaceId);
        if (!workspace?.projectId || workspace.archivedAt) return null;
        return daemonConfigStore.get().leadAccountPools?.[workspace.projectId]?.[provider] ?? null;
      },
      probe: (profile, { sourceId, ...scope }) =>
        pluginRuntime.probeNativeAccountQuota(profile, { kind: "session", ...scope }, sourceId),
    },
    appendSystemPrompt: config.appendSystemPrompt,
    leadPersona: config.leadPersona,
    onWorkspaceStateMayHaveChanged: ({ cwd }) => {
      workspaceGitService.onWorkspaceStateMayHaveChanged(cwd);
    },
    mcpAuthToken: agentMcpAuthToken,
    mcpCallerTokenFor: agentMcpCallerBinding.tokenFor,
    resolvePaseoToolPolicy: (provider) =>
      resolvePaseoToolPolicy(provider, daemonConfigStore.get().providers),
    logger,
  });
  const syncPluginProviders = () => {
    agentManager.updateProviderRegistry(
      providerSnapshotManager.replacePluginProviders(pluginRuntime.getProviderRegistrations()),
    );
  };
  const unsubscribePluginProviders =
    pluginRuntime.subscribeProviderRegistrations(syncPluginProviders);

  const unsubscribePluginSessionChanges = pluginRuntime.subscribeSessionOpenChanges(() => {
    agentManager.invalidatePluginSessions();
  });

  const detachAgentStoragePersistence = attachAgentStoragePersistence(
    logger,
    agentManager,
    agentStorage,
  );
  const unsubscribeUsageAccounts = agentManager.subscribe(
    (event) => {
      if (
        event.type !== "agent_state" ||
        event.agent.lifecycle !== "idle" ||
        !event.agent.persistence ||
        !event.agent.lastUsage ||
        event.agent.internal
      )
        return;
      void pluginRuntime
        .primeAgentUsageAccounts(event.agent.id)
        .catch(() =>
          logger.debug({ agentId: event.agent.id }, "Could not prime the agent's usage account"),
        );
    },
    { replayState: false },
  );
  const workspaceLeadAssociations = new WorkspaceLeadAssociations({
    serverId,
    registry: workspaceRegistry,
    getAgent: (id) => agentStorage.get(id),
    listAgents: (ids) => agentStorage.listByWorkspaces(ids, { includeArchived: true }),
    getConversation: (input) =>
      defaultAssistantSelection(agentManager, config.paseoHome).getConversation({
        ...input,
        find: async (id) => {
          const agent = await agentStorage.get(id);
          return agent?.labels["paseo.role"] === "assistant" ? { agent } : null;
        },
      }),
  });
  await agentStorage.initialize();
  const restartRecovery = createRestartRecovery({
    storage: agentStorage,
    settings: () => ({
      enabled: daemonConfigStore.get().resumeOnStartup === true,
      prompt: daemonConfigStore.get().resumePrompt ?? "Resume working.",
    }),
    eligible: async (record) =>
      !record.workspaceId || !(await workspaceRegistry?.get(record.workspaceId))?.archivedAt,
    dispatch: (agentId, prompt) =>
      sendPromptToAgent({
        agentId,
        prompt,
        agentManager,
        agentStorage,
        logger,
        unarchive: false,
      }),
    report: (agentId, err) => logger.error({ agentId, err }, "Agent restart recovery failed"),
  });
  await restartRecovery.prepareStartup();
  logger.info({ elapsed: elapsed() }, "Agent storage initialized");
  await bootstrapWorkspaceRegistries({
    serverId,
    paseoHome: config.paseoHome,
    agentStorage,
    projectRegistry,
    workspaceRegistry,
    workspaceGitService,
    logger,
  });
  await workspaceLabelService.initialize();
  logger.info({ elapsed: elapsed() }, "Workspace registries bootstrapped");
  const teardownArchivedWorkspaceRuntime = (workspaceId: string): void => {
    scriptRuntimeStore.removeForWorkspace(workspaceId);
    releaseWorkspaceServicePortPlan(workspaceId);
  };
  const workspaceReconciliation = new WorkspaceReconciliationService({
    serverId,
    projectRegistry,
    workspaceRegistry,
    logger,
    workspaceGitService,
    onProjectUpdate: (update) => wsServer?.publishProjectUpdate(update),
    onWorkspaceArchived: teardownArchivedWorkspaceRuntime,
    onWorkspacesChanged: async (workspaceIds) => {
      await fanOutReconciledWorkspaceUpdates({
        sessions: wsServer?.listSessions() ?? [],
        workspaceIds,
        logger,
      });
    },
  });
  await workspaceReconciliation.start();
  void workspaceReconciliation.reconcileNow().catch((error) => {
    logger.warn({ err: error }, "Initial workspace reconciliation failed");
  });
  const checkoutDiffManager = new CheckoutDiffManager({
    logger,
    paseoHome: config.paseoHome,
    workspaceGitService,
    workspaceRuntimeStore,
  });
  const archiveWorkspaceRecordExternal = async (
    workspaceId: string,
    context?: WorkspaceArchiveContext,
  ) => {
    const existingWorkspace = await archivePersistedWorkspaceRecord({
      workspaceId,
      workspaceRegistry,
      context,
    });
    if (!existingWorkspace || existingWorkspace.archivedAt) return;
    teardownArchivedWorkspaceRuntime(workspaceId);
  };
  // external path→workspace adapter, not ownership: archive-by-path requests that
  // arrive with a worktree path and no workspaceId (old clients / CLI).
  const findWorkspaceIdForCwdExternal = async (cwd: string): Promise<string | null> => {
    // Explicit archive administration must prefer an archived exact match to an active ancestor.
    return resolveWorkspaceIdForPath(cwd, await workspaceRegistry.listAll());
  };
  const ensureWorkspaceForCreateExternal = async (
    cwd: string,
    firstAgentContext?: FirstAgentContext,
    context?: {
      background?: boolean;
      callerWorkspaceId?: string;
      callerAgentId?: string;
    },
  ): Promise<string> => {
    const workspace = await workspaceProvisioning.createWorkspaceForDirectory(
      cwd,
      resolveFirstAgentPromptTitle(firstAgentContext),
      undefined,
      context,
    );
    if (firstAgentContext) {
      workspaceAutoName.scheduleForDirectory({
        workspaceId: workspace.workspaceId,
        cwd: workspace.cwd,
        firstAgentContext,
      });
    }
    return workspace.workspaceId;
  };
  const listActiveWorkspacesExternal = async (): Promise<ActiveWorkspaceRef[]> => {
    const workspaces = await workspaceRegistry.listActive();
    return workspaces
      .filter((workspace) => !workspace.archivedAt)
      .map((workspace) => ({
        workspaceId: workspace.workspaceId,
        cwd: workspace.cwd,
        kind: workspace.kind,
        worktreeRoot: workspace.worktreeRoot,
        isPaseoOwnedWorktree: workspace.isPaseoOwnedWorktree,
        mainRepoRoot: workspace.mainRepoRoot,
      }));
  };
  const markWorkspaceArchivingExternal = (workspaceIds: Iterable<string>, archivingAt: string) => {
    const workspaceIdList = Array.from(workspaceIds);
    for (const session of wsServer?.listSessions() ?? []) {
      session.markWorkspaceArchivingForExternalMutation(workspaceIdList, archivingAt);
    }
  };
  const clearWorkspaceArchivingExternal = (workspaceIds: Iterable<string>) => {
    const workspaceIdList = Array.from(workspaceIds);
    for (const session of wsServer?.listSessions() ?? []) {
      session.clearWorkspaceArchivingForExternalMutation(workspaceIdList);
    }
  };
  const emitWorkspaceUpdatesExternal = async (workspaceIds: Iterable<string>) => {
    const workspaceIdList = Array.from(workspaceIds);
    await Promise.all(
      (wsServer?.listSessions() ?? []).map((session) =>
        session.emitWorkspaceUpdatesForExternalWorkspaceIds(workspaceIdList),
      ),
    );
  };
  const ensureWorkspaceForCreateAndBroadcastExternal = async (
    cwd: string,
    firstAgentContext?: FirstAgentContext,
    context?: {
      background?: boolean;
      callerWorkspaceId?: string;
      callerAgentId?: string;
    },
  ): Promise<string> => {
    const workspaceId = await ensureWorkspaceForCreateExternal(cwd, firstAgentContext, context);
    await emitWorkspaceUpdatesExternal([workspaceId]);
    return workspaceId;
  };
  const emitWorkspaceUpdateForCwdExternal = async (cwd: string) => {
    const workspaceIds = workspaceIdsOnCheckout(await workspaceRegistry.listActive(), cwd);
    await emitWorkspaceUpdatesExternal(workspaceIds);
  };
  const emitExternalSessionMessage = (message: SessionOutboundMessage) => {
    wsServer?.broadcast(wrapSessionMessage(message));
  };
  const workspaceAutoName = new WorkspaceAutoName({
    agentManager,
    workspaceRegistry,
    workspaceGitService,
    providerSnapshotManager,
    readDaemonConfig: () => ({
      metadataGeneration: daemonConfigStore.get().metadataGeneration,
    }),
    gitMutation: createGitMutationService({
      workspaceGitService,
      logger,
    }),
    emitWorkspaceUpdateForCwd: emitWorkspaceUpdateForCwdExternal,
    emitWorkspaceUpdateForWorkspaceId: async (workspaceId) => {
      await emitWorkspaceUpdatesExternal([workspaceId]);
    },
    logger,
  });

  setupAutoArchiveOnMerge({
    paseoHome: config.paseoHome,
    paseoWorktreesBaseRoot: config.worktreesRoot,
    daemonConfigStore,
    workspaceGitService,
    github,
    agentManager,
    agentStorage,
    terminalManager,
    logger,
    findWorkspaceIdForCwd: findWorkspaceIdForCwdExternal,
    listActiveWorkspaces: listActiveWorkspacesExternal,
    getAutoArchivedChangeRequestUrl: async (workspaceId) =>
      (await workspaceRegistry.get(workspaceId))?.autoArchivedChangeRequestUrl ?? null,
    archiveWorkspaceRecord: archiveWorkspaceRecordExternal,
    markWorkspaceArchiving: markWorkspaceArchivingExternal,
    clearWorkspaceArchiving: clearWorkspaceArchivingExternal,
    emitWorkspaceUpdatesForWorkspaceIds: emitWorkspaceUpdatesExternal,
  });

  const createPaseoWorktreeForTools = async (
    input: Parameters<typeof createPaseoWorktreeWorkflow>[1],
    serviceOptions?: Parameters<typeof createPaseoWorktreeWorkflow>[2],
  ) => {
    return createPaseoWorktreeWorkflow(
      {
        paseoHome: config.paseoHome,
        worktreesRoot: config.worktreesRoot,
        createPaseoWorktree: async (workflowInput, workflowOptions) => {
          return createRegisteredPaseoWorktree(workflowInput, {
            lifecycle: pluginRuntime,
            github,
            ...(workflowOptions?.resolveDefaultBranch
              ? {
                  resolveDefaultBranch: workflowOptions.resolveDefaultBranch,
                }
              : {}),
            workspaceGitService,
            workspaceProvisioning,
          });
        },
        warmWorkspaceGitData: async (workspace) => {
          await Promise.all(
            wsServer
              ?.listSessions()
              .map((session) => session.warmWorkspaceGitDataForWorkspace(workspace)) ?? [],
          );
        },
        autoNameWorkspaceBranchForFirstAgent: (autoNameInput) =>
          workspaceAutoName.scheduleForWorktree(autoNameInput),
        emitWorkspaceUpdateForWorkspaceId: async (workspaceId) => {
          await emitWorkspaceUpdatesExternal([workspaceId]);
        },
        cacheWorkspaceSetupSnapshot: () => {},
        prepareTaskDependencies: (workspaceId, signal) => {
          if (!wsServer) throw new Error("Task dependency preparation service unavailable");
          return wsServer.prepareTaskDependencies(workspaceId, signal);
        },
        assertTaskRuntimeReady: (workspaceId) =>
          assertManagedTaskRuntimeReady(workspaceRegistry, serverId, workspaceId),
        startWorkspaceSetup: (workspaceId, operation) =>
          workspaceSetupRuntime.start(workspaceId, operation),
        assertWorkspaceAutomationAllowed: (guardedWorkspaceId) =>
          assertWorkspaceAutomationAllowedForWorkspace(workspaceRegistry, guardedWorkspaceId),
        emit: emitExternalSessionMessage,
        sessionLogger: logger,
        terminalManager,
        serviceProxy,
        scriptRuntimeStore,
        getDaemonTcpPort: () => (boundListenTarget?.type === "tcp" ? boundListenTarget.port : null),
        getDaemonTcpHost: () => (boundListenTarget?.type === "tcp" ? boundListenTarget.host : null),
        serviceProxyPublicBaseUrl,
        onScriptsChanged: null,
      },
      input,
      serviceOptions,
    );
  };

  const createAgentCommandDependencies: CreateAgentCommandDependencies = {
    agentManager,
    agentStorage,
    logger,
    paseoHome: config.paseoHome,
    worktreesRoot: config.worktreesRoot,
    terminalManager,
    providerSnapshotManager,
    createPaseoWorktree: createPaseoWorktreeForTools,
    ensureWorkspaceForCreate: ensureWorkspaceForCreateAndBroadcastExternal,
  };
  const createAgent = (input: Parameters<typeof createAgentCommand>[1]) =>
    createAgentCommand(createAgentCommandDependencies, input);
  const archiveWorkspaceByIdExternal = (workspaceId: string, requestId: string) =>
    archiveByScope(
      {
        paseoHome: config.paseoHome,
        paseoWorktreesBaseRoot: config.worktreesRoot,
        github,
        workspaceGitService,
        agentManager,
        agentStorage,
        findWorkspaceIdForCwd: findWorkspaceIdForCwdExternal,
        listActiveWorkspaces: listActiveWorkspacesExternal,
        getWorkspace: (workspaceIdToGet) => workspaceRegistry.get(workspaceIdToGet),
        archiveWorkspaceRecord: archiveWorkspaceRecordExternal,
        emitWorkspaceUpdatesForWorkspaceIds: emitWorkspaceUpdatesExternal,
        markWorkspaceArchiving: markWorkspaceArchivingExternal,
        clearWorkspaceArchiving: clearWorkspaceArchivingExternal,
        killTerminalsForWorkspace: (workspaceIdToKill) =>
          killTerminalsForWorkspace({ terminalManager, sessionLogger: logger }, workspaceIdToKill),
        stopWorkspaceSetup: (workspaceIdToStop) => workspaceSetupRuntime.stop(workspaceIdToStop),
        assertWorkspaceAutomationAllowed: (guardedWorkspaceId) =>
          assertWorkspaceAutomationAllowedForWorkspace(workspaceRegistry, guardedWorkspaceId),
        sessionLogger: logger,
      },
      { scope: { kind: "workspace", workspaceId }, requestId },
    );
  const hubAgentLifecycle = new CreateAgentLifecycleDispatch({
    paseoHome: config.paseoHome,
    worktreesRoot: config.worktreesRoot,
    agentManager,
    agentStorage,
    github,
    workspaceGitService,
    createPaseoWorktreeWorkflow: createPaseoWorktreeForTools,
    archiveAgentForClose: (agentId) =>
      archiveAgentCommand({ agentManager, agentStorage, logger }, agentId),
    findWorkspaceIdForCwd: findWorkspaceIdForCwdExternal,
    listActiveWorkspaces: listActiveWorkspacesExternal,
    archiveWorkspaceRecord: archiveWorkspaceRecordExternal,
    emit: emitExternalSessionMessage,
    emitAgentRemove: async () => undefined,
    emitWorkspaceUpdatesForWorkspaceIds: emitWorkspaceUpdatesExternal,
    markWorkspaceArchiving: markWorkspaceArchivingExternal,
    clearWorkspaceArchiving: clearWorkspaceArchivingExternal,
    killTerminalsForWorkspace: (workspaceId) =>
      killTerminalsForWorkspace({ terminalManager, sessionLogger: logger }, workspaceId),
    logger,
  });
  const hubRelationships = new HubRelationshipController({
    paseoHome: config.paseoHome,
    hostname: getHostName(),
    serverId,
    daemonPublicKey: daemonKeyPair.publicKeyB64,
    logger,
    remote: dependencies.hubRelationshipRemote ?? new DirectHubRelationshipRemote(),
    clock: dependencies.hubRelationshipClock,
    retryPolicy: dependencies.hubRelationshipRetryPolicy,
    createDaemonId: dependencies.createHubDaemonId,
    attachSocket: async (socket, options) => {
      if (!wsServer) throw new Error("WebSocket server is not running");
      await wsServer.attachExternalSocket(
        socket,
        { transport: "hub", hubDaemonId: options.daemonId },
        {
          principalId: options.principalId,
          permissions: options.permissions,
          hubExecutionAgents: options.agents,
        },
        options.sessionProtocol === "legacy"
          ? {
              type: "hello",
              clientId: `hub:${options.daemonId}`,
              clientType: "hub",
              protocolVersion: 1,
            }
          : undefined,
      );
    },
    updateAttachedPermissions: (principalId, permissions) => {
      if (!wsServer) throw new Error("WebSocket server is not running");
      wsServer.updatePrincipalPermissions(principalId, permissions);
    },
    createExecutionAgents: (daemonId) =>
      new DaemonExecutions({
        daemonId,
        agentManager,
        agentStorage,
        createAgent,
        interruptAgent: (agentId) => cancelAgentRunCommand({ agentManager, logger }, agentId),
        archiveWorkspace: archiveWorkspaceByIdExternal,
        cleanupFailedCreate: (input) =>
          hubAgentLifecycle.cleanupCreatedWorktreeAfterFailedAgentCreate(input),
      }),
  });

  const createScheduleLocalWorkspaceExternal = async (input: {
    cwd: string;
    firstAgentContext: FirstAgentContext;
  }) => {
    const workspace = await workspaceProvisioning.createWorkspaceForDirectory(
      input.cwd,
      resolveFirstAgentPromptTitle(input.firstAgentContext),
    );
    workspaceAutoName.scheduleForDirectory({
      workspaceId: workspace.workspaceId,
      cwd: workspace.cwd,
      firstAgentContext: input.firstAgentContext,
    });
    await emitWorkspaceUpdatesExternal([workspace.workspaceId]);
    return workspace;
  };
  const createSchedulePaseoWorktreeExternal = async (input: {
    cwd: string;
    firstAgentContext: FirstAgentContext;
  }) => {
    const result = await createPaseoWorktreeForTools({
      cwd: input.cwd,
      firstAgentContext: input.firstAgentContext,
    });
    await emitWorkspaceUpdatesExternal([result.workspace.workspaceId]);
    return result;
  };
  const archiveScheduleWorkspaceExternal = async (workspaceId: string) => {
    await archiveByScope(
      {
        paseoHome: config.paseoHome,
        paseoWorktreesBaseRoot: config.worktreesRoot,
        github,
        workspaceGitService,
        agentManager,
        agentStorage,
        findWorkspaceIdForCwd: findWorkspaceIdForCwdExternal,
        listActiveWorkspaces: listActiveWorkspacesExternal,
        getWorkspace: (workspaceIdToGet) => workspaceRegistry.get(workspaceIdToGet),
        archiveWorkspaceRecord: archiveWorkspaceRecordExternal,
        emitWorkspaceUpdatesForWorkspaceIds: emitWorkspaceUpdatesExternal,
        markWorkspaceArchiving: markWorkspaceArchivingExternal,
        clearWorkspaceArchiving: clearWorkspaceArchivingExternal,
        killTerminalsForWorkspace: (workspaceIdToKill) =>
          killTerminalsForWorkspace(
            {
              terminalManager,
              sessionLogger: logger,
            },
            workspaceIdToKill,
          ),
        stopWorkspaceSetup: (workspaceIdToStop) => workspaceSetupRuntime.stop(workspaceIdToStop),
        assertWorkspaceAutomationAllowed: (guardedWorkspaceId) =>
          assertWorkspaceAutomationAllowedForWorkspace(workspaceRegistry, guardedWorkspaceId),
        sessionLogger: logger,
      },
      {
        scope: { kind: "workspace", workspaceId },
        requestId: "schedule-run-finish",
      },
    );
  };
  const scheduleService = new ScheduleService({
    updateAdmission,
    paseoHome: config.paseoHome,
    logger,
    agentManager,
    agentStorage,
    createAgent,
    createDirectoryWorkspace: createScheduleLocalWorkspaceExternal,
    createPaseoWorktreeWorkspace: createSchedulePaseoWorktreeExternal,
    archiveWorkspace: archiveScheduleWorkspaceExternal,
  });
  await scheduleService.start();

  agentManager.setAgentArchivedCallback(async (agentId) => {
    try {
      await scheduleService.completeForAgent(agentId);
    } catch (error) {
      logger.warn({ err: error, agentId }, "Failed to complete schedules for archived agent");
    }
  });
  logger.info({ elapsed: elapsed() }, "Schedule service initialized");
  logger.info({ elapsed: elapsed() }, "Loading persisted agent registry");
  // Startup loads persisted agent history once before restoring the registry.
  const persistedRecords = await agentStorage.listAll();
  logger.info(
    { elapsed: elapsed() },
    `Agent registry loaded (${persistedRecords.length} record${
      persistedRecords.length === 1 ? "" : "s"
    }); agents will initialize on demand`,
  );
  logger.info(
    "Voice mode configured for agent-scoped resume flow (no dedicated voice assistant provider)",
  );
  logger.info({ elapsed: elapsed() }, "Preparing voice and MCP runtime");

  const finishSubscriptions = createFinishSubscriptions({
    updateAdmission,
    store: createJsonFinishSubscriptionStore(config.paseoHome),
    serverId,
    logger,
    messages: () => {
      if (!wsServer) throw new Error("Daemon is not accepting agent messages");
      return wsServer.agentMessages;
    },
    callerIsActive: async (agentId) => {
      const record = await agentStorage.get(agentId);
      return record ? !record.archivedAt : Boolean(agentManager.getAgent(agentId));
    },
    ...createFinishObservation({
      agentManager,
      agentStorage,
      waitForResume: restartRecovery.waitForResume,
      serverId,
      logger,
      messages: () => {
        if (!wsServer) throw new Error("Daemon is not accepting agent messages");
        return wsServer.agentMessages;
      },
      hosts: () => {
        if (!wsServer) throw new Error("Daemon is not accepting host operations");
        return wsServer.toolHosts();
      },
    }),
  });

  await configureTaskFinalization(
    config.paseoHome,
    agentManager,
    workspaceRegistry,
    agentStorage,
    terminalManager,
    workspaceSetupRuntime,
    logger,
  );

  const idleRuntimeCleanup = createIdleRuntimeCleanup({
    enabled: daemonConfigStore.get().idleRuntimeCleanup !== false,
    runtimes: () => agentManager.getRuntimeCleanupCandidates(),
    isProtected: (agentId) =>
      finishSubscriptions.hasPendingForCaller(agentId) ||
      (wsServer?.agentMessages.hasPending(agentId) ?? false),
    logger,
  });

  const unsubscribeIdleRuntimeCleanup = connectIdleRuntimeCleanupConfig(
    daemonConfigStore,
    idleRuntimeCleanup,
  );

  const workspaceScripts = createWorkspaceScriptsService({
    serviceProxy,
    scriptRuntimeStore,
    terminalManager,
    workspaceRegistry,
    projectRegistry,
    workspaceRuntimeStore,
    getDaemonTcpPort: () => (boundListenTarget?.type === "tcp" ? boundListenTarget.port : null),
    getDaemonTcpHost: () => (boundListenTarget?.type === "tcp" ? boundListenTarget.host : null),
    serviceProxyPublicBaseUrl,
    resolveScriptHealth: (hostname) => scriptHealthMonitor.getHealthForHostname(hostname),
    logger,
    emit: (message) => wsServer?.broadcast(wrapSessionMessage(message)),
    publishStatusUpdate: (message) => wsServer?.publishScriptStatusUpdate(message),
    spawnWorkspaceScript,
    assertAutomationAllowed: (workspaceId) =>
      assertWorkspaceAutomationAllowedForWorkspace(workspaceRegistry, workspaceId),
    assertTaskRuntimeReady: (workspaceId, scriptName) =>
      assertManagedTaskRuntimeReady(workspaceRegistry, serverId, workspaceId, scriptName),
    getGlobalServicePorts: () => daemonConfigStore.readServicePorts(),
  });

  const createAgentToolHostDependencies = (
    runtime: PaseoToolRuntimeContext,
  ): PaseoToolHostDependencies => ({
    finishSubscriptions: () => finishSubscriptions,
    projectRetrospectives: () => {
      if (!wsServer) throw new Error("Daemon is not accepting project retrospective operations");
      return wsServer.projectRetrospectives;
    },
    projectLeadReports: () => {
      if (!wsServer) throw new Error("Daemon is not accepting Lead reports");
      return wsServer.projectLeadReports;
    },
    agentMessages: () => {
      if (!wsServer) throw new Error("Daemon is not accepting agent messages");
      return wsServer.agentMessages;
    },
    serverId,
    hosts: () => {
      if (!wsServer) throw new Error("Daemon is not accepting host operations");
      return wsServer.toolHosts();
    },
    agentManager,
    agentStorage,
    terminalManager,
    getDaemonTcpPort: () => (boundListenTarget?.type === "tcp" ? boundListenTarget.port : null),
    scheduleService,
    providerSnapshotManager,
    daemonConfigStore,
    github,
    workspaceGitService,
    findWorkspaceIdForCwd: findWorkspaceIdForCwdExternal,
    listActiveWorkspaces: listActiveWorkspacesExternal,
    archiveWorkspaceRecord: archiveWorkspaceRecordExternal,
    emitWorkspaceUpdatesForWorkspaceIds: emitWorkspaceUpdatesExternal,
    workspaceRegistry,
    projectRegistry,
    workspaceProvisioning,
    createDirectoryWorkspace: async (cwd, title, projectId, context) => {
      const workspace = await workspaceProvisioning.createWorkspaceForDirectory(
        cwd,
        title,
        projectId,
        context,
      );
      await emitWorkspaceUpdatesExternal([workspace.workspaceId]);
      return workspace;
    },
    workspaceScripts,
    markWorkspaceArchiving: markWorkspaceArchivingExternal,
    clearWorkspaceArchiving: clearWorkspaceArchivingExternal,
    ensureWorkspaceForCreate: createAgentCommandDependencies.ensureWorkspaceForCreate,
    createPaseoWorktree: createAgentCommandDependencies.createPaseoWorktree,
    browserToolsEnabled: browserToolsPolicy.isEnabled(),
    browserToolsBroker,
    paseoToolPolicy:
      runtime.paseoToolPolicy ??
      (runtime.callerAgentId ? agentManager.getPaseoToolPolicy(runtime.callerAgentId) : undefined),
    paseoHome: config.paseoHome,
    worktreesRoot: config.worktreesRoot,
    declareTaskCompletion: async (workspaceId, headSha, callerAgentId, review) => {
      if (!wsServer) throw new Error("Task completion service unavailable");
      return wsServer.declareTaskCompletion(workspaceId, headSha, callerAgentId, review);
    },
    callerAgentId: runtime.callerAgentId,
    agentCallerBound: runtime.agentCallerBound,
    listLeadUsageReports: (agentId) =>
      daemonConfigStore.get().usage?.enabled === false
        ? Promise.resolve([])
        : pluginRuntime.listUsageReports({ agentId }),
    ensureTaskDependencies: (agentId, signal) => {
      if (!wsServer) throw new Error("Task dependency setup is unavailable");
      return wsServer.ensureTaskDependencies(agentId, signal);
    },
    enableVoiceTools: runtime.enableVoiceTools,
    voiceOnly: runtime.voiceOnly,
    resolveSpeakHandler: (agentId) => wsServer?.resolveVoiceSpeakHandler(agentId) ?? null,
    resolveCallerContext: (agentId) => wsServer?.resolveVoiceCallerContext(agentId) ?? null,
    logger,
  });
  const createAgentToolCatalog = (runtime: PaseoToolRuntimeContext) =>
    createPaseoToolCatalog(createAgentToolHostDependencies(runtime));
  const setAgentProviderToolsEnabled = (enabled: boolean) => {
    agentProviderRuntime.setPaseoToolCatalog(
      enabled ? createPaseoAgentToolManifest(createAgentToolHostDependencies({})) : null,
    );
  };
  agentManager.setPaseoToolCatalogFactory(createAgentToolCatalog);
  agentManager.setPaseoToolsEnabled(config.mcpInjectIntoAgents !== false);
  setAgentProviderToolsEnabled(config.mcpEnabled !== false && config.mcpInjectIntoAgents !== false);

  let mcpEnabled = config.mcpEnabled ?? true;
  let agentMcpBaseUrl: string | null = null;
  {
    const agentMcpRoute = "/mcp/agents";

    const createAgentMcpSession = async (callerAgentId?: string, agentCallerBound = false) => {
      const agentMcpServer = await createAgentMcpServer(
        createAgentToolHostDependencies({
          callerAgentId,
          agentCallerBound,
          paseoToolPolicy: callerAgentId
            ? agentManager.getPaseoToolPolicy(callerAgentId)
            : undefined,
        }),
      );

      // Stateless mode: each HTTP request builds a fresh server + transport that is
      // torn down when the response closes, so no per-session state is retained between
      // requests. The agent control plane only lists and calls tools, neither of which
      // needs cross-request state, so sessions would only pin memory for the life of the
      // daemon (agents that exit without a clean DELETE never get reaped).
      const transport = new StreamableHTTPServerTransport({
        sessionIdGenerator: undefined,
        // NOTE: We enforce a Vite-like host allowlist at the app/websocket layer.
        // StreamableHTTPServerTransport's built-in check requires exact Host header matches.
        enableDnsRebindingProtection: false,
      });
      Object.assign(transport, {
        onerror: (err: Error) => {
          logger.error({ err }, "Agent MCP transport error");
        },
      });

      await agentMcpServer.connect(transport);
      return { server: agentMcpServer, transport };
    };

    const runAgentMcpRequest = async (
      req: express.Request,
      res: express.Response,
    ): Promise<void> => {
      if (!mcpEnabled) {
        res.status(404).json({ error: "Agent MCP endpoint disabled" });
        return;
      }
      // This route is exempt from the global daemon-password middleware, so it
      // authenticates here using the injected capability token (or a valid
      // daemon password). Without this, a password-protected daemon would be
      // wide open on its agent control plane.
      const callerQuery = req.query.callerAgentId;
      const authorizationHeader = req.header("authorization");
      const agentCallerBound = agentMcpCallerBinding.verifies(callerQuery, authorizationHeader);
      if (
        !agentCallerBound &&
        !(await isAgentMcpRequestAuthorized({
          password: config.auth?.password,
          capabilityToken: agentMcpAuthToken,
          authorizationHeader,
        }))
      ) {
        res.status(401).json({ error: "Unauthorized" });
        return;
      }
      if (config.mcpDebug) {
        logger.debug(
          {
            method: req.method,
            url: req.originalUrl,
            sessionId: req.header("mcp-session-id"),
            authorization: req.header("authorization") ? MCP_DEBUG_SECRET : undefined,
            body: describeMcpDebugPayload(req.body),
          },
          "Agent MCP request",
        );
      }
      try {
        // Stateless: GET (standalone SSE) and DELETE (session termination) have no
        // meaning without sessions. The MCP client tolerates 405 on the GET stream
        // and never issues a DELETE because it is never handed a session id.
        if (req.method !== "POST") {
          res.status(405).json({
            jsonrpc: "2.0",
            error: {
              code: -32000,
              message: "Method not allowed",
            },
            id: null,
          });
          return;
        }
        let callerAgentId: string | undefined;
        if (typeof callerQuery === "string") {
          callerAgentId = callerQuery;
        } else if (Array.isArray(callerQuery) && typeof callerQuery[0] === "string") {
          callerAgentId = callerQuery[0]; // Legacy tools only; ambiguous requests are never bound.
        }
        const { server, transport } = await createAgentMcpSession(callerAgentId, agentCallerBound);
        res.on("close", () => {
          void transport.close();
          void server.close();
        });

        await transport.handleRequest(
          req as unknown as IncomingMessage,
          res as unknown as ServerResponse,
          req.body,
        );
      } catch (err) {
        logger.error({ err }, "Failed to handle Agent MCP request");
        if (!res.headersSent) {
          res.status(500).json({
            jsonrpc: "2.0",
            error: {
              code: -32603,
              message: "Internal MCP server error",
            },
            id: null,
          });
        }
      }
    };

    const handleAgentMcpRequest: express.RequestHandler = (req, res) => {
      void runAgentMcpRequest(req, res);
    };

    app.post(agentMcpRoute, handleAgentMcpRequest);
    app.get(agentMcpRoute, handleAgentMcpRequest);
    app.delete(agentMcpRoute, handleAgentMcpRequest);
    logger.info({ route: agentMcpRoute, enabled: mcpEnabled }, "Agent MCP route mounted");
  }

  logger.info({ elapsed: elapsed() }, "Bootstrap complete, ready to start listening");

  async function trustedServiceWorkspace(id: string) {
    const workspace = await workspaceRegistry?.get(id);
    if (!workspace || workspace.archivedAt || !workspaceRegistry) return null;
    await assertWorkspaceAutomationAllowedForWorkspace(workspaceRegistry, id);
    return workspace;
  }

  async function relaunchCheckpointedServices(
    services: Parameters<typeof restartCheckpointedWorkspaceServices>[0]["services"],
    isStillEligible?: () => boolean,
  ) {
    if (!retainedWorkspaceServices) return;
    await restartCheckpointedWorkspaceServices({
      services,
      receipts: retainedWorkspaceServices,
      terminalManager,
      runtime: scriptRuntimeStore,
      resolveTrustedWorkspace: trustedServiceWorkspace,
      currentPublicBaseUrl: serviceProxyPublicBaseUrl,
      isStillEligible,
      launch: (receipt) => workspaceScripts.launch(receipt, receipt),
      onUnavailable: () => logger.warn("Checkpointed managed service could not be restarted"),
    });
  }

  async function restoreCheckpointedServices() {
    if (!serviceRestartCheckpoint || !retainedWorkspaceServices) return;
    try {
      const supervisor = await getPidLockInfo(config.paseoHome);
      if (process.send && supervisor?.pid === process.ppid)
        await relaunchCheckpointedServices(await serviceRestartCheckpoint.consume(supervisor));
    } catch {
      logger.warn("Managed service restart checkpoint unavailable");
    }
  }

  async function captureServiceRestartCheckpoint(enabled?: boolean) {
    if (!enabled || !serviceRestartCheckpoint || !retainedWorkspaceServices) return;
    try {
      const supervisor = await getPidLockInfo(config.paseoHome);
      if (process.send && supervisor?.pid === process.ppid) {
        await serviceRestartCheckpoint.capture({
          supervisor,
          receipts: retainedWorkspaceServices,
          terminalManager,
          runtime: scriptRuntimeStore,
        });
      }
    } catch {
      logger.warn("Could not record managed services for restart");
    }
  }

  const start = async () => {
    let mainStarted = false;
    try {
      localCredential = await writeLocalCredential(config.paseoHome);
      if (serviceProxyListenTarget) {
        const boundServiceProxyTarget = await serviceProxy.startStandalone({
          listenTarget: serviceProxyListenTarget,
        });
        serviceProxyListenTarget = boundServiceProxyTarget;
        logger.info(
          {
            listen: formatListenTarget(serviceProxyListenTarget),
            publicBaseUrl: serviceProxyPublicBaseUrl,
            elapsed: elapsed(),
          },
          "Service proxy listening",
        );
      }

      // Start main HTTP server
      await new Promise<void>((resolve, reject) => {
        const onError = (err: Error) => {
          httpServer.off("listening", onListening);
          reject(err);
        };
        const onListening = () => {
          httpServer.off("error", onError);
          mainStarted = true;
          const logAndResolve = async () => {
            boundListenTarget = resolveBoundListenTarget(listenTarget, httpServer);
            const mcpBaseUrl = createAgentMcpBaseUrl(boundListenTarget);
            agentMcpBaseUrl =
              !mcpEnabled || config.mcpInjectIntoAgents === false ? null : mcpBaseUrl;
            agentManager.setMcpBaseUrl(agentMcpBaseUrl);
            agentManager.setPaseoToolsEnabled(mcpEnabled && config.mcpInjectIntoAgents !== false);
            daemonConfigStore.onFieldChange("mcp.enabled", (value) => {
              mcpEnabled = value !== false;
              const inject = daemonConfigStore.get().mcp.injectIntoAgents !== false;
              agentManager.setMcpBaseUrl(mcpEnabled && inject ? mcpBaseUrl : null);
              agentManager.setPaseoToolsEnabled(mcpEnabled && inject);
              setAgentProviderToolsEnabled(mcpEnabled && inject);
            });
            daemonConfigStore.onFieldChange("mcp.injectIntoAgents", (value) => {
              agentManager.setMcpBaseUrl(mcpEnabled && value ? mcpBaseUrl : null);
              agentManager.setPaseoToolsEnabled(mcpEnabled && value !== false);
              setAgentProviderToolsEnabled(mcpEnabled && value !== false);
            });
            daemonConfigStore.onFieldChange("leadPersona", (value) => {
              agentManager.setLeadPersona(typeof value === "string" ? value : undefined);
            });
            daemonConfigStore.onFieldChange("appendSystemPrompt", (value) => {
              agentManager.setAppendSystemPrompt(typeof value === "string" ? value : "");
            });
            const relayEnabled = config.relayEnabled ?? true;
            const relayEndpoint = config.relayEndpoint ?? "relay.paseo.sh:443";
            const relayPublicEndpoint = config.relayPublicEndpoint ?? relayEndpoint;
            const relayUseTls = config.relayUseTls ?? relayEndpoint === "relay.paseo.sh:443";
            const relayPublicUseTls = config.relayPublicUseTls ?? relayUseTls;
            if (boundListenTarget.type === "tcp") {
              logger.info(
                {
                  host: boundListenTarget.host,
                  port: boundListenTarget.port,
                  authRequired: !!config.auth?.password,
                  elapsed: elapsed(),
                },
                `Server listening on http://${boundListenTarget.host}:${boundListenTarget.port}`,
              );
            } else {
              logger.info(
                {
                  path: boundListenTarget.path,
                  authRequired: !!config.auth?.password,
                  elapsed: elapsed(),
                },
                `Server listening on ${boundListenTarget.path}`,
              );
            }
            if (config.auth?.password) {
              logger.info("Daemon password authentication enabled");
            }

            const installedOwnerStorage = await resolveOfficialOwnerStorage({
              desktopManaged: config.desktopManaged,
              hasRetainedWorkspaceWriters: Boolean(terminalManager.countRetainedWorkspaceWriters),
              home: config.paseoHome,
              hostId: serverId,
              version: daemonVersion,
            });
            wsServer = new VoiceAssistantWebSocketServer(
              httpServer,
              logger,
              serverId,
              agentManager,
              agentStorage,
              downloadTokenStore,
              config.paseoHome,
              daemonConfigStore,
              mcpBaseUrl,
              {
                getAllowedOrigins: () => allowedOrigins,
                getHostnames: () => configuredHostnames,
                daemonStatusRpc: dependencies.serverFeatureOverrides?.daemonStatusRpc,
                relayConfig: dependencies.serverFeatureOverrides?.relayConfig,
                startPaused: true,
                isolatedOwnerStorageProjectIds: dependencies.isolatedOwnerStorageProjectIds,
                installedOwnerStorage,
                nativeDesktopOwnerStorage:
                  process.platform === "darwin" &&
                  config.desktopManaged === true &&
                  Boolean(terminalManager.countRetainedWorkspaceWriters),
              },
              workspaceAutoName,
              workspaceRuntimeStore,
              daemonAuth,
              speechService,
              terminalManager,
              {
                finalTimeoutMs: config.dictationFinalTimeoutMs,
              },
              daemonVersion,
              (intent) => {
                try {
                  config.onLifecycleIntent?.(intent);
                } catch (error) {
                  logger.error({ err: error, intent }, "Failed to handle daemon lifecycle intent");
                }
              },
              projectRegistry,
              workspaceRegistry,
              scheduleService,
              checkoutDiffManager,
              serviceProxy,
              scriptRuntimeStore,
              handleBranchChange,
              () => (boundListenTarget?.type === "tcp" ? boundListenTarget.port : null),
              () => (boundListenTarget?.type === "tcp" ? boundListenTarget.host : null),
              (hostname) => scriptHealthMonitor.getHealthForHostname(hostname),
              workspaceGitService,
              github,
              config.pushNotificationSender,
              providerSnapshotManager,
              {
                listen: formatListenTarget(boundListenTarget ?? listenTarget),
                worktreesRoot: config.worktreesRoot,
                get appBaseUrl() {
                  return appBaseUrl;
                },
                desktopManaged: config.desktopManaged === true,
                getRelayConfig: () => ({
                  ...(relayRuntime?.getConfig() ?? {
                    enabled: daemonConfigStore.get().relay?.enabled ?? relayEnabled,
                    endpoint: relayEndpoint,
                    publicEndpoint: relayPublicEndpoint,
                    useTls: relayUseTls,
                    publicUseTls: relayPublicUseTls,
                  }),
                  requireProtectedSecurity:
                    daemonConfigStore.get().relay?.requireProtectedSecurity === true,
                }),
              },
              serviceProxyPublicBaseUrl,
              browserToolsBroker,
              hubRelationships,
              workspaceSetupRuntime,
              pluginRuntime,
              orchestrationSkills,
              workspaceLabelService,
            );
            wsServer.hasPendingTaskDelivery = (id) => finishSubscriptions.hasPendingForAgent(id);
            pluginRuntime.bindPaseoSessionHost(wsServer);
            await pluginRuntime.start();
            providerSnapshotManager.settlePluginProviders();
            restartRecovery.resumePending();
            await finishSubscriptions.start();
            await restoreCheckpointedServices();
            wsServer.beginAcceptingConnections();
            void wsServer.recoverContextMessages(restartRecovery.waitForResume).catch((err) => {
              logger.warn({ err }, "Unable to recover queued context messages");
            });
            const relaySecurityLogger = logger.child({
              module: "relay-security",
            });
            relayRuntime = createRelayRuntime({
              config: {
                enabled: relayEnabled,
                endpoint: relayEndpoint,
                publicEndpoint: relayPublicEndpoint,
                useTls: relayUseTls,
                publicUseTls: relayPublicUseTls,
              },
              logger,
              attachSocket: (ws, metadata) =>
                admitSecuredRelaySocket(
                  ws,
                  {
                    daemonKeyPair: daemonKeyPair.keyPair,
                    logger: relaySecurityLogger,
                    requireProtectedMode: () =>
                      daemonConfigStore.get().relay?.requireProtectedSecurity === true,
                  },
                  async (secured) => {
                    if (!wsServer) throw new Error("WebSocket server is not ready");
                    await wsServer.attachExternalSocket(secured.socket, {
                      ...metadata,
                      transport: "relay",
                      securityMode: secured.securityMode,
                    });
                  },
                ),
              serverId,
            });
            daemonConfigStore.onFieldChange("relay.enabled", (value) => {
              relayRuntime?.setEnabled(value === true);
            });
            await hubRelationships.start();
          };

          logAndResolve().then(resolve, reject);
        };
        httpServer.once("error", onError);
        httpServer.once("listening", onListening);

        if (listenTarget.type === "tcp") {
          httpServer.listen(listenTarget.port, listenTarget.host);
        } else {
          if (listenTarget.type === "socket" && existsSync(listenTarget.path)) {
            unlinkSync(listenTarget.path);
          }
          httpServer.listen(listenTarget.path);
        }
      });

      // Start speech service after listening so synchronous Sherpa native
      // model loading doesn't block the server from accepting connections.
      speechService.start();
      scriptHealthMonitor.start();
      const installedUpdate =
        process.env.PASEO_INSTALLED_UPDATE_CONTROL === "1" && Boolean(config.onLifecycleIntent);
      const updateDirectory = installedUpdate
        ? path.join(homedir(), ".paseo-installed", "update-control")
        : process.env.PASEO_DEV_UPDATE_DAEMON_CONTROL;
      if (updateDirectory) {
        const lock = await getPidLockInfo(config.paseoHome);
        if (!lock) throw new Error("Update control requires an owned daemon PID lock");
        const generation = randomUUID();
        const instance = {
          pid: lock.pid,
          startedAt: lock.startedAt,
          hostname: lock.hostname,
          uid: lock.uid,
          bootId: lock.bootId ?? null,
        };
        const daemonIdentity = JSON.stringify({
          ...instance,
          workerPid: process.pid,
          generation,
        });
        const updateIdentity = {
          uid: lock.uid,
          home: config.paseoHome,
          serverId,
          pid: lock.pid,
          startedAt: lock.startedAt,
          listen: formatListenTarget(listenTarget) ?? "",
          version: daemonVersion,
        };
        const installedServiceCheckpoint =
          retainedWorkspaceServices && installedUpdate
            ? createWorkspaceServiceRestartCheckpoint(config.paseoHome, "installed")
            : null;
        const quiescence = createUpdateQuiescence({
          identity: () => daemonIdentity,
          fence: updateAdmission,
          runtimes: () => agentManager.getRuntimeCleanupCandidates(),
          missingIngressCoverage: () => [],
          blockers: (mode) => [
            ...scheduleService.getUpdateBlockers(),
            ...finishSubscriptions.getUpdateBlockers(mode),
            ...(wsServer?.agentMessages.getUpdateBlockers() ?? []),
            ...pluginRuntime.getUpdateBlockers(),
            ...(wsServer?.listSessions().flatMap((session) => session.getUpdateBlockers()) ?? []),
            ...(browserToolsBroker.getPendingRequestCount() ? ["browser requests pending"] : []),
          ],
          prepareDaemon: async (assertCurrent, ticket) => {
            assertCurrent();
            restartRecovery.beginInstalledUpdate(ticket.candidateDigest);
            await prepareLeadOwnedRunsForInstalledUpdate(
              {
                serverId,
                manager: agentManager,
                getStored: (id) => agentStorage.get(id),
                checkpointLeads: (ids) => restartRecovery.checkpointLeadsForInstalledUpdate(ids),
              },
              assertCurrent,
            );
            await assertCurrentUpdateInstance();
            assertCurrent();
            await finishSubscriptions.prepareForInstalledUpdate();
            assertCurrent();
          },
          releaseDaemonPreparation: () => {
            restartRecovery.abandonInstalledUpdate();
            finishSubscriptions.resumeAfterInstalledUpdateAbort();
          },
          stop: async () => {
            if (!installedUpdate || !config.onLifecycleIntent)
              throw new UpdateBlocked("Installed update lifecycle unavailable");
            await restartRecovery.sealInstalledUpdateLeads().catch((error) => {
              logger.warn({ error }, "Could not checkpoint eligible leads for installed restart");
            });
            config.onLifecycleIntent({
              type: "shutdown",
              clientId: "installed-update",
              requestId: randomUUID(),
              reason: "verified installed update",
              keepTerminals: true,
            });
          },
        });
        releaseUpdateLease = () => quiescence.dispose();
        const bindingSchema = z
          .object({
            mode: z.enum(["renderer", "daemon"]),
            daemonIdentity: z.string(),
            candidateDigest: z.string().regex(/^[a-f0-9]{64}$/),
          })
          .strict();
        const ticketSchema = bindingSchema
          .extend({
            token: z.string().uuid(),
            expiresAt: z.number().finite(),
            epoch: z.number().int().nonnegative(),
          })
          .strict();
        const assertCurrentUpdateInstance = async () => {
          const current = await getPidLockInfo(config.paseoHome);
          if (
            !current ||
            current.pid !== instance.pid ||
            current.startedAt !== instance.startedAt ||
            current.uid !== instance.uid ||
            current.hostname !== instance.hostname ||
            (current.bootId ?? null) !== instance.bootId
          )
            throw new UpdateBlocked("Daemon instance changed");
        };
        const controlOptions: Parameters<typeof startUpdateControl>[0] = {
          directory: updateDirectory,
          descriptor: {
            version: 1,
            daemonIdentity,
            generation,
            workerPid: process.pid,
            serverId,
            instance,
            capabilities: {
              rendererLease: true,
              daemonCommit: installedUpdate,
              managedDependencyRetirement: Boolean(
                process.env.PASEO_MANAGED_DEPENDENCY_REGISTRY &&
                process.env.PASEO_WORKTREE_SETUP_HELPER,
              ),
            },
            ttlMs: 15_000,
          },
          handle: async (request) => {
            await assertCurrentUpdateInstance();
            if (request.operation === "reclaimDependencies") {
              const registry = process.env.PASEO_MANAGED_DEPENDENCY_REGISTRY;
              const helper = process.env.PASEO_WORKTREE_SETUP_HELPER;
              if (!registry || !helper)
                throw new UpdateBlocked("Managed dependency retirement unavailable");
              return reclaimManagedDependencies(
                {
                  daemonIdentity: request.daemonIdentity,
                  registryId: request.registryId,
                  evidence: request.evidence,
                },
                {
                  daemonIdentity,
                  registry,
                  prepare: await loadManagedDetachHelper(helper),
                  quiescence,
                  assertNoTerminals: () => {
                    if (
                      terminalManager.getUnavailableError?.() ||
                      terminalManager.listDirectories().length
                    )
                      throw new UpdateBlocked(
                        "Maintenance requires an available worker with no terminals",
                      );
                  },
                  onPurgeError: (error) =>
                    logger.warn({ error }, "Retired dependency purge remains pending"),
                },
              );
            }
            if (request.operation === "prepare") {
              const binding = bindingSchema.parse(request.binding) as UpdateBinding;
              if (binding.mode === "daemon") {
                if (!installedUpdate)
                  throw new UpdateBlocked("Installed update lifecycle unavailable");
                await verifyInstalledUpdateApproval({
                  userHome: homedir(),
                  current: {
                    uid: lock.uid,
                    home: config.paseoHome,
                    serverId,
                    pid: lock.pid,
                    startedAt: lock.startedAt,
                    listen: formatListenTarget(listenTarget) ?? "",
                    version: daemonVersion,
                  },
                  candidateDigest: binding.candidateDigest,
                  requireHold: false,
                });
              }
              return quiescence.prepare(binding);
            }
            const ticket = ticketSchema.parse(request.ticket) as UpdateTicket;
            if (ticket.mode === "daemon" && !installedUpdate)
              throw new UpdateBlocked("Installed update lifecycle unavailable");
            if (request.operation === "inspect") return quiescence.inspect(ticket);
            if (request.operation === "renew") return quiescence.renew(ticket);
            if (request.operation === "abort") {
              quiescence.abort(ticket);
              return { released: true };
            }
            if (ticket.mode === "daemon") {
              return quiescence.commitToShutdown(ticket, async () => {
                const approval = await verifyInstalledUpdateApproval({
                  userHome: homedir(),
                  current: updateIdentity,
                  candidateDigest: ticket.candidateDigest,
                  requireHold: true,
                });
                // Take the optional checkpoint before the last quiescence probe.
                // The normal installed stop callback remains immediate and unchanged.
                if (installedServiceCheckpoint && retainedWorkspaceServices) {
                  try {
                    await installedServiceCheckpoint.capture({
                      supervisor: updateIdentity,
                      installed: approval,
                      receipts: retainedWorkspaceServices,
                      terminalManager,
                      runtime: scriptRuntimeStore,
                    });
                  } catch {
                    logger.warn("Could not record managed services for installed update");
                  }
                }
              });
            }
            return quiescence.commit(ticket);
          },
        };
        const publishControl = (publication?: UpdateControlPublication) =>
          startUpdateControl({ ...controlOptions, publication });
        if (installedUpdate) {
          updateControl = observeInstalledUpdateControl({
            userHome: homedir(),
            expected: {
              uid: instance.uid,
              home: config.paseoHome,
              serverId,
              pid: instance.pid,
              startedAt: instance.startedAt,
              listen: formatListenTarget(listenTarget) ?? "",
              version: daemonVersion,
            },
            ownsInstance: async () => {
              try {
                await assertCurrentUpdateInstance();
                return true;
              } catch {
                return false;
              }
            },
            publish: publishControl,
            onError: () => logger.warn("Installed update control publication deferred"),
          });
          if (restartRecovery.hasInstalledCandidates()) {
            // Desktop finalization is allowed to occur after this daemon reports
            // ready. Do not make daemon startup depend on that acknowledgement.
            const expiration = AbortSignal.timeout(60_000);
            let probing = false;
            async function restoreUpdateLeads() {
              if (probing || expiration.aborted) return;
              probing = true;
              const release = updateAdmission.enter();
              try {
                if (!release) return;
                await assertCurrentUpdateInstance();
                const approval = await readFinalizedInstalledServiceRestart(
                  homedir(),
                  updateIdentity,
                );
                if (expiration.aborted) return;
                clearInterval(timer);
                await restartRecovery.finishInstalledCandidates(
                  approval.candidateDigest,
                  assertCurrentUpdateInstance,
                );
              } catch {
                // A precommit veto, older process, or unrelated restart does not own this checkpoint.
              } finally {
                release?.();
                probing = false;
                if (expiration.aborted)
                  await restartRecovery.finishInstalledCandidates(null, async () => {});
              }
            }
            const timer = setInterval(() => void restoreUpdateLeads(), 1500);
            timer.unref();
            expiration.addEventListener(
              "abort",
              () => {
                clearInterval(timer);
                if (!probing) void restartRecovery.finishInstalledCandidates(null, async () => {});
              },
              { once: true },
            );
            void restoreUpdateLeads();
          }
          if (
            installedServiceCheckpoint &&
            (await installedServiceCheckpoint.hasPending().catch(() => false))
          ) {
            const installationPoll = AbortSignal.timeout(5 * 60_000);
            let running = false;
            let canceled = false;
            const checkpoint = installedServiceCheckpoint;
            const retention = retainedWorkspaceServices;
            const isActive = () => !canceled && !installationPoll.aborted;
            function publishPending(receipts: readonly RetainedWorkspaceService[]) {
              for (const [workspaceId, cwd] of scriptRuntimeStore.replaceRestorePending(receipts))
                void workspaceScripts.emitStatusUpdate(workspaceId, cwd);
            }
            async function tryRestore() {
              if (running || !isActive() || !retention) return;
              running = true;
              let pendingIsVerified = false;
              const release = updateAdmission.enter();
              async function showPending(
                authority: Awaited<ReturnType<typeof readFinalizedInstalledServiceRestart>>,
              ) {
                const receipts = await checkpoint.peekInstalled(updateIdentity, authority);
                const eligible = await filterPendingWorkspaceServiceRestores(receipts, {
                  receipts: retention!,
                  terminalManager,
                  runtime: scriptRuntimeStore,
                  resolveTrustedWorkspace: trustedServiceWorkspace,
                  currentPublicBaseUrl: serviceProxyPublicBaseUrl,
                });
                if (isActive()) {
                  publishPending(eligible);
                  pendingIsVerified = true;
                }
              }
              try {
                if (!release || !(await checkpoint.hasPending())) return;
                await assertCurrentUpdateInstance();
                const active = await readActiveInstalledServiceRestartForReadiness(
                  homedir(),
                  updateIdentity,
                ).catch(() => null);
                if (active) await showPending(active);
                const revision = await readInstalledAppliedRevision(homedir(), updateIdentity);
                const approval = await readFinalizedInstalledServiceRestart(
                  homedir(),
                  updateIdentity,
                );
                if (approval.capability.nextRevision !== revision || !isActive()) return;
                await assertCurrentUpdateInstance();
                if (!pendingIsVerified) await showPending(approval);
                if (!isActive()) return;
                const services = await checkpoint.consume(updateIdentity, approval);
                pendingIsVerified = false;
                if (isActive()) await relaunchCheckpointedServices(services, isActive);
                clearInterval(timer);
              } catch {
                // Readiness is never authority to launch before finalization.
              } finally {
                if (!pendingIsVerified || !isActive()) publishPending([]);
                release?.();
                running = false;
              }
            }
            const timer = setInterval(() => void tryRestore(), 1500);
            timer.unref();
            cancelInstalledServiceRestart = () => {
              canceled = true;
              clearInterval(timer);
              publishPending([]);
            };
            installationPoll.addEventListener("abort", cancelInstalledServiceRestart, {
              once: true,
            });
            void tryRestore();
          }
        } else updateControl = await publishControl();
      }
    } catch (error) {
      localCredential = null;
      await deleteLocalCredential(config.paseoHome);
      unsubscribePluginProviders();
      unsubscribePluginSessionChanges();
      unsubscribeUsageAccounts();
      await pluginRuntime.stopAllPlugins().catch(() => undefined);
      await serviceProxy.stopStandalone().catch(() => undefined);
      await agentProviderRuntime.shutdown().catch(() => undefined);
      if (mainStarted) {
        httpServer.closeAllConnections();
        await new Promise<void>((resolve) => httpServer.close(() => resolve()));
      }
      throw error;
    }
  };

  const shutdownQuiescence = createShutdownQuiescenceTracker();
  const stopInternal = async (options?: {
    keepTerminals?: boolean;
    restartManagedServices?: boolean;
  }) => {
    cancelInstalledServiceRestart?.();
    releaseUpdateLease?.();
    await updateControl?.close();
    const keepTerminals = options?.keepTerminals === true;
    let terminalShutdownError: unknown = null;
    localCredential = null;
    await deleteLocalCredential(config.paseoHome);
    // Stop tracking plugin provider registrations before anything tears plugins
    // down, so plugin shutdown cannot withdraw a provider from under an agent
    // that is still open. Plugins themselves are stopped once every session
    // they serve has been closed, further down.
    unsubscribePluginProviders();
    unsubscribePluginSessionChanges();
    unsubscribeUsageAccounts();
    await hubRelationships.stop();
    await workspaceReconciliation.close();
    scriptHealthMonitor.stop();
    unsubscribeIdleRuntimeCleanup();
    await idleRuntimeCleanup.close();
    // Freeze both ingress and registration before taking the agent closure snapshot.
    wsServer?.prepareForShutdown();
    await finishSubscriptions.close();
    await wsServer?.agentMessages.close();
    agentManager.prepareForShutdown();
    await restartRecovery.captureRunningAgents();
    await closeAllAgents(logger, agentManager);
    await withTimeout({
      promise: pluginRuntime.drainEvents(),
      timeoutMs: AGENT_CLOSE_TIMEOUT_MS,
      label: "drain plugin lifecycle events",
    }).catch((error) => {
      shutdownQuiescence.failure("plugin-lifecycle-events");
      logger.warn({ err: error }, "Plugin lifecycle events did not finish");
    });
    await agentManager
      .flushForShutdown()
      .catch(() => shutdownQuiescence.failure("agent-manager-flush"));
    detachAgentStoragePersistence();
    await agentStorage.flush().catch(() => shutdownQuiescence.failure("agent-storage-flush"));
    await agentProviderRuntime.shutdown();
    await pluginRuntime.stopAllPlugins();
    try {
      if (keepTerminals) {
        await captureServiceRestartCheckpoint(options?.restartManagedServices);
        await terminalManager.detach();
        logger.info("Terminals left running for the next daemon");
      } else {
        await terminalManager.closeTerminals();
      }
    } catch (error) {
      // Finish the rest of the shutdown, then report it: the supervisor and `daemon stop`
      // retry the cleanup from the record the reaper kept.
      terminalShutdownError = error;
      logger.error({ err: error }, "Terminal shutdown failed");
    }
    await speechService.stop();
    await scheduleService.stop().catch(() => shutdownQuiescence.failure("schedule-stop"));
    await relayRuntime?.stop().catch(() => shutdownQuiescence.failure("relay-stop"));
    if (wsServer) {
      await wsServer.close();
    }
    await serviceProxy.stopStandalone();
    // Force-drop remaining sockets so httpServer.close() resolves promptly.
    // We've already closed wsServer (which sent ws-layer close frames) and
    // stopped every other service, so anything still attached is a TCP
    // socket whose higher-level shutdown hasn't fully released it (e.g.
    // upgraded WS sockets in the closing handshake, or HTTP keep-alive
    // sockets in CLOSE_WAIT). closeIdleConnections() does not catch
    // upgraded sockets, so we use closeAllConnections() here.
    httpServer.closeAllConnections();
    await new Promise<void>((resolve) => {
      httpServer.close(() => resolve());
    });
    // Clean up socket files
    if (listenTarget.type === "socket" && existsSync(listenTarget.path)) {
      unlinkSync(listenTarget.path);
    }
    if (terminalShutdownError) {
      throw terminalShutdownError;
    }
  };

  // Coalesce concurrent shutdown calls; preserve any rejected outcome and evidence.
  let stopPromise: Promise<void> | null = null;
  const stop = (options?: {
    keepTerminals?: boolean;
    restartManagedServices?: boolean;
  }): Promise<void> => {
    if (!stopPromise) {
      // Synchronous boundary before stopInternal yields or disposes its lease.
      updateAdmission.sealForShutdown();
      shutdownQuiescence.begin();
      stopPromise = stopInternal(options).then(
        () => {
          return shutdownQuiescence.finish(true);
        },
        (error) => {
          shutdownQuiescence.failure("stop-rejected");
          shutdownQuiescence.finish(false);
          throw error;
        },
      );
    }
    return stopPromise;
  };

  return {
    getShutdownQuiescence: () => shutdownQuiescence.snapshot(),
    config,
    agentManager,
    agentStorage,
    terminalManager,
    serviceProxy,
    scriptRuntimeStore,
    browserToolsBroker,
    start,
    stop,
    getListenTarget: () => boundListenTarget,
    getServerId: () => serverId,
  };
}

/**
 * Closing an agent asks its provider to close the session and waits for the
 * answer. A provider that never answers must not hold the daemon open, so a
 * close that outlives this deadline is abandoned; `agentProviderRuntime`
 * shutdown runs next and rejects the request that was still pending.
 */
const AGENT_CLOSE_TIMEOUT_MS = 5_000;

async function closeAllAgents(logger: Logger, agentManager: AgentManager): Promise<void> {
  const agents = agentManager.listAgents({ includeInternal: true });
  await Promise.all(
    agents.map(async (agent) => {
      try {
        await withTimeout({
          promise: agentManager.closeAgent(agent.id),
          timeoutMs: AGENT_CLOSE_TIMEOUT_MS,
          label: `close agent ${agent.id}`,
        });
      } catch (err) {
        logger.error({ err, agentId: agent.id }, "Failed to close agent");
      }
    }),
  );
}

export function connectIdleRuntimeCleanupConfig(
  store: DaemonConfigStore,
  cleanup: Pick<ReturnType<typeof createIdleRuntimeCleanup>, "setEnabled">,
): () => void {
  cleanup.setEnabled(store.get().idleRuntimeCleanup !== false);
  return store.onFieldChange("idleRuntimeCleanup", (value) => cleanup.setEnabled(value !== false));
}
