import { RegistryIndex, agentStorageSchema, workspaceRegistrySchema } from "./registry-index.js";
import { packagedEmbedder } from "./agent/local-embeddings.js";
import { projectGitRoots } from "./agent/project-git-roots.js";
import { createProductGapRelay, watchProductGapRoute } from "./agent/tools/paseo-product-gap.js";
import { defaultAssistantSelection } from "./default-assistant/index.js";
import { getParentAddressFromLabels } from "@getpaseo/protocol/agent-labels";
import { createManagementOutcomes } from "./agent/finish-subscriptions/internal/management-outcomes.js";
import {
  sameRemoteManagerAssignment,
  type RemoteManagerAssignmentPin,
} from "./agent/remote-assignment-receipts.js";
import { validateLinkedLocalManagementAssignment } from "./agent/finish-subscriptions/internal/management-admission.js";
import { captureDelegatedWorkspaceScriptPin } from "./agent/tools/delegated-workspace-script.js";
import { captureDelegatedWorkspaceReadPin } from "./agent/tools/delegated-workspace-files.js";
import { OwnerDelegatedOperationControl } from "./agent/owner-delegated-operation-control.js";
import { recoverTaskCompletion } from "./workspace-task-finalization.js";
import { prepareTaskCompletionCancellations } from "./private-files.js";
import { createRealpathAwarePathMatcher } from "../utils/path.js";
import { unarchiveWorkspaceAgents } from "./workspace-archive-service.js";
import {
  isActiveProjectAgent,
  isIndependentLead,
  readRemoteProjectLeads,
  REMOTE_PROJECT_LEADS_KEY,
} from "@getpaseo/protocol/project-lead-links";
import { remoteLeadReportBinding } from "./agent/project-lead-reports.js";
import {
  listOriginRemoteAssignments,
  readOriginRemoteAssignment,
} from "./agent/remote-assignment-receipts.js";
import { RemoteManagementOutcomes } from "./agent/finish-subscriptions/internal/remote-management-outcomes.js";
import { managementRecord } from "./agent/session-role.js";
import { subscribeRemoteManagementOutcomes } from "./agent/finish-subscriptions/internal/remote-outcome-transport.js";
import { randomUUID } from "node:crypto";
import {
  UsageConnectionHistory,
  hasLegacyClaudeConnection,
} from "./plugins/usage-sources/connection-history.js";
import { homedir } from "node:os";
import { assertNoPendingHomeMigration } from "./migration-startup-barrier.js";
import { UpdateAdmissionFence } from "./update-quiescence.js";
import { ensureObscura } from "./browser-tools/obscura.js";
import { startInstalledUpdateRuntime } from "./installed-update-runtime.js";
import { getPidLockInfo } from "./pid-lock.js";
import { createRestartRecovery } from "./agent/restart-recovery/index.js";
import { sendPromptToAgent, unarchiveAgentState } from "./agent/agent-prompt.js";
import { createChangeRequestWatches } from "./agent/change-request-watches/index.js";
import { createIdleRuntimeCleanup } from "./agent/idle-runtime-cleanup/index.js";
import {
  agentSubscriptionsSchema,
  createAgentSubscriptions,
  createSqliteAgentSubscriptionStore,
  createSubscriptionObservation,
} from "./agent/agent-subscriptions/index.js";
import {
  agentMessageQueueSchema,
  createSqliteAgentMessageQueueStore,
  type AgentMessageDelivery,
  type AgentMessageQueueStore,
} from "./agent/agent-messages/index.js";
import type { AgentQueueBackend } from "./session/agent-queue-source.js";
import {
  connectWorkspaceGitToRuntimeStore,
  createWorkspaceRuntimeStore,
} from "./workspace-runtime-store/index.js";
import type { PluginRegistries } from "@getpaseo/protocol/plugin-registry";
import { describeHookWorkspace } from "./plugins/lifecycle/index.js";
import express from "express";
import { createServer as createHTTPServer, type IncomingMessage, type ServerResponse } from "http";
import { constants } from "fs";
import { mkdir, open, rm, stat } from "fs/promises";
import {
  getCachedHostMachineKind,
  primeHostMachineKind,
  type HostMachineKind,
} from "./host-machine-kind.js";
import { getHostName } from "./host-name.js";
import { applyWindowsNoDefaultCurrentDirectoryInExePath } from "./paseo-env.js";
import path from "node:path";
import { createMcpHandler } from "@modelcontextprotocol/server";
import { toNodeHandler } from "@modelcontextprotocol/node";
import type { Logger } from "pino";
import { z } from "zod";

import {
  createDaemonListeners,
  parseListenString,
  formatListenTarget,
  splitListen,
  type ListenTarget,
  type TailscaleNetwork,
} from "./listeners.js";
export { parseListenString, formatListenTarget, type ListenTarget } from "./listeners.js";
import {
  createLoopbackAgentEndpoint,
  createAgentMcpJsonParser,
  createTerminalActivityJsonParser,
  isLoopbackRemoteAddress,
  type LoopbackAgentEndpoint,
} from "./loopback-agent-endpoint.js";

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

import { VoiceAssistantWebSocketServer, isDaemonOriginAllowed } from "./websocket-server.js";
import { WorkspaceSetupRuntime } from "./workspace-setup-runtime.js";
import { createWorkspaceLabelService } from "./workspace-labels/index.js";
import { createChangeRequestRouter } from "../services/change-request-router.js";
import { createForgeService } from "../services/forge-registry.js";
import { createForgeResolver } from "../services/forge-resolver.js";
import { createGitHubService } from "../services/github-service.js";
import { createPaseoWorktree as createRegisteredPaseoWorktree } from "./paseo-worktree-service.js";
import { createWorkspaceProvisioningService } from "./session/workspace-provisioning/workspace-provisioning-service.js";
import { createPaseoWorktreeWorkflow } from "./worktree-session.js";
import { DownloadTokenStore } from "./file-download/token-store.js";
import { formatAttachmentContentDisposition } from "./file-download/content-disposition.js";
import type { OpenAiSpeechProviderConfig } from "./speech/providers/openai/config.js";
import type { LocalSpeechProviderConfig } from "./speech/providers/local/config.js";
import type { RequestedSpeechProviders } from "./speech/speech-types.js";
import { createSpeechService, type SpeechService } from "./speech/speech-runtime.js";
import { createSpeechSettingsOwner } from "./speech/speech-settings.js";
import { AgentManager } from "./agent/agent-manager.js";
import {
  createStoredAgentTimeline,
  timelineSchema,
  type AgentTimeline,
} from "./agent/timeline/index.js";
import { LocalMemoryCatalog, localMemorySchema } from "./agent/local-memory-catalog.js";
import { openDaemonDatabase, type DaemonDatabase } from "./database/index.js";
import { AgentStorage } from "./agent/agent-storage.js";
import { attachAgentStoragePersistence } from "./persistence-hooks.js";
import { McpInlineReadPages } from "./agent/mcp-inline-read-pages.js";
import {
  createFinishObservation,
  createFinishSubscriptions,
  createJsonFinishSubscriptionStore,
} from "./agent/finish-subscriptions/index.js";
import { createAgentMcpServer, createPaseoMcpServer } from "./agent/mcp-server.js";
import { mcpServerSchema, PaseoMcpServer } from "./mcp-server/index.js";
import { OWNER_PERMISSIONS } from "./authorization/index.js";
import {
  createPaseoToolCatalog,
  createPaseoAgentToolManifest,
  type PaseoToolHostDependencies,
} from "./agent/tools/paseo-tools.js";
import type { PaseoToolRuntimeContext } from "./agent/tools/types.js";
import { createAgentProviderRuntime } from "./agent/provider-runtime.js";
import { PROVIDER_BACKGROUND_REFRESH_INTERVAL_MS } from "./agent/provider-refresh-schedule.js";
import { bootstrapWorkspaceRegistries } from "./workspace-registry-bootstrap.js";
import { WorkspaceReconciliationService } from "./workspace-reconciliation-service.js";
import {
  FileBackedProjectRegistry,
  FileBackedWorkspaceRegistry,
  type WorkspaceArchiveContext,
} from "./workspace-registry.js";
import { workspaceRegistryFiles } from "./workspace-registry-storage.js";
import { CheckoutDiffManager } from "./checkout-diff-manager.js";
import { ScheduleService } from "./schedule/service.js";
import { DaemonConfigStore, type MutableDaemonConfig } from "./daemon-config-store.js";
import {
  resolveDaemonToolsFromConfigOptions,
  resolveDaemonToolsFromMutableConfig,
  type ResolvedDaemonToolsConfig,
} from "./tools-config.js";
import { createOrchestrationSkills } from "./orchestration-skills/index.js";
import {
  resolveReloadableConfig,
  resolveListenAddress,
  type ResolvedDaemonSettings,
  type CliConfigOverrides,
} from "./config.js";
import {
  isPaseoToolEnabled,
  isPaseoToolPolicyEnabled,
  resolvePaseoToolPolicy,
} from "./agent/paseo-tool-policy.js";
import { BrowserToolsBroker } from "./browser-tools/broker.js";
import { DaemonConfigBrowserToolsPolicy } from "./browser-tools/policy.js";
import { WorkspaceGitServiceImpl } from "./workspace-git-service.js";
import { resolveWorkspaceIdForPath } from "./resolve-workspace-id-for-path.js";
import {
  archivePersistedWorkspaceRecord,
  killTerminalsForWorkspace,
  type ActiveWorkspaceRef,
  type ArchiveDependencies,
} from "./workspace-archive-service.js";
import { WorkspaceArchiveOperations } from "./workspace-archive-operations.js";
import {
  createWorkspaceArchive,
  formatArchiveWarningsSummary,
  type WorkspaceArchive,
  type WorkspaceArchiveFactory,
} from "./workspace-archive/index.js";
import { setupAutoArchiveOnMerge } from "./auto-archive-on-merge/index.js";
import { wrapSessionMessage, type SessionOutboundMessage } from "./messages.js";
import type { TerminalManager } from "../terminal/terminal-manager.js";
import { startWorkerTerminalManager } from "../terminal/worker-terminal-manager.js";
import { withTerminalCreateHook } from "../terminal/terminal-create-hook.js";
import { applyTerminalAgentHookSetting } from "../terminal/agent-hooks/terminal-agent-hook-setting.js";
import { daemonKeyFingerprint, loadOrCreateDaemonKeyPair } from "./daemon-keypair.js";
import { createRelayRuntime, type RelayRuntime } from "./relay-runtime.js";
import { admitSecuredRelaySocket } from "./websocket/secure-relay-ingress.js";
import type { PushNotifications, PushNotificationSender } from "./push/index.js";
import { getOrCreateServerId } from "./server-id.js";
import { resolveDaemonVersion } from "./daemon-version.js";
import type { AgentClient, AgentProvider, McpServerConfig } from "./agent/agent-sdk-types.js";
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
import { releaseWorkspaceServicePortPlan } from "./workspace-service-port-registry.js";
import { FileObserver } from "./file-explorer/observer.js";
import { ProjectConfigStore } from "../utils/paseo-config-file.js";
import { ScriptHealthMonitor } from "./script-health-monitor.js";
import { createScriptStatusEmitter } from "./script-status-projection.js";
import { bindManagedServices } from "./retained-workspace-services.js";
import { WorkspaceScriptRuntimeStore } from "./workspace-script-runtime-store.js";
import { createWorkspaceScriptsService } from "./session/workspace-scripts/workspace-scripts-service.js";
import {
  assertWorkspaceAutomationAllowedForWorkspace,
  isCheckoutUntrusted,
} from "./workspace-automation-gate.js";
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
  resolveAgentMcpCaller,
  type DaemonAuthConfig,
} from "./auth.js";
import { AgentMcpTokenRegistry } from "./agent/mcp-token-registry.js";
import { DaemonPasswordStore } from "./auth/daemon-password-store.js";
import {
  isOwnerSocket,
  isUnixOwnerEndpoint,
  removeStaleUnixSocket,
  startOwnerListener,
  type OwnerListener,
} from "./owner-ipc.js";
import { createWebUiMiddleware } from "./web-ui.js";
import { WorkspaceAutoName } from "./workspace-auto-name.js";
import { createGitMutationService } from "./session/git-mutation/git-mutation-service.js";
import { workspaceIdsOnCheckout } from "./workspace-directory.js";
import { configureGitProcessPolicy } from "../utils/run-git-command.js";
import { resolveGitProcessPolicy } from "../utils/git-process-scheduler.js";
import { acquireDaemonProcessLauncher } from "../utils/spawn.js";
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
import { createPluginWorkspaceArchiveCheck } from "./plugins/workspace-archive-check.js";
import {
  closeWorkspaceServiceTunnels,
  parseServiceTunnelExposureId,
  TunnelManager,
} from "./tunnels/index.js";
import { BuiltinPluginLoader } from "./plugins/builtin/index.js";
import { ManagedPluginSources } from "./plugins/managed-source.js";
import { ProjectIconStore } from "../utils/project-custom-icon.js";

const MCP_DEBUG_BATCH_LIMIT = 10;
const MCP_DEBUG_SECRET = "[redacted]";
const DOWNLOAD_OPEN_FLAGS =
  process.platform === "win32" ? constants.O_RDONLY : constants.O_RDONLY | constants.O_NOFOLLOW;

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
  dictation: string | undefined;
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
    }
  | {
      type: "fatal";
      reason: string;
      keepTerminals: false;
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
  tools?: ResolvedDaemonToolsConfig;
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
  codexManagerFullAccess?: boolean;
  projectWorkerDelegation?: MutableDaemonConfig["projectWorkerDelegation"];
  leadPersona?: string;
  maintenanceLeadRoute?: MutableDaemonConfig["maintenanceLeadRoute"];
  automaticProjectDependencyDonors?: MutableDaemonConfig["automaticProjectDependencyDonors"];
  autoArchiveAfterMerge?: boolean;
  enableTerminalAgentHooks?: boolean;
  appendSystemPrompt?: string;
  terminalProfiles?: TerminalProfile[];
  agentProfiles?: AgentProfile[];
  skillSelection?: AgentSkillSelection;
  pluginsEnabled?: boolean;
  plugins?: Record<string, PluginSource>;
  pluginRegistries?: PluginRegistries;
  pluginRegistryUrl?: string;
  mcpDebug: boolean;
  commonMcpServers?: Record<string, McpServerConfig>;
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
  deprecatedConfigWarnings?: string[];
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
    instructions?: string;
  };
  providerOverrides?: Record<string, ProviderOverride>;
  log?: PersistedConfig["log"];
  onLifecycleIntent?: (intent: DaemonLifecycleIntent) => void;
  pushNotificationSender?: PushNotificationSender;
  pushNotifications?: PushNotifications;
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
  tunnelManager: TunnelManager;
  scriptRuntimeStore: WorkspaceScriptRuntimeStore;
  browserToolsBroker: BrowserToolsBroker;
  start(): Promise<void>;
  /** Stops the daemon. Terminals keep running for the next daemon only with keepTerminals. */
  stop(options?: { keepTerminals?: boolean }): Promise<void>;
  getListenTarget(): ListenTarget | null;
  getOwnerEndpoint(): string | undefined;
  getServerId(): string;
}

export interface PaseoDaemonDependencies {
  /** Isolated daemon fixture admission; never read from wire or config. */
  isolatedOwnerStorageProjectIds?: readonly string[];
  builtinPlugins?: BuiltinPluginLoader;
  lazyTerminalWorker?: boolean;
  speechService?: SpeechService;
  getTailscaleNetwork?: () => TailscaleNetwork;
  hubRelationshipRemote?: HubRelationshipRemote;
  hubRelationshipClock?: HubRelationshipClock;
  hubRelationshipRetryPolicy?: HubRelationshipRetryPolicy;
  createHubDaemonId?: () => string;
  startOwnerListener?: typeof startOwnerListener;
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
    requireProtectedSecurity: config.relayRequireProtectedSecurity ?? true,
  };
}

function createInitialMetadataGenerationConfig(
  config: ResolvedDaemonSettings,
): MutableDaemonConfig["metadataGeneration"] {
  const instructions = config.metadataGeneration?.instructions?.trim();
  return {
    providers: config.metadataGeneration?.providers ?? [],
    ...(instructions ? { instructions } : {}),
  };
}

function resolveReloadEnv(config: PaseoDaemonConfig): NodeJS.ProcessEnv {
  return config.configReload?.env ?? process.env;
}

function isListenOverridden(config: PaseoDaemonConfig): boolean {
  return config.configReload?.overrideControlledPaths.includes("daemon.listen") === true;
}

function createInitialMutableDaemonConfig(config: ResolvedDaemonSettings): MutableDaemonConfig {
  const providers = config.providerOverrides ?? {};
  const tools = resolveDaemonToolsFromConfigOptions({
    tools: config.tools,
    mcpEnabled: config.mcpEnabled,
    mcpInjectIntoAgents: config.mcpInjectIntoAgents,
    browserToolsEnabled: config.browserToolsEnabled,
  });

  const initialConfig: MutableDaemonConfig = {
    relay: createInitialRelayConfig(config),
    tools: {
      enabled: tools.enabled,
      groups: { ...tools.groups },
    },
    // COMPAT(legacyToolsConfig): added in v0.18.2, keep legacy fields synced for older clients.
    mcp: {
      enabled: config.mcpEnabled ?? true,
      injectIntoAgents: tools.enabled,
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
    // COMPAT(legacyToolsConfig): added in v0.18.2, keep legacy field synced for older clients.
    browserTools: { enabled: tools.groups.browser },
    providers,
    metadataGeneration: createInitialMetadataGenerationConfig(config),
    projectDependencyRecipe: config.projectDependencyRecipe,
    projectDependencyRecipes: config.projectDependencyRecipes,
    leadAccountPools: config.leadAccountPools,
    codexManagerFullAccess: config.codexManagerFullAccess,
    projectWorkerDelegation: config.projectWorkerDelegation ?? {},
    leadPersona: config.leadPersona,
    maintenanceLeadRoute: config.maintenanceLeadRoute,
    automaticProjectDependencyDonors: config.automaticProjectDependencyDonors,
    autoArchiveAfterMerge: config.autoArchiveAfterMerge ?? false,
    enableTerminalAgentHooks: config.enableTerminalAgentHooks ?? false,
    idleRuntimeCleanup: config.idleRuntimeCleanup !== false,
    resumeOnStartup: config.resumeOnStartup === true,
    resumePrompt: config.resumePrompt ?? "Resume working.",
    appendSystemPrompt: config.appendSystemPrompt ?? "",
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

export async function createPaseoDaemon(
  config: PaseoDaemonConfig,
  rootLogger: Logger,
  dependencies: PaseoDaemonDependencies = {},
): Promise<PaseoDaemon> {
  applyWindowsNoDefaultCurrentDirectoryInExePath(process.env);
  // Start hardware detection at the beginning of bootstrap so it overlaps with disk/registry init
  // and does not hold up the listener when probes are slow.
  const hostMachineKindReady = primeHostMachineKind();
  await assertNoPendingHomeMigration(config.paseoHome);
  configureGitProcessPolicy(config.git ?? resolveGitProcessPolicy({ env: process.env }));
  const logger = rootLogger.child({ module: "bootstrap" });
  // Start the tiny Linux process-launcher helper before loading SQLite, registries,
  // or workspaces while daemon RSS is small so the one-time helper fork() stays cheap.
  const releaseProcessLauncher = await acquireDaemonProcessLauncher({
    socketBaseDir: path.join(config.paseoHome, "run"),
    logger: rootLogger.child({ module: "process-launcher" }),
  });
  let database: DaemonDatabase | null = null;
  let timeline: AgentTimeline | null = null;
  try {
    for (const warning of config.deprecatedConfigWarnings ?? []) {
      logger.warn(warning);
    }
    const obsoleteTimelineDirectory = path.join(config.paseoHome, "agent-timelines");
    await rm(obsoleteTimelineDirectory, { recursive: true, force: true }).catch((error) => {
      logger.warn(
        { err: error, path: obsoleteTimelineDirectory },
        "Failed to remove obsolete agent timeline data",
      );
    });
    await mkdir(config.paseoHome, { recursive: true });
    database = openDaemonDatabase({
      path: path.join(config.paseoHome, "paseo.db"),
      modules: [
        timelineSchema,
        agentMessageQueueSchema,
        agentSubscriptionsSchema,
        mcpServerSchema,
        localMemorySchema,
        agentStorageSchema,
        workspaceRegistrySchema,
      ],
      logger: rootLogger.child({ module: "database" }),
    });
    timeline = createStoredAgentTimeline(database);
    const agentMessageQueueStore = createSqliteAgentMessageQueueStore(database);
    return await assemblePaseoDaemon({
      config,
      logger,
      dependencies,
      hostMachineKindReady,
      database,
      timeline,
      agentMessageQueueStore,
      releaseProcessLauncher,
    });
  } catch (error) {
    try {
      if (timeline) {
        await timeline.close();
      }
      database?.close();
    } finally {
      await releaseProcessLauncher().catch(() => undefined);
    }
    throw error;
  }
}

/** What `createPaseoDaemon` opens before assembling the daemon around it. */
interface PaseoDaemonAssembly {
  config: PaseoDaemonConfig;
  logger: Logger;
  dependencies: PaseoDaemonDependencies;
  hostMachineKindReady: Promise<HostMachineKind | null>;
  database: DaemonDatabase;
  timeline: AgentTimeline;
  agentMessageQueueStore: AgentMessageQueueStore;
  releaseProcessLauncher: () => Promise<void>;
}

function packagedClaudeUpdatesEnabled(): boolean {
  return (
    process.platform === "darwin" &&
    import.meta.url.includes("/Contents/Resources/app.asar/") &&
    process.env.PASEO_CLAUDE_AUTO_UPDATE !== "0"
  );
}

async function assemblePaseoDaemon({
  config,
  logger,
  dependencies,
  hostMachineKindReady,
  database,
  timeline,
  agentMessageQueueStore,
  releaseProcessLauncher,
}: PaseoDaemonAssembly): Promise<PaseoDaemon> {
  const bootstrapStart = performance.now();
  const elapsed = () => `${(performance.now() - bootstrapStart).toFixed(0)}ms`;
  const daemonVersion = config.daemonVersion ?? resolveDaemonVersion(import.meta.url);
  const initialMutableConfig = createInitialMutableDaemonConfig(config);
  const speechService =
    dependencies.speechService ??
    createSpeechService({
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
          listen: config.configReload
            ? resolveListenAddress(resolveReloadEnv(config), config.configReload.cli, persisted)
            : persisted.daemon?.listen,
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
  const tunnelManager = new TunnelManager({ logger });
  const pluginRuntime: PluginService = new PluginService(logger, daemonConfigStore, daemonVersion, {
    tunnelManager,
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
      configuredEnvironments: () => providerSnapshotManager.listConfiguredEnvironments(),
      providerEnvironments: () => providerSnapshotManager.listProviderEnvironments(),
      resolveLaunch: (provider) => providerSnapshotManager.resolveUsageLaunch(provider),
      isProviderActive: (provider, options) =>
        providerSnapshotManager.isProviderActiveForUsage(provider, options),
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
      if (
        mcp.enabled === false ||
        mcp.injectIntoAgents === false ||
        !isPaseoToolEnabled(agentManager.getPaseoToolPolicy(id), "gmail_check_inbox")
      )
        return "blocked";
      return agentManager
        .getPluginTools(id)
        .some(
          (tool) => tool.pluginId === "external-connections" && tool.name === "gmail_check_inbox",
        )
        ? "attached"
        : "missing";
    },
    builtinIsGmailLead: async (id) => {
      const agent = await agentStorage.get(id);
      if (!agent || agent.owner || !isIndependentLead(agent)) return false;
      // Do not poll or preview mail for a read-only segment after a provider handoff.
      return defaultAssistantSelection(agentManager, config.paseoHome)
        .withActiveMessageSegment(id, async () => true)
        .catch(() => false);
    },
    builtinWakeForGmail: async (input) => (await wsServer?.wakeForGmail(input)) ?? "retry",
    builtinIsAgentActive: async (id) => {
      const agent = await agentStorage.get(id);
      return Boolean(agent && !agent.internal && !agent.archivedAt);
    },
    settingsDirectory: path.join(config.paseoHome, "plugin-settings"),
    onRequiredPluginFailure: ({ pluginId, reason }) => {
      const message = `Required plugin "${pluginId}" stopped unexpectedly (${reason}). Stopping daemon to fail closed. Fix the plugin, or clear the required flag with "paseo plugin unrequire ${pluginId} --offline" or in config.json.`;
      logger.fatal({ pluginId, reason }, message);
      if (config.onLifecycleIntent) {
        config.onLifecycleIntent({
          type: "fatal",
          reason: message,
          keepTerminals: false,
        });
        return;
      }
      void stop({ keepTerminals: false }).catch((stopError) => {
        logger.error({ err: stopError }, "Failed to stop daemon after required plugin failure");
      });
    },
  });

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

  const downloadTokenTtlMs = config.downloadTokenTtlMs ?? 60000;

  const downloadTokenStore = new DownloadTokenStore({
    ttlMs: downloadTokenTtlMs,
  });

  // Per-agent capability tokens authenticating local agent processes to the
  // Agent MCP endpoint (/_internal/mcp/agents). Random 256-bit tokens kept strictly in
  // memory and revoked on close, archive, delete, or daemon shutdown.
  const agentMcpTokens = new AgentMcpTokenRegistry();

  const listenTarget = parseListenString(splitListen(config.listen)[0]);

  const app = express();
  app.set("trust proxy", resolveExpressTrustProxySetting(config));
  daemonConfigStore.onFieldChange("trustedProxies", (value) => {
    app.set("trust proxy", value ?? ["loopback"]);
  });
  let boundListenTarget: ListenTarget | null = null;
  let installedUpdateRuntime: ReturnType<typeof startInstalledUpdateRuntime> | undefined;
  let loopbackAgentEndpoint: LoopbackAgentEndpoint | null = null;
  let workspaceRegistry: FileBackedWorkspaceRegistry | null = null;
  const terminalManager = withTerminalCreateHook(
    await startWorkerTerminalManager({
      paseoHome: config.paseoHome,
      paseoVersion: daemonVersion,
      logger,
      getTerminalActivityUrl: () => loopbackAgentEndpoint?.getTerminalActivityUrl() ?? null,
      eagerLaunch: !dependencies.lazyTerminalWorker,
    }),
    pluginRuntime,
  );
  applyTerminalAgentHookSetting({ store: daemonConfigStore, logger });

  const scriptRuntimeStore = new WorkspaceScriptRuntimeStore();
  const workspaceFileObserver = new FileObserver();
  const projectConfigStore = new ProjectConfigStore({
    fileObserver: workspaceFileObserver,
    logger: logger.child({ module: "project-config" }),
  });
  const workspaceSetupRuntime = new WorkspaceSetupRuntime();
  const workspaceArchiveOperations = new WorkspaceArchiveOperations();
  let configuredHostnames = config.hostnames ?? config.allowedHosts;
  let appBaseUrl = config.appBaseUrl ?? "https://app.paseo.sh";
  daemonConfigStore.onFieldChange("hostnames", (value) => {
    configuredHostnames = value as HostnamesConfig | undefined;
  });
  daemonConfigStore.onFieldChange("app.baseUrl", (value) => {
    appBaseUrl = typeof value === "string" ? value : "https://app.paseo.sh";
  });
  let wsServer: VoiceAssistantWebSocketServer | null = null;
  let scriptHealthMonitor!: ScriptHealthMonitor;
  const emitScriptStatus = createScriptStatusEmitter({
    sessions: () =>
      wsServer?.listSessions().map((session) => ({
        emit: (message) => session.emitServerMessage(message),
      })) ?? [],
    runtimeStore: scriptRuntimeStore,
    projectConfigStore,
    tunnelManager,
    resolveWorkspaceDirectory: async (workspaceId) =>
      (await workspaceRegistry?.get(workspaceId))?.cwd ?? null,
    resolveHealth: (workspaceId, scriptName) =>
      scriptHealthMonitor.getHealthForScript(workspaceId, scriptName),
    logger,
  });
  scriptHealthMonitor = new ScriptHealthMonitor({
    runtimeStore: scriptRuntimeStore,
    onChange: emitScriptStatus,
  });
  const unsubscribeServiceTunnelStatus = tunnelManager.subscribe((event) => {
    if (event.type !== "exposure.changed") return;
    const parsed = parseServiceTunnelExposureId(event.exposure.id);
    if (parsed) {
      void emitScriptStatus(parsed.workspaceId);
    }
  });

  // Host allowlist / DNS rebinding protection (vite-like semantics).
  // Validate the accepted connection so extra TCP listeners also enforce the allowlist.
  app.use((req, res, next) => {
    if (req.socket.localPort !== undefined) {
      const hostHeader = typeof req.headers.host === "string" ? req.headers.host : undefined;
      if (!isHostnameAllowed(hostHeader, configuredHostnames)) {
        res.status(403).json({ error: "Invalid Host header" });
        return;
      }
    }
    next();
  });

  // MCP Server routes (/mcp with its /mcp/agents alias, OAuth discovery, /oauth/*): mounted after
  // the Host allowlist (DNS-rebinding check) and before global CORS, Web UI, and daemon bearer
  // auth, so browser requests carrying Origin to /mcp are refused with 403 and the MCP Server uses
  // its own auth independent of daemon credentials. Other paths fall through.
  let mcpServerRoutes: express.RequestHandler | null = null;
  app.use((req, res, next) => {
    if (!mcpServerRoutes) {
      next();
      return;
    }
    mcpServerRoutes(req, res, next);
  });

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
    if (origin && isDaemonOriginAllowed(origin, req.headers.host ?? null, allowedOrigins)) {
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

  const handleTerminalActivityRequest = createTerminalActivityRouteHandler(terminalManager);

  // Local, harmless, and token-gated; deliberately skips daemon auth.
  app.post(
    "/api/terminal-activity",
    createTerminalActivityJsonParser(),
    handleTerminalActivityRequest,
  );

  // Serve the bundled browser web UI when enabled. Mounted after host/CORS
  // handling, but before daemon bearer auth, so static app files load without
  // the daemon password while API/WebSocket calls remain protected.
  mountWebUi(app, config, logger);

  let ownerListener: OwnerListener | null = null;
  const passwordStore =
    config.auth?.passwordStore ??
    new DaemonPasswordStore({
      initialHash: config.auth?.password,
      managedByEnv: config.auth?.managedByEnv === true,
      persistHash: (hash) => daemonConfigStore.persistAuthPasswordHash(hash),
    });
  daemonConfigStore.attachPasswordOwner(passwordStore);
  const daemonAuth: DaemonAuthConfig = {
    getPasswordHash: () => passwordStore.getPasswordHash(),
    verifyPassword: (token) => passwordStore.verify(token),

    managedByEnv: passwordStore.getStatus().managedByEnv,
    passwordStore,
  };
  app.use(
    createRequireBearerMiddleware(daemonAuth, (context) => {
      logger.warn(context, "Rejected HTTP request with invalid daemon password");
    }),
  );

  const agentMcpRoute = "/_internal/mcp/agents";
  app.post(agentMcpRoute, createAgentMcpJsonParser());
  app.use(express.json());

  // Health check endpoint
  app.get("/api/health", (_req, res) => {
    res.json({ status: "ok", timestamp: new Date().toISOString() });
  });

  app.get("/api/status", (_req, res) => {
    const machineKind = getCachedHostMachineKind();
    const passwordStatus = passwordStore.getStatus();
    res.json({
      status: "server_info",
      serverId,
      hostname: getHostName(),
      version: daemonVersion,
      ...(machineKind ? { machineKind } : {}),
      listen: formatListenTarget(boundListenTarget ?? listenTarget),
      passwordConfigured: passwordStatus.configured,
      passwordManagedByEnv: passwordStatus.managedByEnv,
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
  const listeners = createDaemonListeners({
    http: httpServer,
    listen: config.listen,
    overridden: isListenOverridden(config),
    getMain: () => boundListenTarget,
    getTailscaleNetwork: dependencies.getTailscaleNetwork,
  });
  daemonConfigStore.attachListeners(listeners);

  const registryIndex =
    process.env.NEKO_REGISTRY_INDEX === "0" ? undefined : new RegistryIndex(database, logger);
  const agentStorage = new AgentStorage(config.agentStoragePath, logger, { registryIndex });
  const projectRegistry = new FileBackedProjectRegistry(
    path.join(config.paseoHome, "projects", "projects.json"),
    logger,
  );
  const projectIconStore = new ProjectIconStore({
    paseoHome: config.paseoHome,
    worktreesRoot: config.worktreesRoot,
  });
  const workspaceRegistryFile = workspaceRegistryFiles(config.paseoHome);
  workspaceRegistry = new FileBackedWorkspaceRegistry(workspaceRegistryFile.filePath, logger, {
    registryIndex,
    legacyFilePath: workspaceRegistryFile.legacyFilePath,
  });
  if (process.platform === "darwin") {
    const registry = workspaceRegistry;
    await bindManagedServices({
      home: config.paseoHome,
      terminalManager,
      runtime: scriptRuntimeStore,
      resolveTrustedWorkspace: async (id) => {
        const workspace = await registry.get(id);
        if (!workspace?.projectId || workspace.archivedAt) return null;
        await assertWorkspaceAutomationAllowedForWorkspace(registry, id);
        return { cwd: workspace.cwd, projectId: workspace.projectId };
      },
      onChange: (id) => void emitScriptStatus(id),
      onUnavailable: (reason, scriptName) =>
        logger.warn({ reason, scriptName }, "Managed service recovery unavailable"),
    }).catch((err) => logger.warn({ err }, "Managed service recovery failed"));
  }
  const workspaceLabelService = createWorkspaceLabelService({
    paseoHome: config.paseoHome,
    workspaceRegistry,
  });
  const github = createGitHubService();
  const forgeResolver = createForgeResolver({
    createService: (forge) => (forge === "github" ? github : createForgeService(forge)),
  });
  const workspaceGitService = new WorkspaceGitServiceImpl({
    logger,
    paseoHome: config.paseoHome,
    worktreesRoot: config.worktreesRoot,
    deps: {
      forgeResolver,
    },
  });
  const workspaceRuntimeStore = createWorkspaceRuntimeStore();
  connectWorkspaceGitToRuntimeStore(workspaceGitService, workspaceRuntimeStore);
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
    paseoHome: config.paseoHome,
    unarchiveWorkspaceAgents: (request) =>
      unarchiveWorkspaceAgents({
        ...request,
        agentStorage,
        unarchiveAgent: (id) => unarchiveAgentState(agentStorage, agentManager, id),
        sessionLogger: logger,
      }),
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
      backgroundRefresh: {
        intervalMs: PROVIDER_BACKGROUND_REFRESH_INTERVAL_MS,
        autoUpdateClaude: !config.isDev && packagedClaudeUpdatesEnabled(),
      },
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
  const hasActiveVoiceTools = (agentId: string): boolean =>
    wsServer?.resolveVoiceCallerContext(agentId)?.enableVoiceTools === true;
  const initialAgentManagerState = providerSnapshotManager.getAgentManagerProviderState();
  const agentManager = new AgentManager({
    paseoHome: config.paseoHome,
    updateAdmission,
    pluginLifecycle: pluginRuntime,
    pluginSessions: pluginRuntime,
    clients: initialAgentManagerState.clients,
    providerDefinitions: initialAgentManagerState.providerDefinitions,
    registry: agentStorage,
    timeline,
    codexManagerFullAccess: async (id, cwd) => {
      if (!daemonConfigStore.get().codexManagerFullAccess) return false;
      const workspace = await workspaceRegistry.get(id);
      return Boolean(
        workspace &&
        !workspace.archivedAt &&
        !workspace.untrustedSource &&
        workspace.cwd === cwd &&
        daemonConfigStore.get().codexManagerFullAccess,
      );
    },
    projectGitRoots: (id, cwd, managed) =>
      projectGitRoots(
        workspaceRegistry,
        id,
        cwd,
        daemonConfigStore.get().projectWorkerDelegation,
        async (projectId) => (await projectRegistry.get(projectId))?.archivedAt === null,
        managed,
      ),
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
    mcpTokenRegistry: agentMcpTokens,
    commonMcpServers: config.commonMcpServers,
    hasActiveVoiceTools,
    resolvePaseoToolPolicy: (provider) =>
      resolvePaseoToolPolicy(provider, daemonConfigStore.get().providers),
    resolveWorkspaceProjectResourceApproval: async (workspaceId, cwd) => {
      const workspace = await workspaceRegistry.get(workspaceId);
      return (
        workspace !== null &&
        workspace.archivedAt === null &&
        workspace.untrustedSource === undefined &&
        createRealpathAwarePathMatcher(workspace.cwd)(cwd)
      );
    },
    logger,
  });
  const runningAgentCwdById = new Map<string, string>();
  const unsubscribeRunningAgentInvalidation = agentManager.subscribe((event) => {
    if (event.type === "agent_removed") {
      const previousCwd = runningAgentCwdById.get(event.agentId);
      runningAgentCwdById.delete(event.agentId);
      if (previousCwd) {
        workspaceGitService.markUnwatchedStateStale(previousCwd);
      }
      return;
    }
    if (event.type !== "agent_state" || event.agent.internal) {
      return;
    }
    const previousCwd = runningAgentCwdById.get(event.agent.id);
    if (event.agent.lifecycle === "running") {
      runningAgentCwdById.set(event.agent.id, event.agent.cwd);
      return;
    }
    if (previousCwd) {
      runningAgentCwdById.delete(event.agent.id);
      workspaceGitService.markUnwatchedStateStale(previousCwd);
    }
  });
  const syncPluginProviders = () => {
    agentManager.updateProviderRegistry(
      providerSnapshotManager.replacePluginProviders(pluginRuntime.getProviderRegistrations()),
    );
  };
  const unsubscribePluginProviders =
    pluginRuntime.subscribeProviderRegistrations(syncPluginProviders);
  const unsubscribeObservedUsage = agentManager.onUsageObserved((agentId, observation) =>
    pluginRuntime.observeUsage(agentId, observation),
  );

  const detachAgentStoragePersistence = attachAgentStoragePersistence(
    logger,
    agentManager,
    agentStorage,
  );
  await agentStorage.initialize();
  await configureTaskFinalization(
    config.paseoHome,
    agentManager,
    workspaceRegistry,
    agentStorage,
    terminalManager,
    workspaceSetupRuntime,
    logger,
  );
  const restartRecovery = createRestartRecovery({
    storage: agentStorage,
    settings: () => ({
      enabled: daemonConfigStore.get().resumeOnStartup === true,
      prompt: daemonConfigStore.get().resumePrompt ?? "Resume working.",
    }),
    eligible: async (record) =>
      !record.workspaceId || !(await workspaceRegistry?.get(record.workspaceId))?.archivedAt,
    dispatch: (agentId, prompt) => {
      if (!wsServer) throw new Error("Daemon is not accepting agent messages");
      return sendPromptToAgent({
        agentMessages: wsServer.agentMessages,
        agentId,
        prompt,
        agentManager,
        agentStorage,
        logger,
        unarchive: false,
        resumesTurn: true,
      });
    },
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
    void closeWorkspaceServiceTunnels(tunnelManager, workspaceId);
    scriptRuntimeStore.removeForWorkspace(workspaceId);
    releaseWorkspaceServicePortPlan(workspaceId);
  };
  const workspaceReconciliation = new WorkspaceReconciliationService({
    serverId,
    paseoHome: config.paseoHome,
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
    archivedAt?: string,
  ) => {
    const existingWorkspace = await archivePersistedWorkspaceRecord({
      workspaceId,
      workspaceRegistry,
      context,
      archivedAt,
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
    context?: { background?: boolean; callerWorkspaceId?: string },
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
        isPaseoOwnedDirectory: workspace.isPaseoOwnedDirectory,
        mainRepoRoot: workspace.mainRepoRoot,
        worktreeManagerPluginId: workspace.worktreeManagerPluginId,
        untrustedSource: workspace.untrustedSource,
      }));
  };
  const markWorkspaceArchiving = (workspaceIds: Iterable<string>, archivingAt: string) =>
    workspaceArchiveOperations.markArchiving(workspaceIds, archivingAt);
  const clearWorkspaceArchiving = (workspaceIds: Iterable<string>) =>
    workspaceArchiveOperations.clearArchiving(workspaceIds);
  const emitWorkspaceUpdatesExternal = async (workspaceIds: Iterable<string>) => {
    await wsServer?.publishWorkspaceUpdates(workspaceIds);
  };
  const ensureWorkspaceForCreateAndBroadcastExternal = async (
    cwd: string,
    firstAgentContext?: FirstAgentContext,
    context?: { background?: boolean; callerWorkspaceId?: string },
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
    projectConfigStore,
    providerSnapshotManager,
    readDaemonConfig: () => ({ metadataGeneration: daemonConfigStore.get().metadataGeneration }),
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

  // Every daemon and session archive caller builds its WorkspaceArchive here, so plugin
  // `workspace.archive.before` checks apply to the app, CLI, MCP, schedules and auto-archive alike.
  const pluginWorkspaceArchiveCheck = createPluginWorkspaceArchiveCheck({
    plugins: pluginRuntime,
    getWorkspace: (workspaceIdToCheck) => workspaceRegistry.get(workspaceIdToCheck),
  });
  const workspaceArchiveFactory: WorkspaceArchiveFactory = (archiveDeps) =>
    createWorkspaceArchive(archiveDeps, { extraChecks: [pluginWorkspaceArchiveCheck] });
  const buildDaemonWorkspaceArchiveDependencies = (
    overrides: Partial<ArchiveDependencies> = {},
  ): ArchiveDependencies => ({
    lifecycle: pluginRuntime,
    paseoHome: config.paseoHome,
    paseoWorktreesBaseRoot: config.worktreesRoot,
    worktreeManagers: pluginRuntime,
    workspaceArchiveOperations,
    github,
    workspaceGitService,
    projectConfigStore,
    agentManager,
    agentStorage,
    findWorkspaceIdForCwd: findWorkspaceIdForCwdExternal,
    listActiveWorkspaces: listActiveWorkspacesExternal,
    getWorkspace: (workspaceIdToGet) => workspaceRegistry.get(workspaceIdToGet),
    branchRegistry: workspaceRegistry,
    archiveWorkspaceRecord: (workspaceIdToArchive, archivedAt) =>
      archiveWorkspaceRecordExternal(workspaceIdToArchive, undefined, archivedAt),
    emitWorkspaceUpdatesForWorkspaceIds: emitWorkspaceUpdatesExternal,
    markWorkspaceArchiving,
    clearWorkspaceArchiving,
    killTerminalsForWorkspace: (workspaceIdToKill) =>
      killTerminalsForWorkspace(
        { terminalManager, sessionLogger: overrides.sessionLogger ?? logger },
        workspaceIdToKill,
      ),
    stopWorkspaceSetup: (workspaceIdToStop) => workspaceSetupRuntime.stop(workspaceIdToStop),
    assertWorkspaceAutomationAllowed: (guardedWorkspaceId) =>
      assertWorkspaceAutomationAllowedForWorkspace(workspaceRegistry, guardedWorkspaceId),
    isCheckoutUntrusted: (checkoutPath) => isCheckoutUntrusted(workspaceRegistry, checkoutPath),
    sessionLogger: logger,
    ...overrides,
  });
  const createDaemonWorkspaceArchive = (
    overrides?: Partial<ArchiveDependencies>,
  ): WorkspaceArchive =>
    workspaceArchiveFactory(buildDaemonWorkspaceArchiveDependencies(overrides));

  setupAutoArchiveOnMerge({
    lifecycle: pluginRuntime,
    paseoHome: config.paseoHome,
    paseoWorktreesBaseRoot: config.worktreesRoot,
    worktreeManagers: pluginRuntime,
    workspaceArchiveOperations,
    daemonConfigStore,
    workspaceGitService,
    projectConfigStore,
    github,
    agentManager,
    agentStorage,
    terminalManager,
    logger,
    findWorkspaceIdForCwd: findWorkspaceIdForCwdExternal,
    getWorkspace: (workspaceId) => workspaceRegistry.get(workspaceId),
    assertWorkspaceAutomationAllowed: (guardedWorkspaceId) =>
      assertWorkspaceAutomationAllowedForWorkspace(workspaceRegistry, guardedWorkspaceId),
    isCheckoutUntrusted: (checkoutPath) => isCheckoutUntrusted(workspaceRegistry, checkoutPath),
    listActiveWorkspaces: listActiveWorkspacesExternal,
    getAutoArchivedChangeRequestUrl: async (workspaceId) =>
      (await workspaceRegistry.get(workspaceId))?.autoArchivedChangeRequestUrl ?? null,
    archiveWorkspaceRecord: archiveWorkspaceRecordExternal,
    markWorkspaceArchiving,
    clearWorkspaceArchiving,
    emitWorkspaceUpdatesForWorkspaceIds: emitWorkspaceUpdatesExternal,
    createWorkspaceArchive: createDaemonWorkspaceArchive,
  });

  const createPaseoWorktreeForTools = async (
    input: Parameters<typeof createPaseoWorktreeWorkflow>[1],
  ) => {
    return createPaseoWorktreeWorkflow(
      {
        lifecycle: pluginRuntime,
        paseoHome: config.paseoHome,
        worktreesRoot: config.worktreesRoot,
        createPaseoWorktree: async (workflowInput) => {
          return createRegisteredPaseoWorktree(workflowInput, {
            lifecycle: pluginRuntime,
            worktreeManagers: pluginRuntime,
            github,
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
        startWorkspaceSetup: (workspaceId, operation) =>
          workspaceSetupRuntime.start(workspaceId, operation),
        assertWorkspaceAutomationAllowed: (guardedWorkspaceId) =>
          assertWorkspaceAutomationAllowedForWorkspace(workspaceRegistry, guardedWorkspaceId),
        emit: emitExternalSessionMessage,
        sessionLogger: logger,
        terminalManager,
        scriptRuntimeStore,
        projectConfigStore,
        getDaemonTcpPort: () => (boundListenTarget?.type === "tcp" ? boundListenTarget.port : null),
        getDaemonTcpHost: () => (boundListenTarget?.type === "tcp" ? boundListenTarget.host : null),
        onScriptsChanged: null,
      },
      input,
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
  const archiveWorkspaceByIdExternal = async (
    workspaceId: string,
    requestId: string,
    options?: { actorAgentId?: string },
  ) => {
    const result = await createDaemonWorkspaceArchive().archive({
      scope: { kind: "workspace", workspaceId },
      ...(options?.actorAgentId ? { actorAgentId: options.actorAgentId } : {}),
      requestId,
    });
    if (result.status === "blocked") {
      throw new Error(formatArchiveWarningsSummary(result.warnings));
    }
    return result;
  };
  const hubAgentLifecycle = new CreateAgentLifecycleDispatch({
    paseoHome: config.paseoHome,
    worktreesRoot: config.worktreesRoot,
    agentManager,
    workspaceArchive: createDaemonWorkspaceArchive(),
    createPaseoWorktreeWorkflow: createPaseoWorktreeForTools,
    archiveAgentForClose: (agentId) =>
      archiveAgentCommand({ agentManager, agentStorage, logger }, agentId),
    emit: emitExternalSessionMessage,
    emitAgentRemove: async () => undefined,
    logger,
  });
  const hubRelationships = new HubRelationshipController({
    paseoHome: config.paseoHome,
    hostname: getHostName(),
    serverId,
    daemonKeyFingerprint: daemonKeyFingerprint(daemonKeyPair.publicKeyB64),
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
          authMethod: "hub",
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
        interruptAgent: (agentId) =>
          cancelAgentRunCommand({ agentManager, agentStorage, logger }, agentId),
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
      undefined,
      { inheritWorktreeProject: true },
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
    const result = await createDaemonWorkspaceArchive().archive({
      scope: { kind: "workspace", workspaceId },
      requestId: "schedule-run-finish",
    });
    if (result.status === "blocked") {
      logger.warn(
        { workspaceId, warnings: result.warnings },
        "Scheduled run workspace stayed active because archive checks returned warnings",
      );
    }
  };
  const scheduleService = new ScheduleService({
    updateAdmission: agentManager.updateAdmission,
    paseoHome: config.paseoHome,
    logger,
    agentManager,
    agentStorage,
    createAgent,
    createDirectoryWorkspace: createScheduleLocalWorkspaceExternal,
    createPaseoWorktreeWorkspace: createSchedulePaseoWorktreeExternal,
    archiveWorkspace: archiveScheduleWorkspaceExternal,
  });
  // Only occurrences before recovery count as downtime. Later slots wait for plugin startup.
  await scheduleService.recover();

  const changeRequestWatches = createChangeRequestWatches({
    router: createChangeRequestRouter({ forgeResolver }),
    backgroundWork: agentManager,
    paseoHome: config.paseoHome,
    logger,
    isActive: async (agentId) => {
      const record = await agentStorage.get(agentId);
      return record ? !record.archivedAt : Boolean(agentManager.getAgent(agentId));
    },
    messages: () => {
      if (!wsServer) throw new Error("Daemon is not accepting agent messages");
      return wsServer.agentMessages;
    },
    receipts: () => {
      if (!wsServer) throw new Error("Daemon is not accepting agent messages");
      return wsServer.messageReceipts;
    },
  });

  agentManager.setArchivedQueueBoundary({
    pendingIds: (agentId) => wsServer?.agentMessages.pendingMessageIds(agentId) ?? [],
    pendingSources: (agentId) => wsServer?.agentMessages.pendingMessageSources(agentId) ?? [],
    clearArchived: async (agentId, options) => {
      if (!wsServer) return { cleared: false, unclearedIds: [] };
      try {
        await wsServer.agentMessages.clearRecipient(agentId, "archived", options);
        return { cleared: true };
      } catch (err) {
        logger.warn({ err, agentId }, "Could not clear archived agent's queue");
        return {
          cleared: false,
          unclearedIds: wsServer.agentMessages.unclearedMessageIds(agentId),
        };
      }
    },
  });

  function isAssignableWorker(worker: Awaited<ReturnType<typeof agentStorage.get>>): boolean {
    return (
      !!worker && !worker.owner && !worker.internal && !worker.background && !worker.archivedAt
    );
  }
  async function validateRemoteManagementAssignment(
    pin: RemoteManagerAssignmentPin,
    workerId?: string,
  ): Promise<boolean> {
    const server = wsServer;
    const receipt = server?.remoteAssignmentReceipts.readAccepted(pin.assignmentId);
    if (
      !server ||
      !receipt ||
      pin.leadServerId !== serverId ||
      !sameRemoteManagerAssignment(pin, { ...receipt.proof, assignmentId: receipt.assignmentId }) ||
      !(await server.projectLeadReports.hasCurrentAcceptedTaskLink(receipt.proof))
    )
      return false;
    if (!workerId) return true;
    const worker = await agentStorage.get(workerId);
    const parent = worker && getParentAddressFromLabels(worker.labels, serverId);
    const workspace = worker?.workspaceId ? await workspaceRegistry?.get(worker.workspaceId) : null;
    return (
      isAssignableWorker(worker) &&
      parent?.serverId === serverId &&
      parent.agentId === pin.leadAgentId &&
      !!workspace &&
      workspace.projectId === pin.projectId &&
      !workspace.untrustedSource &&
      !workspace.background &&
      !workspace.archivedAt
    );
  }

  async function verifyWorkerWorkspace(
    registry: NonNullable<typeof workspaceRegistry>,
    pin: {
      childWorkspaceId: string;
      projectId: string;
      leadWorkspaceId: string;
      leadAgentId: string;
    },
  ): Promise<boolean> {
    const visited = new Set<string>();
    let id = pin.childWorkspaceId;
    while (!visited.has(id) && visited.size < 64) {
      visited.add(id);
      const workspace = await registry.get(id);
      if (
        !workspace ||
        workspace.projectId !== pin.projectId ||
        workspace.archivedAt !== null ||
        workspace.untrustedSource ||
        workspace.background
      )
        return false;
      if (workspace.workspaceId === pin.leadWorkspaceId) return true;
      if (
        workspace.kind !== "worktree" ||
        workspace.workspacePurpose !== "task" ||
        !workspace.parentWorkspaceId ||
        (workspace.creatorAgent &&
          (workspace.creatorAgent.serverId !== serverId ||
            workspace.creatorAgent.agentId !== pin.leadAgentId))
      )
        return false;
      id = workspace.parentWorkspaceId;
    }
    return false;
  }

  const localManagementAssignment = {
    serverId,
    agents: agentStorage,
    workspace: async (id: string) => workspaceRegistry?.get(id),
    project: (id: string) => projectRegistry.get(id),
  };
  const managementOutcomes: ReturnType<typeof createManagementOutcomes> = createManagementOutcomes({
    paseoHome: config.paseoHome,
    messages: () => {
      if (!wsServer) throw new Error("Daemon is not accepting agent messages");
      return wsServer.agentMessages;
    },
    verify: (pin) =>
      pin.serverId === serverId
        ? finishSubscriptions.managementAssignmentCurrent(pin)
        : remoteManagementOutcomes.verify(pin),
    verifyInbox: (pin) =>
      pin.serverId === serverId
        ? validateLinkedLocalManagementAssignment(localManagementAssignment, pin)
        : remoteManagementOutcomes.verifyInbox(pin),
    verifyWorker: async (outcome) => {
      if (outcome.pin.serverId !== serverId) return remoteManagementOutcomes.verify(outcome.pin);
      const stored = await agentStorage.get(outcome.childAgentId);
      if (
        !stored ||
        stored.workspaceId !== outcome.childWorkspaceId ||
        stored.internal ||
        stored.background
      )
        return false;
      const parent = getParentAddressFromLabels(stored.labels, serverId);
      if (parent?.serverId !== serverId || parent.agentId !== outcome.pin.leadAgentId) return false;
      return verifyWorkerWorkspace(workspaceRegistry, {
        ...outcome.pin,
        childWorkspaceId: outcome.childWorkspaceId,
      });
    },
    isManagerRunning: (agentId) => agentManager.hasInFlightRun(agentId),
    wasDelivered: (agentId, messageId) =>
      wsServer?.messageReceipts.wasCompleted({
        agentId,
        messageId,
        fingerprint: messageId,
      }) ?? Promise.resolve(false),
    isRemote: (pin) => pin.serverId !== serverId,
    hasLivePermission: (outcome) =>
      outcome.pin.serverId === serverId
        ? Boolean(
            outcome.requestId &&
            agentManager.getAgent(outcome.childAgentId)?.pendingPermissions.has(outcome.requestId),
          )
        : remoteManagementOutcomes.hasLivePermission(outcome.pin, outcome),
    onError: (err) => logger.warn({ err }, "Could not offer addressed worker outcome"),
  });
  const remoteManagementOutcomes: RemoteManagementOutcomes = new RemoteManagementOutcomes({
    localServerId: serverId,
    inbox: managementOutcomes,
    read: async (assignmentId) => readOriginRemoteAssignment(config.paseoHome, assignmentId),
    list: async () => listOriginRemoteAssignments(config.paseoHome),
    ownerLinkCurrent: async (pin) => {
      if (pin.serverId === serverId) return false;
      const manager = await agentStorage.get(pin.managerAgentId);
      if (!manager || manager.owner || !manager.workspaceId || !isActiveProjectAgent(manager))
        return false;
      const workspace = await workspaceRegistry?.get(manager.workspaceId);
      if (
        !workspace ||
        workspace.archivedAt !== null ||
        workspace.untrustedSource ||
        workspace.background ||
        !workspace.projectId ||
        (await projectRegistry.get(workspace.projectId))?.archivedAt !== null
      )
        return false;
      return readRemoteProjectLeads(manager.metadata[REMOTE_PROJECT_LEADS_KEY]).some(
        (lead) =>
          lead.serverId === pin.serverId &&
          lead.agentId === pin.leadAgentId &&
          lead.workspaceId === pin.leadWorkspaceId &&
          remoteLeadReportBinding(manager.id, lead) === pin.ownerLinkId,
      );
    },
    subscribe: (receipt, handler, signal) => {
      if (!wsServer) return Promise.reject(Error("Daemon is not accepting agent messages."));
      return subscribeRemoteManagementOutcomes(
        {
          hosts: wsServer.toolHosts(OWNER_PERMISSIONS),
          control: delegatedOperationControl,
          canManage: async () => {
            const id = receipt.proof.managerAgentId;
            const stored = await agentStorage.get(id);
            return (
              !!stored &&
              managementRecord(stored) &&
              managementRecord(agentManager.getAgent(id) ?? stored)
            );
          },
        },
        receipt,
        handler,
        signal,
      );
    },
    onError: (err) => logger.warn({ err }, "Protected remote task outcome feed unavailable"),
  });
  let removeRemoteOutcomeHostObserver: (() => void) | undefined;
  const stopManagementOutcomes = agentManager.onStop((agentId) => managementOutcomes.stop(agentId));
  const unsubscribeManagementOutcomes = agentManager.subscribe(
    (entry) => {
      if (entry.type === "agent_state" || entry.type === "agent_removed")
        void remoteManagementOutcomes
          .ownerChanged(entry.type === "agent_state" ? entry.agent.id : entry.agentId)
          .catch((err) => logger.warn({ err }, "Could not recheck remote outcome link scope"));
      if (entry.type !== "agent_stream") return;
      const event = entry.event;
      if (event.type === "turn_started") managementOutcomes.resume(entry.agentId);
      if (event.type === "turn_completed" || event.type === "turn_failed")
        void managementOutcomes
          .settled(entry.agentId)
          .catch((err) => logger.warn({ err }, "Could not reopen an addressed worker outcome"));
    },
    { replayState: false },
  );
  const finishSubscriptions: ReturnType<typeof createFinishSubscriptions> =
    createFinishSubscriptions({
      hasLifecycleSubscription: (record) =>
        agentSubscriptions.isSubscribed({
          subscriberAgentId: record.callerAgentId,
          targetAgentId: record.childAgentId,
          targetServerId: record.serverId,
        }),
      store: createJsonFinishSubscriptionStore(config.paseoHome),
      managementOutcomes,
      remoteOutcomes: () => wsServer?.remoteOutcomePublisher,
      validateManagementAssignment: (pin) =>
        validateLinkedLocalManagementAssignment(localManagementAssignment, pin),
      validateRemoteManagementAssignment,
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
        holdPermissionNotices: () => pluginRuntime.hasHook("agent.permission.before"),
        messages: () => {
          if (!wsServer) throw new Error("Daemon is not accepting agent messages");
          return wsServer.agentMessages;
        },
        hosts: () => {
          if (!wsServer) throw new Error("Daemon is not accepting host operations");
          return wsServer.toolHosts(OWNER_PERMISSIONS);
        },
      }),
    });

  const agentSubscriptions = createAgentSubscriptions({
    store: createSqliteAgentSubscriptionStore(database),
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
    ...createSubscriptionObservation({
      agentManager,
      agentStorage,
      waitForResume: restartRecovery.waitForResume,
      serverId,
      logger,
      holdPermissionNotices: () => pluginRuntime.hasHook("agent.permission.before"),
      messages: () => {
        if (!wsServer) throw new Error("Daemon is not accepting agent messages");
        return wsServer.agentMessages;
      },
      hosts: () => {
        if (!wsServer) throw new Error("Daemon is not accepting host operations");
        return wsServer.toolHosts(OWNER_PERMISSIONS);
      },
    }),
  });

  agentManager.setAwaitedAgents({
    beginAgentArchive: (id) => agentSubscriptions.beginAgentArchive(id),
    awaitedCount: (id) =>
      finishSubscriptions.awaitedCount(id) + agentSubscriptions.awaitedCount(id),
    localAwaitedCount: (id) =>
      finishSubscriptions.awaitedCount(id, true) + agentSubscriptions.localAwaitedCount(id),
    onAwaitedChange(listener) {
      const offFinish = finishSubscriptions.onAwaitedChange(listener);
      const offSubscription = agentSubscriptions.onAwaitedChange(listener);
      return () => {
        offFinish();
        offSubscription();
      };
    },
  });
  agentManager.setAgentParentChangedCallback((agentId, nextParentId) =>
    agentSubscriptions.onAgentParentChanged(agentId, nextParentId),
  );

  agentManager.setAgentArchivedCallback(async (agentId, context) => {
    wsServer?.agentQueue.evict({ agentId });
    wsServer?.evictAgentNotificationState(agentId);
    await agentSubscriptions
      .onAgentClosed({
        agentId,
        reason: "archived",
        actorAgentId: context?.actorAgentId,
        title: context?.title,
        wasActive: context?.wasActive ?? false,
        hasQueuedMessageFrom: context?.hasQueuedMessageFrom,
      })
      .catch((err) =>
        logger.warn({ err, agentId }, "Could not update agent subscriptions on archive"),
      );
    await changeRequestWatches
      .archive(agentId)
      .catch((err) =>
        logger.warn({ err, agentId }, "Could not remove archived agent's change request watches"),
      );
    try {
      await scheduleService.completeForAgent(agentId);
    } catch (error) {
      logger.warn({ err: error, agentId }, "Failed to complete schedules for archived agent");
    }
  });
  logger.info({ elapsed: elapsed() }, "Schedule service recovered");
  logger.info({ elapsed: elapsed() }, "Loading persisted agent registry");
  // Startup loads persisted agent history once before restoring the registry.
  const persistedRecords = await agentStorage.listAll();
  logger.info(
    { elapsed: elapsed() },
    `Agent registry loaded (${persistedRecords.length} record${persistedRecords.length === 1 ? "" : "s"}); agents will initialize on demand`,
  );
  logger.info(
    "Voice mode configured for agent-scoped resume flow (no dedicated voice assistant provider)",
  );
  logger.info({ elapsed: elapsed() }, "Preparing voice and MCP runtime");

  /** A deleted agent's queue and subscriptions go with it, awaited before delete teardown releases its guard. */
  function connectAgentMessageLifecycle(
    agentMessages: AgentMessageDelivery,
    agentQueue: AgentQueueBackend,
    onAgentRemoved?: (agentId: string) => void,
  ): void {
    agentManager.setAgentRemovedCallback(async (agentId, context) => {
      await agentMessages
        .clearRecipient(
          agentId,
          "deleted",
          context?.title !== undefined ? { recipientTitle: context.title } : undefined,
        )
        .catch((err) => logger.warn({ err, agentId }, "Could not clear deleted agent's queue"));
      await agentSubscriptions
        .onAgentClosed({
          agentId,
          reason: "deleted",
          title: context?.title,
          wasActive: context?.wasActive ?? false,
          hasQueuedMessageFrom: context?.hasQueuedMessageFrom,
        })
        .catch((err) =>
          logger.warn({ err, agentId }, "Could not update agent subscriptions on delete"),
        );
      agentQueue.evict({ agentId });
      onAgentRemoved?.(agentId);
    });
    agentMessages.onWithdrawn(
      async ({
        recipientId,
        recipientTitle,
        id,
        reason,
        source,
        actorAgentId,
        alreadyAnnounced,
      }) => {
        if (reason === "withdrawn" || alreadyAnnounced) return finishSubscriptions.withdraw(id);
        if (source?.kind !== "agent-message" || (source.serverId && source.serverId !== serverId)) {
          return finishSubscriptions.recipientClosed(id, reason);
        }
        // One local drop has one sender. Retire the finish watcher before the titled notice.
        await finishSubscriptions.withdraw(id);
        return agentSubscriptions.onQueuedMessageDropped({
          recipientId,
          ...(recipientTitle !== undefined ? { title: recipientTitle } : {}),
          messageId: id,
          reason,
          source,
          actorAgentId,
        });
      },
    );
  }

  const idleRuntimeCleanup = createIdleRuntimeCleanup({
    enabled: daemonConfigStore.get().idleRuntimeCleanup !== false,
    runtimes: () => agentManager.getRuntimeCleanupCandidates(),
    isProtected: (agentId) =>
      finishSubscriptions.hasPendingForCaller(agentId) ||
      agentSubscriptions.hasPendingForCaller(agentId) ||
      (wsServer?.agentMessages.hasPending(agentId) ?? false),
    logger,
  });

  const unsubscribeIdleRuntimeCleanup = connectIdleRuntimeCleanupConfig(
    daemonConfigStore,
    idleRuntimeCleanup,
  );

  const delegatedOperationControl = new OwnerDelegatedOperationControl<() => boolean, string>({
    serverId,
    verifiedOwner: (source) => source(),
    boundAgentId: (id) => id || null,
    // Registration, live management and host permissions are checked at the
    // route. A worker delegation flag does not revoke a manager's access.
    allowsManagement: () => true,
    registeredTarget: async (target) => {
      const targetWorkspace = await workspaceRegistry?.get(target.workspaceId);
      if (
        !targetWorkspace ||
        targetWorkspace.archivedAt ||
        targetWorkspace.untrustedSource ||
        targetWorkspace.projectId !== target.projectId
      )
        return false;
      if (target.sourceWorkspaceId) {
        const parent = await workspaceRegistry?.get(target.sourceWorkspaceId);
        if (
          !parent ||
          parent.projectId !== target.projectId ||
          parent.archivedAt ||
          parent.untrustedSource
        )
          return false;
      }
      if (target.agentId) {
        const record = await agentStorage.get(target.agentId);
        const targetAgent = agentManager.getAgent(target.agentId) ?? record;
        return Boolean(
          targetAgent &&
          targetAgent.workspaceId === target.workspaceId &&
          !targetAgent.internal &&
          !record?.archivedAt,
        );
      }
      return true;
    },
    captureWorkspaceTarget: async ({ action, target }) => {
      if (!projectRegistry || !workspaceRegistry) throw Error("Workspace registry unavailable");
      const deps = { projectRegistry, workspaceRegistry };
      if (action === "workspace.script.start") {
        if (!target.scriptName) throw Error("An exact registered script is required.");
        return captureDelegatedWorkspaceScriptPin(deps, {
          ...target,
          scriptName: target.scriptName,
        });
      }
      return captureDelegatedWorkspaceReadPin(deps, target);
    },
    registeredLead: async (id) => {
      const record = await agentStorage.get(id);
      const lead = agentManager.getAgent(id) ?? record;
      return Boolean(
        lead?.workspaceId &&
        !lead.owner &&
        !lead.internal &&
        !record?.archivedAt &&
        isActiveProjectAgent(lead),
      );
    },
  });
  const createAgentToolHostDependencies = (
    runtime: PaseoToolRuntimeContext,
  ): PaseoToolHostDependencies => ({
    delegatedOperationControl,
    agentCallerBound: runtime.agentCallerBound === true,
    workspaceProvisioning,
    inspectAcceptedOutputs: async (...args) => {
      if (!wsServer) throw new Error("Task completion service unavailable");
      return wsServer.inspectAcceptedOutputs(...args);
    },
    retryAcceptedCleanup: async (...args) => {
      if (!wsServer) throw new Error("Task completion service unavailable");
      return wsServer.retryAcceptedCleanup(...args);
    },
    declareTaskCompletion: async (workspaceId, headSha, callerAgentId, review) => {
      if (!wsServer) throw new Error("Task completion service unavailable");
      return wsServer.declareTaskCompletion(workspaceId, headSha, callerAgentId, review);
    },
    listLeadUsageReports: (agentId) =>
      daemonConfigStore.get().usage?.enabled === false
        ? Promise.resolve([])
        : pluginRuntime.listUsageReports({ agentId }),
    ensureTaskDependencies: (agentId, signal) => {
      if (!wsServer) throw new Error("Task dependency setup is unavailable");
      return wsServer.ensureTaskDependencies(agentId, signal);
    },
    changeRequestWatches,
    agentSubscriptions: () => agentSubscriptions,
    finishSubscriptions: () => finishSubscriptions,
    onOriginRemoteAssignmentStaged: (record) => remoteManagementOutcomes.staged(record),
    resolveMemorySynthesis: (agentId, input) => {
      if (!wsServer) throw Error("Memory service unavailable");
      return wsServer.resolveMemorySynthesis(agentId, input);
    },
    projectRetrospectives: () => {
      if (!wsServer) throw new Error("Daemon is not accepting project retrospective operations");
      return wsServer.projectRetrospectives;
    },
    projectLeadReports: () => {
      if (!wsServer) throw new Error("Daemon is not accepting Lead reports");
      return wsServer.projectLeadReports;
    },
    validateRemoteManagementAssignment,
    resolveAcceptedRemoteAssignment: (id) =>
      wsServer?.remoteAssignmentReceipts.readAccepted(id) ?? null,
    agentMessages: () => {
      if (!wsServer) throw new Error("Daemon is not accepting agent messages");
      return wsServer.agentMessages;
    },
    serverId,
    hosts: () => {
      if (!wsServer) throw new Error("Daemon is not accepting host operations");
      return wsServer.toolHosts(OWNER_PERMISSIONS);
    },
    agentManager,
    agentStorage,
    terminalManager,
    getDaemonTcpPort: () => (boundListenTarget?.type === "tcp" ? boundListenTarget.port : null),
    scheduleService,
    providerSnapshotManager,
    daemonConfigStore,
    resolveTargetUsageReports: async (targets) => {
      if (daemonConfigStore.get().usage?.enabled === false) return targets.map(() => []);
      const scopes = targets.map((target) =>
        providerSnapshotManager.resolveTargetUsageScope(target).catch((err) => {
          logger.warn({ err, provider: target.provider }, "Failed to resolve target usage scope");
          return null;
        }),
      );
      return pluginRuntime.resolveTargetUsageReports(scopes, { maxWaitMs: 1500 });
    },
    github,
    workspaceGitService,
    projectConfigStore,
    worktreeManagers: pluginRuntime,
    workspaceArchiveOperations,
    createWorkspaceArchive: createDaemonWorkspaceArchive,
    assertWorkspaceAutomationAllowed: (guardedWorkspaceId) =>
      assertWorkspaceAutomationAllowedForWorkspace(workspaceRegistry, guardedWorkspaceId),
    isCheckoutUntrusted: (checkoutPath) => isCheckoutUntrusted(workspaceRegistry, checkoutPath),
    findWorkspaceIdForCwd: findWorkspaceIdForCwdExternal,
    listActiveWorkspaces: listActiveWorkspacesExternal,
    archiveWorkspaceRecord: (workspaceId, archivedAt) =>
      archiveWorkspaceRecordExternal(workspaceId, undefined, archivedAt),
    // Soft archive must not call teardownArchivedWorkspaceRuntime; the
    // conversation operation changes only the workspace record.
    archiveWorkspaceRecordOnly: async (workspaceId, archivedAt) => {
      await archivePersistedWorkspaceRecord({ workspaceId, workspaceRegistry, archivedAt });
    },
    lifecycle: pluginRuntime,
    emitWorkspaceUpdatesForWorkspaceIds: emitWorkspaceUpdatesExternal,
    workspaceRegistry,
    projectRegistry,
    workspaceRuntimeStore,
    getArchivingAt: (workspaceId) => workspaceArchiveOperations.getArchivingAt(workspaceId),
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
    createManagedDirectoryWorkspace: async (input) => {
      const workspace = await workspaceProvisioning.createWorkspaceForManagedDirectory(input);
      await emitWorkspaceUpdatesExternal([workspace.workspaceId]);
      return workspace;
    },
    workspaceScripts: createWorkspaceScriptsService({
      scriptRuntimeStore,
      terminalManager,
      tunnelManager,
      projectConfigStore,
      workspaceRegistry,
      workspaceRuntimeStore,
      getDaemonTcpHost: () => (boundListenTarget?.type === "tcp" ? boundListenTarget.host : null),
      resolveScriptHealth: (workspaceId, scriptName) =>
        scriptHealthMonitor.getHealthForScript(workspaceId, scriptName),
      logger,
      emit: (message) => wsServer?.broadcast(wrapSessionMessage(message)),
      publishStatusUpdate: (message) => wsServer?.publishScriptStatusUpdate(message),
      spawnWorkspaceScript,
      assertAutomationAllowed: (workspaceId) =>
        assertWorkspaceAutomationAllowedForWorkspace(workspaceRegistry, workspaceId),
      getGlobalServicePorts: () => daemonConfigStore.readServicePorts(),
      lifecycle: pluginRuntime,
    }),
    markWorkspaceArchiving,
    clearWorkspaceArchiving,
    ensureWorkspaceForCreate: createAgentCommandDependencies.ensureWorkspaceForCreate,
    createPaseoWorktree: createAgentCommandDependencies.createPaseoWorktree,
    toolsConfig: getCurrentToolsConfig(),
    browserToolsEnabled: browserToolsPolicy.isEnabled(),
    browserToolsBroker,
    paseoToolPolicy:
      runtime.paseoToolPolicy ??
      (runtime.callerAgentId ? agentManager.getPaseoToolPolicy(runtime.callerAgentId) : undefined),
    paseoHome: config.paseoHome,
    worktreesRoot: config.worktreesRoot,
    callerAgentId: runtime.callerAgentId,
    enableVoiceTools: runtime.enableVoiceTools,
    voiceOnly: runtime.voiceOnly,
    resolveSpeakHandler: (agentId) => wsServer?.resolveVoiceSpeakHandler(agentId) ?? null,
    resolveCallerContext: (agentId) => wsServer?.resolveVoiceCallerContext(agentId) ?? null,
    logger,
  });
  const createAgentToolCatalog = (runtime: PaseoToolRuntimeContext) =>
    createPaseoToolCatalog(createAgentToolHostDependencies(runtime));
  const getCurrentToolsConfig = () => resolveDaemonToolsFromMutableConfig(daemonConfigStore.get());
  const mcpServer = new PaseoMcpServer({
    database,
    config: {
      read: () => daemonConfigStore.readMcpServer(),
      update: (change) => daemonConfigStore.updateMcpServer(change),
    },
    getDaemonAddress: () =>
      boundListenTarget?.type === "tcp"
        ? { host: boundListenTarget.host, port: boundListenTarget.port }
        : null,
    tunnels: tunnelManager,
    createMcpServer: (permissions) =>
      createPaseoMcpServer(
        createPaseoToolCatalog({
          ...createAgentToolHostDependencies({}),
          toolsConfig: undefined,
          allowedPermissions: new Set(permissions),
          hosts: () => {
            if (!wsServer) throw new Error("Daemon is not accepting host operations");
            return wsServer.toolHosts(permissions);
          },
        }),
        { name: "paseo", version: daemonVersion },
      ),
    logger: logger.child({ module: "mcp-server" }),
  });
  mcpServerRoutes = mcpServer.routes;
  let mcpEnabled = config.mcpEnabled ?? true;
  const setAgentProviderToolsEnabled = (enabled: boolean) => {
    agentProviderRuntime.setPaseoToolCatalogFactory(
      enabled ? () => createPaseoAgentToolManifest(createAgentToolHostDependencies({})) : null,
    );
  };
  agentManager.setPaseoToolCatalogFactory(createAgentToolCatalog);
  const initialTools = getCurrentToolsConfig();
  const initialInject = mcpEnabled && initialTools.enabled;
  agentManager.setPaseoToolsEnabled(initialInject);
  setAgentProviderToolsEnabled(initialInject);

  {
    const inlineReadPages = new McpInlineReadPages();

    // Stateless serving: createMcpHandler builds a fresh server per request and
    // serves both protocol eras — modern 2026-07-28 (per-request envelope) and
    // 2025-era clients through its stateless legacy fallback. No per-session
    // state is retained between requests, matching the previous
    // `sessionIdGenerator: undefined` transport.
    const createAgentMcpSession = async (
      callerAgentId?: string,
      options?: { voiceOnly?: boolean; agentCallerBound?: boolean },
    ) => {
      if (callerAgentId && !options?.voiceOnly) {
        await agentManager.refreshPluginTools(callerAgentId);
      }
      const agentMcpServer = await createAgentMcpServer(
        createAgentToolHostDependencies({
          callerAgentId,
          paseoToolPolicy: callerAgentId
            ? agentManager.getPaseoToolPolicy(callerAgentId)
            : undefined,
          voiceOnly: options?.voiceOnly,
          agentCallerBound: options?.agentCallerBound,
        }),
        inlineReadPages,
      );

      const handler = createMcpHandler(() => agentMcpServer, {
        legacy: "stateless",
        onerror: (err: Error) => {
          logger.error({ err }, "Agent MCP transport error");
        },
      });
      return { handler };
    };

    const parseQueryCallerAgentId = (raw: unknown): string | undefined => {
      if (typeof raw === "string") return raw;
      if (Array.isArray(raw)) {
        const strings = raw.filter((value): value is string => typeof value === "string");
        if (strings.length === 0) return undefined;
        return new Set(strings).size === 1 ? strings[0] : strings.join(",");
      }
      return undefined;
    };

    const runAgentMcpRequest = async (
      req: express.Request,
      res: express.Response,
    ): Promise<void> => {
      // Authenticate before inspecting endpoint enablement or voice state so
      // unauthenticated requests cannot probe daemon state or drop credentials
      // to become owner callers.
      const caller = await resolveAgentMcpCaller({
        authorizationHeader: req.header("authorization"),
        queryCallerAgentId: parseQueryCallerAgentId(req.query.callerAgentId),
        resolveAgentToken: (token) => agentMcpTokens.resolve(token),
        localIpc: isOwnerSocket(req.socket),
        passwordHash: passwordStore.getPasswordHash(),
        verifyPassword: (token) => passwordStore.verify(token),
      });
      if (caller.kind === "unauthorized") {
        res.status(401).json({ error: "Unauthorized" });
        return;
      }
      if (caller.kind === "forbidden") {
        res.status(403).json({ error: caller.reason });
        return;
      }
      if (caller.kind === "throttled") {
        res.status(429).json({ error: "Too many authentication attempts" });
        return;
      }
      if (caller.kind === "agent" && !agentManager.isAgentMcpCallerActive(caller.agentId)) {
        res.status(401).json({ error: "Unauthorized" });
        return;
      }

      const callerAgentId = caller.kind === "agent" ? caller.agentId : caller.callerAgentId;
      const voiceActive = Boolean(callerAgentId && hasActiveVoiceTools(callerAgentId));
      const isActiveLoopbackVoiceRequest =
        voiceActive && isLoopbackRemoteAddress(req.socket.remoteAddress);
      if (!mcpEnabled && !isActiveLoopbackVoiceRequest) {
        res.status(404).json({ error: "Agent MCP endpoint disabled" });
        return;
      }
      const agentCallerBound = caller.kind === "agent";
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
        const policy = callerAgentId ? agentManager.getPaseoToolPolicy(callerAgentId) : undefined;
        const generalPaseoToolsEnabled =
          mcpEnabled && agentManager.isPaseoToolsEnabled() && isPaseoToolPolicyEnabled(policy);
        const voiceOnly = voiceActive && !generalPaseoToolsEnabled;
        const { handler } = await createAgentMcpSession(callerAgentId, {
          voiceOnly,
          agentCallerBound,
        });
        try {
          // express.json() already consumed the stream, so hand the parsed body over.
          await toNodeHandler(handler)(
            req as unknown as IncomingMessage,
            res as unknown as ServerResponse,
            req.body,
          );
        } finally {
          await handler.close();
        }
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

    loopbackAgentEndpoint = createLoopbackAgentEndpoint({
      handleAgentMcpRequest,
      handleTerminalActivityRequest,
    });
  }

  logger.info({ elapsed: elapsed() }, "Bootstrap complete, ready to start listening");

  const start = async () => {
    let mainStarted = false;
    try {
      let machineKindTimeout: ReturnType<typeof setTimeout> | null = null;
      await Promise.race([
        hostMachineKindReady,
        new Promise<void>((resolve) => {
          machineKindTimeout = setTimeout(resolve, 150);
          machineKindTimeout.unref();
        }),
      ]).finally(() => {
        if (machineKindTimeout) clearTimeout(machineKindTimeout);
      });
      const bindOwnerEndpoint = async () => {
        const startOwner = dependencies.startOwnerListener ?? startOwnerListener;
        const ownerIsSoleListener =
          listenTarget.type === "socket" &&
          isUnixOwnerEndpoint(config.paseoHome, listenTarget.path);
        try {
          ownerListener = await startOwner(config.paseoHome, httpServer);
        } catch (error) {
          if (ownerIsSoleListener) {
            throw error;
          }
          logger.warn(
            { err: error },
            "Failed to start local owner IPC listener; continuing without local owner IPC",
          );
          ownerListener = null;
        }
        if (!ownerListener && ownerIsSoleListener) {
          throw new Error(
            "Local owner IPC listener is unavailable and no network listener is configured",
          );
        }

        const sharedEndpoint =
          listenTarget.type === "socket" &&
          ownerListener !== null &&
          path.resolve(listenTarget.path) === path.resolve(ownerListener.endpoint);
        if (listenTarget.type === "socket" && !sharedEndpoint) {
          await removeStaleUnixSocket(listenTarget.path);
        }
        return sharedEndpoint;
      };
      const sharedEndpoint = await bindOwnerEndpoint();
      // Start main HTTP server
      await new Promise<void>((resolveListening, rejectListening) => {
        const onError = (err: Error) => {
          httpServer.off("listening", onListening);
          rejectListening(err);
        };
        const onListening = () => {
          httpServer.off("error", onError);
          mainStarted = true;
          const logAndResolve = async () => {
            boundListenTarget = resolveBoundListenTarget(listenTarget, httpServer);
            if (!loopbackAgentEndpoint) {
              throw new Error("Loopback agent endpoint was not initialized");
            }
            const startedAgentEndpoint = await loopbackAgentEndpoint.start(boundListenTarget);
            if (startedAgentEndpoint.dedicated) {
              logger.info(
                {
                  host: startedAgentEndpoint.target.host,
                  port: startedAgentEndpoint.target.port,
                  elapsed: elapsed(),
                },
                `Internal loopback agent endpoint listening on http://${startedAgentEndpoint.target.host}:${startedAgentEndpoint.target.port}`,
              );
            }
            const mcpBaseUrl = loopbackAgentEndpoint.getMcpBaseUrl();
            agentManager.setMcpBaseUrl(mcpBaseUrl);
            const syncAgentToolsState = () => {
              const currentTools = getCurrentToolsConfig();
              const inject = mcpEnabled && currentTools.enabled;
              agentManager.setPaseoToolsEnabled(inject);
              setAgentProviderToolsEnabled(inject);
            };
            syncAgentToolsState();
            daemonConfigStore.onFieldChange("mcp.enabled", (value) => {
              mcpEnabled = value !== false;
              syncAgentToolsState();
            });
            daemonConfigStore.onFieldChange("tools", () => {
              syncAgentToolsState();
            });
            // COMPAT(legacyToolsConfig): added in v0.18.2, keep older config watchers in sync.
            daemonConfigStore.onFieldChange("mcp.injectIntoAgents", () => {
              syncAgentToolsState();
            });
            daemonConfigStore.onFieldChange("browserTools.enabled", () => {
              syncAgentToolsState();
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
                memoryCatalog: new LocalMemoryCatalog(
                  database,
                  () => logger.warn("Local memory metadata unavailable"),
                  packagedEmbedder(() =>
                    logger.warn("Local semantic search unavailable, using lexical recall"),
                  ),
                ),
                isolatedOwnerStorageProjectIds: dependencies.isolatedOwnerStorageProjectIds,
                delegatedOperationControl,
                workspaceFileObserver,
                projectConfigStore,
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
              scriptRuntimeStore,
              undefined,
              () => (boundListenTarget?.type === "tcp" ? boundListenTarget.port : null),
              () => (boundListenTarget?.type === "tcp" ? boundListenTarget.host : null),
              (workspaceId, scriptName) =>
                scriptHealthMonitor.getHealthForScript(workspaceId, scriptName),
              workspaceGitService,
              github,
              config.pushNotificationSender,
              providerSnapshotManager,
              {
                listen: formatListenTarget(boundListenTarget ?? listenTarget),
                getListenStatus: listeners.refreshStatus,
                isTailscaleEndpoint: listeners.isTailscaleEndpoint,
                setTailscaleEnabled: (enabled, localEndpoint, confirmed) =>
                  daemonConfigStore.setTailscaleEnabled(enabled, localEndpoint, confirmed),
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
                    daemonConfigStore.get().relay?.requireProtectedSecurity !== false,
                }),
              },
              browserToolsBroker,
              hubRelationships,
              workspaceSetupRuntime,
              pluginRuntime,
              orchestrationSkills,
              workspaceLabelService,
              workspaceArchiveOperations,
              config.pushNotifications,
              tunnelManager,
              agentMessageQueueStore,
              mcpServer,
              workspaceArchiveFactory,
              projectIconStore,
            );
            pluginRuntime.bindPaseoSessionHost(wsServer);
            await pluginRuntime.start();
            // Scheduled runs open agents, so dispatch waits until plugins have started.
            await scheduleService.start();
            providerSnapshotManager.settlePluginProviders();
            connectAgentMessageLifecycle(wsServer.agentMessages, wsServer.agentQueue, (agentId) =>
              wsServer?.evictAgentNotificationState(agentId),
            );
            // Queues are restored before anything can prompt an agent or observe it as finished.
            let finishAssignmentReady!: () => void;
            let rejectAssignmentReady!: (error: unknown) => void;
            const assignmentReady = new Promise<void>((resolveAssignment, rejectAssignment) => {
              finishAssignmentReady = resolveAssignment;
              rejectAssignmentReady = rejectAssignment;
            });
            // A guarded restored notice can exist before its assignment watcher
            // is loaded, but cannot reach the Lead until that proof is restored.
            void assignmentReady.catch(() => undefined);
            await wsServer.agentMessages.start({
              restoreGuard: (record) => managementOutcomes.restoredGuard(record, assignmentReady),
              waitForResume: (agentId) =>
                restartRecovery.waitForResume(agentId, new AbortController().signal),
            });
            const delivery = wsServer.agentMessages;
            const relayReports = createProductGapRelay(config.paseoHome, {
              agentStorage,
              workspaceRegistry,
              logger,
              configuredRoute: () => daemonConfigStore.get().maintenanceLeadRoute,
              agentMessages: () => delivery,
            });
            const flushReports = () => {
              void relayReports().catch(() =>
                logger.warn("Maintenance inbox awaiting a valid destination"),
              );
            };
            watchProductGapRoute(daemonConfigStore, flushReports);
            restartRecovery.resumePending();
            try {
              await finishSubscriptions.start();
              await managementOutcomes.resumeRecorded();
              finishAssignmentReady();
            } catch (error) {
              rejectAssignmentReady(error);
              throw error;
            }
            wsServer.hasPendingTaskDelivery = (id) => finishSubscriptions.hasPendingForAgent(id);
            await changeRequestWatches.start();
            await agentSubscriptions.start();
            await mcpServer.start().catch((error) => {
              logger.error({ err: error }, "MCP Server failed to start");
            });
            await listeners.apply(config.listen);
            wsServer.beginAcceptingConnections();
            const syncTaskOutcomeHosts = async () => {
              if (!wsServer) return;
              const directory = await wsServer.toolHosts(OWNER_PERMISSIONS).directory();
              await remoteManagementOutcomes.onlineHosts(
                new Set(
                  directory.hosts.flatMap((host) =>
                    host.status === "online" && host.serverId && host.enabled
                      ? [host.serverId]
                      : [],
                  ),
                ),
              );
            };
            const updateTaskOutcomeHosts = () =>
              void syncTaskOutcomeHosts().catch((err) =>
                logger.warn({ err }, "Could not attach protected remote task outcomes"),
              );
            removeRemoteOutcomeHostObserver =
              wsServer.observeConnectedHosts(updateTaskOutcomeHosts);
            updateTaskOutcomeHosts();
            // Run the legacy migration after startup, without blocking daemon readiness on old resumes.
            void wsServer
              .recoverContextMessages(restartRecovery.waitForResume)
              .catch((err) =>
                logger.warn({ err }, "Could not migrate legacy queued agent messages"),
              );
            const relaySecurityLogger = logger.child({ module: "relay-security" });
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
                      daemonConfigStore.get().relay?.requireProtectedSecurity !== false,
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

          logAndResolve().then(resolveListening, rejectListening);
        };
        if (sharedEndpoint) {
          onListening();
          return;
        }
        httpServer.once("error", onError);
        httpServer.once("listening", onListening);

        if (listenTarget.type === "tcp") {
          httpServer.listen(listenTarget.port, listenTarget.host);
        } else {
          httpServer.listen(listenTarget.path);
        }
      });

      // Start speech service after listening so synchronous Sherpa native
      // model loading doesn't block the server from accepting connections.
      speechService.start();
      scriptHealthMonitor.start();
      // Provision per user on first install, updates and subsequent launches.
      // Never block daemon registration or download from a browser tool call.
      if (
        import.meta.url.includes("/Contents/Resources/app.asar/") &&
        process.platform === "darwin" &&
        process.arch === "arm64"
      ) {
        void ensureObscura()
          .then((status) => logger.info({ status }, "Obscura startup verification"))
          .catch((err) =>
            logger.warn(
              { err },
              "Obscura unavailable. Using isolated Chromium until the next daemon start.",
            ),
          );
      }
      const lifecycle = config.onLifecycleIntent;
      const actualListen = boundListenTarget as ListenTarget | null;
      if (
        process.env.PASEO_INSTALLED_UPDATE_CONTROL === "1" &&
        lifecycle &&
        actualListen?.type === "tcp" &&
        ["127.0.0.1", "::1"].includes(actualListen.host)
      ) {
        const owned = await getPidLockInfo(config.paseoHome);
        const listen = formatListenTarget(actualListen);
        if (owned && listen) {
          installedUpdateRuntime = startInstalledUpdateRuntime({
            userHome: homedir(),
            expected: {
              uid: owned.uid,
              pid: owned.pid,
              startedAt: owned.startedAt,
              home: config.paseoHome,
              serverId,
              listen,
              version: daemonVersion,
            },
            workerPid: process.pid,
            hostname: owned.hostname,
            bootId: owned.bootId ?? null,
            ownsInstance: async () => {
              const current = await getPidLockInfo(config.paseoHome);
              return Boolean(
                current &&
                current.pid === owned.pid &&
                current.uid === owned.uid &&
                current.startedAt === owned.startedAt &&
                current.hostname === owned.hostname &&
                (current.bootId ?? null) === (owned.bootId ?? null),
              );
            },
            quiescence: {
              fence: updateAdmission,
              runtimes: () => agentManager.getRuntimeCleanupCandidates(),
              // Native maintenance can observe the exact registered owner again. Do not
              // admit in-app live replacement until remaining upstream ingress is audited.
              missingIngressCoverage: () => ["live update ingress audit pending"],
              blockers: () => [
                ...scheduleService.getUpdateBlockers(),
                ...pluginRuntime.getUpdateBlockers(),
                ...(browserToolsBroker.getPendingRequestCount()
                  ? ["browser requests pending"]
                  : []),
              ],
              stop: async () => {
                lifecycle({
                  type: "shutdown",
                  clientId: "installed-update",
                  requestId: randomUUID(),
                  reason: "verified installed update",
                  keepTerminals: true,
                });
              },
            },
            onError: (error) =>
              logger.warn({ err: error }, "Installed update control publication deferred"),
          });
        } else logger.warn("Installed update control requires the live supervisor identity");
      }
    } catch (error) {
      await installedUpdateRuntime?.close().catch(() => undefined);
      await scheduleService.stop().catch(() => undefined);
      agentMcpTokens.clear();
      await ownerListener?.close().catch(() => undefined);
      ownerListener = null;
      unsubscribePluginProviders();
      unsubscribeServiceTunnelStatus();
      await mcpServer.stop().catch(() => undefined);
      await tunnelManager.closeAll().catch(() => undefined);
      unsubscribeObservedUsage();
      unsubscribeRunningAgentInvalidation();
      runningAgentCwdById.clear();
      await pluginRuntime.stopAllPlugins().catch(() => undefined);
      await agentProviderRuntime.shutdown().catch(() => undefined);
      await listeners.stop();
      await loopbackAgentEndpoint?.stop().catch(() => undefined);
      if (mainStarted) {
        httpServer.closeAllConnections();
        await new Promise<void>((resolve) => httpServer.close(() => resolve()));
      }
      await wsServer?.agentMessages.close().catch(() => undefined);
      projectConfigStore.dispose();
      workspaceFileObserver.dispose();
      try {
        await timeline.close();
        database.close();
      } finally {
        await releaseProcessLauncher().catch(() => undefined);
      }
      throw error;
    }
  };

  const stop = async (options?: { keepTerminals?: boolean }) => {
    updateAdmission.sealForShutdown();
    try {
      await installedUpdateRuntime?.close();
      const keepTerminals = options?.keepTerminals === true;
      let terminalShutdownError: unknown = null;
      agentMcpTokens.clear();
      // Stop tracking plugin provider registrations before anything tears plugins
      // down, so plugin shutdown cannot withdraw a provider from under an agent
      // that is still open. Plugins themselves are stopped once every session
      // they serve has been closed, further down.
      unsubscribePluginProviders();
      unsubscribeObservedUsage();
      unsubscribeRunningAgentInvalidation();
      runningAgentCwdById.clear();
      unsubscribeServiceTunnelStatus();
      // Stop outside apps before agents close, so no tool call starts work mid-shutdown.
      await mcpServer
        .stop()
        .catch((error) => logger.warn({ err: error }, "Failed to stop MCP Server"));
      await hubRelationships.stop();
      workspaceReconciliation.dispose();
      scriptHealthMonitor.stop();
      unsubscribeIdleRuntimeCleanup();
      await idleRuntimeCleanup.close();
      // Freeze both ingress and registration before taking the agent closure snapshot.
      wsServer?.prepareForShutdown();
      await changeRequestWatches.close();
      removeRemoteOutcomeHostObserver?.();
      await remoteManagementOutcomes.close();
      stopManagementOutcomes();
      unsubscribeManagementOutcomes();
      await managementOutcomes.close();
      await agentSubscriptions.close();
      await finishSubscriptions.close();
      // Queued messages stay saved. Only a dispatch already in flight is given time to commit.
      await withTimeout({
        promise: wsServer?.agentMessages.close() ?? Promise.resolve(),
        timeoutMs: AGENT_CLOSE_TIMEOUT_MS,
        label: "finish agent message dispatches",
      }).catch((error) =>
        logger.warn({ err: error }, "Agent message dispatches did not finish before shutdown"),
      );
      agentManager.prepareForShutdown();
      await restartRecovery.captureRunningAgents();
      await closeAllAgents(logger, agentManager);
      await withTimeout({
        promise: pluginRuntime.drainEvents(),
        timeoutMs: AGENT_CLOSE_TIMEOUT_MS,
        label: "drain plugin lifecycle events",
      }).catch((error) => logger.warn({ err: error }, "Plugin lifecycle events did not finish"));
      let shutdownFlushTimedOut = false;
      await withTimeout({
        promise: agentManager.flushForShutdown(),
        timeoutMs: AGENT_CLOSE_TIMEOUT_MS,
        label: "flush agent shutdown tasks",
      }).catch((error) => {
        shutdownFlushTimedOut = true;
        logger.warn({ err: error }, "Agent shutdown tasks did not finish before provider shutdown");
      });
      detachAgentStoragePersistence();
      await agentStorage.flush().catch(() => undefined);
      await agentProviderRuntime.shutdown();
      if (shutdownFlushTimedOut) {
        await withTimeout({
          promise: agentManager.flushForShutdown(),
          timeoutMs: AGENT_CLOSE_TIMEOUT_MS,
          label: "flush agent shutdown tasks after provider shutdown",
        }).catch((error) =>
          logger.warn(
            { err: error },
            "Agent shutdown tasks did not finish after provider shutdown",
          ),
        );
        await agentStorage.flush().catch(() => undefined);
      }
      await withTimeout({
        promise: tunnelManager.closeAll(),
        timeoutMs: AGENT_CLOSE_TIMEOUT_MS,
        label: "close active tunnels",
      }).catch((error) => logger.warn({ err: error }, "Failed to close active tunnels"));
      await pluginRuntime.stopAllPlugins();
      try {
        if (keepTerminals) {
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
      await scheduleService.stop().catch(() => undefined);
      await relayRuntime?.stop().catch(() => undefined);
      await listeners.stop();
      if (wsServer) {
        await wsServer.close();
      }
      forgeResolver.dispose();
      await loopbackAgentEndpoint?.stop();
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
      await ownerListener?.close();
      ownerListener = null;
      if (terminalShutdownError) {
        throw terminalShutdownError;
      }
    } finally {
      await ownerListener?.close().catch(() => undefined);
      ownerListener = null;
      projectConfigStore.dispose();
      workspaceFileObserver.dispose();
      // A failed shutdown step must not leave paseo.db open or leak the launcher lease.
      try {
        await timeline.close();
        database.close();
      } finally {
        await releaseProcessLauncher().catch(() => undefined);
      }
    }
  };

  return {
    config,
    agentManager,
    agentStorage,
    terminalManager,
    tunnelManager,
    scriptRuntimeStore,
    browserToolsBroker,
    start,
    stop,
    getListenTarget: () => boundListenTarget,
    getOwnerEndpoint: () => ownerListener?.endpoint,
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
