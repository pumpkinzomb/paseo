import { PASEO_OPERATION_RECOVERY } from "./operation-recovery.js";
import { detachedCodexLeadDirectory } from "./providers/codex/lead-runtime.js";
import { ProjectLeadRequests, type ProjectLeadDirection } from "./project-lead-requests.js";
import { ACCOUNT_PROFILE_ENV } from "./account-profile.js";
import { chooseAccountProfile, type AccountPoolBinding, type AccountRoutePolicy, type AccountRouteProfile } from "./account-profile-router.js";
import {
  isIndependentLead,
  PROJECT_LEAD_LINKS_KEY,
  readProjectLeadIds,
  readRemoteProjectLeads,
  REMOTE_PROJECT_LEADS_KEY,
  type RemoteProjectLead,
} from "@getpaseo/protocol/project-lead-links";
import { planProjectLeadLink, type ProjectLeadLinkChange } from "./project-lead-links.js";
import type { LeadMessageReaction } from "@getpaseo/protocol/message-reaction";
import { reachedPaseoCompactionCeiling } from "./context-compaction-policy.js";
import { LeadCompactionGate } from "./lead-compaction-gate.js";
import { summarizeLeadContext, type LeadContextNote } from "./lead-context.js";
import { AsyncLocalStorage } from "node:async_hooks";
import type { AvatarActionAudit } from "@getpaseo/protocol/avatar-gesture";
import {
  avatarGestureAuditText,
  avatarActionFields,
  parseAvatarGesturePrompt,
} from "./avatar-gesture-prompt.js";
import { AvatarPresenceRuntime } from "./avatar-presence.js";
import type { AvatarGestureRoute, AvatarInteractionTarget } from "./avatar-gestures.js";
import { avatarReactionMessages } from "./avatar-reaction.js";
import { resolveLeadPersona } from "../default-assistant/persona.js";
import { NativeAvatarStream } from "./native-avatar-stream.js";
import { withAvatarContext, withAvatarDialogue } from "./avatar-context.js";
import type { AvatarPresenceInput } from "@getpaseo/protocol/avatar-expression";
import { AvatarExpressionRuntime } from "./avatar-expression.js";
import type {
  AvatarExpressionCue,
  AvatarExpressionInput,
} from "@getpaseo/protocol/avatar-expression";
import { createProviderImageStore } from "./providers/provider-image-output.js";
import {
  inspectTaskArtifacts,
  removeTaskArtifacts,
  type TaskArtifactOwner,
} from "@getpaseo/plugin/server";
import { planNativeSessionDeletion } from "./native-session-deletion.js";
import {
  assertNativeTaskCascadeOwned,
  orderNativeTaskCleanup,
} from "./native-task-cleanup-plan.js";
import {
  deleteNativeSessionsBeforeRecords,
  type NativeDeletionReceipt,
} from "./native-session-deletion-transaction.js";
import {
  ensureManagedDependenciesReady,
  needsManagedDependencyCheck,
} from "../../utils/managed-dependencies-ready.js";
import { applyLeadInstructionProfile } from "./lead-instruction-profile.js";
import { assertLatestUserMessageEdit } from "./latest-user-message-edit.js";
import {
  selectLatestPlainAssistantContext,
  selectLatestPostToolAssistantContext,
} from "./latest-assistant-context.js";
import {
  LEAD_OBJECTIVE_KEY,
  parseLeadObjectiveCommand,
  readLeadObjective,
  updateLeadObjective,
  withLeadObjective,
} from "./lead-objective.js";
import { UpdateAdmissionFence, UpdateBlocked, UpdateRuntimeVeto } from "../update-quiescence.js";
import { WorkspaceTaskFinalizationGate } from "../workspace-task-finalization-gate.js";
import {
  readSelfDevelopmentPolicy,
  assertSelfDevelopmentCwd,
  selfDevelopmentPrompt,
} from "./self-development-policy.js";
import type { AttachedAgentTool, PluginAgentToolsRuntime } from "../plugins/agent-tools.js";
import { ProviderOptionsValidationError } from "./provider-options.js";
import type { AgentToolResult } from "@getpaseo/plugin/server";
import type { RuntimeCleanupCandidate } from "./idle-runtime-cleanup/index.js";
import { AgentNotFoundError, ensureAgentLoaded } from "./agent-loading.js";
import {
  CascadeDeletePartialError,
  planCascadeDelete,
  type CascadeDeleteNode,
  type CascadeDeleteScope,
} from "./cascade-delete.js";
import { captureBeforeRewindHistory } from "./before-rewind-history.js";
import { projectTimelineRows } from "./timeline-projection.js";
import type { PluginLifecycle } from "../plugins/lifecycle/index.js";
import { describeHookAgent, publishAgentStream } from "../plugins/lifecycle/index.js";
import { applyRecordPatch } from "../record-patch.js";
import type { PluginSessionOpenRequest } from "@getpaseo/plugin/server";
import { randomUUID } from "node:crypto";
import { basename, resolve } from "node:path";
import { existsSync } from "node:fs";
import { stat } from "node:fs/promises";
import {
  AGENT_LIFECYCLE_STATUSES,
  type AgentLifecycleStatus,
} from "@getpaseo/protocol/agent-lifecycle";
import {
  getParentAgentIdFromLabels,
  hasOpenAgentTab,
  isDelegatedAgent,
  isOpenAgentTabLabel,
  PARENT_AGENT_ID_LABEL,
  PARENT_SERVER_ID_LABEL,
} from "@getpaseo/protocol/agent-labels";
import type { Logger } from "pino";
import type { ToolPolicy } from "@getpaseo/protocol/agent-types";
import type { ProviderPaseoToolsPolicy } from "@getpaseo/protocol/provider-config";
import { z } from "zod";
import type { TerminalManager } from "../../terminal/terminal-manager.js";

import {
  getAgentStreamEventTurnId,
  type AgentCapabilityFlags,
  type AgentClient,
  type AgentCreateSessionOptions,
  type AgentResumePurpose,
  type AgentResumeSessionOptions,
  type AgentDraftControls,
  type AgentOptionControl,
  type AgentLaunchContext,
  type AgentSlashCommand,
  type AgentMode,
  type AgentPermissionRequest,
  type AgentPermissionResponse,
  type AgentPermissionResult,
  type AgentPersistenceHandle,
  type AgentProviderNotice,
  type AgentPromptInput,
  type AgentProvider,
  type AgentRunOptions,
  type AgentSteerOptions,
  type AgentRunResult,
  type AgentSession,
  type AgentSessionConfig,
  type SteerResult,
  type AgentStreamEvent,
  type AgentTimelineItem,
  type AgentUsage,
  type AgentRuntimeInfo,
  type ImportedTimelineEntry,
  type ImportableProviderSession,
  type ListImportableSessionsOptions,
} from "./agent-sdk-types.js";
import { buildArchivedAgentRecord, type ArchivedStoredAgentRecord } from "./agent-archive.js";
import type { JsonValue, ProviderOptions } from "@getpaseo/protocol/agent-types";
import { toStoredAgentRecord } from "./agent-projections.js";
import {
  captureStoredSessionContext,
  mergeSessionUsage,
  readStoredSessionContext,
  withoutSessionContext,
} from "./stored-session-context.js";
import {
  isSameUsageLaunch,
  type UsageLaunchIdentity,
  type UsageAccountLocator,
} from "./stored-usage-account.js";
import {
  applyProviderOptionsPatch,
  exposeFeatureValuesToHook,
  convertLegacyOptions,
  MalformedLegacyOptionError,
  resolveAdapter,
  foldHookFeatureValues,
  type ProviderOptionsPatch,
} from "./option-controls.js";
import type {
  StoredAgentRecord,
  StoredNativeVoiceTranscript,
  AgentStorage,
} from "./agent-storage.js";
import type { AgentOwner } from "./agent-owner.js";
import {
  InMemoryAgentTimelineStore,
  type SeedAgentTimelineOptions,
} from "./agent-timeline-store.js";
import type {
  AgentTimelineFetchOptions,
  AgentTimelineFetchResult,
  AgentTimelineRow,
  AgentTimelineStore,
} from "./agent-timeline-store-types.js";
import {
  AGENT_STREAM_COALESCE_DEFAULT_WINDOW_MS,
  AgentStreamCoalescer,
} from "./agent-stream-coalescer.js";
import { limitAgentTimelineItemContent } from "./agent-timeline-content.js";
import {
  AgentRunState,
  type ForegroundTurnWaiter,
  type PendingForegroundRun,
} from "./agent-run-state.js";
import { invokeRewindCapability, type RewindMode } from "./rewind/rewind.js";
import { parseAgentMessage, projectAgentMessages } from "./agent-messages/index.js";
import { isStaleProviderSessionError } from "./stale-provider-session-error.js";
import {
  PASEO_MCP_SERVER_NAME,
  stripInternalPaseoMcpServer,
  withRuntimePaseoMcpServer,
} from "./runtime-mcp-config.js";
import { resolveCreateAgentTitles } from "./create-agent-title.js";
import type { PaseoToolCatalogFactory } from "./tools/types.js";
import { isPaseoToolPolicyEnabled } from "./paseo-tool-policy.js";
import {
  ProviderSubagentStore,
  type ProviderSubagentDescriptor,
  type ProviderSubagentStoreEvent,
} from "./provider-subagents/store.js";
import {
  InstalledUpdateBackgroundInventory,
  InstalledUpdateRunDrain,
} from "./installed-update-run-drain.js";
import { AgentBackgroundWorkStore, type AgentBackgroundWorkItem } from "./background-work/index.js";
import { withTimeout } from "../../utils/promise-timeout.js";
import { buildSessionConfig, extractAttention } from "../persistence-hooks.js";

const RELOAD_SESSION_CLOSE_TIMEOUT_MS = 3_000;
const INTERRUPT_SESSION_TIMEOUT_MS = 2_000;
const INSTALLED_UPDATE_PROVIDER_DRAIN_TIMEOUT_MS = 5_000;
const INSTALLED_UPDATE_CLAUDE_ROSTER_TIMEOUT_MS = 1_500;
const IMPORTABLE_SESSION_LIST_TIMEOUT_MS = 90_000;
const STORED_AGENT_CAPABILITIES: AgentCapabilityFlags = {
  supportsStreaming: false,
  supportsSessionPersistence: true,
  supportsDynamicModes: false,
  supportsMcpServers: false,
  supportsReasoningStream: false,
  supportsToolInvocations: true,
  supportsRewindConversation: false,
  supportsRewindFiles: false,
  supportsRewindBoth: false,
};

type TimeoutResult = "completed" | "timed_out";

function storedTranscriptProvenance(
  event: Extract<AgentStreamEvent, { type: "timeline" }>,
  entry: StoredNativeVoiceTranscript,
): Extract<AgentStreamEvent, { type: "timeline" }> {
  const item = event.item;
  if (
    (item.type !== "user_message" && item.type !== "assistant_message") ||
    item.messageId !== entry.messageId
  )
    return event;
  const audit = entry.avatarAction ?? entry.avatarGesture;
  return {
    ...event,
    item: {
      ...item,
      source: entry.source ?? (audit ? "avatar_gesture" : "native_voice"),
      voiceCallId: entry.voiceCallId,
      ...(item.type === "user_message" && audit ? avatarActionFields(audit) : {}),
    },
  };
}

function submittedPromptText(prompt: AgentPromptInput): string {
  if (typeof prompt === "string") {
    return prompt;
  }
  return prompt
    .flatMap((block) => (block.type === "text" && !("mimeType" in block) ? [block.text] : []))
    .join("\n")
    .trim();
}

export class AgentManagerShuttingDownError extends Error {
  constructor() {
    super("Agent manager is shutting down");
    this.name = "AgentManagerShuttingDownError";
  }
}

export class AgentRunCancellationError extends Error {
  constructor(agentId: string, action: "reload" | "replace" | "rewind" | "stop") {
    super(
      `Cannot ${action} agent ${agentId} because its active run cancellation was not acknowledged`,
    );
    this.name = "AgentRunCancellationError";
  }
}

export type AgentRunCancellationResult =
  | { status: "not_running" }
  | { status: "settled" }
  | { status: "refused" };

/** A session that will run in a directory needs that directory to be there. */
async function assertUsableWorkingDirectory(cwd: string): Promise<void> {
  try {
    const stats = await stat(cwd);
    if (!stats.isDirectory()) {
      throw new Error(`Working directory is not a directory: ${cwd}`);
    }
  } catch (error) {
    if (
      error instanceof Error &&
      "code" in error &&
      (error as NodeJS.ErrnoException).code === "ENOENT"
    ) {
      throw new Error(`Working directory does not exist: ${cwd}`, {
        cause: error,
      });
    }
    if (error instanceof Error) {
      throw error;
    }
    throw new Error(`Failed to access working directory: ${cwd}`, {
      cause: error,
    });
  }
}

interface StopAgentBackgroundWorkOptions {
  agentId: string;
  itemId: string;
  stopToken: string;
}

async function resolveResumePurpose(
  record: StoredAgentRecord | null,
  requested: AgentResumePurpose | undefined,
  cwd: string,
): Promise<AgentResumePurpose> {
  if (!record) return requested ?? "interactive";
  if (record.archivedAt) return "history";
  if (requested !== "history") return "interactive";
  try {
    await stat(cwd);
    return "interactive";
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return "history";
    throw error;
  }
}

interface PreparedSessionConfig {
  storedConfig: AgentSessionConfig;
  launchConfig: AgentSessionConfig;
  paseoToolPolicy: ProviderPaseoToolsPolicy | undefined;
}

interface NormalizeConfigOptions {
  labels?: Record<string, string>;
  resolveDefaultModel?: boolean;
  env?: Record<string, string>;
  recoverMissingConversationDirectory?: boolean;
  /** Defaults to interactive. A history load reads persisted state and runs nothing. */
  purpose?: AgentResumePurpose;
}

function supportsDetachedConversation(
  provider: AgentProvider | undefined,
  agent: Parameters<typeof isIndependentLead>[0] & { owner?: AgentOwner },
  cwd: string,
): boolean {
  // Preserve independent Lead recovery. Extend it to ordinary conversations only
  // for external-volume paths, not a genuinely deleted internal working directory.
  // Delegated workers and custom adapter aliases must never take the fallback.
  return (provider === "codex" || provider === "claude") &&
    !agent.owner && !agent.internal && !isDelegatedAgent(agent) &&
    (cwd.startsWith("/Volumes/") || isIndependentLead(agent));
}

async function externalConversationDirectoryMissing(cwd: string): Promise<boolean> {
  if (!cwd.startsWith("/Volumes/")) return false;
  try {
    return !(await stat(cwd)).isDirectory();
  } catch (error) {
    if (["ENOENT", "ENOTDIR"].includes((error as NodeJS.ErrnoException).code ?? "")) return true;
    throw error;
  }
}

async function assertExternalConversationDirectory(cwd: string): Promise<void> {
  // Never send live prompts on a missing macOS volume to an adapter that could
  // silently start in another directory. History reads remain independent.
  if (await externalConversationDirectoryMissing(cwd))
    throw new Error(
      "The project directory is unavailable. Its conversation history is retained; reconnect the original volume before running this session.",
    );
}

interface TimeoutOptions {
  operation: Promise<void>;
  timeoutMs: number;
  onLateError?: (error: unknown) => void;
}

function formatProviderList(providers: readonly string[]): string {
  return providers.length > 0 ? providers.join(", ") : "none";
}

function buildStoredAgentConfig(record: StoredAgentRecord): AgentSessionConfig {
  const config: AgentSessionConfig = {
    provider: record.provider,
    cwd: record.cwd,
  };
  // lastModeId is the last live mode — it also covers provider-side switches
  // that never reach record.config.modeId.
  const modeId = record.lastModeId ?? record.config?.modeId;
  if (modeId != null) config.modeId = modeId;
  if (!record.config) {
    return config;
  }
  if (record.config.model != null) config.model = record.config.model;
  if (record.config.thinkingOptionId != null) {
    config.thinkingOptionId = record.config.thinkingOptionId;
  }
  if (record.config.providerOptions != null) {
    config.providerOptions = record.config.providerOptions;
  }
  if (record.config.toolPolicy != null) config.toolPolicy = record.config.toolPolicy;
  if (record.config.systemPrompt != null) {
    config.systemPrompt = record.config.systemPrompt;
  }
  if (record.config.mcpServers != null) config.mcpServers = record.config.mcpServers;
  return stripInternalPaseoMcpServer(config);
}

export { AGENT_LIFECYCLE_STATUSES, type AgentLifecycleStatus };
export type {
  AgentTimelineCursor,
  AgentTimelineFetchDirection,
  AgentTimelineFetchOptions,
  AgentTimelineFetchResult,
  AgentTimelineRow,
  AgentTimelineWindow,
} from "./agent-timeline-store-types.js";

export type AgentManagerEvent =
  | { type: "agent_state"; agent: ManagedAgent }
  | {
      type: "agent_removed";
      agentId: string;
      workspaceId?: string;
      internal: boolean;
    }
  | { type: "provider_subagent"; event: ProviderSubagentStoreEvent }
  | {
      type: "background_work";
      agentId: string;
      items: AgentBackgroundWorkItem[];
    }
  | { type: "timeline_replacement"; agentId: string; epoch: string }
  | {
      type: "agent_stream";
      agentId: string;
      event: AgentStreamEvent;
      seq?: number;
      epoch?: string;
      timestamp?: string;
    };

export type AgentSubscriber = (event: AgentManagerEvent) => void;

export interface SubscribeOptions {
  agentId?: string;
  replayState?: boolean;
  /** Receive events for internal agents too. Off by default for global subscribers. */
  includeInternal?: boolean;
}

interface HydrateTimelineOptions {
  force?: boolean;
  broadcast?: boolean | (() => boolean);
  broadcastTimeline?: boolean;
}

export type ImportablePersistedAgentQueryOptions = ListImportableSessionsOptions & {
  /**
   * When set, only providers in this set are scanned, in addition to the
   * built-in importable allowlist + enabled + non-derived rules.
   */
  providerFilter?: Set<string>;
};

export interface ManagedImportableProviderSession extends ImportableProviderSession {
  provider: AgentProvider;
}

export interface ImportableSessionProviderError {
  provider: AgentProvider;
  message: string;
}

export interface ManagedImportableSessionsResult {
  sessions: ManagedImportableProviderSession[];
  providerErrors: ImportableSessionProviderError[];
}

export type AgentAttentionCallback = (params: {
  agentId: string;
  provider: AgentProvider;
  reason: "finished" | "error" | "permission";
}) => void;

export type AgentArchivedCallback = (agentId: string) => Promise<void> | void;

export interface ProviderAvailability {
  provider: AgentProvider;
  available: boolean;
  error: string | null;
}

interface AgentManagerRescueTimeouts {
  reloadSessionCloseMs?: number;
  interruptSessionMs?: number;
}

interface ProviderEnabledFlag {
  enabled: boolean;
  derivedFromProviderId?: string | null;
  applyToolPolicy?: (
    config: AgentSessionConfig,
    toolPolicy: ToolPolicy | undefined,
  ) => AgentSessionConfig;
}
type ProviderEnabledMap = Partial<Record<AgentProvider, ProviderEnabledFlag>>;
type ProviderClientMap = Partial<Record<AgentProvider, AgentClient>>;

export interface CreateAgentOptions {
  labels?: Record<string, string>;
  metadata?: AgentMetadata;
  initialPrompt?: string;
  env?: Record<string, string>;
  persistSession?: boolean;
  initialTitle?: string | null;
  // undefined is an explicit decision: the agent never appears in the sidebar.
  workspaceId: string | undefined;
  owner?: AgentOwner;
  /** Background agents stay out of discovery, tabs, tracks and attention. Fixed at creation. */
  background?: boolean;
}

export interface AgentManagerOptions {
  /** Authoritative backend home, supplied by daemon bootstrap. */
  paseoHome?: string;
  updateAdmission?: UpdateAdmissionFence;
  pluginLifecycle?: PluginLifecycle;
  /** An internal workspace makes every agent created inside it internal. */
  clients?: ProviderClientMap;
  providerDefinitions?: ProviderEnabledMap;
  idFactory?: () => string;
  registry?: AgentStorage;
  workspaceIsActive?: (workspaceId: string) => Promise<boolean>;
  leadAccountRouting?: {
    resolvePolicy(workspaceId: string, provider: AgentProvider): Promise<AccountRoutePolicy | null>;
    probe(profile: string, scope: NonNullable<Awaited<ReturnType<NonNullable<AgentClient["accountProfileUsageScope"]>>>>): Promise<AccountRouteProfile | null>;
  };
  onAgentAttention?: AgentAttentionCallback;
  onWorkspaceStateMayHaveChanged?: (params: { cwd: string }) => void;
  timelineStore?: InMemoryAgentTimelineStore;
  durableTimelineStore?: AgentTimelineStore;
  terminalManager?: TerminalManager | null;
  mcpBaseUrl?: string;
  mcpAuthToken?: string;
  mcpCallerTokenFor?: (agentId: string) => string;
  pluginAgentTools?: PluginAgentToolsRuntime;
  paseoToolsEnabled?: boolean;
  paseoToolCatalogFactory?: PaseoToolCatalogFactory;
  resolvePaseoToolPolicy?: (provider: AgentProvider) => ProviderPaseoToolsPolicy | undefined;
  appendSystemPrompt?: string;
  leadPersona?: string;
  agentStreamCoalesceWindowMs?: number;
  rescueTimeouts?: AgentManagerRescueTimeouts;
  beforeSteerUnavailableFallback?: (input: {
    agentId: string;
    expectedTurnId: string;
  }) => Promise<void>;
  logger: Logger;
}

export type ActiveTurnSteerDispatchResult =
  | { status: "inactive" | "steered" }
  | { status: "replaced"; iterator: AsyncGenerator<AgentStreamEvent> };

function stripSteerOptions(options?: AgentSteerOptions): AgentRunOptions | undefined {
  if (!options) return undefined;
  const { clearPendingPermissions: _, ...runOptions } = options;
  return runOptions;
}

export interface WaitForAgentOptions {
  signal?: AbortSignal;
  waitForActive?: boolean;
}

export interface WaitForAgentResult {
  status: AgentLifecycleStatus;
  permission: AgentPermissionRequest | null;
  lastMessage: string | null;
}

export interface WaitForAgentStartOptions {
  signal?: AbortSignal;
}

export type AttentionState =
  | { requiresAttention: false }
  | {
      requiresAttention: true;
      attentionReason: "finished" | "error" | "permission";
      attentionTimestamp: Date;
    };

/** Private helpers and background agents report to their creator, never to the user. */
function raisesAttention(agent: Pick<ManagedAgent, "internal" | "background">): boolean {
  return !agent.internal && !agent.background;
}

/** The attention a read agent gets back when marked unread; null while it is still working. */
function unreadAttentionReason(status: AgentLifecycleStatus): "finished" | "error" | null {
  if (status === "idle" || status === "closed") return "finished";
  if (status === "error") return "error";
  return null;
}

function resolveInitialAttention(input: AttentionState | undefined): AttentionState {
  if (input == null || !input.requiresAttention) {
    return { requiresAttention: false };
  }
  return {
    requiresAttention: true,
    attentionReason: input.attentionReason,
    attentionTimestamp: new Date(input.attentionTimestamp),
  };
}

interface StreamEventFlags {
  shouldDispatchEvent: boolean;
  shouldNotifyWaiters: boolean;
}

type ActiveTurnTerminalDisposition = "closed_current" | "stale" | "untracked";

interface HandleStreamEventOptions {
  fromHistory?: boolean;
}

interface ManagedAgentBase {
  id: string;
  provider: AgentProvider;
  cwd: string;
  /**
   * Workspace this agent belongs to, stamped at creation. Independent of cwd:
   * cwd answers "where does it run", workspaceId answers "which workspace owns it".
   * Null/undefined for legacy agents created before ownership stamping.
   */
  workspaceId?: string;
  owner?: AgentOwner;
  capabilities: AgentCapabilityFlags;
  config: AgentSessionConfig;
  /** Explicit launch overrides, before per-opening hooks and daemon-owned variables. */
  launchEnv?: Record<string, string>;
  /** Host-owned record that distinguishes automatic assignment from a manual profile pin. */
  accountPoolBinding?: AccountPoolBinding;
  runtimeInfo?: AgentRuntimeInfo;
  createdAt: Date;
  updatedAt: Date;
  availableModes: AgentMode[];
  controls?: AgentOptionControl[];
  /** `config.json` defaults deep-merged with `config.providerOptions`; refreshed on every state emit. */
  effectiveOptions?: ProviderOptions;
  currentModeId: string | null;
  pendingPermissions: Map<string, AgentPermissionRequest>;
  bufferedPermissionResolutions: Map<
    string,
    Extract<AgentStreamEvent, { type: "permission_resolved" }>
  >;
  inFlightPermissionResponses: Set<string>;
  pendingReplacement: boolean;
  persistence: AgentPersistenceHandle | null;
  historyPrimed: boolean;
  lastUserMessageAt: Date | null;
  activeTurnId: string | null;
  activeTurnStartedAt: Date | null;
  avatarExpression?: AvatarExpressionCue | null;
  lastUsage?: AgentUsage;
  lastError?: string;
  attention: AttentionState;
  foregroundTurnWaiters: Set<ForegroundTurnWaiter>;
  finalizedForegroundTurnIds: Set<string>;
  unsubscribeSession: (() => void) | null;
  /**
   * Internal agents are hidden from listings and don't trigger notifications.
   */
  internal?: boolean;
  /**
   * Background agents are durable but hidden from default discovery and never raise attention.
   * Fixed at creation.
   */
  background?: boolean;
  /**
   * User-defined labels for categorizing agents (e.g., { surface: "workspace" }).
   */
  labels: Record<string, string>;
  /** Plugin-owned data. Paseo persists and forwards it and never reads a key. */
  metadata: AgentMetadata;
}

type ManagedAgentWithSession = ManagedAgentBase & {
  session: AgentSession;
};

type ManagedAgentInitializing = ManagedAgentWithSession & {
  lifecycle: "initializing";
  activeForegroundTurnId: null;
};

type ManagedAgentIdle = ManagedAgentWithSession & {
  lifecycle: "idle";
  activeForegroundTurnId: null;
};

type ManagedAgentRunning = ManagedAgentWithSession & {
  lifecycle: "running";
  activeForegroundTurnId: string | null;
};

type ManagedAgentError = ManagedAgentWithSession & {
  lifecycle: "error";
  activeForegroundTurnId: null;
  lastError: string;
};

type ManagedAgentClosed = ManagedAgentBase & {
  lifecycle: "closed";
  session: null;
  activeForegroundTurnId: null;
};

export type ManagedAgent =
  | ManagedAgentInitializing
  | ManagedAgentIdle
  | ManagedAgentRunning
  | ManagedAgentError
  | ManagedAgentClosed;

export interface AgentMetricsSnapshot {
  total: number;
  subscriptionCount: number;
  byLifecycle: Record<string, number>;
  withActiveForegroundTurn: number;
  timelineStats: {
    totalItems: number;
    maxItemsPerAgent: number;
  };
}

type ActiveManagedAgent =
  | ManagedAgentInitializing
  | ManagedAgentIdle
  | ManagedAgentRunning
  | ManagedAgentError;

type LiveManagedAgent = ActiveManagedAgent;
type AgentLabelPatch = Record<string, string | null>;
type AgentMetadata = Record<string, JsonValue>;

function attachManagedTurnIdentity(
  agent: ActiveManagedAgent,
  event: AgentStreamEvent,
  fromHistory: boolean,
): { event: AgentStreamEvent; turnId: string | undefined } {
  const existingTurnId = getAgentStreamEventTurnId(event);
  if (fromHistory || existingTurnId !== undefined) {
    return { event, turnId: existingTurnId };
  }
  switch (event.type) {
    case "turn_started": {
      const turnId =
        agent.activeForegroundTurnId ?? agent.activeTurnId ?? `autonomous-${randomUUID()}`;
      return { event: { ...event, turnId }, turnId };
    }
    case "turn_completed":
    case "turn_failed":
    case "turn_canceled": {
      const turnId = agent.activeForegroundTurnId ?? agent.activeTurnId ?? undefined;
      return turnId ? { event: { ...event, turnId }, turnId } : { event, turnId };
    }
    case "timeline": {
      // Live provider items belong to the foreground turn that owns their dispatch.
      // Provider history deliberately keeps absent IDs because it has no daemon turn identity.
      const turnId = agent.activeForegroundTurnId ?? agent.activeTurnId ?? undefined;
      return turnId ? { event: { ...event, turnId }, turnId } : { event, turnId };
    }
    default:
      return { event, turnId: undefined };
  }
}

function limitAgentStreamEventContent(event: AgentStreamEvent): AgentStreamEvent {
  return event.type === "timeline"
    ? { ...event, item: limitAgentTimelineItemContent(event.item) }
    : event;
}

interface WriteLabelsResult {
  record: StoredAgentRecord | null;
  live: boolean;
}

interface AgentMetadataPatch {
  title?: string;
  labels?: AgentLabelPatch;
  metadata?: Record<string, JsonValue | null>;
}

const SYSTEM_ERROR_PREFIX = "[System Error]";

function normalizePersistenceForConfig(
  handle: AgentPersistenceHandle | null,
  config: AgentSessionConfig,
): AgentPersistenceHandle | null {
  if (!handle) {
    return null;
  }
  const { mcpServers: _launchMcpServers, ...metadata } = handle.metadata ?? {};
  return {
    ...handle,
    metadata: {
      ...metadata,
      cwd: config.cwd,
      ...(config.mcpServers ? { mcpServers: config.mcpServers } : {}),
    },
  };
}

interface SubscriptionRecord {
  callback: AgentSubscriber;
  agentId: string | null;
  includeInternal: boolean;
}

interface SteerEventBarrier {
  events: AgentStreamEvent[];
}

const BUSY_STATUSES: Set<AgentLifecycleStatus> = new Set(["initializing", "running"]);
const AgentIdSchema = z.guid();

function isAgentBusy(status: AgentLifecycleStatus): boolean {
  return BUSY_STATUSES.has(status);
}

function isTurnTerminalEvent(event: AgentStreamEvent): boolean {
  return (
    event.type === "turn_completed" ||
    event.type === "turn_failed" ||
    event.type === "turn_canceled"
  );
}

function abortMessage(reason: unknown, fallbackMessage: string): string {
  if (typeof reason === "string") return reason;
  if (reason instanceof Error) return reason.message;
  return fallbackMessage;
}

function createAbortError(signal: AbortSignal | undefined, fallbackMessage: string): Error {
  const message = abortMessage(signal?.reason, fallbackMessage);
  return Object.assign(new Error(message), { name: "AbortError" });
}

/** The user labels and plugin metadata an agent carries; both default to empty. */
function agentEntityData(source?: { labels?: Record<string, string>; metadata?: AgentMetadata }) {
  return { labels: source?.labels ?? {}, metadata: source?.metadata ?? {} };
}

// PASEO_WORKSPACE_ID lets an agent rename or archive its own workspace; several workspaces can
// share one cwd, so the agent can't work it out from PASEO_AGENT_CWD.
function agentIdentityEnv({
  agentId,
  cwd,
  opening,
}: {
  agentId: string;
  cwd: string;
  opening: { workspaceId?: string | null } | undefined;
}): Record<string, string> {
  const workspaceId = opening?.workspaceId;
  return {
    PASEO_AGENT_ID: agentId,
    PASEO_AGENT_CWD: cwd,
    ...(workspaceId ? { PASEO_WORKSPACE_ID: workspaceId } : {}),
  };
}

// Launch env and the registered agent must agree, or the next snapshot erases the stored workspace.
function resolveResumeWorkspaceId({
  options,
  record,
}: {
  options: { workspaceId?: string } | undefined;
  record: Pick<StoredAgentRecord, "workspaceId"> | null;
}): string | undefined {
  return options?.workspaceId ?? record?.workspaceId;
}

function validateAgentId(agentId: string, source: string): string {
  const result = AgentIdSchema.safeParse(agentId);
  if (!result.success) {
    throw new Error(`${source}: agentId must be a UUID`);
  }
  return result.data;
}

function buildExplicitTimelineSeedForRegister(
  now: Date,
  options:
    | {
        timeline?: AgentTimelineItem[];
        timelineRows?: AgentTimelineRow[];
        timelineNextSeq?: number;
        createdAt?: Date;
        updatedAt?: Date;
      }
    | undefined,
): SeedAgentTimelineOptions | null {
  const hasTimeline = Boolean(options?.timeline?.length);
  const hasTimelineRows = Boolean(options?.timelineRows?.length);
  const hasTimelineNextSeq = options?.timelineNextSeq !== undefined;
  if (!hasTimeline && !hasTimelineRows && !hasTimelineNextSeq) {
    return null;
  }
  return {
    items: options?.timeline,
    rows: options?.timelineRows,
    nextSeq: options?.timelineNextSeq,
    timestamp: (options?.updatedAt ?? options?.createdAt ?? now).toISOString(),
  };
}

function requiresPostToolAnswerRehydration(
  persistence: AgentPersistenceHandle | null | undefined,
): boolean {
  if (persistence?.provider !== "codex") return false;
  const retained = persistence.metadata?.paseoRetainedUserInput;
  return Boolean(retained && typeof retained === "object" && "postToolProof" in retained);
}

function buildImportedTimelineRows(entries: readonly ImportedTimelineEntry[]): AgentTimelineRow[] {
  const rows: AgentTimelineRow[] = [];
  for (const entry of entries) {
    for (const item of projectAgentMessages(entry.item)) {
      rows.push({
        seq: rows.length + 1,
        timestamp: entry.timestamp ?? new Date().toISOString(),
        item: limitAgentTimelineItemContent(item),
      });
    }
  }
  return rows;
}

function resolveImportedAgentTitle(
  config: AgentSessionConfig,
  timelineRows: readonly AgentTimelineRow[],
): string | null {
  const initialPrompt = getFirstUserMessageTextFromRows(timelineRows);
  if (!initialPrompt) {
    return null;
  }
  const { explicitTitle, provisionalTitle } = resolveCreateAgentTitles({
    configTitle: config.title,
    initialPrompt,
  });
  return explicitTitle ?? provisionalTitle ?? null;
}

function getFirstUserMessageTextFromRows(rows: readonly AgentTimelineRow[]): string | null {
  for (const row of rows) {
    const item = row.item;
    if (item.type !== "user_message") {
      continue;
    }
    const text = item.text.trim();
    if (text) {
      return text;
    }
  }
  return null;
}

function shouldDetachFromArchivedParent(
  parent: Pick<StoredAgentRecord, "workspaceId">,
  child: StoredAgentRecord,
): boolean {
  const isCrossWorkspace =
    parent.workspaceId !== undefined &&
    child.workspaceId !== undefined &&
    parent.workspaceId !== child.workspaceId;
  return isCrossWorkspace || hasOpenAgentTab(child.labels);
}

function detachedAgentLabelPatch(labels: Record<string, string>): AgentLabelPatch {
  const patch: AgentLabelPatch = { [PARENT_AGENT_ID_LABEL]: null };
  for (const label of Object.keys(labels)) {
    if (isOpenAgentTabLabel(label)) {
      patch[label] = null;
    }
  }
  return patch;
}

/**
 * How long an archived internal agent stays readable by id. Storage plays this
 * role for public agents; internal agents never reach it, and a one-shot helper
 * can finish and auto-archive before its creator's `waitForFinish` arrives.
 */
const RETIRED_INTERNAL_AGENT_TTL_MS = 10 * 60 * 1000;
const RETIRED_INTERNAL_AGENT_LIMIT = 500;

export interface RetiredInternalAgent {
  record: ArchivedStoredAgentRecord;
  lastMessage: string | null;
}

export class AgentManager {
  private readonly pluginLifecycle: PluginLifecycle | undefined;
  private readonly retiredInternalAgents = new Map<
    string,
    RetiredInternalAgent & { expiresAt: number }
  >();
  private readonly clients = new Map<AgentProvider, AgentClient>();
  private readonly providerEnabled = new Map<AgentProvider, boolean>();
  private readonly providerDefinitions = new Map<AgentProvider, ProviderEnabledFlag>();
  private readonly agents = new Map<string, LiveManagedAgent>();
  private readonly nativeAvatarStreams = new Map<
    string,
    { source: object; agentId: string; stream: NativeAvatarStream }
  >();
  private readonly avatarPresence = new AvatarPresenceRuntime(
    (id) => {
      const agent = this.agents.get(id);
      if (agent) this.avatarExpressions.clear(agent);
    },
    (id, source) => {
      for (const entry of this.nativeAvatarStreams.values())
        if (entry.agentId === id && entry.source === source) entry.stream.cancel();
    },
  );
  private readonly nativeGestureCalls = new Map<
    string,
    {
      source: object;
      callId: string;
      capture(signal: AbortSignal, validate?: () => Promise<boolean>): AvatarGestureRoute | null;
    }
  >();
  private readonly avatarExpressions = new AvatarExpressionRuntime<ManagedAgent>((agent) => {
    if (this.agents.get(agent.id) !== agent) return;
    this.touchUpdatedAt(agent);
    this.emitState(agent, { persist: false });
  });
  private readonly timelineStore: InMemoryAgentTimelineStore;
  private readonly providerSubagents = new ProviderSubagentStore();
  private readonly backgroundWork = new AgentBackgroundWorkStore();
  private readonly workerHandoffs = new Set<string>();
  private readonly agentsAwaitingInitialSnapshotPersist = new Set<string>();
  private readonly sessionEventTails = new Map<string, Promise<void>>();
  private readonly installedUpdateDrains = new Map<
    string,
    (session: AgentSession | undefined, event: AgentStreamEvent) => boolean
  >();
  private readonly steerEventBarriers = new Map<string, SteerEventBarrier>();
  private readonly leadCompactionGate = new LeadCompactionGate();
  private readonly automaticCompactionSamples = new WeakMap<AgentSession, number>();
  private readonly leadCompactionRequests = new Map<
    string,
    { turnId: string; session: AgentSession; sessionId: string }
  >();
  private readonly foregroundMutationTails = new Map<string, Promise<void>>();
  private readonly runs = new AgentRunState();
  private readonly subscribers = new Set<SubscriptionRecord>();
  private readonly idFactory: () => string;
  private readonly registry?: AgentStorage;
  private readonly paseoHome?: string;
  private readonly projectLeadRequests?: ProjectLeadRequests;
  private readonly durableTimelineStore?: AgentTimelineStore;
  private readonly previousStatuses = new Map<string, AgentLifecycleStatus>();
  private readonly backgroundTasks = new Set<Promise<void>>();
  private readonly agentRegistrationTasks = new Set<Promise<void>>();
  private readonly workspaceRegistrationAdmissions = new AsyncLocalStorage<
    Map<string, () => void>
  >();
  private readonly unresolvedRegistrationClosures = new Set<string>();
  private readonly deletingSessionWorkspaces = new Set<string>();
  private readonly inFlightAgentCloses = new Map<string, Promise<void>>();
  private readonly historySessions = new WeakSet<AgentSession>();
  private readonly detachedLeadSessionDirectories = new WeakMap<AgentSession, string>();
  private readonly reloadedSessionCloses = new WeakMap<AgentSession, Promise<void>>();
  private readonly runtimeCleanupIdentities = new WeakMap<AgentSession, object>();
  private readonly collectingRuntimes = new Set<string>();
  private readonly conversationMutations = new Set<string>();
  private readonly cascadeDeletionFences = new Set<string>();
  private readonly nativeTaskDeletionFences = new Set<string>();
  private parentLabelWrites = 0;
  private readonly lifecycleMutationTails = new Map<string, Promise<void>>();
  private readonly agentStreamCoalescer: AgentStreamCoalescer;
  private mcpBaseUrl: string | null;
  private readonly mcpAuthToken: string | null;
  private readonly mcpCallerTokenFor?: (agentId: string) => string;
  private sessionOpenGeneration = 0;
  private readonly sessionOpenGenerations = new Map<string, number>();
  private readonly attachedPluginTools = new Map<string, AttachedAgentTool[]>();
  private readonly pluginAgentTools: PluginAgentToolsRuntime | undefined;
  private paseoToolsEnabled = true;
  private paseoToolCatalogFactory: PaseoToolCatalogFactory | null = null;
  private readonly paseoToolPolicies = new Map<string, ProviderPaseoToolsPolicy | undefined>();
  private readonly resolvePaseoToolPolicy: (
    provider: AgentProvider,
  ) => ProviderPaseoToolsPolicy | undefined;
  private appendSystemPrompt: string;
  private leadPersona: string | undefined;
  private readonly avatarReactionOwners = new Map<string, AbortController>();
  private readonly avatarUserRevisions = new Map<string, number>();
  private readonly selfDevelopmentPolicyConfig = process.env.PASEO_SELF_DEVELOPMENT_POLICY;
  private onAgentAttention?: AgentAttentionCallback;
  private onAgentArchived?: AgentArchivedCallback;
  private onWorkspaceStateMayHaveChanged?: (params: { cwd: string }) => void;
  private logger: Logger;
  private readonly rescueTimeouts: Required<AgentManagerRescueTimeouts>;
  private readonly beforeSteerUnavailableFallback?: AgentManagerOptions["beforeSteerUnavailableFallback"];
  private acceptingAgentRegistrations = true;
  private readonly workspaceIsActive?: AgentManagerOptions["workspaceIsActive"];
  private readonly leadAccountRouting?: AgentManagerOptions["leadAccountRouting"];

  readonly updateAdmission: UpdateAdmissionFence;
  readonly taskFinalizationGate = new WorkspaceTaskFinalizationGate();

  constructor(options: AgentManagerOptions) {
    this.paseoHome = options.paseoHome;
    if (this.paseoHome) this.projectLeadRequests = new ProjectLeadRequests(
      resolve(this.paseoHome, "project-lead-link-requests.json"),
    );
    this.workspaceIsActive = options.workspaceIsActive;
    this.leadAccountRouting = options.leadAccountRouting;
    this.updateAdmission = resolveUpdateAdmission(options.updateAdmission);
    this.pluginLifecycle = options.pluginLifecycle;
    this.pluginAgentTools = options.pluginAgentTools;
    this.timelineStore = options.timelineStore ?? new InMemoryAgentTimelineStore();
    this.idFactory = options.idFactory ?? (() => randomUUID());
    this.registry = options?.registry;
    this.durableTimelineStore = options?.durableTimelineStore;
    this.onAgentAttention = options?.onAgentAttention;
    this.onWorkspaceStateMayHaveChanged = options?.onWorkspaceStateMayHaveChanged;
    this.mcpBaseUrl = options?.mcpBaseUrl ?? null;
    this.mcpAuthToken = options?.mcpAuthToken ?? null;
    this.mcpCallerTokenFor = options.mcpCallerTokenFor;
    this.configurePaseoTools(options);
    this.resolvePaseoToolPolicy = options.resolvePaseoToolPolicy ?? (() => undefined);
    this.appendSystemPrompt = options.appendSystemPrompt ?? "";
    this.leadPersona = options.leadPersona;
    this.logger = options.logger.child({
      module: "agent",
      component: "agent-manager",
    });
    this.rescueTimeouts = {
      reloadSessionCloseMs:
        options.rescueTimeouts?.reloadSessionCloseMs ?? RELOAD_SESSION_CLOSE_TIMEOUT_MS,
      interruptSessionMs:
        options.rescueTimeouts?.interruptSessionMs ?? INTERRUPT_SESSION_TIMEOUT_MS,
    };
    this.beforeSteerUnavailableFallback = options.beforeSteerUnavailableFallback;
    this.agentStreamCoalescer = new AgentStreamCoalescer({
      windowMs: options.agentStreamCoalesceWindowMs ?? AGENT_STREAM_COALESCE_DEFAULT_WINDOW_MS,
      timers: { setTimeout, clearTimeout },
      onFlush: ({ agentId, item, provider, turnId }) => {
        const event = this.recordAndDispatchTimelineItem(agentId, item, provider, turnId);
        this.notifyForegroundTurnWaiters(agentId, event);
      },
    });
    this.updateProviderRegistry({
      providerDefinitions: options.providerDefinitions ?? {},
      clients: options.clients ?? {},
    });
  }

  private configurePaseoTools(options: AgentManagerOptions): void {
    this.paseoToolsEnabled = options.paseoToolsEnabled ?? true;
    this.paseoToolCatalogFactory = options.paseoToolCatalogFactory ?? null;
  }

  registerClient(provider: AgentProvider, client: AgentClient): void {
    this.clients.set(provider, client);
  }

  updateProviderRegistry(input: {
    providerDefinitions: ProviderEnabledMap;
    clients: ProviderClientMap;
    retiredProviders?: readonly AgentProvider[];
  }): void {
    this.providerEnabled.clear();
    this.providerDefinitions.clear();
    for (const [provider, definition] of Object.entries(input.providerDefinitions)) {
      if (definition) {
        this.providerEnabled.set(provider, definition.enabled);
        this.providerDefinitions.set(provider, definition);
      }
    }

    this.clients.clear();
    for (const [provider, client] of Object.entries(input.clients)) {
      if (client) {
        this.clients.set(provider, client);
      }
    }

    for (const provider of input.retiredProviders ?? []) {
      for (const agent of this.agents.values()) {
        if (agent.provider !== provider) continue;
        void this.closeAgent(agent.id).catch((error) => {
          this.logger.warn(
            { err: error, agentId: agent.id, provider },
            "Failed to close agent after provider retirement",
          );
        });
      }
    }
  }

  getRegisteredProviderIds(): AgentProvider[] {
    return Array.from(this.clients.keys());
  }

  setAgentAttentionCallback(callback: AgentAttentionCallback): void {
    this.onAgentAttention = callback;
  }

  setAgentArchivedCallback(callback: AgentArchivedCallback): void {
    this.onAgentArchived = callback;
  }

  setMcpBaseUrl(url: string | null): void {
    this.mcpBaseUrl = url;
  }

  prepareForShutdown(): void {
    this.acceptingAgentRegistrations = false;
  }

  setPaseoToolsEnabled(enabled: boolean): void {
    this.paseoToolsEnabled = enabled;
  }

  setPaseoToolCatalogFactory(factory: PaseoToolCatalogFactory | null): void {
    this.paseoToolCatalogFactory = factory;
  }

  invalidatePluginSessions(): void {
    this.sessionOpenGeneration++;
  }

  async reloadStalePluginSession(agentId: string): Promise<void> {
    if (!this.needsPluginSessionReload(agentId)) return;
    await this.trackAgentRegistrationOperation(() =>
      this.runLifecycleMutation(agentId, async () => {
        if (!this.needsPluginSessionReload(agentId)) return;
        await this.reloadAgentSessionInternal(agentId);
      }),
    );
  }

  private needsPluginSessionReload(agentId: string): boolean {
    const agent = this.getAgent(agentId);
    return (
      agent !== null &&
      agent.lifecycle !== "closed" &&
      this.sessionOpenGenerations.get(agentId) !== this.sessionOpenGeneration &&
      !this.hasInFlightRun(agentId)
    );
  }

  getPluginTools(agentId: string): readonly AttachedAgentTool[] {
    return (this.attachedPluginTools.get(agentId) ?? []).filter((tool) =>
      this.pluginAgentTools?.isToolPluginAvailable(tool.pluginId, tool.pluginInstanceId),
    );
  }

  async executePluginTool(
    tool: AttachedAgentTool,
    agentId: string,
    input: unknown,
    signal?: AbortSignal,
  ): Promise<AgentToolResult> {
    const agent = this.getAgent(agentId);
    if (!agent || agent.lifecycle === "closed") throw new Error(`Agent is not live: ${agentId}`);
    if (!this.pluginAgentTools) throw new Error("Plugin tools are unavailable");
    const record = await this.registry?.get(agentId);
    return this.pluginAgentTools.callTool(
      tool.pluginId,
      tool.pluginInstanceId,
      describeHookAgent({
        ...agent,
        title: record?.title ?? agent.config.title,
      }),
      tool.name,
      input,
      signal,
    );
  }

  private detachPluginTools(agentId: string): void {
    this.attachedPluginTools.delete(agentId);
    this.sessionOpenGenerations.delete(agentId);
    this.pluginAgentTools?.detachTools(agentId);
  }

  getPaseoToolPolicy(agentId: string): ProviderPaseoToolsPolicy | undefined {
    return this.paseoToolPolicies.get(agentId);
  }

  /**
   * Capability token the daemon's own MCP clients must present to the Agent MCP
   * endpoint when a daemon password is configured. Read by the per-client
   * session to authenticate its own MCP connection. Stays in the daemon — never
   * sent to remote clients.
   */
  getMcpAuthToken(): string | null {
    return this.mcpAuthToken;
  }

  setLeadPersona(persona: string | undefined): void {
    // Existing provider sessions keep their current prompt until a normal reload/resume.
    this.leadPersona = persona;
    for (const owner of this.avatarReactionOwners.values()) owner.abort();
  }

  setAppendSystemPrompt(prompt: string | null | undefined): void {
    this.appendSystemPrompt = prompt ?? "";
  }

  public getMetricsSnapshot(): AgentMetricsSnapshot {
    const byLifecycle: Record<string, number> = {};
    let withActiveForegroundTurn = 0;
    let totalItems = 0;
    let maxItemsPerAgent = 0;

    for (const agent of this.agents.values()) {
      byLifecycle[agent.lifecycle] = (byLifecycle[agent.lifecycle] ?? 0) + 1;

      if (agent.activeForegroundTurnId !== null) {
        withActiveForegroundTurn++;
      }

      if (!this.timelineStore.has(agent.id)) {
        continue;
      }

      const len = this.timelineStore.getItems(agent.id).length;
      totalItems += len;
      if (len > maxItemsPerAgent) {
        maxItemsPerAgent = len;
      }
    }

    return {
      total: this.agents.size,
      subscriptionCount: this.subscribers.size,
      byLifecycle,
      withActiveForegroundTurn,
      timelineStats: {
        totalItems,
        maxItemsPerAgent,
      },
    };
  }

  private touchUpdatedAt(agent: ManagedAgent): Date {
    const nowMs = Date.now();
    const previousMs = agent.updatedAt.getTime();
    const nextMs = nowMs > previousMs ? nowMs : previousMs + 1;
    const next = new Date(nextMs);
    agent.updatedAt = next;
    return next;
  }

  private nextStoredUpdatedAt(record: StoredAgentRecord): string {
    const previousMs = Date.parse(record.updatedAt);
    const nowMs = Date.now();
    const nextMs = nowMs > previousMs ? nowMs : previousMs + 1;
    return new Date(nextMs).toISOString();
  }

  hasInFlightRun(agentId: string): boolean {
    const agent = this.agents.get(agentId);
    if (!agent) {
      return false;
    }

    return (
      agent.lifecycle === "running" ||
      Boolean(agent.activeForegroundTurnId) ||
      this.runs.hasRun(agentId)
    );
  }

  subscribe(callback: AgentSubscriber, options?: SubscribeOptions): () => void {
    const targetAgentId =
      options?.agentId == null ? null : validateAgentId(options.agentId, "subscribe");
    const record: SubscriptionRecord = {
      callback,
      agentId: targetAgentId,
      includeInternal: options?.includeInternal === true,
    };
    this.subscribers.add(record);

    if (options?.replayState !== false) {
      if (record.agentId) {
        const agent = this.agents.get(record.agentId);
        if (agent) {
          callback({
            type: "agent_state",
            agent: { ...agent },
          });
        }
      } else {
        // Global subscribers skip internal agents unless they opted in.
        for (const agent of this.agents.values()) {
          if (agent.internal && !record.includeInternal) {
            continue;
          }
          callback({
            type: "agent_state",
            agent: { ...agent },
          });
        }
      }
    }

    return () => {
      this.subscribers.delete(record);
    };
  }

  subscriptionCount(): number {
    return this.subscribers.size;
  }

  listAgents(options?: { includeInternal?: boolean }): ManagedAgent[] {
    return Array.from(this.agents.values())
      .filter((agent) => options?.includeInternal === true || !agent.internal)
      .map((agent) => Object.assign({}, agent));
  }

  /** Archived internal agents still readable by id; see getRetiredInternalAgent. */
  listRetiredInternalAgents(): RetiredInternalAgent[] {
    const now = Date.now();
    const retired: RetiredInternalAgent[] = [];
    for (const [agentId, entry] of this.retiredInternalAgents) {
      if (entry.expiresAt <= now) {
        this.retiredInternalAgents.delete(agentId);
        continue;
      }
      retired.push({ record: entry.record, lastMessage: entry.lastMessage });
    }
    return retired;
  }

  async listImportableSessions(
    options?: ImportablePersistedAgentQueryOptions,
  ): Promise<ManagedImportableSessionsResult> {
    const providerEntries = Array.from(this.clients.entries()).filter(
      ([provider, client]) =>
        client.capabilities.supportsSessionListing &&
        !!client.listImportableSessions &&
        this.isProviderImportable(provider, options?.providerFilter),
    );
    const providerResults = await Promise.all(
      providerEntries.map(async ([provider, client]) => {
        try {
          const sessions = await withTimeout(
            client.listImportableSessions!({
              limit: options?.limit,
              query: options?.query,
              scanLimit: options?.scanLimit,
              cwd: options?.cwd,
            }),
            IMPORTABLE_SESSION_LIST_TIMEOUT_MS,
            `Timed out listing importable sessions for provider '${provider}' after ${IMPORTABLE_SESSION_LIST_TIMEOUT_MS}ms`,
          );
          return {
            sessions: sessions
              .filter((session) => matchesImportableSessionQuery(session, options?.query))
              .map((session) => Object.assign(session, { provider })),
            error: null,
          };
        } catch (error) {
          this.logger.warn(
            { err: error, provider },
            "Failed to list importable sessions for provider",
          );
          return {
            sessions: [],
            error: {
              provider,
              message: error instanceof Error ? error.message : String(error),
            },
          };
        }
      }),
    );
    const sessions = providerResults.flatMap((result) => result.sessions);

    const limit = options?.limit ?? 20;
    return {
      sessions: sessions
        .sort((a, b) => b.lastActivityAt.getTime() - a.lastActivityAt.getTime())
        .slice(0, limit),
      providerErrors: providerResults.flatMap((result) => (result.error ? [result.error] : [])),
    };
  }

  private isProviderImportable(
    provider: AgentProvider,
    providerFilter: Set<string> | undefined,
  ): boolean {
    if (this.providerEnabled.get(provider) === false) {
      return false;
    }
    if (providerFilter && !providerFilter.has(provider)) {
      return false;
    }
    return true;
  }

  async listProviderAvailability(): Promise<ProviderAvailability[]> {
    return Promise.all(
      Array.from(this.clients.keys()).map((provider) => this.getProviderAvailability(provider)),
    );
  }

  async getProviderAvailability(provider: AgentProvider): Promise<ProviderAvailability> {
    const client = this.clients.get(provider);
    if (!client) {
      return {
        provider,
        available: false,
        error: `No client registered for provider '${provider}'`,
      };
    }

    try {
      const available = await client.isAvailable();
      return {
        provider,
        available,
        error: null,
      };
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      this.logger.warn({ err: error, provider }, "Failed to check provider availability");
      return {
        provider,
        available: false,
        error: message,
      };
    }
  }

  async listDraftCommands(config: AgentSessionConfig): Promise<AgentSlashCommand[]> {
    const normalizedConfig = await this.normalizeConfig(config, {
      resolveDefaultModel: false,
    });
    const client = this.requireClient(normalizedConfig.provider);
    if (!normalizedConfig.model) {
      return [];
    }
    const available = await client.isAvailable();
    if (!available) {
      throw new Error(
        `Provider '${normalizedConfig.provider}' is not available. Please ensure the CLI is installed.`,
      );
    }

    if (client.listCommands) {
      return await client.listCommands(normalizedConfig);
    }

    const session = await client.createSession(normalizedConfig);
    try {
      if (!session.listCommands) {
        throw new Error(
          `Provider '${normalizedConfig.provider}' does not support listing commands`,
        );
      }
      return await session.listCommands();
    } finally {
      try {
        await session.close();
      } catch (error) {
        this.logger.warn(
          { err: error, provider: normalizedConfig.provider },
          "Failed to close draft command listing session",
        );
      }
    }
  }

  async listDraftControls(config: AgentSessionConfig): Promise<AgentDraftControls> {
    const normalizedConfig = await this.normalizeConfig(config, {
      resolveDefaultModel: false,
    });
    const client = this.requireClient(normalizedConfig.provider);
    const options = this.effectiveOptionsFor(
      normalizedConfig.provider,
      normalizedConfig.providerOptions,
    );
    if (!normalizedConfig.model && !client.listControls) {
      return { controls: [], options };
    }
    const available = await client.isAvailable();
    if (!available) {
      throw new Error(
        `Provider '${normalizedConfig.provider}' is not available. Please ensure the CLI is installed.`,
      );
    }

    if (client.listControls) {
      return await client.listControls(normalizedConfig);
    }

    const session = await client.createSession(normalizedConfig);
    try {
      // The options a session opens with, as create would report them, so the controls'
      // selection matches what the first turn runs with.
      return {
        controls: session.controls ?? [],
        options: this.openedEffectiveOptions({
          session,
          launchedOptions: options,
        }),
      };
    } finally {
      try {
        await session.close();
      } catch (error) {
        this.logger.warn(
          { err: error, provider: normalizedConfig.provider },
          "Failed to close draft feature listing session",
        );
      }
    }
  }

  async hasStoredUsageAgent(id: string): Promise<boolean> {
    const record = await this.registry?.get(id);
    return !!record && !record.internal;
  }

  async dormantUsageAccounts(id: string): Promise<UsageAccountLocator[]> {
    const record = await this.registry?.get(id);
    const accounts = record?.usageAccounts;
    if (
      !record ||
      record.internal ||
      record.archivedAt ||
      !accounts ||
      record.provider !== accounts.provider ||
      record.persistence?.provider !== accounts.provider ||
      record.persistence.sessionId !== accounts.sessionId
    )
      return [];
    return accounts.locators;
  }

  private async readHistoricalSessionContext(
    record: NonNullable<Awaited<ReturnType<AgentStorage["get"]>>>,
    provider: AgentProvider,
    sessionId: string,
    model: string | null,
  ): Promise<AgentUsage | undefined> {
    if (
      record.persistence?.sessionId !== sessionId ||
      record.persistence.provider !== provider ||
      record.provider !== provider ||
      (record.config?.model ?? null) !== model
    )
      return;
    const binding = { provider, sessionId, model };
    const saved = readStoredSessionContext(record.lastSessionContext, binding);
    if (saved) return saved;
    const client = this.clients.get(record.provider);
    if (
      !model ||
      record.internal ||
      record.archivedAt ||
      record.lastStatus !== "closed" ||
      !client?.readPersistedSessionContext ||
      this.providerEnabled.get(record.provider) === false
    )
      return;
    let measured: AgentUsage | undefined;
    try {
      measured = await client.readPersistedSessionContext({
        sessionId,
        model,
        cwd: record.cwd,
        env: record.launchEnv,
      });
    } catch {
      // Missing or inaccessible native history leaves context unknown, not a session error.
      return;
    }
    const current = await this.registry?.get(record.id);
    if (
      !current ||
      current.internal ||
      current.archivedAt ||
      current.lastStatus !== "closed" ||
      current.updatedAt !== record.updatedAt ||
      current.cwd !== record.cwd ||
      current.provider !== provider ||
      current.persistence?.provider !== provider ||
      current.persistence.sessionId !== sessionId ||
      current.config?.model !== model ||
      this.clients.get(provider) !== client ||
      this.providerEnabled.get(provider) === false
    )
      return;
    return (
      readStoredSessionContext(current.lastSessionContext, binding) ??
      readStoredSessionContext(captureStoredSessionContext(measured, binding), binding)
    );
  }

  /** A targeted detail read can restore old history without resuming any provider. */
  async readDormantSessionContext(id: string): Promise<AgentUsage | undefined> {
    const record = await this.registry?.get(id);
    if (
      !record?.persistence?.sessionId ||
      record.internal ||
      record.archivedAt ||
      record.lastStatus !== "closed" ||
      this.agents.has(id)
    )
      return;
    const usage = await this.readHistoricalSessionContext(
      record,
      record.provider,
      record.persistence.sessionId,
      record.config?.model ?? null,
    );
    return this.agents.has(id) ? undefined : usage;
  }

  async configuredDormantUsage(id: string) {
    const record = await this.registry?.get(id);
    if (
      !record ||
      record.internal ||
      record.archivedAt ||
      record.usageAccounts ||
      this.usageSession(id)
    )
      return null;
    if (this.providerEnabled.get(record.provider) === false) return null;
    const scope = this.clients.get(record.provider)?.configuredUsageScope?.({
      model: record.config?.model ?? record.runtimeInfo?.model ?? undefined,
      env: record.launchEnv,
      metadata: record.persistence?.metadata,
    });
    if (!scope) return null;
    return {
      ...scope,
      sessionKey: JSON.stringify([
        record.provider,
        record.persistence?.sessionId,
        record.updatedAt,
      ]),
    };
  }

  async rememberUsageAccounts(
    id: string,
    launch: UsageLaunchIdentity,
    locators: UsageAccountLocator[],
  ) {
    const agent = this.getAgent(id);
    const sessionId = agent?.persistence?.sessionId;
    if (!agent || !sessionId || !isSameUsageLaunch(this.usageSession(id), launch)) return;
    await this.registry?.recordUsageAccounts(
      id,
      agent.provider,
      sessionId,
      locators,
      () =>
        isSameUsageLaunch(this.usageSession(id), launch) &&
        this.getAgent(id)?.persistence?.sessionId === sessionId,
    );
  }

  usageSession(id: string) {
    const agent = this.agents.get(id);
    return agent?.session?.usageSession?.() ?? null;
  }

  getAgent(id: string): ManagedAgent | null {
    const agent = this.agents.get(id);
    return agent ? { ...agent } : null;
  }

  private requireContextLead(agentId: string) {
    const agent = this.requireSessionAgent(agentId);
    if (
      agent.internal ||
      agent.owner ||
      agent.labels["paseo.role"] !== "assistant" ||
      agent.labels[PARENT_AGENT_ID_LABEL] ||
      this.historySessions.has(agent.session)
    ) {
      throw new Error("This tool is only available within your active lead conversation.");
    }
    return agent;
  }

  async reactToOwnCurrentMessage(agentId: string, emoji: LeadMessageReaction) {
    return this.runLifecycleMutation(agentId, async () => {
      const agent = this.requireContextLead(agentId);
      const session = agent.session;
      const sessionId = session.id ?? session.describePersistence()?.sessionId;
      const turnId = agent.activeForegroundTurnId;
      if (!sessionId || !turnId) throw new Error("A reaction requires an active user turn.");
      const epoch = this.timelineStore.getEpoch(agentId);
      const readTarget = () => {
        const matches = this.timelineStore
          .getRows(agentId)
          .filter(
            (row) =>
              row.item.type === "user_message" &&
              row.turnId === turnId &&
              row.item.clientMessageId &&
              !row.item.source &&
              !row.item.avatarGesture &&
              !row.item.avatarAction,
          );
        // Steered turns can carry more than one human input, with no reliable reply target.
        return matches.length === 1 ? matches[0] : undefined;
      };
      const row = readTarget();
      // A provider-native ID is necessary to safely reattach the reaction after replay.
      if (!row?.providerMessageId)
        throw new Error(
          "The current user message has no stable provider identity for a reaction. Reply normally.",
        );
      const messageId = row.providerMessageId;
      const assertCurrent = () => {
        const current = this.requireContextLead(agentId);
        if (
          current.session !== session ||
          current.activeForegroundTurnId !== turnId ||
          this.timelineStore.getEpoch(agentId) !== epoch ||
          readTarget()?.seq !== row.seq
        )
          throw new Error("The active user message changed.");
      };
      if (row.item.type === "user_message" && row.item.leadReaction === emoji) {
        return { reacted: true as const, emoji };
      }
      await this.requireRegistry().saveLeadMessageReaction(
        agentId,
        {
          sessionId,
          provider: agent.provider,
          messageId,
          emoji,
        },
        assertCurrent,
      );
      assertCurrent();
      this.agentStreamCoalescer.flushAndDiscard(agentId);
      const updatedEpoch = this.timelineStore.setLeadMessageReaction(agentId, row.seq, emoji);
      const updatedRow = this.timelineStore.getRows(agentId).find(({ seq }) => seq === row.seq);
      if (updatedRow) this.enqueueDurableTimelineUpdate(agentId, updatedRow);
      this.dispatch({ type: "timeline_replacement", agentId, epoch: updatedEpoch });
      return { reacted: true as const, emoji };
    });
  }

  private async mergeLeadMessageReactions(
    agent: ActiveManagedAgent,
    events: Extract<AgentStreamEvent, { type: "timeline" }>[],
  ): Promise<void> {
    const sessionId = agent.session.id ?? agent.session.describePersistence()?.sessionId;
    if (!sessionId) return;
    const saved = (await this.registry?.get(agent.id))?.leadMessageReactions ?? [];
    if (!saved.length) return;
    const byMessage = new Map(
      saved
        .filter(
          (reaction) => reaction.sessionId === sessionId && reaction.provider === agent.provider,
        )
        .map((reaction) => [reaction.messageId, reaction.emoji] as const),
    );
    for (const event of events) {
      if (event.item.type !== "user_message" || event.item.source || !event.item.messageId)
        continue;
      const leadReaction = byMessage.get(event.item.messageId);
      if (leadReaction) event.item = { ...event.item, leadReaction };
    }
  }

  async readOwnLeadContext(agentId: string) {
    const agent = this.requireContextLead(agentId);
    const session = agent.session;
    const record = await this.requireRegistry().get(agentId);
    if (this.requireContextLead(agentId).session !== session)
      throw new Error("The lead session changed. Check its status again.");
    const checkpoint = record?.leadContextCheckpoint;
    const sessionId = session.id ?? session.describePersistence()?.sessionId ?? null;
    return {
      provider: agent.provider,
      model: agent.runtimeInfo?.model ?? agent.config.model ?? null,
      context: summarizeLeadContext(agent.lastUsage),
      canRequestCompaction: this.supportsLeadCompaction(agent),
      compactionQueued: this.leadCompactionRequests.get(agentId)?.session === session,
      checkpoint:
        checkpoint && checkpoint.sessionId === sessionId
          ? {
              savedAt: checkpoint.savedAt,
              progress: checkpoint.progress,
              nextStep: checkpoint.nextStep,
            }
          : null,
    };
  }

  async saveOwnLeadContext(agentId: string, note: LeadContextNote, requestCompaction: boolean) {
    return this.runLifecycleMutation(agentId, async () => {
      const agent = this.requireContextLead(agentId);
      const session = agent.session;
      const sessionId = session.id ?? session.describePersistence()?.sessionId;
      if (!sessionId) throw new Error("The provider has not established a native session yet.");
      const turnId = agent.activeForegroundTurnId;
      const assertCurrent = () => {
        this.assertCascadeDeletionAttachmentAvailable(agentId);
        if (
          this.conversationMutations.has(agentId) ||
          this.requireContextLead(agentId).session !== session ||
          agent.activeForegroundTurnId !== turnId
        ) {
          throw new Error("The lead session changed before the checkpoint could be saved.");
        }
      };
      const savedAt = new Date().toISOString();
      await this.requireRegistry().saveLeadContextCheckpoint(
        agentId,
        { ...note, savedAt, sessionId },
        assertCurrent,
      );
      assertCurrent();
      if (!requestCompaction) return { savedAt, compaction: "not_requested" as const };
      if (!this.supportsLeadCompaction(agent))
        return { savedAt, compaction: "unsupported" as const };
      if (!turnId) return { savedAt, compaction: "no_active_turn" as const };
      this.leadCompactionRequests.set(agentId, { turnId, session, sessionId });
      return { savedAt, compaction: "queued_after_turn" as const };
    });
  }

  private supportsLeadCompaction(agent: ActiveManagedAgent) {
    // A provider must opt in by exposing a command that awaits actual settlement.
    // Never translate unsupported compaction into a prompt or edit native history.
    return Boolean(agent.session.runManagedCompaction);
  }

  private settleLeadCompaction(
    agent: ActiveManagedAgent,
    turnId: string | undefined,
    completed: boolean,
  ) {
    const queued = this.leadCompactionRequests.get(agent.id);
    const requested =
      queued?.turnId === turnId && queued?.session === agent.session ? queued : null;
    if (requested) this.leadCompactionRequests.delete(agent.id);
    if (!completed || !turnId) return;
    const sessionId = agent.session.id ?? agent.session.describePersistence()?.sessionId;
    if (
      !requested &&
      (!sessionId ||
        !agent.session.runManagedCompaction ||
        !agent.session.canRunAutomaticCompaction ||
        !reachedPaseoCompactionCeiling(agent.lastUsage))
    )
      return;
    const request = requested ?? { turnId, session: agent.session, sessionId };
    setImmediate(() => {
      void this.runForegroundMutation(agent.id, async () => {
        // User prompting, closing, changing model or updating wins. This is
        // optional maintenance, not an obstacle to the user's next turn.
        if (
          this.agents.get(agent.id) !== agent ||
          agent.session !== request.session ||
          (agent.session.id ?? agent.session.describePersistence()?.sessionId) !==
            request.sessionId ||
          agent.lifecycle !== "idle" ||
          agent.pendingReplacement ||
          agent.pendingPermissions.size > 0 ||
          agent.activeForegroundTurnId ||
          this.runs.hasRun(agent.id) ||
          this.conversationMutations.has(agent.id) ||
          this.cascadeDeletionFences.has(agent.id) ||
          (requested ? agent.labels["paseo.role"] !== "assistant" : agent.config.internal === true)
        )
          return;
        const used = summarizeLeadContext(agent.lastUsage).usedPct;
        if (requested) {
          if (used !== null && used < 70 && !reachedPaseoCompactionCeiling(agent.lastUsage)) return;
        } else {
          if (!reachedPaseoCompactionCeiling(agent.lastUsage)) return;
          const sample = agent.lastUsage?.contextWindowUsedTokens;
          if (
            typeof sample !== "number" ||
            this.automaticCompactionSamples.get(agent.session) === sample
          )
            return;
          if (
            !(await request.session.canRunAutomaticCompaction?.()) ||
            request.session !== agent.session ||
            agent.lifecycle !== "idle" ||
            agent.activeForegroundTurnId ||
            this.runs.hasRun(agent.id) ||
            agent.pendingReplacement ||
            agent.pendingPermissions.size > 0 ||
            this.cascadeDeletionFences.has(agent.id) ||
            this.conversationMutations.has(agent.id) ||
            !reachedPaseoCompactionCeiling(agent.lastUsage) ||
            sample !== agent.lastUsage?.contextWindowUsedTokens
          )
            return;
          this.automaticCompactionSamples.set(agent.session, sample);
        }
        const compact = request.session.runManagedCompaction?.bind(request.session);
        if (!compact) return;
        await this.leadCompactionGate.start(agent.id, compact, (event) => {
          this.enqueueSessionEvent(
            agent.id,
            {
              type: "timeline",
              provider: agent.provider,
              item: {
                type: "compaction",
                operationId: event.operationId,
                status: event.phase === "started" ? "loading" : "completed",
                ...(event.phase === "finished" ? { outcome: event.outcome } : {}),
              },
            },
            request.session,
          );
        });
      }).catch((error) =>
        this.logger.warn({ err: error, agentId: agent.id }, "Lead context compaction skipped"),
      );
    });
  }

  admitPromptBeforeLeadCompaction<T>(agentId: string, start: () => Promise<T>): Promise<T> {
    return this.leadCompactionGate.admitPrompt(agentId, start);
  }

  enqueueDuringLeadCompaction<T>(
    agentId: string,
    dispatch: () => Promise<{ response: T; settled: Promise<void> }>,
  ): Promise<T> | undefined {
    const captured = this.agents.get(agentId);
    return this.leadCompactionGate.enqueue(agentId, () => {
      if (!captured || this.agents.get(agentId) !== captured)
        throw new Error("The conversation changed while this message was waiting.");
      return dispatch();
    });
  }

  async waitForAgentClose(agentId: string): Promise<void> {
    // Loading during reload must wait for the replacement, not resume another writer.
    await this.lifecycleMutationTails.get(agentId);
    await this.inFlightAgentCloses?.get(agentId)?.catch(() => undefined);
  }

  getTimeline(id: string): AgentTimelineItem[] {
    this.requireAgent(id);
    return this.timelineStore.getItems(id);
  }

  async getTimelineRows(id: string): Promise<AgentTimelineRow[]> {
    this.requireAgent(id);
    if (this.durableTimelineStore) {
      return projectTimelineRows({
        rows: await this.durableTimelineStore.getCommittedRows(id),
        mode: "projected",
      }).map((entry) => Object.assign({ seq: entry.seqEnd }, entry));
    }
    return this.timelineStore.getRows(id);
  }

  /** The timeline head of a loaded agent, or null when this agent is not loaded. Never loads. */
  getLoadedTimelineHead(id: string): { epoch: string; seq: number } | null {
    return this.getAgent(id) ? this.timelineStore.getHead(id) : null;
  }

  fetchTimeline(id: string, options?: AgentTimelineFetchOptions): AgentTimelineFetchResult {
    this.requireAgent(id);
    return this.timelineStore.fetch(id, options);
  }

  /** Open the already-committed history only; never reattach or start a provider. */
  async fetchDisconnectedTimeline(
    record: StoredAgentRecord,
    options?: AgentTimelineFetchOptions,
  ): Promise<AgentTimelineFetchResult | null> {
    if (!(await externalConversationDirectoryMissing(record.cwd))) return null;
    if (this.timelineStore.has(record.id) && this.timelineStore.getHead(record.id).seq > 0)
      return this.timelineStore.fetch(record.id, options);
    const rows = await this.durableTimelineStore?.getCommittedRows(record.id);
    // Production currently delegates native history to providers after daemon
    // restart. An absent cache is not proof that the conversation was empty.
    if (!rows?.length) return null;
    // Use an independent read projection rather than inserting a partial history
    // into the live manager. A later provider re-open gets its own fresh epoch.
    const offline = new InMemoryAgentTimelineStore();
    offline.initialize(record.id, { rows, epoch: `disconnected-history:${record.id}` });
    return offline.fetch(record.id, options);
  }

  listProviderSubagents(parentAgentId: string): ProviderSubagentDescriptor[] {
    this.requirePublicAgent(parentAgentId);
    return this.providerSubagents.list(parentAgentId);
  }

  listAgentBackgroundWork(agentId: string): AgentBackgroundWorkItem[] {
    this.requirePublicAgent(agentId);
    return this.backgroundWork.list(agentId);
  }

  async stopAgentBackgroundWork({
    agentId,
    itemId,
    stopToken,
  }: StopAgentBackgroundWorkOptions): Promise<void> {
    this.assertCascadeDeletionAttachmentAvailable(agentId);
    this.requirePublicAgent(agentId);
    // Inventory events share the session queue; drain events already received before
    // authorizing the token, including a reconnect's ownership revocation.
    await this.sessionEventTails.get(agentId)?.catch(() => undefined);
    this.assertCascadeDeletionAttachmentAvailable(agentId);
    const agent = this.requirePublicAgent(agentId);
    if (!agent.session || !agent.session.stopBackgroundWork)
      throw new Error("Background work cannot be stopped");
    const item = this.backgroundWork.list(agentId).find((entry) => entry.id === itemId);
    if (!item?.canStop || item.stopToken !== stopToken)
      throw new Error("Background work is no longer available to stop");
    await agent.session.stopBackgroundWork(itemId);
  }

  async readOriginalLeadHistory(
    handle: AgentPersistenceHandle,
    options: { allowSourceRoot: boolean },
  ) {
    if (handle.provider !== "codex") return null;
    const client = this.clients.get("codex");
    return (await client?.readOriginalLeadHistory?.(handle, options)) ?? null;
  }

  getAgentBackgroundWorkSummary(agentId: string): { count: number } | undefined {
    return this.backgroundWork.summary(agentId);
  }

  private clearBackgroundWork(agentId: string): void {
    const items = this.backgroundWork.clear(agentId);
    if (items) this.dispatch({ type: "background_work", agentId, items });
  }

  listProviderSubagentActivity(): ProviderSubagentDescriptor[] {
    const publicParentIds = new Set(
      Array.from(this.agents.values())
        .filter((agent) => !agent.internal)
        .map((agent) => agent.id),
    );
    return this.providerSubagents
      .listAll()
      .filter((subagent) => publicParentIds.has(subagent.parentAgentId));
  }

  getProviderSubagent(
    parentAgentId: string,
    subagentId: string,
  ): ProviderSubagentDescriptor | null {
    this.requirePublicAgent(parentAgentId);
    return this.providerSubagents.get(parentAgentId, subagentId);
  }

  fetchProviderSubagentTimeline(
    parentAgentId: string,
    subagentId: string,
    options?: AgentTimelineFetchOptions,
  ): AgentTimelineFetchResult {
    this.requirePublicAgent(parentAgentId);
    return this.providerSubagents.fetchTimeline(parentAgentId, subagentId, options);
  }

  async createAgent(
    config: AgentSessionConfig,
    agentId: string | undefined,
    options: CreateAgentOptions,
  ): Promise<ManagedAgent> {
    // A fork/new agent is never implicitly a coordinator.
    if (options.metadata && (Object.hasOwn(options.metadata, PROJECT_LEAD_LINKS_KEY) ||
        Object.hasOwn(options.metadata, REMOTE_PROJECT_LEADS_KEY))) {
      const { [PROJECT_LEAD_LINKS_KEY]: _link, [REMOTE_PROJECT_LEADS_KEY]: _remote, ...metadata } =
        options.metadata;
      options = { ...options, metadata };
    }
    const resolvedAgentId = validateAgentId(agentId ?? this.idFactory(), "createAgent");
    this.assertCascadeDeletionAttachmentAvailable(resolvedAgentId, options.labels);
    return this.trackAgentRegistrationOperation(() =>
      this.runLifecycleMutation(resolvedAgentId, () =>
        this.createAgentInternal(config, resolvedAgentId, options),
      ),
    );
  }

  /**
   * Opens a stored agent whose provider left no session to resume: its first session, created
   * from the record as it is when the lane reaches it. A write queued ahead (`setMetadata`,
   * `setLabels`) is in that record; one queued behind applies to the live agent.
   */
  createAgentFromRecord(agentId: string): Promise<ManagedAgent> {
    const resolvedAgentId = validateAgentId(agentId, "createAgentFromRecord");
    return this.trackAgentRegistrationOperation(() =>
      this.runLifecycleMutation(resolvedAgentId, async () => {
        const record = await this.requireRegistry().get(resolvedAgentId);
        if (!record) throw new AgentNotFoundError(resolvedAgentId);
        const config = buildSessionConfig(record, {
          validProviders: this.getRegisteredProviderIds(),
        });
        if (!config) {
          throw new Error(
            `Agent ${resolvedAgentId} references unavailable provider '${record.provider}'`,
          );
        }
        return this.createAgentInternal(config, resolvedAgentId, {
          labels: record.labels,
          metadata: record.metadata,
          workspaceId: record.workspaceId,
          owner: record.owner,
          background: record.background,
          env: record.launchEnv,
        }, { restoring: true, accountPoolBinding: record.accountPoolBinding });
      }),
    );
  }

  private async createAgentInternal(
    config: AgentSessionConfig,
    resolvedAgentId: string,
    options: CreateAgentOptions,
    origin?: {
      restoring: true;
      accountPoolBinding?: AccountPoolBinding;
      verifyContinuation?: (client: AgentClient, config: AgentSessionConfig, env?: Record<string, string>) => Promise<void>;
    },
  ): Promise<ManagedAgent> {
    this.assertAcceptingAgentRegistrations();
    this.assertCascadeDeletionAttachmentAvailable(resolvedAgentId, options.labels);
    await this.assertWorkspaceAvailableForRegistration(options.workspaceId);
    config = this.withConvertedOptions(config);
    if (this.pluginLifecycle && !config.internal) {
      const sent = exposeFeatureValuesToHook(config);
      const request = await this.pluginLifecycle.before("agent.create.before", {
        config: sent,
        env: options.env,
        metadata: options.metadata ?? {},
      });
      // COMPAT(featureValues): added in v0.15.0, remove after 2027-05-01. A plugin written
      // against the previous SDK edits `config.featureValues`.
      config = {
        ...foldHookFeatureValues({
          returned: request.config,
          sent,
          convert: (values) => this.convertLegacyOptions(request.config.provider, values),
        }),
        internal: config.internal,
      };
      options = {
        ...options,
        env: request.env,
        metadata: request.metadata ?? options.metadata,
      };
    }
    await assertSelfDevelopmentCwd(
      await readSelfDevelopmentPolicy(this.selfDevelopmentPolicyConfig),
      config.cwd,
    );
    await this.deleteAgentState(resolvedAgentId);
    const { storedConfig, launchConfig, paseoToolPolicy } = await this.prepareSessionConfig(
      config,
      resolvedAgentId,
      {
        env: options?.env,
        labels: options.labels,
      },
    );
    this.requireEnabledProvider(storedConfig.provider);
    const client = await this.requireAvailableClient({
      provider: storedConfig.provider,
    });
    this.paseoToolPolicies.set(resolvedAgentId, paseoToolPolicy);
    const launchContext = await this.buildLaunchContext(
      resolvedAgentId,
      client,
      storedConfig.cwd,
      paseoToolPolicy,
      options?.env,
      {
        reason: "create",
        purpose: "interactive",
        workspaceId: options.workspaceId ?? null,
        title: options.initialTitle ?? storedConfig.title ?? null,
        labels: options.labels ?? {},
        metadata: options.metadata ?? {},
      },
    );
    await origin?.verifyContinuation?.(client, launchConfig, launchContext.env);
    const selectedAccount = origin?.verifyContinuation ? origin.accountPoolBinding :
      !origin?.restoring &&
      isIndependentLead({
        labels: options.labels ?? {},
        workspaceId: options.workspaceId,
        internal: storedConfig.internal,
        background: options.background,
      }) &&
      (await this.selectNewLeadAccount(client, launchConfig, launchContext.env, options.workspaceId));
    if (selectedAccount) {
      launchContext.env = { ...launchContext.env, [ACCOUNT_PROFILE_ENV]: selectedAccount.id };
      options = { ...options, env: { ...options.env, [ACCOUNT_PROFILE_ENV]: selectedAccount.id } };
    }
    const providerLaunchConfig = this.resolveProviderLaunchConfig(launchConfig, launchContext);
    const createOptions = this.buildCreateSessionOptions(options);
    const launchedOptions = this.launchOptionsFor({
      client,
      own: storedConfig.providerOptions,
    });
    const session = await client.createSession(providerLaunchConfig, launchContext, createOptions);
    await this.requireExternalMcpSupport(session, providerLaunchConfig, launchContext);
    const agent = await this.registerSession(session, storedConfig, resolvedAgentId, {
      launchedOptions,
      labels: options.labels,
      metadata: options.metadata,
      initialTitle: options.initialTitle,
      workspaceId: options.workspaceId,
      owner: options.owner,
      background: options.background,
      launchEnv: options.env ? { ...options.env } : undefined,
      historyPrimed: true,
      accountPoolBinding: selectedAccount || origin?.accountPoolBinding,
    });
    if (!agent.internal) {
      this.pluginLifecycle?.emit("agent.create.after", {
        agent: describeHookAgent({ ...agent, title: agent.config.title }),
      });
    }
    return agent;
  }

  private buildCreateSessionOptions(options?: {
    persistSession?: boolean;
  }): AgentCreateSessionOptions | undefined {
    return options?.persistSession === undefined
      ? undefined
      : { persistSession: options.persistSession };
  }

  // Reconstruct an agent from provider persistence. Callers should explicitly
  // hydrate timeline history after resume.
  resumeAgentFromPersistence(
    handle: AgentPersistenceHandle,
    overrides?: Partial<AgentSessionConfig>,
    agentId?: string,
    options?: {
      createdAt?: Date;
      updatedAt?: Date;
      lastUserMessageAt?: Date | null;
      labels?: Record<string, string>;
      metadata?: AgentMetadata;
      workspaceId?: string;
      owner?: AgentOwner;
      background?: boolean;
      attention?: AttentionState;
    },
    resumeOptions?: AgentResumeSessionOptions,
  ): Promise<ManagedAgent> {
    const resolvedAgentId = validateAgentId(
      agentId ?? this.idFactory(),
      "resumeAgentFromPersistence",
    );
    return this.trackAgentRegistrationOperation(() =>
      this.runLifecycleMutation(resolvedAgentId, () =>
        this.resumeAgentFromPersistenceInternal(
          handle,
          overrides,
          resolvedAgentId,
          options,
          resumeOptions,
        ),
      ),
    );
  }

  private async resumeAgentFromPersistenceInternal(
    handle: AgentPersistenceHandle,
    overrides?: Partial<AgentSessionConfig>,
    agentId?: string,
    options?: {
      createdAt?: Date;
      updatedAt?: Date;
      lastUserMessageAt?: Date | null;
      labels?: Record<string, string>;
      metadata?: AgentMetadata;
      workspaceId?: string;
      owner?: AgentOwner;
      background?: boolean;
      attention?: AttentionState;
    },
    resumeOptions?: AgentResumeSessionOptions,
  ): Promise<ManagedAgent> {
    this.assertAcceptingAgentRegistrations();
    const resolvedAgentId = validateAgentId(
      agentId ?? this.idFactory(),
      "resumeAgentFromPersistence",
    );
    this.assertNativeTaskHandleAvailable(handle.provider, handle.sessionId, handle.nativeHandle);
    const metadata = (handle.metadata ?? {}) as Partial<AgentSessionConfig>;
    const mergedConfig = {
      ...metadata,
      ...overrides,
      provider: handle.provider,
    } as AgentSessionConfig;
    // Decide residency from durable state inside the lifecycle lane. A loader may
    // have read the record before a queued archive or restore completed. Residency is
    // settled before the config is prepared, because a history load reads an archived
    // agent whose working directory may be gone.
    const record = this.registry ? await this.registry.get(resolvedAgentId) : null;
    const purpose = await resolveResumePurpose(record, resumeOptions?.purpose, mergedConfig.cwd);
    const currentResumeOptions = {
      purpose,
    } satisfies AgentResumeSessionOptions;

    const launchEnv = record?.launchEnv;
    const workspaceId = resolveResumeWorkspaceId({ options, record });
    this.assertCascadeDeletionAttachmentAvailable(
      resolvedAgentId,
      options?.labels ?? record?.labels,
    );
    await this.assertWorkspaceAvailableForRegistration(workspaceId);
    const { storedConfig, launchConfig, paseoToolPolicy } = await this.prepareSessionConfig(
      mergedConfig,
      resolvedAgentId,
      {
        purpose,
        env: launchEnv,
        labels: options?.labels ?? record?.labels,
        recoverMissingConversationDirectory: Boolean(
          record && supportsDetachedConversation(handle.provider, record, mergedConfig.cwd),
        ),
      },
    );
    const client = this.requireClient(handle.provider);
    const available = await client.isAvailable();
    if (!available) {
      throw new Error(
        `Provider '${handle.provider}' is not available. Please ensure the CLI is installed.`,
      );
    }
    this.paseoToolPolicies.set(resolvedAgentId, paseoToolPolicy);
    const launchContext = await this.buildLaunchContext(
      resolvedAgentId,
      client,
      launchConfig.cwd,
      paseoToolPolicy,
      launchEnv,
      {
        reason: "resume",
        purpose,
        workspaceId,
        title: record?.title ?? mergedConfig.title ?? null,
        ...agentEntityData(record ?? options),
      },
    );
    const providerLaunchConfig = this.resolveProviderLaunchConfig(launchConfig, launchContext);
    const launchedOptions = this.launchOptionsFor({
      client,
      own: storedConfig.providerOptions,
    });
    const session = await client.resumeSession(
      handle,
      providerLaunchConfig,
      launchContext,
      currentResumeOptions,
    );
    if (purpose === "history") this.historySessions.add(session);
    if (launchConfig.detachedLeadProjectCwd)
      this.detachedLeadSessionDirectories.set(session, launchConfig.cwd);
    await this.requireExternalMcpSupport(session, providerLaunchConfig, launchContext);
    return this.registerSession(session, storedConfig, resolvedAgentId, {
      launchedOptions,
      ...options,
      // The caller read its metadata before this turn in the lane; a setMetadata queued ahead of
      // it has saved a newer record, the one the open hooks saw.
      ...(record ? { metadata: record.metadata } : {}),
      workspaceId,
      launchEnv,
      accountPoolBinding: record?.accountPoolBinding,
      persistence: handle,
      lastUsage: record
        ? await this.readHistoricalSessionContext(
            record,
            handle.provider,
            handle.sessionId,
            storedConfig.model ?? null,
          )
        : undefined,
      restoring: true,
    });
  }

  importProviderSession(input: {
    provider: AgentProvider;
    providerHandleId: string;
    cwd: string;
    workspaceId: string;
    labels?: Record<string, string>;
  }): Promise<ManagedAgent> {
    return this.trackAgentRegistrationOperation(() => this.importProviderSessionInternal(input));
  }

  private async importProviderSessionInternal(input: {
    provider: AgentProvider;
    providerHandleId: string;
    cwd: string;
    workspaceId: string;
    labels?: Record<string, string>;
  }): Promise<ManagedAgent> {
    this.assertAcceptingAgentRegistrations();
    this.assertNativeTaskHandleAvailable(input.provider, input.providerHandleId);
    await this.assertWorkspaceAvailableForRegistration(input.workspaceId);
    const resolvedAgentId = validateAgentId(this.idFactory(), "importProviderSession");
    this.assertCascadeDeletionAttachmentAvailable(resolvedAgentId, input.labels);
    this.requireEnabledProvider(input.provider);

    const client = await this.requireAvailableClient({
      provider: input.provider,
    });
    if (!client.importSession) {
      throw new Error(`Provider '${input.provider}' does not support importing sessions`);
    }

    const { storedConfig, launchConfig, paseoToolPolicy } = await this.prepareSessionConfig(
      {
        provider: input.provider,
        cwd: input.cwd,
      },
      resolvedAgentId,
      { resolveDefaultModel: false, labels: input.labels },
    );
    this.paseoToolPolicies.set(resolvedAgentId, paseoToolPolicy);
    const launchContext = await this.buildLaunchContext(
      resolvedAgentId,
      client,
      storedConfig.cwd,
      paseoToolPolicy,
      undefined,
      {
        reason: "import",
        purpose: "interactive",
        workspaceId: input.workspaceId,
        labels: input.labels ?? {},
      },
    );
    const providerLaunchConfig = this.resolveProviderLaunchConfig(launchConfig, launchContext);
    const launchedOptions = this.launchOptionsFor({
      client,
      own: storedConfig.providerOptions,
    });
    const imported = await client.importSession(
      {
        providerHandleId: input.providerHandleId,
        cwd: input.cwd,
      },
      { config: providerLaunchConfig, storedConfig, launchContext },
    );
    await this.requireExternalMcpSupport(imported.session, providerLaunchConfig, launchContext);
    let handedToRegistration = false;
    try {
      this.assertNativeTaskHandleAvailable(
        input.provider,
        input.providerHandleId,
        imported.persistence?.sessionId,
        imported.persistence?.nativeHandle,
      );

      const runtimeInfo = await imported.session.getRuntimeInfo();
      const importedConfig = await this.normalizeConfig(
        stripInternalPaseoMcpServer({
          ...imported.config,
          model: runtimeInfo.model ?? imported.config.model,
        }),
        { resolveDefaultModel: false },
      );
      const timelineRows = buildImportedTimelineRows(imported.timeline);
      const initialTitle = resolveImportedAgentTitle(importedConfig, timelineRows);

      handedToRegistration = true;
      const agent = await this.registerSession(imported.session, importedConfig, resolvedAgentId, {
        launchedOptions,
        labels: input.labels,
        workspaceId: input.workspaceId,
        timelineRows,
        timelineNextSeq: timelineRows.length + 1,
        persistence: imported.persistence,
        historyPrimed: true,
        initialTitle,
        publishWhenReady: true,
      });
      for (const event of imported.providerSubagentEvents ?? []) {
        const update = this.providerSubagents.apply(agent.id, event.provider, event.event);
        this.dispatch({ type: "provider_subagent", event: update });
      }
      return agent;
    } finally {
      if (!handedToRegistration) {
        await this.closeUnregisteredSession(imported.session);
      }
    }
  }

  // Hot-reload an active agent session with config overrides. By default the
  // in-memory timeline is preserved (used for voice-mode toggles and similar
  // config swaps). When `rehydrateFromDisk` is set, the timeline is wiped so a
  // new epoch is minted and provider history is re-streamed — this is what the
  // user-facing "Reload agent" action wants when the on-disk session was
  // mutated outside Paseo.
  reloadAgentSession(
    agentId: string,
    overrides?: Partial<AgentSessionConfig>,
    options?: { rehydrateFromDisk?: boolean },
  ): Promise<ManagedAgent> {
    return this.trackAgentRegistrationOperation(() =>
      this.runLifecycleMutation(agentId, () =>
        this.reloadAgentSessionInternal(agentId, overrides, options),
      ),
    );
  }

  private async reloadAgentSessionInternal(
    agentId: string,
    overrides?: Partial<AgentSessionConfig>,
    options?: { rehydrateFromDisk?: boolean },
  ): Promise<ManagedAgent> {
    this.assertAcceptingAgentRegistrations();
    let existing = this.requireSessionAgent(agentId);
    if (this.hasInFlightRun(agentId)) {
      await this.cancelAgentRunBefore(agentId, "reload");
      existing = this.requireSessionAgent(agentId);
    }
    await this.assertWorkspaceAvailableForRegistration(existing.workspaceId);
    const rehydrateFromDisk = options?.rehydrateFromDisk ?? false;
    const preservedHistoryPrimed = existing.historyPrimed;
    const preservedLastUsage = existing.lastUsage;
    const preservedLastError = existing.lastError;
    const preservedAttention = existing.attention;
    const handle = existing.persistence;
    const provider = handle?.provider ?? existing.provider;
    const client = this.requireClient(provider);
    const refreshConfig = {
      ...existing.config,
      ...overrides,
      provider,
    } as AgentSessionConfig;
    const { storedConfig, launchConfig, paseoToolPolicy } = await this.prepareSessionConfig(
      refreshConfig,
      agentId,
      {
        env: existing.launchEnv,
        labels: existing.labels,
        recoverMissingConversationDirectory: Boolean(
          supportsDetachedConversation(handle?.provider, {
            ...existing, internal: existing.internal || existing.config.internal,
          }, refreshConfig.cwd),
        ),
      },
    );
    const hadPreviousPaseoToolPolicy = this.paseoToolPolicies.has(agentId);
    const previousPaseoToolPolicy = this.paseoToolPolicies.get(agentId);
    const launchContext = await this.buildLaunchContext(
      agentId,
      client,
      launchConfig.cwd,
      paseoToolPolicy,
      existing.launchEnv,
      {
        reason: "refresh",
        purpose: "interactive",
        workspaceId: existing.workspaceId,
        title: await this.resolveInitialPersistedTitle(agentId, existing.config, null),
        labels: existing.labels,
        metadata: existing.metadata,
      },
    );
    const providerLaunchConfig = this.resolveProviderLaunchConfig(launchConfig, launchContext);
    if (
      Object.keys(stripInternalPaseoMcpServer(providerLaunchConfig).mcpServers ?? {}).length > 0 &&
      existing.session.capabilities.supportsMcpServers !== true
    ) {
      throw this.unsupportedMcpError(providerLaunchConfig, launchContext);
    }

    let session: AgentSession | undefined;
    let closedExisting: ManagedAgentClosed | undefined;
    let handedToRegistration = false;
    try {
      // A persisted thread can have only one writer, even when its turn is idle.
      await this.closeReloadedSession(existing.session, agentId);
      await this.drainSessionEvents(agentId);
      this.cancelRunningProviderSubagents(agentId);
      this.clearBackgroundWork(agentId);
      closedExisting = this.prepareAgentForClosure(existing, "agent reloaded");
      await this.persistSnapshot(closedExisting);
      this.assertAcceptingAgentRegistrations();

      this.paseoToolPolicies.set(agentId, paseoToolPolicy);
      const launchedOptions = this.launchOptionsFor({
        client,
        own: storedConfig.providerOptions,
      });
      session = handle
        ? await client.resumeSession(handle, providerLaunchConfig, launchContext)
        : await client.createSession(providerLaunchConfig, launchContext);
      await this.requireExternalMcpSupport(session, providerLaunchConfig, launchContext);
      this.assertAcceptingAgentRegistrations();
      if (launchConfig.detachedLeadProjectCwd)
        this.detachedLeadSessionDirectories.set(session, launchConfig.cwd);

      if (rehydrateFromDisk) {
        // Wipe the in-memory timeline so registerSession mints a new epoch and
        // hydrateTimelineFromProvider re-streams the freshly read provider history.
        this.timelineStore.delete(agentId);
        for (const event of this.providerSubagents.deleteParent(agentId)) {
          this.dispatch({ type: "provider_subagent", event });
        }
      }

      // Preserve existing labels and timeline during reload.
      handedToRegistration = true;
      return this.registerSession(session, storedConfig, agentId, {
        launchedOptions,
        labels: existing.labels,
        metadata: existing.metadata,
        workspaceId: existing.workspaceId,
        owner: existing.owner,
        background: existing.background,
        launchEnv: existing.launchEnv,
        accountPoolBinding: existing.accountPoolBinding,
        createdAt: existing.createdAt,
        updatedAt: existing.updatedAt,
        lastUserMessageAt: existing.lastUserMessageAt,
        historyPrimed: rehydrateFromDisk ? false : preservedHistoryPrimed,
        lastUsage:
          handle && storedConfig.model === existing.config.model
            ? preservedLastUsage
            : withoutSessionContext(preservedLastUsage),
        lastError: preservedLastError,
        attention: preservedAttention,
        restoring: true,
      });
    } catch (error) {
      if (closedExisting) {
        this.emitClosedAgent(closedExisting, { persist: false });
      } else if (this.agents.get(agentId) === existing) {
        existing.lifecycle = "error";
        existing.lastError = error instanceof Error ? error.message : String(error);
        this.raiseErrorAttention(existing);
        this.emitState(existing);
      }
      throw error;
    } finally {
      if (!handedToRegistration) {
        this.detachPluginTools(agentId);
        if (hadPreviousPaseoToolPolicy) {
          this.paseoToolPolicies.set(agentId, previousPaseoToolPolicy);
        } else {
          this.paseoToolPolicies.delete(agentId);
        }
        if (session) {
          await this.closeUnregisteredSession(session);
        }
      }
    }
  }

  private async closeReloadedSession(session: AgentSession, agentId: string): Promise<void> {
    let operation = this.reloadedSessionCloses.get(session);
    if (!operation) {
      operation = session.close();
      this.reloadedSessionCloses.set(session, operation);
      // Keep pending closes across request timeouts; a retry must await the same release.
      void operation.catch(() => this.reloadedSessionCloses.delete(session));
    }
    const result = await this.waitWithTimeout({
      operation,
      timeoutMs: this.rescueTimeouts.reloadSessionCloseMs,
      onLateError: (error) => {
        this.logger.warn(
          { err: error, agentId },
          "Previous session close failed after refresh timeout",
        );
      },
    });
    if (result === "timed_out") {
      throw new Error("Timed out closing previous session during refresh");
    }
  }

  private async waitWithTimeout(options: TimeoutOptions): Promise<TimeoutResult> {
    let didTimeOut = false;
    let timer: NodeJS.Timeout | null = null;
    const operation = options.operation
      .then((): TimeoutResult => "completed")
      .catch((error) => {
        if (didTimeOut) {
          options.onLateError?.(error);
          return "timed_out" as const;
        }
        throw error;
      });

    try {
      return await Promise.race([
        operation,
        new Promise<TimeoutResult>((resolvePromise) => {
          timer = setTimeout(() => {
            didTimeOut = true;
            resolvePromise("timed_out");
          }, options.timeoutMs);
        }),
      ]);
    } finally {
      if (timer) {
        clearTimeout(timer);
      }
    }
  }

  /**
   * The archived snapshot of an internal agent, for a while after archive.
   * Null once it has expired or was never an internal agent.
   */
  getRetiredInternalAgent(agentId: string): RetiredInternalAgent | null {
    const entry = this.retiredInternalAgents.get(agentId);
    if (!entry) {
      return null;
    }
    if (entry.expiresAt <= Date.now()) {
      this.retiredInternalAgents.delete(agentId);
      return null;
    }
    return { record: entry.record, lastMessage: entry.lastMessage };
  }

  private retireInternalAgent(entry: RetiredInternalAgent): void {
    const now = Date.now();
    for (const [agentId, retired] of this.retiredInternalAgents) {
      if (retired.expiresAt <= now) {
        this.retiredInternalAgents.delete(agentId);
      }
    }
    while (this.retiredInternalAgents.size >= RETIRED_INTERNAL_AGENT_LIMIT) {
      const oldest = this.retiredInternalAgents.keys().next().value;
      if (oldest === undefined) {
        break;
      }
      this.retiredInternalAgents.delete(oldest);
    }
    this.retiredInternalAgents.set(entry.record.id, {
      ...entry,
      expiresAt: now + RETIRED_INTERNAL_AGENT_TTL_MS,
    });
  }

  /** Capture runtime capabilities without handing lifecycle ownership to the collector. */
  getRuntimeCleanupCandidates(): RuntimeCleanupCandidate[] {
    if (!this.registry) return [];
    const candidates: RuntimeCleanupCandidate[] = [];
    for (const agent of this.agents.values()) {
      const updatedAt = agent.updatedAt;
      let identity = this.runtimeCleanupIdentities.get(agent.session);
      if (!identity) {
        identity = Object.freeze({});
        this.runtimeCleanupIdentities.set(agent.session, identity);
      }
      const isEligible = () =>
        this.agents.get(agent.id) === agent &&
        agent.updatedAt === updatedAt &&
        this.runtimeHasNoPendingWork(agent);
      candidates.push({
        identity,
        agentId: agent.id,
        parentAgentId: getParentAgentIdFromLabels(agent.labels) ?? undefined,
        provider: agent.provider,
        sessionId: agent.persistence?.sessionId ?? null,
        lastActivityAt: updatedAt.getTime(),
        isEligible,
        isEligibleForInstalledUpdate: () =>
          this.agents.get(agent.id) === agent &&
          agent.updatedAt === updatedAt &&
          this.runtimeHasNoPendingWork(agent, true),
        isUnstartedForInstalledUpdate: () =>
          isEligible() &&
          !agent.persistence &&
          !agent.session.id &&
          !agent.session.describePersistence() &&
          agent.lastUserMessageAt === null &&
          agent.lastUsage === undefined &&
          !agent.lastError &&
          agent.activeTurnId === null &&
          this.backgroundWork.list(agent.id).length === 0 &&
          this.providerSubagents.list(agent.id).length === 0 &&
          this.timelineStore.has(agent.id) &&
          this.timelineStore.getHead(agent.id).seq === 0,
        hasPendingApproval: () =>
          this.agents.get(agent.id) === agent && agent.pendingPermissions.size > 0,
        isBusyForeground: () =>
          this.agents.get(agent.id) === agent && this.runtimeHasKnownForeground(agent),
        isAwaitingApproval: () =>
          this.agents.get(agent.id) === agent &&
          agent.pendingPermissions.size > 0 &&
          this.runtimeHasKnownForeground(agent, true),
        canStopRuntime: agent.session.canStopRuntime?.bind(agent.session),
        probeRuntimeStop: agent.session.probeRuntimeStop
          ? () => agent.session.probeRuntimeStop!(agent.persistence ?? null)
          : undefined,
        closeIfEligible: async (revalidate) => {
          if (!agent.persistence?.sessionId) return false;
          // Block prompt admission before entering the close lane. A skipped close also
          // releases this barrier, so the waiting prompt keeps the existing runtime.
          this.collectingRuntimes.add(agent.id);
          try {
            return await this.runLifecycleMutation(agent.id, () =>
              this.closeAgentRuntime(agent.id, () => isEligible() && revalidate()),
            );
          } finally {
            this.collectingRuntimes.delete(agent.id);
          }
        },
      });
    }
    return candidates;
  }

  private runtimeHasKnownForeground(agent: LiveManagedAgent, awaitingApproval = false): boolean {
    return (
      agent.lifecycle === "running" &&
      !agent.internal &&
      agent.activeForegroundTurnId !== null &&
      this.runs.hasRun(agent.id) &&
      !agent.pendingReplacement &&
      (awaitingApproval || agent.pendingPermissions.size === 0) &&
      agent.inFlightPermissionResponses.size === 0 &&
      !this.lifecycleMutationTails.has(agent.id)
    );
  }

  private runtimeHasNoPendingWork(agent: LiveManagedAgent, forInstalledUpdate = false): boolean {
    const restartable =
      forInstalledUpdate && agent.provider === "codex"
        ? new Set(
            agent.session.getInstalledUpdateRestartablePermissionIds?.(agent.persistence ?? null),
          )
        : new Set<string>();
    return (
      agent.lifecycle === "idle" &&
      !agent.internal &&
      agent.activeForegroundTurnId === null &&
      !this.runs.hasRun(agent.id) &&
      !agent.pendingReplacement &&
      [...agent.pendingPermissions.keys()].every((id) => restartable.has(id)) &&
      agent.inFlightPermissionResponses.size === 0 &&
      (this.collectingRuntimes.has(agent.id) || !this.lifecycleMutationTails.has(agent.id)) &&
      !this.foregroundMutationTails.has(agent.id) &&
      !this.sessionEventTails.has(agent.id) &&
      !this.providerSubagents.list(agent.id).some((child) => child.status === "running")
    );
  }

  closeAgent(agentId: string): Promise<void> {
    const existing = this.inFlightAgentCloses.get(agentId);
    if (existing) {
      return existing;
    }

    const close = this.runLifecycleMutation(agentId, async () => {
      // A preceding reload or archive may already have closed the durable agent.
      if (this.agents.has(agentId)) await this.closeAgentRuntime(agentId);
    });
    this.inFlightAgentCloses.set(agentId, close);
    const clearClose = () => {
      if (this.inFlightAgentCloses.get(agentId) === close) {
        this.inFlightAgentCloses.delete(agentId);
      }
    };
    void close.then(clearClose, clearClose);
    return close;
  }

  private async closeAgentRuntime(agentId: string, canClose?: () => boolean): Promise<boolean> {
    const agent = this.requireAgent(agentId);
    this.logger.trace(
      {
        agentId,
        provider: agent.provider,
        sessionId: agent.persistence?.sessionId ?? undefined,
        turnId: agent.activeForegroundTurnId ?? undefined,
        lifecycle: agent.lifecycle,
        activeForegroundTurnId: agent.activeForegroundTurnId,
        pendingPermissions: agent.pendingPermissions.size,
      },
      "agent.manager.close.start",
    );
    await this.drainSessionEvents(agentId);
    if (canClose && !canClose()) return false;
    // Retain ownership until shutdown succeeds. A failed close may still own a
    // native writer, so publishing a resumable closed snapshot would orphan it.
    await agent.session.close();
    await this.drainSessionEvents(agentId);
    this.cancelRunningProviderSubagents(agentId);
    // close() drops the session's subscribers before the provider could report an empty list.
    this.clearBackgroundWork(agentId);
    const closedAgent = this.prepareAgentForClosure(agent, "agent closed");

    let persistError: unknown;
    try {
      await this.persistSnapshot(closedAgent);
    } catch (error) {
      persistError = error;
    }
    this.detachPluginTools(agentId);
    this.emitClosedAgent(closedAgent, { persist: false });
    this.logger.trace(
      {
        agentId,
        provider: closedAgent.provider,
        sessionId: closedAgent.persistence?.sessionId ?? undefined,
      },
      "agent.manager.close.complete",
    );

    if (persistError !== undefined) {
      throw persistError;
    }
    return true;
  }

  private cancelRunningProviderSubagents(parentAgentId: string): void {
    for (const subagent of this.providerSubagents.list(parentAgentId)) {
      if (subagent.status !== "running") {
        continue;
      }
      const event = this.providerSubagents.apply(parentAgentId, subagent.provider, {
        type: "upsert",
        id: subagent.id,
        status: "canceled",
      });
      this.dispatch({ type: "provider_subagent", event });
    }
  }

  async archiveAgent(agentId: string): Promise<{ archivedAt: string }> {
    return this.runLifecycleMutation(agentId, () => this.archiveAgentUnlocked(agentId));
  }

  private async archiveAgentUnlocked(
    agentId: string,
    requestedArchivedAt?: string,
  ): Promise<{ archivedAt: string }> {
    const agent = this.requireAgent(agentId);
    if (agent.internal) {
      // Nothing about an internal agent is on disk, and archiving must not put
      // it there. Its final snapshot is kept in memory for a while (see
      // getRetiredInternalAgent); the runtime is closed and the committed
      // timeline dropped, so `getAgent` returns null from here on.
      const archivedAt = requestedArchivedAt ?? new Date().toISOString();
      const lastMessage = await this.getLastAssistantMessage(agentId);
      const record = buildArchivedAgentRecord(
        toStoredAgentRecord(agent, {
          title: agent.config.title ?? null,
          internal: true,
        }),
        { archivedAt, updatedAt: archivedAt },
      );
      await this.closeAgentRuntime(agentId);
      await this.deleteAgentState(agentId);
      this.retireInternalAgent({ record, lastMessage });
      await this.cascadeArchiveChildren(record);
      return { archivedAt };
    }
    if (!this.registry) {
      throw new Error("Agent storage is not configured");
    }

    await this.registry.applySnapshot(agent, {
      internal: agent.internal,
    });
    const stored = await this.registry.get(agentId);
    if (!stored) {
      throw new Error(`Agent ${agentId} not found in storage after snapshot`);
    }

    const { archivedAt } = await this.markRecordArchived(stored, requestedArchivedAt);
    agent.updatedAt = new Date(archivedAt);
    await this.closeAgentRuntime(agentId);
    await this.syncNativeArchiveState(stored.provider, stored.persistence, "archive");
    this.discardRetainedAgentState(agentId);

    await this.cascadeArchiveChildren(stored);

    return { archivedAt };
  }

  // Children created via the MCP `create_agent` tool carry the parent-agent-id
  // label pointing back at the caller. Archiving the parent cascades to those
  // children so subagent fleets don't outlive their orchestrator. Detached
  // handoff agents omit this label, so they stand outside the cascade.
  private async cascadeArchiveChildren(
    parent: Pick<StoredAgentRecord, "id" | "workspaceId">,
  ): Promise<void> {
    const registry = this.registry;
    if (!registry) {
      return;
    }
    const parentAgentId = parent.id;
    const records = await registry.listActive();
    for (const record of records) {
      if (record.archivedAt) {
        continue;
      }
      if (record.labels?.[PARENT_AGENT_ID_LABEL] !== parentAgentId) {
        continue;
      }
      const child = await registry.get(record.id);
      if (!child || child.archivedAt || child.labels?.[PARENT_AGENT_ID_LABEL] !== parentAgentId) {
        continue;
      }
      await this.runLifecycleMutation(child.id, async () => {
        const currentChild = await registry.get(child.id);
        if (
          !currentChild ||
          currentChild.archivedAt ||
          currentChild.labels?.[PARENT_AGENT_ID_LABEL] !== parentAgentId
        ) {
          return;
        }
        if (shouldDetachFromArchivedParent(parent, currentChild)) {
          const detached = await this.detachAgentUnlocked(currentChild.id);
          if (!detached.live) {
            this.dispatchStoredAgentState(detached.record);
          }
        } else if (this.agents.has(currentChild.id)) {
          await this.archiveAgentUnlocked(currentChild.id);
        } else {
          await this.archiveSnapshotUnlocked(currentChild.id, new Date().toISOString());
        }
      });
    }
    // Internal children never reach storage, so the scan above cannot see them.
    // They have no tab to keep open and no listing to detach into, so they
    // always archive with the parent.
    for (const child of Array.from(this.agents.values())) {
      if (!child.internal || getParentAgentIdFromLabels(child.labels) !== parentAgentId) {
        continue;
      }
      await this.runLifecycleMutation(child.id, async () => {
        const current = this.agents.get(child.id);
        if (!current || getParentAgentIdFromLabels(current.labels) !== parentAgentId) {
          return;
        }
        await this.archiveAgentUnlocked(current.id);
      });
    }
  }

  private async markRecordArchived(
    record: StoredAgentRecord,
    archivedAt = new Date().toISOString(),
  ): Promise<ArchivedStoredAgentRecord> {
    const archivedRecord = await this.persistArchivedRecord(record, {
      archivedAt,
      updatedAt: archivedAt,
    });

    if (this.agents.has(record.id)) {
      this.notifyAgentState(record.id);
    } else if (!archivedRecord.internal) {
      this.dispatchStoredAgentState(archivedRecord);
    }

    await this.fireAgentArchived(record.id);

    return archivedRecord;
  }

  private async persistArchivedRecord(
    record: StoredAgentRecord,
    options: { archivedAt: string; updatedAt?: string },
  ): Promise<ArchivedStoredAgentRecord> {
    const archivedRecord = buildArchivedAgentRecord(record, options);
    await this.requireRegistry().upsert(archivedRecord);
    if (!record.archivedAt && !record.internal) {
      this.pluginLifecycle?.emit("agent.archive.after", {
        agent: describeHookAgent(archivedRecord),
        archivedAt: archivedRecord.archivedAt,
      });
    }
    return archivedRecord;
  }

  private async fireAgentArchived(agentId: string): Promise<void> {
    const callback = this.onAgentArchived;
    if (!callback) {
      return;
    }
    try {
      await callback(agentId);
    } catch (error) {
      this.logger.warn({ err: error, agentId }, "onAgentArchived callback failed");
    }
  }

  private dispatchStoredAgentState(record: StoredAgentRecord): void {
    const updatedAt = new Date(record.updatedAt);
    const attention = extractAttention(record);
    this.dispatch({
      type: "agent_state",
      agent: {
        id: record.id,
        provider: record.provider,
        cwd: record.cwd,
        workspaceId: record.workspaceId,
        owner: record.owner,
        session: null,
        capabilities: STORED_AGENT_CAPABILITIES,
        config: buildStoredAgentConfig(record),
        runtimeInfo: record.runtimeInfo,
        lifecycle: "closed",
        createdAt: new Date(record.createdAt),
        updatedAt,
        availableModes: [],
        controls: record.controls,
        effectiveOptions: this.effectiveOptionsFor(
          record.provider,
          record.config?.providerOptions ?? undefined,
        ),
        currentModeId: record.lastModeId ?? null,
        pendingPermissions: new Map(),
        bufferedPermissionResolutions: new Map(),
        inFlightPermissionResponses: new Set(),
        pendingReplacement: false,
        activeForegroundTurnId: null,
        activeTurnId: null,
        activeTurnStartedAt: null,
        foregroundTurnWaiters: new Set(),
        finalizedForegroundTurnIds: new Set(),
        unsubscribeSession: null,
        persistence: record.persistence ?? null,
        historyPrimed: true,
        lastUserMessageAt: record.lastUserMessageAt ? new Date(record.lastUserMessageAt) : null,
        lastUsage: undefined,
        lastError: record.lastError ?? undefined,
        attention,
        internal: record.internal,
        background: record.background,
        labels: record.labels,
        metadata: record.metadata,
      },
    });
  }

  // Mode, model, thinking and options change inside the agent's lifecycle lane, like every other
  // mutation of one agent. A provider session therefore never has two of `setMode`, `setModel`,
  // `setThinkingOption` and `applyOptions` in flight at once, and none of them overlaps an open,
  // reload or close; providers do no sequencing of their own.

  async setAgentMode(agentId: string, modeId: string): Promise<AgentProviderNotice | null> {
    return this.runLifecycleMutation(agentId, async () => {
      const agent = await this.ensureInteractiveSessionUnlocked(agentId);
      const notice = (await agent.session.setMode(modeId)) ?? null;
      await this.drainSessionEvents(agentId);
      const currentMode = (await agent.session.getCurrentMode()) ?? modeId;
      agent.config.modeId = currentMode ?? undefined;
      agent.currentModeId = currentMode;
      // Update runtimeInfo to reflect the new mode
      if (agent.runtimeInfo) {
        agent.runtimeInfo = { ...agent.runtimeInfo, modeId: currentMode };
      }
      this.touchUpdatedAt(agent);
      this.emitState(agent);
      return notice;
    });
  }

  async setAgentModel(agentId: string, modelId: string | null): Promise<void> {
    return this.runLifecycleMutation(agentId, async () => {
      const agent = await this.ensureInteractiveSessionUnlocked(agentId);
      const normalizedModelId =
        typeof modelId === "string" && modelId.trim().length > 0 ? modelId : null;

      const selection = await agent.session.setModel?.(normalizedModelId);
      await this.drainSessionEvents(agentId);

      // A reset clears the preference even when the provider retains its active model.
      let effectiveModelId = normalizedModelId;
      if (normalizedModelId !== null && selection) effectiveModelId = selection.model;

      if ((agent.config.model ?? null) !== effectiveModelId)
        agent.lastUsage = withoutSessionContext(agent.lastUsage);
      agent.config.model = effectiveModelId ?? undefined;
      if (agent.runtimeInfo) {
        agent.runtimeInfo = { ...agent.runtimeInfo, model: effectiveModelId };
      }
      this.refreshSessionPersistence(agent);
      this.touchUpdatedAt(agent);
      this.emitState(agent);
    });
  }

  async setAgentThinkingOption(
    agentId: string,
    thinkingOptionId: string | null,
  ): Promise<AgentProviderNotice | null> {
    return this.runLifecycleMutation(agentId, async () => {
      const agent = await this.ensureInteractiveSessionUnlocked(agentId);
      const normalizedThinkingOptionId =
        typeof thinkingOptionId === "string" && thinkingOptionId.trim().length > 0
          ? thinkingOptionId
          : null;

      let notice: AgentProviderNotice | null = null;
      if (agent.session.setThinkingOption) {
        notice = (await agent.session.setThinkingOption(normalizedThinkingOptionId)) ?? null;
      }
      await this.drainSessionEvents(agentId);

      let effectiveThinkingOptionId = normalizedThinkingOptionId;
      const runtimeInfo = await agent.session.getRuntimeInfo();
      if (runtimeInfo.thinkingOptionId !== undefined) {
        effectiveThinkingOptionId = runtimeInfo.thinkingOptionId;
      }

      agent.config.thinkingOptionId = effectiveThinkingOptionId ?? undefined;
      if (agent.runtimeInfo) {
        agent.runtimeInfo = {
          ...agent.runtimeInfo,
          thinkingOptionId: effectiveThinkingOptionId,
        };
      }
      this.touchUpdatedAt(agent);
      this.emitState(agent);
      return notice;
    });
  }

  /**
   * Applies an options patch to a running agent (see `AgentSession.applyOptions`). The provider
   * gets each key the patch touches, resolved against the `config.json` defaults, with `null`
   * where nothing is set. The patch and whatever the provider says it ended up with are stored in
   * one step once the provider accepts. Patches to one agent run one at a time, in arrival order.
   */
  async setAgentOptions(agentId: string, requested: ProviderOptionsPatch): Promise<void> {
    return this.runLifecycleMutation(agentId, async () => {
      const agent = await this.ensureInteractiveSessionUnlocked(agentId);
      const patch = this.convertLegacyOptions(agent.provider, requested);
      let ended: ProviderOptionsPatch = {};
      let sent: ProviderOptionsPatch = {};
      if (Object.keys(patch).length > 0) {
        // A provider that cannot apply options to a running agent must not store them either.
        if (!agent.session.applyOptions) {
          throw new ProviderOptionsValidationError(
            agent.provider,
            Object.keys(patch).map((key) => ({
              path: [key],
              message: "cannot change on a running session; it applies when the agent is opened",
            })),
          );
        }
        const set = Object.fromEntries(Object.entries(patch).filter(([, value]) => value != null));
        const resolved = this.effectiveOptionsFor(agent.provider, set);
        sent = Object.fromEntries(Object.keys(patch).map((key) => [key, resolved[key] ?? null]));
        const modelBefore = agent.runtimeInfo?.model;
        ended = (await agent.session.applyOptions(sent)) ?? {};
        // Changes the provider made on its own while applying are older than its final answer.
        await this.drainSessionEvents(agentId);
        await this.refreshRuntimeInfo(agent, { emit: false });
        // An option can choose the model too, as an fx connection does. Reopening the agent on
        // the earlier preference would send that model to the new connection.
        const modelAfter = agent.runtimeInfo?.model;
        if (modelAfter && modelAfter !== modelBefore) {
          if (modelBefore) agent.lastUsage = withoutSessionContext(agent.lastUsage);
          if (agent.config.model) agent.config.model = modelAfter;
        }
      }
      this.storeOptionsPatch({ agent, patch: { ...patch, ...ended } });
      this.updateEffectiveOptions({ agent, sent, reported: ended });
      this.touchUpdatedAt(agent);
      this.emitState(agent);
    });
  }

  /** The config as the opened session left it: its own difference from the options it was given. */
  private withOpenedOptions(input: {
    config: AgentSessionConfig;
    session: AgentSession;
  }): AgentSessionConfig {
    const { config } = input;
    const opened = input.session.openOptionsPatch;
    if (!opened || Object.keys(opened).length === 0) return config;
    const own = applyProviderOptionsPatch({
      options: config.providerOptions,
      patch: opened,
    });
    return {
      ...config,
      providerOptions: Object.keys(own).length > 0 ? own : undefined,
    };
  }

  private storeOptionsPatch(input: { agent: ManagedAgent; patch: ProviderOptionsPatch }): void {
    const { agent } = input;
    const own = applyProviderOptionsPatch({
      options: agent.config.providerOptions,
      patch: input.patch,
    });
    agent.config.providerOptions = Object.keys(own).length > 0 ? own : undefined;
  }

  /**
   * What the running session has: the options it opened with, moved only by what an apply sent
   * it (defaults merged in, `null` where a removal left nothing) and by what the provider reports
   * back. The agent's own stored options keep only the raw patch.
   */
  private updateEffectiveOptions(input: {
    agent: ManagedAgent;
    sent: ProviderOptionsPatch;
    reported: ProviderOptionsPatch;
  }): void {
    input.agent.effectiveOptions = applyProviderOptionsPatch({
      options: input.agent.effectiveOptions,
      patch: { ...input.sent, ...input.reported },
    });
  }

  /**
   * Defaults merge into what the session was given; what it reports it ended up with comes
   * after, so an option it dropped does not come back from a default.
   */
  private openedEffectiveOptions(input: {
    session: AgentSession;
    launchedOptions: ProviderOptions;
  }): ProviderOptions {
    return applyProviderOptionsPatch({
      options: input.launchedOptions,
      patch: input.session.openOptionsPatch ?? {},
    });
  }

  /** The options a client opens with: its own defaults merged under the agent's. */
  private launchOptionsFor(input: {
    client: AgentClient;
    own: ProviderOptions | undefined;
  }): ProviderOptions {
    return input.client.effectiveOptions?.(input.own) ?? input.own ?? {};
  }

  /**
   * What an agent of this provider runs with, given its own options: the defaults under them.
   * Stored records are read through here before they are reopened, so the legacy conversion
   * runs here too; a record converted on open passes through unchanged. A legacy value the
   * conversion cannot read stays as stored: this describes the record, and opening or changing
   * the agent is what rejects the value.
   */
  effectiveOptionsFor(provider: AgentProvider, own: ProviderOptions | undefined): ProviderOptions {
    const client = this.clients.get(provider);
    const converted = this.convertStoredOptions(provider, own);
    return client ? this.launchOptionsFor({ client, own: converted }) : (converted ?? {});
  }

  private convertStoredOptions(
    provider: AgentProvider,
    own: ProviderOptions | undefined,
  ): ProviderOptions | undefined {
    try {
      return this.convertLegacyOptions(provider, own);
    } catch (error) {
      if (error instanceof MalformedLegacyOptionError) return own;
      throw error;
    }
  }

  async setTitle(agentId: string, title: string): Promise<void> {
    const agent = this.requireAgent(agentId);
    const normalizedTitle = title.trim();
    if (!normalizedTitle) {
      return;
    }
    if (
      this.agentsAwaitingInitialSnapshotPersist.has(agent.id) &&
      this.registry &&
      (await this.registry.get(agent.id)) === null
    ) {
      return;
    }
    this.touchUpdatedAt(agent);
    await this.persistSnapshot(agent, { title: normalizedTitle });
    this.emitState(agent, { persist: false });
  }

  async updateAvatarPresence(
    source: object,
    signal: AbortSignal,
    input: AvatarPresenceInput,
    validate: () => Promise<boolean>,
  ) {
    const result = await this.avatarPresence.update(source, signal, input, validate);
    if (!input.interactionOnly && (!input.nativeExpressions || !input.active))
      for (const entry of this.nativeAvatarStreams.values())
        if (entry.agentId === input.agentId && entry.source === source) entry.stream.cancel();
    return result;
  }

  avatarInteractionTarget(source: object, leaseId: string) {
    return this.avatarPresence.interactionTarget(source, leaseId);
  }

  registerNativeAvatarInteractions(
    source: object,
    agentId: string,
    callId: string,
    capture: (signal: AbortSignal, validate?: () => Promise<boolean>) => AvatarGestureRoute | null,
  ) {
    if (this.nativeGestureCalls.has(agentId))
      throw new Error("Native avatar interaction owner already exists");
    const entry = { source, callId, capture };
    this.nativeGestureCalls.set(agentId, entry);
    return () => {
      if (this.nativeGestureCalls.get(agentId) === entry) this.nativeGestureCalls.delete(agentId);
    };
  }

  nativeAvatarInteractionRoute(
    source: object,
    agentId: string,
    signal: AbortSignal,
    validate?: () => Promise<boolean>,
  ) {
    const entry = this.nativeGestureCalls.get(agentId);
    if (!entry) return null;
    if (entry.source !== source)
      throw new Error("This native conversation belongs to another connection");
    const route = validate ? entry.capture(signal, validate) : entry.capture(signal);
    if (!route) throw new Error("Native interaction call is no longer ready");
    return route;
  }

  hasNativeAvatarInteractions(agentId: string): boolean {
    return this.nativeGestureCalls.has(agentId);
  }

  /** Called only by the server-owned native connection, with its actual socket and call ID. */
  openNativeAvatar(
    source: object,
    agentId: string,
    callId: string,
    classify: (text: string, signal: AbortSignal) => Promise<AvatarExpressionInput>,
    unavailable?: () => void,
  ) {
    const agent = this.requireSessionAgent(agentId);
    const nativeSession = agent.session;
    const clear = () => {
      if (agent.avatarExpression?.nativeCallId === callId) this.avatarExpressions.clear(agent);
    };
    const stream = new NativeAvatarStream({
      accepting: () =>
        this.agents.get(agentId) === agent &&
        agent.session === nativeSession &&
        this.avatarPresence.nativeInputAllowed(agentId, source),
      allowed: async () => {
        const pose = agent.avatarExpression;
        if (pose && !pose.nativeCallId && pose.expiresAt > Date.now()) return false;
        return (
          this.agents.get(agentId) === agent &&
          agent.session === nativeSession &&
          (await this.avatarPresence.visible(agentId, true, source))
        );
      },
      classify,
      unavailable,
      capture: () => {
        const pose = agent.avatarExpression;
        const revision = this.avatarExpressions.manualRevision(agent);
        return () =>
          this.agents.get(agentId) === agent &&
          agent.session === nativeSession &&
          agent.avatarExpression === pose &&
          this.avatarExpressions.manualRevision(agent) === revision;
      },
      apply: (cue) => {
        this.avatarExpressions.setNative(agent, cue, callId);
      },
      clear,
    });
    this.nativeAvatarStreams.set(callId, { source, agentId, stream });
    return {
      delta: (role: string, text: string) => stream.delta(role, text),
      done: (role: string) => stream.done(role),
      dispose: () => {
        stream.dispose();
        this.nativeAvatarStreams.delete(callId);
      },
    };
  }

  private async avatarPrompt(agentId: string, prompt: AgentPromptInput): Promise<AgentPromptInput> {
    const text =
      typeof prompt === "string"
        ? prompt
        : (prompt.find((block) => block.type === "text")?.text ?? "");
    // Provider slash commands retain their exact command grammar.
    if (text.trimStart().startsWith("/")) return prompt;
    const replies = this.timelineStore
      .getRows(agentId)
      .flatMap((row) =>
        row.item.type === "assistant_message" && row.item.source === "avatar_reaction"
          ? [{ timestamp: row.timestamp, text: row.item.text }]
          : [],
      )
      .slice(-4);
    const contextualPrompt = parseAvatarGesturePrompt(text)
      ? prompt
      : withAvatarDialogue(prompt, replies);
    const avatarPrompt = this.avatarPresence.hasObserved(agentId)
      ? withAvatarContext(contextualPrompt, await this.avatarPresence.visible(agentId))
      : contextualPrompt;
    const agent = this.agents.get(agentId);
    const objective =
      agent?.labels["paseo.role"] === "assistant"
        ? readLeadObjective(agent.metadata[LEAD_OBJECTIVE_KEY])
        : null;
    return withLeadObjective(avatarPrompt, objective);
  }

  hasContextualAvatarReplies(agentId: string): boolean {
    const agent = this.agents.get(agentId);
    return agent?.labels["paseo.role"] === "assistant" && Boolean(agent.session?.reactToAvatar);
  }

  async respondToAvatar(target: AvatarInteractionTarget, audit: AvatarActionAudit): Promise<void> {
    const release = this.updateAdmission.enter();
    if (!release) throw new UpdateBlocked("update_in_progress");
    try {
      await this.respondToAvatarInConversation(target, audit);
    } finally {
      release();
    }
  }

  private async respondToAvatarInConversation(
    target: AvatarInteractionTarget,
    audit: AvatarActionAudit,
  ): Promise<void> {
    const agentId = target.input.agentId;
    const agent = this.requireSessionAgent(agentId);
    const session = agent.session;
    if (!session.reactToAvatar || !this.hasContextualAvatarReplies(agentId))
      throw new Error("This conversation does not support contextual avatar replies");
    this.avatarReactionOwners.get(agentId)?.abort();
    const owner = new AbortController();
    this.avatarReactionOwners.set(agentId, owner);
    const signal = AbortSignal.any([target.signal, owner.signal]);
    const epoch = this.timelineStore.getEpoch(agentId);
    const sessionId = session.id;
    const persona = resolveLeadPersona(this.leadPersona);
    const userRevision = this.avatarUserRevisions.get(agentId);
    const valid = () =>
      !signal.aborted &&
      this.agents.get(agentId) === agent &&
      !["closed", "error", "initializing"].includes(agent.lifecycle) &&
      agent.session === session &&
      session.id === sessionId &&
      this.timelineStore.getEpoch(agentId) === epoch &&
      resolveLeadPersona(this.leadPersona) === persona &&
      this.avatarUserRevisions.get(agentId) === userRevision &&
      !this.hasNativeAvatarInteractions(agentId);
    try {
      if (!(await target.validate()) || !valid()) throw new Error("Avatar conversation changed");
    } catch (error) {
      if (this.avatarReactionOwners.get(agentId) === owner)
        this.avatarReactionOwners.delete(agentId);
      throw error;
    }
    const messages = avatarReactionMessages(this.timelineStore.getRows(agentId));
    const messageId = randomUUID();
    let text = "";
    let admittedText = "";
    let firstAt: string | undefined;
    let firstCommitted = false;
    let writes = Promise.resolve();
    const started = Date.now();
    try {
      await this.appendNativeAvatarInteraction(agentId, audit);
      const usage = await session.reactToAvatar({
        persona,
        messages,
        receivedAt: audit.receivedAt,
        action: avatarGestureAuditText(audit),
        working: this.hasInFlightRun(agentId),
        signal,
        onText: (delta) => {
          if (!valid()) {
            owner.abort();
            throw new Error("Avatar conversation changed");
          }
          text += delta;
          const currentText = text;
          if (!firstAt)
            this.logger.info(
              {
                agentId,
                eventId: audit.eventId,
                messageId,
                receivedAt: audit.receivedAt,
                admittedAt: started,
                firstTextAt: Date.now(),
              },
              "avatar.reaction.first_text",
            );
          firstAt ??= new Date().toISOString();
          const timestamp = firstAt;
          writes = writes.then(async () => {
            if (!(await target.validate()) || !valid()) {
              owner.abort();
              return undefined;
            }
            const item: AgentTimelineItem = {
              type: "assistant_message",
              source: "avatar_reaction",
              messageId,
              text: delta,
            };
            const row = this.recordTimeline(agentId, item, { timestamp });
            admittedText = currentText;
            if (!firstCommitted) {
              firstCommitted = true;
              this.logger.info(
                {
                  agentId,
                  eventId: audit.eventId,
                  messageId,
                  receivedAt: audit.receivedAt,
                  committedAt: Date.now(),
                },
                "avatar.reaction.first_commit",
              );
            }
            this.dispatchStream(
              agentId,
              { type: "timeline", provider: agent.provider, item },
              {
                seq: row.seq,
                epoch,
                timestamp,
              },
            );
            return undefined;
          });
          void writes.catch(() => owner.abort());
        },
      });
      await writes;
      if (!(await target.validate()) || !valid()) throw new Error("Avatar conversation changed");
      this.logger.info(
        {
          agentId,
          eventId: audit.eventId,
          ...usage,
          durationMs: Date.now() - started,
          serviceTier: "default",
          source: "avatar_reaction",
        },
        "avatar.reaction.completed",
      );
    } finally {
      try {
        await writes.catch(() => {});
        // Preserve only text admitted to this conversation. A partial response
        // never retries into the coding turn.
        if (
          admittedText &&
          firstAt &&
          this.agents.get(agentId) === agent &&
          !this.inFlightAgentCloses.has(agentId) &&
          !this.cascadeDeletionFences.has(agentId)
        )
          await this.requireRegistry().appendNativeVoiceTranscript(agentId, {
            role: "assistant",
            source: "avatar_reaction",
            messageId,
            text: admittedText,
            timestamp: firstAt,
          });
      } finally {
        if (this.avatarReactionOwners.get(agentId) === owner)
          this.avatarReactionOwners.delete(agentId);
      }
    }
  }

  async setAvatarExpression(
    agentId: string,
    input: AvatarExpressionInput,
  ): Promise<AvatarExpressionCue> {
    const agent = this.requireSessionAgent(agentId);
    const turn = agent.activeTurnId;
    if (!(await this.avatarPresence.visible(agentId)))
      throw new Error("Your avatar is not currently visible for this conversation.");
    if (this.agents.get(agentId) !== agent || agent.activeTurnId !== turn)
      throw new Error("Avatar expression turn changed.");
    return this.avatarExpressions.set(agent, input);
  }

  async setLabels(agentId: string, labels: Record<string, string>): Promise<void> {
    await this.runLifecycleMutation(agentId, async () => {
      const agent = this.requireAgent(agentId);
      await this.writeLabels(agent.id, labels);
    });
  }

  /** Called by the direct user send path only. Never passed through to the provider. */
  async tryApplyLeadObjectiveCommand(
    agentId: string,
    text: string,
    messageId?: string,
  ): Promise<boolean> {
    if (!/^\s*\/objective(?:\s|$)/u.test(text)) return false;
    const live = this.getAgent(agentId);
    const stored = live ? null : await this.registry?.get(agentId);
    if ((live?.labels ?? stored?.labels)?.["paseo.role"] !== "assistant") return false;
    const command = parseLeadObjectiveCommand(text);
    if (!command) return false;
    if (!live && stored && !stored.archivedAt) {
      await ensureAgentLoaded(agentId, {
        agentManager: this,
        agentStorage: this.requireRegistry(),
        logger: this.logger,
      });
    }
    return this.runLifecycleMutation(agentId, async () => {
      this.assertCascadeDeletionAttachmentAvailable(agentId);
      if (this.conversationMutations.has(agentId))
        throw new Error("Conversation is being archived, restored, or deleted. Please retry.");
      const agent = this.agents.get(agentId);
      const record = await this.requireRegistry().get(agentId);
      if (
        !agent ||
        agent.internal ||
        !record ||
        record.archivedAt ||
        agent.labels["paseo.role"] !== "assistant"
      )
        throw new Error("This lead conversation is no longer available.");
      const current = readLeadObjective(agent.metadata[LEAD_OBJECTIVE_KEY]);
      const next = command.kind === "show" ? current : updateLeadObjective(current, command);
      if (next !== current) {
        const previous = agent.metadata;
        agent.metadata = { ...previous, [LEAD_OBJECTIVE_KEY]: next };
        try {
          await this.persistSnapshot(agent);
        } catch (error) {
          agent.metadata = previous;
          throw error;
        }
        this.emitState(agent, { persist: false });
      }
      if (messageId && agent.session)
        this.recordSubmittedPrompt(agent, text, messageId, "accepted");
      const notice = next?.objective ? `현재 목표: ${next.objective}` : "저장된 목표가 없어.";
      await this.appendTimelineItem(agentId, { type: "assistant_message", text: notice });
      return true;
    });
  }

  private requireProjectLeadRequests() {
    if (!this.projectLeadRequests) throw Error("Project lead requests are not configured.");
    return this.projectLeadRequests;
  }

  private async assertProjectLeadWorkspaceActive(workspaceId: string | undefined) {
    this.assertWorkspaceNotDeleting(workspaceId);
    if (!workspaceId || (this.workspaceIsActive && !(await this.workspaceIsActive(workspaceId))))
      throw Error("Choose two leads in active workspaces.");
    this.assertWorkspaceNotDeleting(workspaceId);
  }

  async recordOwnerProjectLeadCommand(agentId: string, text: string, messageId?: string) {
    const agent = this.getAgent(agentId);
    if (!agent) return;
    if (agent.session && messageId) this.recordSubmittedPrompt(agent, text, messageId, "accepted");
    await this.appendTimelineItem(agentId, {
      type: "assistant_message",
      text: "프로젝트 리드 연결을 저장했어. 대화, 작업공간, 기존 작업자에는 변경이 없어.",
    });
  }

  async requestProjectLeadLink(actorId: string, otherId: string, direction: ProjectLeadDirection) {
    return this.requireProjectLeadRequests().request(actorId, otherId, direction, async (pair) => {
      const records = await this.requireRegistry().listAll();
      const coordinator = records.find((record) => record.id === pair.coordinatorId);
      const target = records.find((record) => record.id === pair.projectLeadId);
      if (!coordinator || !target) throw Error("Choose two existing independent leads on this host.");
      await this.assertProjectLeadWorkspaceActive(coordinator.workspaceId);
      await this.assertProjectLeadWorkspaceActive(target.workspaceId);
      planProjectLeadLink(coordinator, records, { projectLeadId: pair.projectLeadId, linked: true });
      return readProjectLeadIds(coordinator.metadata[PROJECT_LEAD_LINKS_KEY]).includes(pair.projectLeadId);
    });
  }

  listProjectLeadRequests(actorId: string) {
    return this.requireProjectLeadRequests().list(actorId);
  }

  respondToProjectLeadRequest(
    actorId: string, requestId: string, decision: "accept" | "decline" | "withdraw",
    authorized: () => boolean,
  ) {
    return this.requireProjectLeadRequests().respond(actorId, requestId, decision, authorized, async (request) => {
      await this.changeProjectLeadLink(
        request.coordinatorId, { projectLeadId: request.projectLeadId, linked: true }, authorized,
      );
    });
  }

  private projectLeadLinkTail: Promise<unknown> = Promise.resolve();

  async changeProjectLeadLink(
    coordinatorId: string,
    change: ProjectLeadLinkChange,
    authorized: () => boolean,
  ): Promise<boolean> {
    // Serialize the graph validation and mutation across coordinators.
    const operation = this.projectLeadLinkTail.then(() =>
      this.runLifecycleMutation(coordinatorId, async () => {
        const records = await this.requireRegistry().listAll();
        const coordinator = records.find((record) => record.id === coordinatorId);
        if (!coordinator || !isIndependentLead(coordinator))
          throw Error("Coordinator must be an independent lead");
        const next = planProjectLeadLink(coordinator, records, change);
        if (change.linked) {
          await this.assertProjectLeadWorkspaceActive(coordinator.workspaceId);
          await this.assertProjectLeadWorkspaceActive(
            records.find((record) => record.id === change.projectLeadId)?.workspaceId,
          );
        }
        if (!authorized()) throw Error("Owner authorization expired");
        const current = readProjectLeadIds(coordinator.metadata[PROJECT_LEAD_LINKS_KEY]);
        if (next.length === current.length && next.every((id, i) => id === current[i])) return false;
        const live = this.agents.get(coordinatorId);
        const value = next.length > 0 ? next : null;
        const patch = { [PROJECT_LEAD_LINKS_KEY]: value };
        if (!live) {
          const record = await this.writeStoredMetadata(coordinatorId, { metadata: patch });
          this.dispatchStoredAgentState(record);
          return true;
        }
        const previous = live.metadata;
        live.metadata = applyRecordPatch<JsonValue>(previous, patch);
        try {
          await this.persistSnapshot(live);
        } catch (error) {
          live.metadata = previous;
          throw error;
        }
        this.emitState(live, { persist: false });
        return true;
      }),
    );
    this.projectLeadLinkTail = operation.catch(() => undefined);
    return operation;
  }

  async rememberRemoteProjectLead(
    coordinatorId: string,
    lead: RemoteProjectLead,
    authorized: () => boolean,
    linked = true,
  ): Promise<boolean> {
    return this.runLifecycleMutation(coordinatorId, async () => {
      const coordinator = await this.requireRegistry().get(coordinatorId);
      if (!coordinator || coordinator.owner || !isIndependentLead(coordinator) || !authorized())
        throw Error("The coordinator is no longer an authorized independent lead.");
      const live = this.agents.get(coordinatorId);
      const metadata = live?.metadata ?? coordinator.metadata;
      const current = readRemoteProjectLeads(metadata[REMOTE_PROJECT_LEADS_KEY]);
      const matches = (entry: RemoteProjectLead) =>
        entry.serverId === lead.serverId && entry.agentId === lead.agentId;
      if (current.some(matches) === linked) return false;
      const next = linked
        ? [...current, { ...lead, reportBindingId: randomUUID() }]
        : current.filter((entry) => !matches(entry));
      const patch = { [REMOTE_PROJECT_LEADS_KEY]: next.map((entry) => ({ ...entry })) };
      if (!live) {
        const record = await this.writeStoredMetadata(coordinatorId, { metadata: patch });
        this.dispatchStoredAgentState(record);
        return true;
      }
      live.metadata = applyRecordPatch<JsonValue>(metadata, patch);
      try {
        await this.persistSnapshot(live);
      } catch (error) {
        live.metadata = metadata;
        throw error;
      }
      this.emitState(live, { persist: false });
      return true;
    });
  }

  async admitRemoteProjectLeadReport<T>(
    coordinatorId: string,
    subordinate: RemoteProjectLead,
    store: () => Promise<T>,
  ): Promise<T> {
    return this.runLifecycleMutation(coordinatorId, async () => {
      const record = await this.requireRegistry().get(coordinatorId);
      if (!record || record.owner || !isIndependentLead(record))
        throw Error("Report recipient is not an active independent Lead");
      await this.assertProjectLeadWorkspaceActive(record.workspaceId);
      const allowed = readRemoteProjectLeads(record.metadata[REMOTE_PROJECT_LEADS_KEY]).some(
        (entry) => entry.serverId === subordinate.serverId &&
          entry.agentId === subordinate.agentId && entry.workspaceId === subordinate.workspaceId &&
          entry.reportBindingId === subordinate.reportBindingId,
      );
      if (!allowed) throw Error("The coordinator no longer links this subordinate");
      return store();
    });
  }

  async listRememberedRemoteProjectLeads(coordinatorId: string): Promise<RemoteProjectLead[]> {
    const coordinator = await this.requireRegistry().get(coordinatorId);
    return coordinator && isIndependentLead(coordinator)
      ? readRemoteProjectLeads(coordinator.metadata[REMOTE_PROJECT_LEADS_KEY])
      : [];
  }

  async listLinkedProjectLeads(coordinatorId: string) {
    const registry = this.requireRegistry();
    const coordinator = await registry.get(coordinatorId);
    if (!coordinator || !isIndependentLead(coordinator)) return [];
    const records = await Promise.all(
      readProjectLeadIds(coordinator.metadata[PROJECT_LEAD_LINKS_KEY]).map((id) => registry.get(id)),
    );
    return records.flatMap((record) => {
      if (!record || !isIndependentLead(record)) return [];
      const live = this.agents.get(record.id);
      return [{
        agentId: record.id,
        title: live?.config.title ?? record.title ?? "Lead agent",
        workspaceId: record.workspaceId!,
        status: live?.lifecycle ?? record.lastStatus,
      }];
    });
  }

  /** Applies a plugin-metadata patch (null removes a key) and returns the stored result. */
  async setMetadata(
    agentId: string,
    patch: Record<string, JsonValue | null>,
  ): Promise<AgentMetadata> {
    if (Object.hasOwn(patch, PROJECT_LEAD_LINKS_KEY) || Object.hasOwn(patch, REMOTE_PROJECT_LEADS_KEY))
      throw new Error("Use owner project lead controls to change supervision links.");
    if (Object.hasOwn(patch, LEAD_OBJECTIVE_KEY))
      throw new Error("Use the lead objective command to update the agreed objective.");
    if (Object.hasOwn(patch, "nativeSessionDeletion"))
      throw new Error("Native deletion receipts are written only by the deletion transaction.");
    return this.runLifecycleMutation(agentId, async () => {
      const liveAgent = this.agents.get(agentId);
      if (liveAgent) {
        liveAgent.metadata = applyRecordPatch<JsonValue>(liveAgent.metadata, patch);
        this.touchUpdatedAt(liveAgent);
        await this.persistSnapshot(liveAgent);
        this.emitState(liveAgent, { persist: false });
        return liveAgent.metadata;
      }
      const record = await this.writeStoredMetadata(agentId, {
        metadata: patch,
      });
      if (!record.internal) this.dispatchStoredAgentState(record);
      return record.metadata;
    });
  }

  private async writeLabels(agentId: string, patch: AgentLabelPatch): Promise<WriteLabelsResult> {
    this.assertCascadeDeletionAttachmentAvailable(agentId, patch);
    const ownershipChange = Object.hasOwn(patch, PARENT_AGENT_ID_LABEL);
    if (ownershipChange) this.parentLabelWrites++;
    try {
      return await this.writeLabelsUnlocked(agentId, patch);
    } finally {
      if (ownershipChange) this.parentLabelWrites--;
    }
  }

  private async writeLabelsUnlocked(
    agentId: string,
    patch: AgentLabelPatch,
  ): Promise<WriteLabelsResult> {
    const liveAgent = this.agents.get(agentId);
    if (liveAgent) {
      liveAgent.labels = applyRecordPatch(liveAgent.labels, patch);
      this.touchUpdatedAt(liveAgent);
      await this.persistSnapshot(liveAgent);
      this.emitState(liveAgent, { persist: false });
      const record = this.registry ? await this.registry.get(agentId) : null;
      return { record, live: true };
    }

    const nextRecord = await this.writeStoredMetadata(agentId, {
      labels: patch,
    });
    return { record: nextRecord, live: false };
  }

  private async writeStoredMetadata(
    agentId: string,
    patch: AgentMetadataPatch,
  ): Promise<StoredAgentRecord> {
    const registry = this.requireRegistry();
    const record = await registry.get(agentId);
    if (!record) {
      throw new Error(`Agent not found: ${agentId}`);
    }

    const nextRecord = {
      ...record,
      ...(patch.title ? { title: patch.title } : {}),
      ...(patch.labels ? { labels: applyRecordPatch(record.labels, patch.labels) } : {}),
      ...(patch.metadata ? { metadata: applyRecordPatch(record.metadata, patch.metadata) } : {}),
      updatedAt: this.nextStoredUpdatedAt(record),
    };
    if (patch.labels) this.assertCascadeDeletionAttachmentAvailable(agentId, patch.labels);
    await registry.upsert(nextRecord);
    return nextRecord;
  }

  async detachAgent(agentId: string): Promise<{
    record: StoredAgentRecord;
    live: boolean;
    previousParentAgentId: string | null;
  }> {
    return this.runLifecycleMutation(agentId, () => this.detachAgentUnlocked(agentId));
  }

  private async detachAgentUnlocked(agentId: string): Promise<{
    record: StoredAgentRecord;
    live: boolean;
    previousParentAgentId: string | null;
  }> {
    const registry = this.requireRegistry();
    const liveAgent = this.agents.get(agentId);
    if (liveAgent) {
      const previousParentAgentId = getParentAgentIdFromLabels(liveAgent.labels);
      if (!previousParentAgentId) {
        await this.persistSnapshot(liveAgent);
        const record = await registry.get(agentId);
        if (!record) {
          throw new Error(`Agent not found in storage after detach: ${agentId}`);
        }
        return { record, live: true, previousParentAgentId: null };
      }

      const { record } = await this.writeLabels(agentId, detachedAgentLabelPatch(liveAgent.labels));
      if (!record) {
        throw new Error(`Agent not found in storage after detach: ${agentId}`);
      }
      return { record, live: true, previousParentAgentId };
    }

    const record = await registry.get(agentId);
    if (!record) {
      throw new Error(`Agent not found: ${agentId}`);
    }
    const previousParentAgentId = getParentAgentIdFromLabels(record.labels);
    if (!previousParentAgentId) {
      return { record, live: false, previousParentAgentId: null };
    }

    const result = await this.writeLabels(agentId, detachedAgentLabelPatch(record.labels));
    if (!result.record) {
      throw new Error(`Agent not found in storage after detach: ${agentId}`);
    }
    return { record: result.record, live: false, previousParentAgentId };
  }

  notifyAgentState(agentId: string): void {
    const agent = this.agents.get(agentId);
    if (!agent || agent.internal) {
      return;
    }
    this.touchUpdatedAt(agent);
    this.emitState(agent);
  }

  async clearAgentAttention(agentId: string): Promise<void> {
    const agent = this.agents.get(agentId);
    if (agent) {
      if (agent.attention.requiresAttention) {
        agent.attention = { requiresAttention: false };
        await this.persistSnapshot(agent);
        this.emitState(agent, { persist: false });
      }
      return;
    }

    const registry = this.requireRegistry();
    const record = await registry.get(agentId);
    if (!record || record.internal || record.archivedAt || record.requiresAttention !== true) {
      return;
    }
    const nextRecord: StoredAgentRecord = {
      ...record,
      updatedAt: this.nextStoredUpdatedAt(record),
      requiresAttention: false,
      attentionReason: null,
      attentionTimestamp: null,
    };
    await registry.upsert(nextRecord);
    this.dispatchStoredAgentState(nextRecord);
  }

  async markAgentUnread(agentId: string): Promise<void> {
    const liveAgent = this.agents.get(agentId);
    if (liveAgent) {
      const attentionReason = unreadAttentionReason(liveAgent.lifecycle);
      const hasPendingPermissions = liveAgent.pendingPermissions.size > 0;
      const canMarkUnread =
        attentionReason && !liveAgent.attention.requiresAttention && !hasPendingPermissions;
      if (!canMarkUnread) {
        throw new Error(`Agent is no longer settled and read: ${agentId}`);
      }
      liveAgent.attention = {
        requiresAttention: true,
        attentionReason,
        attentionTimestamp: new Date(),
      };
      await this.persistSnapshot(liveAgent);
      this.emitState(liveAgent, { persist: false });
      return;
    }

    const registry = this.requireRegistry();
    const record = await registry.get(agentId);
    const attentionReason = record?.lastStatus ? unreadAttentionReason(record.lastStatus) : null;
    const canMarkUnread =
      record && !record.internal && !record.archivedAt && !record.requiresAttention;
    if (!canMarkUnread || !attentionReason) {
      throw new Error(`Agent is no longer settled and read: ${agentId}`);
    }
    const updatedAt = this.nextStoredUpdatedAt(record);
    const nextRecord: StoredAgentRecord = {
      ...record,
      updatedAt,
      requiresAttention: true,
      attentionReason,
      attentionTimestamp: updatedAt,
    };
    await registry.upsert(nextRecord);
    this.dispatchStoredAgentState(nextRecord);
  }

  async archiveSnapshot(agentId: string, archivedAt: string): Promise<StoredAgentRecord> {
    return this.runLifecycleMutation(agentId, () =>
      this.archiveSnapshotUnlocked(agentId, archivedAt),
    );
  }

  private async archiveSnapshotUnlocked(
    agentId: string,
    archivedAt: string,
  ): Promise<StoredAgentRecord> {
    const registry = this.requireRegistry();
    // A stored-only archive can have waited behind a persisted resume. Reuse the
    // live archive transition so its newly acquired runtime is closed as well.
    if (this.agents.has(agentId)) {
      await this.archiveAgentUnlocked(agentId, archivedAt);
      const archivedRecord = await registry.get(agentId);
      if (!archivedRecord) throw new Error(`Agent not found: ${agentId}`);
      return archivedRecord;
    }

    const record = await registry.get(agentId);
    if (!record) {
      throw new Error(`Agent not found: ${agentId}`);
    }

    const nextRecord = await this.persistArchivedRecord(record, { archivedAt });

    await this.syncNativeArchiveState(record.provider, record.persistence, "archive");

    this.discardRetainedAgentState(agentId);
    if (!nextRecord.internal) this.dispatchStoredAgentState(nextRecord);

    await this.fireAgentArchived(agentId);
    await this.cascadeArchiveChildren(record);

    return nextRecord;
  }

  async unarchiveSnapshot(
    agentId: string,
    updates?: { workspaceId?: string; labels?: AgentLabelPatch },
  ): Promise<boolean> {
    this.assertCascadeDeletionAttachmentAvailable(agentId, updates?.labels);
    return this.trackAgentRegistrationOperation(() =>
      this.runLifecycleMutation(agentId, () => this.unarchiveSnapshotUnlocked(agentId, updates)),
    );
  }

  private async unarchiveSnapshotUnlocked(
    agentId: string,
    updates?: { workspaceId?: string; labels?: AgentLabelPatch },
  ): Promise<boolean> {
    this.assertCascadeDeletionAttachmentAvailable(agentId, updates?.labels);
    const registry = this.requireRegistry();
    const record = await registry.get(agentId);
    if (!record || !record.archivedAt) {
      return false;
    }

    const nativeDeletion = record.metadata?.nativeSessionDeletion;
    if (nativeDeletion && typeof nativeDeletion === "object" && !Array.isArray(nativeDeletion))
      throw new Error("The original provider session was retired or its removal is unresolved");
    await this.assertWorkspaceAvailableForRegistration(updates?.workspaceId ?? record.workspaceId);
    // Close and native restore share the lifecycle lane with persisted resume.
    // No new history or interactive runtime can acquire the writer between them.
    if (this.agents.has(agentId)) await this.closeAgentRuntime(agentId);
    await this.syncNativeArchiveState(record.provider, record.persistence, "restore");

    const nextRecord: StoredAgentRecord = {
      ...record,
      ...(updates?.workspaceId ? { workspaceId: updates.workspaceId } : {}),
      ...(updates?.labels ? { labels: applyRecordPatch(record.labels, updates.labels) } : {}),
      archivedAt: null,
      updatedAt: new Date().toISOString(),
    };
    await registry.upsert(nextRecord);

    if (this.getAgent(agentId)) {
      this.notifyAgentState(agentId);
    } else if (!nextRecord.internal) {
      // Same publication archiveSnapshot makes, so a stored-only agent reappears for every client.
      this.dispatchStoredAgentState(nextRecord);
    }
    return true;
  }

  async unarchiveSnapshotByHandle(handle: AgentPersistenceHandle): Promise<void> {
    const registry = this.requireRegistry();
    // Restoring an archived provider session is an explicit recovery operation.
    const records = await registry.listAll();
    const matched = records.find(
      (record) =>
        record.persistence?.provider === handle.provider &&
        record.persistence?.sessionId === handle.sessionId,
    );
    if (!matched) {
      return;
    }

    await this.unarchiveSnapshot(matched.id);
  }

  async updateAgentMetadata(
    agentId: string,
    updates: {
      title?: string;
      labels?: Record<string, string>;
    },
  ): Promise<void> {
    await this.runLifecycleMutation(agentId, () =>
      this.updateAgentMetadataUnlocked(agentId, updates),
    );
  }

  private async updateAgentMetadataUnlocked(
    agentId: string,
    updates: {
      title?: string;
      labels?: Record<string, string>;
    },
  ): Promise<void> {
    const liveAgent = this.getAgent(agentId);
    if (liveAgent) {
      if (updates.title) {
        await this.setTitle(agentId, updates.title);
      }
      if (updates.labels) {
        await this.writeLabels(agentId, updates.labels);
      }
      return;
    }

    await this.writeStoredMetadata(agentId, updates);
  }

  private async runLifecycleMutation<T>(agentId: string, mutation: () => Promise<T>): Promise<T> {
    const releaseUpdateAdmission = this.updateAdmission.enter();
    if (!releaseUpdateAdmission) throw new UpdateBlocked("update_in_progress");
    // Parent cascade classifies a child inside the same lane used by open-tab
    // label writes, so a received ownership update cannot be overtaken.
    const previous = this.lifecycleMutationTails.get(agentId) ?? Promise.resolve();
    const result = previous.catch(() => undefined).then(mutation);
    const tail = result.then(
      () => undefined,
      () => undefined,
    );
    this.lifecycleMutationTails.set(agentId, tail);
    void tail.finally(() => {
      if (this.lifecycleMutationTails.get(agentId) === tail) {
        this.lifecycleMutationTails.delete(agentId);
      }
    });
    return result.finally(releaseUpdateAdmission);
  }

  async runAgent(
    agentId: string,
    prompt: AgentPromptInput,
    options?: AgentRunOptions,
  ): Promise<AgentRunResult> {
    const events = this.streamAgent(agentId, prompt, options);
    const timeline: AgentTimelineItem[] = [];
    let finalText = "";
    let usage: AgentUsage | undefined;
    let canceled = false;

    for await (const event of events) {
      if (event.type === "timeline") {
        timeline.push(event.item);
      } else if (event.type === "turn_completed") {
        usage = event.usage;
      } else if (event.type === "turn_failed") {
        throw new Error(this.formatTurnFailedMessage(event));
      } else if (event.type === "turn_canceled") {
        canceled = true;
      }
    }

    finalText = this.getLastAssistantMessageFromTimeline(timeline) ?? "";

    const agent = this.requireAgent(agentId);
    const sessionId = agent.persistence?.sessionId;
    if (!sessionId) {
      throw new Error(`Agent ${agentId} has no persistence.sessionId after run completed`);
    }
    return {
      sessionId,
      finalText,
      usage,
      timeline,
      canceled,
    };
  }

  /**
   * Try to run a prompt out-of-band — i.e. without allocating a foreground turn
   * and without canceling any active turn. Returns true when the session
   * accepted the prompt as a side-effect command (e.g. /goal pause). Events
   * emitted by the handler flow through dispatchStream so they persist and
   * broadcast like normal timeline events.
   */
  async tryRunOutOfBand(
    agentId: string,
    prompt: AgentPromptInput,
    options?: AgentRunOptions,
  ): Promise<boolean> {
    this.assertCascadeDeletionAttachmentAvailable(agentId);
    this.assertNoWorkerHandoff(agentId);
    if (this.collectingRuntimes.has(agentId) || !this.agents.has(agentId)) {
      await this.waitForAgentClose(agentId);
      await ensureAgentLoaded(agentId, {
        agentManager: this,
        agentStorage: this.requireRegistry(),
        logger: this.logger,
      });
    }
    const agent = await this.ensureInteractiveSession(agentId);
    this.assertCascadeDeletionAttachmentAvailable(agentId);
    this.assertNoWorkerHandoff(agentId);
    // Providers parse slash commands from the raw text, so a command another agent sent
    // must reach them without its sender envelope.
    const agentMessage = typeof prompt === "string" ? parseAgentMessage(prompt) : null;
    const handler = agent.session.tryHandleOutOfBand?.(
      agentMessage?.source ? agentMessage.text : prompt,
    );
    if (!handler) {
      return false;
    }
    this.touchUpdatedAt(agent);
    if (options?.clientMessageId) {
      this.recordSubmittedPrompt(agent, prompt, options.clientMessageId, "accepted");
      this.emitState(agent);
    }
    const dispatch = (event: AgentStreamEvent): void => {
      // Persist timeline items so they show up in fetchAgentTimeline; broadcast
      // for live subscribers. Other event types are broadcast only.
      if (event.type === "timeline") {
        this.touchUpdatedAt(agent);
        const row = this.recordTimeline(agent.id, event.item);
        this.dispatchStream(agent.id, event, {
          seq: row.seq,
          epoch: this.timelineStore.getEpoch(agent.id),
          timestamp: row.timestamp,
        });
        return;
      }
      this.dispatchStream(agent.id, event, {
        timestamp: new Date().toISOString(),
      });
    };
    void this.runForegroundMutation(agentId, async () => {
      if (this.cascadeDeletionFences.has(agentId)) return;
      try {
        await handler.run({ emit: dispatch });
      } catch (error) {
        const text = error instanceof Error ? error.message : "Out-of-band command failed";
        dispatch({
          type: "timeline",
          provider: agent.provider,
          item: { type: "assistant_message", text: `[Error] ${text}` },
        });
      }
    });
    return true;
  }

  async appendNativeVoiceCall(
    agentId: string,
    voiceCallId: string,
    startedAt: string,
  ): Promise<void> {
    this.requireAgent(agentId);
    await this.requireRegistry().appendNativeVoiceTranscript(agentId, {
      role: "call",
      text: "",
      messageId: voiceCallId,
      voiceCallId,
      timestamp: startedAt,
    });
    await this.appendTimelineItem(agentId, {
      type: "notification",
      level: "info",
      message: "Voice call connected",
      voiceCallId,
    });
  }

  async appendNativeVoiceTranscript(
    agentId: string,
    role: "user" | "assistant",
    text: string,
    messageId: string,
    voiceCallId?: string,
  ): Promise<void> {
    this.requireAgent(agentId);
    await this.requireRegistry().appendNativeVoiceTranscript(agentId, {
      role,
      text,
      messageId,
      voiceCallId,
      timestamp: new Date().toISOString(),
    });
    await this.appendTimelineItem(agentId, {
      type: role === "user" ? "user_message" : "assistant_message",
      source: "native_voice",
      text,
      messageId,
      voiceCallId,
    });
  }

  async appendNativeAvatarInteraction(
    agentId: string,
    input: AvatarActionAudit,
    voiceCallId?: string,
  ): Promise<void> {
    this.requireAgent(agentId);
    const text = avatarGestureAuditText(input);
    await this.requireRegistry().appendNativeVoiceTranscript(agentId, {
      role: "user",
      text,
      ...avatarActionFields(input),
      messageId: input.eventId,
      voiceCallId,
      timestamp: new Date(input.receivedAt).toISOString(),
    });
    await this.appendTimelineItem(agentId, {
      type: "user_message",
      source: "avatar_gesture",
      text,
      ...avatarActionFields(input),
      messageId: input.eventId,
      clientMessageId: input.eventId,
      voiceCallId,
    });
  }

  private async mergeNativeVoiceHistory(
    agent: ActiveManagedAgent,
    events: Extract<AgentStreamEvent, { type: "timeline" }>[],
  ): Promise<void> {
    const saved = (await this.registry?.readNativeVoiceTranscripts(agent.id)) ?? [];
    const ids = new Set(
      events.flatMap(({ item }) => ("messageId" in item && item.messageId ? [item.messageId] : [])),
    );
    for (const entry of saved) {
      if (entry.role === "call") {
        if (
          !events.some(
            ({ item }) =>
              item.type === "notification" &&
              item.voiceCallId === (entry.voiceCallId ?? entry.messageId),
          )
        ) {
          events.push({
            type: "timeline",
            provider: agent.provider,
            timestamp: entry.timestamp,
            item: {
              type: "notification",
              level: "info",
              message: "Voice call connected",
              voiceCallId: entry.voiceCallId ?? entry.messageId,
            },
          });
        }
        continue;
      }
      const audit = entry.avatarAction ?? entry.avatarGesture;
      const source = entry.source ?? (audit ? "avatar_gesture" : "native_voice");
      if (ids.has(entry.messageId)) {
        for (let index = 0; index < events.length; index++) {
          events[index] = storedTranscriptProvenance(events[index], entry);
        }
        continue;
      }
      ids.add(entry.messageId);
      events.push({
        type: "timeline",
        provider: agent.provider,
        timestamp: entry.timestamp,
        item: {
          type: entry.role === "user" ? "user_message" : "assistant_message",
          source,
          text: entry.text,
          ...(entry.role === "user" && audit
            ? {
                ...avatarActionFields(audit),
                clientMessageId: audit.eventId,
              }
            : {}),
          messageId: entry.messageId,
          voiceCallId: entry.voiceCallId,
        },
      });
    }
    if (saved.length) events.sort((a, b) => (a.timestamp ?? "").localeCompare(b.timestamp ?? ""));
  }

  async appendTimelineItem(
    agentId: string,
    item: AgentTimelineItem,
  ): Promise<{ seq: number; epoch: string }> {
    const agent = this.requireAgent(agentId);
    item = limitAgentTimelineItemContent(item);
    this.touchUpdatedAt(agent);
    const row = this.recordTimeline(agentId, item);
    this.dispatchStream(
      agentId,
      {
        type: "timeline",
        item,
        provider: agent.provider,
      },
      {
        seq: row.seq,
        epoch: this.timelineStore.getEpoch(agentId),
        timestamp: row.timestamp,
      },
    );
    await this.persistSnapshot(agent);
    return { seq: row.seq, epoch: this.timelineStore.getEpoch(agentId) };
  }

  async emitLiveTimelineItem(agentId: string, item: AgentTimelineItem): Promise<void> {
    const agent = this.requireAgent(agentId);
    this.touchUpdatedAt(agent);
    this.dispatchStream(agentId, {
      type: "timeline",
      item,
      provider: agent.provider,
    });
  }

  private async startPendingForegroundTurn(params: {
    agent: ActiveManagedAgent;
    agentId: string;
    pendingRun: PendingForegroundRun;
    prompt: AgentPromptInput;
    options?: AgentRunOptions;
  }): Promise<string> {
    const { agent, agentId, pendingRun, prompt, options } = params;
    try {
      const maintenance = this.leadCompactionGate.waitForMaintenance(agentId);
      if (maintenance) {
        await maintenance;
        if (pendingRun.settled || this.agents.get(agentId) !== agent)
          throw new Error("This prompt was canceled while waiting for context maintenance.");
      }
      const cwd = this.detachedLeadSessionDirectories.get(agent.session) ?? agent.config.cwd;
      await assertExternalConversationDirectory(cwd);
      if (needsManagedDependencyCheck(cwd))
        await ensureManagedDependenciesReady(cwd);
      const result = await agent.session.startTurn(
        await this.avatarPrompt(agentId, prompt),
        options,
      );
      if (pendingRun.settled) {
        throw new Error(`Agent ${agentId} run was canceled before its turn started`);
      }
      return result.turnId;
    } catch (error) {
      if (pendingRun.settled) {
        throw error;
      }
      if (isStaleProviderSessionError(error)) {
        this.runs.settleForegroundStart(pendingRun, {
          status: "failed",
          error: error.message,
        });
        agent.pendingReplacement = false;
        if (!agent.activeForegroundTurnId) agent.lifecycle = "idle";
        this.runs.settleForegroundRun(agentId, pendingRun.token);
        throw error;
      }
      agent.pendingReplacement = false;
      const errorMsg = error instanceof Error ? error.message : "Failed to start turn";
      this.runs.settleForegroundStart(pendingRun, {
        status: "failed",
        error: errorMsg,
      });
      try {
        // A terminal rejection belongs after the submitted prompt even though no provider turn exists.
        if (options?.clientMessageId) {
          this.recordSubmittedPrompt(agent, prompt, options.clientMessageId, "rejected", {
            messageId: options.clientMessageId,
          });
        }
        await this.handleStreamEvent(agent, {
          type: "turn_failed",
          provider: agent.provider,
          error: errorMsg,
        });
        this.finalizeForegroundTurn(agent);
      } finally {
        // A steer waiting on this start is released only once the run is cleared.
        this.runs.settleForegroundRun(agentId, pendingRun.token);
      }
      throw error;
    }
  }

  private needsWorkingDirectoryReload(agent: ActiveManagedAgent): boolean {
    if (
      !this.paseoHome ||
      !supportsDetachedConversation(
        agent.persistence?.provider,
        { ...agent, internal: agent.internal || agent.config.internal },
        agent.config.cwd,
      )
    ) {
      return false;
    }
    const usingFallback = this.detachedLeadSessionDirectories.has(agent.session);
    const originalExists = existsSync(agent.config.cwd);
    if (!usingFallback) return !originalExists;
    // Reopen the same session after its original path comes back, without interrupting a turn.
    return originalExists && !this.hasInFlightRun(agent.id) && this.backgroundWork.list(agent.id).length === 0;
  }

  private async ensureInteractiveSession(agentId: string): Promise<ActiveManagedAgent> {
    const agent = this.requireSessionAgent(agentId);
    const reopen = this.needsWorkingDirectoryReload(agent);
    const cwd = this.detachedLeadSessionDirectories.get(agent.session) ?? agent.config.cwd;
    if (!reopen && needsManagedDependencyCheck(cwd))
      await ensureManagedDependenciesReady(cwd);
    if (this.historySessions.has(agent.session) || reopen) {
      await this.runLifecycleMutation(agentId, () =>
        this.ensureInteractiveSessionUnlocked(agentId),
      );
    }
    return this.requireSessionAgent(agentId);
  }

  /** Inside the agent's lane: a history session is upgraded before anything is applied to it. */
  private async ensureInteractiveSessionUnlocked(agentId: string): Promise<ActiveManagedAgent> {
    const agent = this.requireSessionAgent(agentId);
    const reopen = this.needsWorkingDirectoryReload(agent);
    if (this.historySessions.has(agent.session) || reopen) {
      const record = await this.registry?.get(agentId);
      if (record?.archivedAt) throw new Error(`Agent is archived: ${agentId}`);
      if (reopen && this.hasInFlightRun(agentId))
        throw new Error("Wait for the active conversation before resuming with the project disconnected.");
      // Reload validates the local directory before releasing readable history.
      await this.trackAgentRegistrationOperation(() => this.reloadAgentSessionInternal(agentId));
    }
    return this.requireSessionAgent(agentId);
  }

  private async *streamAfterHistoryLoad(
    agentId: string,
    prompt: AgentPromptInput,
    options?: AgentRunOptions,
  ): AsyncGenerator<AgentStreamEvent> {
    await this.ensureInteractiveSession(agentId);
    yield* this.streamAgent(agentId, prompt, options);
  }

  private async *streamAfterRuntimeCollection(
    agentId: string,
    prompt: AgentPromptInput,
    options?: AgentRunOptions,
  ): AsyncGenerator<AgentStreamEvent> {
    await this.waitForAgentClose(agentId);
    await ensureAgentLoaded(agentId, {
      agentManager: this,
      agentStorage: this.requireRegistry(),
      logger: this.logger,
    });
    yield* this.streamAgent(agentId, prompt, options);
  }

  streamAgent(
    agentId: string,
    prompt: AgentPromptInput,
    options?: AgentRunOptions,
  ): AsyncGenerator<AgentStreamEvent> {
    this.assertNoWorkerHandoff(agentId);
    this.taskFinalizationGate.agentActivity(agentId);
    this.updateAdmission.assertOpen();
    if (this.conversationMutations.has(agentId))
      throw new Error("Conversation is being archived, restored, or deleted. Please retry.");
    if (this.collectingRuntimes.has(agentId) || (!this.agents.has(agentId) && this.registry))
      return this.streamAfterRuntimeCollection(agentId, prompt, options);
    const existingAgent = this.requireSessionAgent(agentId);
    if (this.historySessions.has(existingAgent.session) || this.needsWorkingDirectoryReload(existingAgent))
      return this.streamAfterHistoryLoad(agentId, prompt, options);
    this.logger.trace(
      {
        agentId,
        provider: existingAgent.provider,
        sessionId: existingAgent.persistence?.sessionId ?? undefined,
        turnId: existingAgent.activeForegroundTurnId ?? undefined,
        lifecycle: existingAgent.lifecycle,
        activeForegroundTurnId: existingAgent.activeForegroundTurnId,
        hasTrackedRun: this.runs.hasRun(agentId),
        promptType: typeof prompt === "string" ? "string" : "structured",
        hasRunOptions: Boolean(options),
      },
      "agent.manager.stream.request",
    );
    if (existingAgent.activeForegroundTurnId || this.runs.hasRun(agentId)) {
      this.logger.trace(
        {
          agentId,
          provider: existingAgent.provider,
          sessionId: existingAgent.persistence?.sessionId ?? undefined,
          turnId: existingAgent.activeForegroundTurnId ?? undefined,
          lifecycle: existingAgent.lifecycle,
          hasTrackedRun: this.runs.hasRun(agentId),
        },
        "agent.manager.stream.reject",
      );
      throw new Error(`Agent ${agentId} already has an active run`);
    }

    const agent = existingAgent;
    const isReplacement = agent.pendingReplacement;
    agent.lastError = undefined;

    const pendingRun = this.runs.createPendingRun(agentId);

    const streamForwarder = async function* streamForwarder(this: AgentManager) {
      let turnId: string;
      let turnStream: ReturnType<AgentRunState["createTurnStream"]> | null = null;
      turnId = await this.startPendingForegroundTurn({
        agent,
        agentId,
        pendingRun,
        prompt,
        options,
      });

      if (isReplacement) {
        agent.pendingReplacement = false;
      }
      const turnStartedAt = new Date();
      this.runs.settleForegroundStart(pendingRun, {
        status: "started",
        turnId,
      });
      agent.activeForegroundTurnId = turnId;
      this.openActiveTurn(agent, turnId, turnStartedAt);
      agent.attention = { requiresAttention: false };
      agent.lifecycle = "running";
      this.touchUpdatedAt(agent);
      // AgentManager owns the accepted-turn boundary. Publish liveness before the canonical
      // prompt so clients can retire optimistic activity without painting an idle frame.
      // The provider's duplicate start for this turn is suppressed at the ingestion boundary.
      this.dispatchStream(
        agent.id,
        { type: "turn_started", provider: agent.provider, turnId },
        { timestamp: turnStartedAt.toISOString() },
      );
      const stagedSubmittedPromptEcho = options?.clientMessageId
        ? pendingRun.stagedEvents.find(
            (event): event is Extract<AgentStreamEvent, { type: "timeline" }> =>
              event.type === "timeline" &&
              event.item.type === "user_message" &&
              event.item.clientMessageId === options.clientMessageId,
          )
        : undefined;
      if (options?.clientMessageId) {
        this.recordSubmittedPrompt(agent, prompt, options.clientMessageId, "accepted", {
          messageId: options.clientMessageId,
          turnId,
          providerMessageId:
            stagedSubmittedPromptEcho?.item.type === "user_message"
              ? stagedSubmittedPromptEcho.item.messageId
              : undefined,
        });
      }
      for (const stagedEvent of pendingRun.stagedEvents.splice(0)) {
        const isAcceptedTurnStart =
          stagedEvent.type === "turn_started" && getAgentStreamEventTurnId(stagedEvent) === turnId;
        if (isAcceptedTurnStart || stagedEvent === stagedSubmittedPromptEcho) {
          continue;
        }
        this.enqueueSessionEvent(agent.id, stagedEvent);
      }
      this.emitState(agent);
      this.logger.trace(
        {
          agentId,
          provider: agent.provider,
          sessionId: agent.persistence?.sessionId ?? undefined,
          turnId,
          lifecycle: agent.lifecycle,
          activeForegroundTurnId: agent.activeForegroundTurnId,
        },
        "agent.manager.stream.start",
      );

      turnStream = this.runs.createTurnStream(turnId);
      this.runs.addWaiter(agent, turnStream.waiter);

      try {
        const acceptedTurnStartedEvent: AgentStreamEvent = {
          type: "turn_started",
          provider: agent.provider,
          turnId,
        };
        yield acceptedTurnStartedEvent;
        for await (const event of turnStream.events(isTurnTerminalEvent)) {
          yield event;
        }
      } finally {
        if (turnStream) {
          this.runs.deleteWaiter(agent, turnStream.waiter);
        }
        this.runs.settleForegroundRun(agentId, pendingRun.token);
        if (!agent.activeForegroundTurnId) {
          await this.refreshRuntimeInfo(agent);
        }
      }
    }.call(this);

    return streamForwarder;
  }

  private finalizeForegroundTurn(agent: ActiveManagedAgent, turnId?: string): void {
    const mutableAgent = agent;
    if (turnId) {
      this.runs.rememberFinalizedTurn(mutableAgent, turnId);
    }
    mutableAgent.activeForegroundTurnId = null;
    this.applyActiveTurnTerminal(mutableAgent, turnId);
    const terminalError = mutableAgent.lastError;
    const shouldHoldBusyForReplacement = mutableAgent.pendingReplacement && !terminalError;
    let nextLifecycle: "running" | "error" | "idle";
    if (shouldHoldBusyForReplacement) {
      nextLifecycle = "running";
    } else if (terminalError) {
      nextLifecycle = "error";
    } else {
      nextLifecycle = "idle";
    }
    mutableAgent.lifecycle = nextLifecycle;
    const persistenceHandle =
      mutableAgent.session.describePersistence() ??
      (mutableAgent.runtimeInfo?.sessionId
        ? {
            provider: mutableAgent.provider,
            sessionId: mutableAgent.runtimeInfo.sessionId,
          }
        : null);
    if (persistenceHandle) {
      mutableAgent.persistence = normalizePersistenceForConfig(
        persistenceHandle,
        mutableAgent.config,
      );
    }
    this.logger.trace(
      {
        agentId: agent.id,
        provider: agent.provider,
        sessionId: mutableAgent.persistence?.sessionId ?? undefined,
        turnId,
        lifecycle: mutableAgent.lifecycle,
        terminalError,
        pendingReplacement: mutableAgent.pendingReplacement,
      },
      "agent.manager.finalize",
    );
    if (!shouldHoldBusyForReplacement) {
      this.touchUpdatedAt(mutableAgent);
      this.emitState(mutableAgent);
    }
  }

  private openActiveTurn(agent: ActiveManagedAgent, turnId: string, startedAt: Date): void {
    if (agent.activeTurnId !== turnId && !agent.avatarExpression?.nativeCallId)
      this.avatarExpressions.clear(agent, false);
    agent.activeTurnId = turnId;
    agent.activeTurnStartedAt = startedAt;
  }

  private applyActiveTurnTerminal(
    agent: ActiveManagedAgent,
    turnId?: string,
    fromHistory = false,
  ): ActiveTurnTerminalDisposition {
    if (fromHistory) return "stale";
    if (!agent.activeTurnId) return "untracked";
    if (turnId && agent.activeTurnId !== turnId) return "stale";
    agent.activeTurnId = null;
    agent.activeTurnStartedAt = null;
    return "closed_current";
  }

  async replaceAgentRun(
    agentId: string,
    prompt: AgentPromptInput,
    options?: AgentRunOptions,
  ): Promise<AsyncGenerator<AgentStreamEvent>> {
    const snapshot = this.requireAgent(agentId);
    if (
      snapshot.lifecycle !== "running" &&
      !snapshot.activeForegroundTurnId &&
      !this.runs.hasRun(agentId)
    ) {
      return this.streamAgent(agentId, prompt, options);
    }

    const agent = this.requireSessionAgent(agentId);
    agent.pendingReplacement = true;
    agent.lifecycle = "running";
    this.touchUpdatedAt(agent);
    this.emitState(agent);

    try {
      await this.cancelAgentRunBefore(agentId, "replace");
      return this.streamAgent(agentId, prompt, options);
    } catch (error) {
      const latest = this.agents.get(agentId);
      if (latest) {
        latest.pendingReplacement = false;
      }
      throw error;
    }
  }

  async steerAgentRun(
    agentId: string,
    prompt: AgentPromptInput,
    options?: AgentSteerOptions,
  ): Promise<SteerResult> {
    this.assertCascadeDeletionAttachmentAvailable(agentId);
    const agent = this.requireSessionAgent(agentId);
    const expectedTurnId = agent.activeForegroundTurnId ?? agent.activeTurnId;
    if (!expectedTurnId || !agent.session.steerActiveTurn) {
      return { status: "unavailable" };
    }
    const result = await this.runSteerAdmission(agent, expectedTurnId, async () => {
      const admission = await agent.session.steerActiveTurn!(
        await this.avatarPrompt(agentId, prompt),
        {
          ...options,
          expectedTurnId,
        },
      );
      if (admission.status === "accepted") {
        await this.recordAcceptedSteer(
          agent,
          prompt,
          options?.clientMessageId,
          expectedTurnId,
          admission.providerMessageId,
        );
      }
      return admission;
    });
    // An unavailable answer is only safe to fall back from while this admission
    // still owns the active turn. Never let an A admission replace a later B.
    if (result.status === "unavailable" && agent.activeTurnId !== expectedTurnId) {
      throw new Error("Active turn changed before steering could be delivered");
    }
    return result;
  }

  async steerOrReplaceActiveTurn(
    agentId: string,
    prompt: AgentPromptInput,
    options?: AgentSteerOptions,
  ): Promise<ActiveTurnSteerDispatchResult> {
    // A turn that is still starting has no id to steer yet. Replacing it would drop its
    // prompt, so wait until it is accepted (or fails) and steer the turn it became.
    await this.runs.waitForForegroundStart(agentId);
    const agent = this.requireSessionAgent(agentId);
    const expectedTurnId = agent.activeForegroundTurnId ?? agent.activeTurnId;
    if (!expectedTurnId) {
      return { status: "inactive" };
    }

    const result = agent.session.steerActiveTurn
      ? await this.runSteerAdmission(agent, expectedTurnId, async () => {
          const admission = await agent.session.steerActiveTurn!(
            await this.avatarPrompt(agentId, prompt),
            {
              ...options,
              expectedTurnId,
            },
          );
          if (admission.status === "accepted") {
            await this.recordAcceptedSteer(
              agent,
              prompt,
              options?.clientMessageId,
              expectedTurnId,
              admission.providerMessageId,
            );
          }
          return admission;
        })
      : { status: "unavailable" as const };
    if (result.status === "accepted") {
      return { status: "steered" };
    }

    // Providers without autonomous steering keep their existing dispatch behavior. The shared
    // admission may recognize the turn, but only an accepted steer can own it without replacement.
    if (agent.activeForegroundTurnId === null && agent.activeTurnId === expectedTurnId) {
      return { status: "inactive" };
    }

    await this.beforeSteerUnavailableFallback?.({ agentId, expectedTurnId });
    this.assertSteerAdmissionOwnsTurn(agent, expectedTurnId);
    return {
      status: "replaced",
      iterator: await this.replaceAdmittedForegroundTurn(
        agent,
        expectedTurnId,
        prompt,
        stripSteerOptions(options),
      ),
    };
  }

  private assertSteerAdmissionOwnsTurn(agent: ActiveManagedAgent, expectedTurnId: string): void {
    this.assertCascadeDeletionAttachmentAvailable(agent.id);
    if (agent.activeTurnId !== expectedTurnId) {
      throw new Error("Active turn changed before steering could be delivered");
    }
  }

  private async runSteerAdmission<T>(
    agent: ActiveManagedAgent,
    expectedTurnId: string,
    operation: () => Promise<T>,
  ): Promise<T> {
    return this.runForegroundMutation(agent.id, async () => {
      await this.drainSessionEvents(agent.id);
      this.agentStreamCoalescer.flushFor(agent.id);
      this.assertSteerAdmissionOwnsTurn(agent, expectedTurnId);
      const barrier: SteerEventBarrier = { events: [] };
      this.steerEventBarriers.set(agent.id, barrier);
      try {
        return await operation();
      } finally {
        if (this.steerEventBarriers.get(agent.id) === barrier) {
          this.steerEventBarriers.delete(agent.id);
        }
        for (const event of barrier.events) {
          this.enqueueSessionEvent(agent.id, event);
        }
        await this.drainSessionEvents(agent.id);
      }
    });
  }

  private async runForegroundMutation<T>(agentId: string, operation: () => Promise<T>): Promise<T> {
    this.taskFinalizationGate.agentActivity(agentId);
    const releaseUpdateAdmission = this.updateAdmission.enter();
    if (!releaseUpdateAdmission) throw new UpdateBlocked("update_in_progress");
    try {
      return await this.serializeForegroundMutation(agentId, operation);
    } finally {
      releaseUpdateAdmission();
    }
  }

  private async serializeForegroundMutation<T>(
    agentId: string,
    operation: () => Promise<T>,
  ): Promise<T> {
    const previous = this.foregroundMutationTails.get(agentId) ?? Promise.resolve();
    const run = previous.catch(() => undefined).then(operation);
    const tail = run.then(
      () => undefined,
      () => undefined,
    );
    this.foregroundMutationTails.set(agentId, tail);
    try {
      return await run;
    } finally {
      if (this.foregroundMutationTails.get(agentId) === tail) {
        this.foregroundMutationTails.delete(agentId);
      }
    }
  }

  private async replaceAdmittedForegroundTurn(
    agent: ActiveManagedAgent,
    expectedTurnId: string,
    prompt: AgentPromptInput,
    options?: AgentRunOptions,
  ): Promise<AsyncGenerator<AgentStreamEvent>> {
    this.assertSteerAdmissionOwnsTurn(agent, expectedTurnId);
    agent.pendingReplacement = true;
    agent.lifecycle = "running";
    this.touchUpdatedAt(agent);
    this.emitState(agent);

    try {
      await this.cancelAgentRunBefore(agent.id, "replace");
      return this.streamAgent(agent.id, prompt, options);
    } catch (error) {
      const latest = this.agents.get(agent.id);
      if (latest) {
        latest.pendingReplacement = false;
      }
      throw error;
    }
  }

  private async recordAcceptedSteer(
    agent: ActiveManagedAgent,
    prompt: AgentPromptInput,
    clientMessageId: string | undefined,
    expectedTurnId: string,
    providerMessageId: string | undefined,
  ): Promise<void> {
    if (!clientMessageId) {
      return;
    }
    this.recordSubmittedPrompt(agent, prompt, clientMessageId, "accepted", {
      messageId: clientMessageId,
      turnId: expectedTurnId,
      ...(providerMessageId ? { providerMessageId } : {}),
    });
    this.emitState(agent);
  }

  async waitForAgentRunStart(agentId: string, options?: WaitForAgentStartOptions): Promise<void> {
    const snapshot = this.getAgent(agentId);
    if (!snapshot) {
      throw new Error(`Agent ${agentId} not found`);
    }

    const pendingRun = this.runs.getPendingRun(agentId);
    if (
      (snapshot.lifecycle === "running" || pendingRun?.start.status === "started") &&
      !snapshot.pendingReplacement
    ) {
      return;
    }

    if (!snapshot.activeForegroundTurnId && !pendingRun && !snapshot.pendingReplacement) {
      throw new Error(`Agent ${agentId} has no pending run`);
    }

    if (options?.signal?.aborted) {
      throw createAbortError(options.signal, "wait_for_agent_start aborted");
    }

    await new Promise<void>((resolvePromise, reject) => {
      if (options?.signal?.aborted) {
        reject(createAbortError(options.signal, "wait_for_agent_start aborted"));
        return;
      }

      let unsubscribe: (() => void) | null = null;
      let abortHandler: (() => void) | null = null;

      const cleanup = () => {
        if (unsubscribe) {
          try {
            unsubscribe();
          } catch {
            // ignore cleanup errors
          }
          unsubscribe = null;
        }
        if (abortHandler && options?.signal) {
          try {
            options.signal.removeEventListener("abort", abortHandler);
          } catch {
            // ignore cleanup errors
          }
          abortHandler = null;
        }
      };

      const finishOk = () => {
        cleanup();
        resolvePromise();
      };

      const finishErr = (error: unknown) => {
        cleanup();
        reject(error);
      };

      if (options?.signal) {
        abortHandler = () =>
          finishErr(createAbortError(options.signal, "wait_for_agent_start aborted"));
        options.signal.addEventListener("abort", abortHandler, { once: true });
      }

      const checkCurrentState = () => {
        const current = this.getAgent(agentId);
        if (!current) {
          finishErr(new Error(`Agent ${agentId} not found`));
          return true;
        }

        const currentPendingRun = this.runs.getPendingRun(agentId);
        if (
          (current.lifecycle === "running" || currentPendingRun?.start.status === "started") &&
          !current.pendingReplacement
        ) {
          finishOk();
          return true;
        }

        if (currentPendingRun?.start.status === "failed") {
          finishErr(new Error(currentPendingRun.start.error));
          return true;
        }

        if (current.lifecycle === "error" && !currentPendingRun) {
          finishErr(new Error(current.lastError ?? `Agent ${agentId} failed to start`));
          return true;
        }

        if (!currentPendingRun && !current.activeForegroundTurnId && !current.pendingReplacement) {
          finishErr(new Error(`Agent ${agentId} run finished before starting`));
          return true;
        }

        return false;
      };

      unsubscribe = this.subscribe(
        (event) => {
          if (event.type !== "agent_state" || event.agent.id !== agentId) {
            return;
          }
          checkCurrentState();
        },
        { agentId, replayState: false },
      );

      checkCurrentState();
    });
  }

  async respondToPermission(
    agentId: string,
    requestId: string,
    response: AgentPermissionResponse,
  ): Promise<AgentPermissionResult | void> {
    this.assertCascadeDeletionAttachmentAvailable(agentId);
    const agent = this.requireAgent(agentId);
    if (agent.inFlightPermissionResponses.has(requestId)) {
      throw new Error("A response to this permission request is already being submitted");
    }
    agent.inFlightPermissionResponses.add(requestId);

    try {
      const result = await agent.session.respondToPermission(requestId, response);
      agent.pendingPermissions.delete(requestId);

      try {
        await this.refreshSessionState(agent);
      } catch {
        // Ignore refresh errors - state sync after permission approval is best effort.
      }

      this.touchUpdatedAt(agent);
      await this.persistSnapshot(agent);
      this.emitState(agent);

      const bufferedResolution = agent.bufferedPermissionResolutions.get(requestId);
      if (bufferedResolution) {
        agent.bufferedPermissionResolutions.delete(requestId);
        this.dispatchStream(agent.id, bufferedResolution, {
          timestamp: new Date().toISOString(),
        });
      }

      return result;
    } finally {
      agent.inFlightPermissionResponses.delete(requestId);
      agent.bufferedPermissionResolutions.delete(requestId);
    }
  }

  /** Read-only selection aid, not an interruption or proof of Lead ancestry. */
  hasSyntheticLeadPlanForInstalledUpdate(agentId: string): boolean {
    const agent = this.agents.get(agentId);
    if (
      !agent?.session ||
      !agent.persistence?.sessionId ||
      agent.provider !== "codex" ||
      agent.internal ||
      agent.owner ||
      agent.inFlightPermissionResponses.size ||
      agent.pendingPermissions.size !== 1
    )
      return false;
    const requestId = agent.session.peekLeadPlanForInstalledUpdate?.();
    if (!requestId) return false;
    const pending = agent.session.getPendingPermissions();
    return (
      pending.length === 1 &&
      pending[0]?.id === requestId &&
      agent.pendingPermissions.get(requestId) === pending[0]
    );
  }

  hasBackgroundDrainForInstalledUpdate(agentId: string): boolean {
    const agent = this.agents.get(agentId);
    return Boolean(
      agent?.persistence?.sessionId &&
      (agent.session?.drainBackgroundForInstalledUpdate ||
        (agent.provider === "claude" &&
          agent.session?.stopBackgroundWork &&
          this.backgroundWork.list(agentId).length)),
    );
  }

  async drainAgentBackgroundForInstalledUpdate(agentId: string, assertCurrent: () => void) {
    this.updateAdmission.assertUpdatePreparation();
    return this.serializeForegroundMutation(agentId, async () => {
      const agent = this.requireSessionAgent(agentId);
      const session = agent.session;
      const expected = agent.persistence;
      const verifyBinding = () => {
        this.updateAdmission.assertUpdatePreparation();
        assertCurrent();
        if (
          this.agents.get(agentId) !== agent ||
          agent.session !== session ||
          agent.persistence !== expected ||
          agent.lifecycle !== "idle" ||
          agent.internal ||
          agent.owner
        )
          throw new UpdateBlocked("Installed update background runtime cannot safely stop");
      };
      const verify = () => {
        verifyBinding();
        if (agent.pendingPermissions.size || session.getPendingPermissions().length)
          throw new UpdateRuntimeVeto(
            "An approval arrived before background work could be stopped",
            "approval_pending",
          );
      };
      verifyBinding();
      if (expected && agent.provider === "claude") {
        await this.drainClaudeBackgroundForInstalledUpdate(agent, verify);
        return;
      }
      if (
        !expected ||
        !session.drainBackgroundForInstalledUpdate ||
        (await session.probeRuntimeStop?.(expected)) !== "codex_background_command"
      )
        return;
      verify();
      const result = await session.drainBackgroundForInstalledUpdate(expected, verify);
      verify();
      if (result !== "ready")
        throw new UpdateRuntimeVeto(
          "An owned background command could not be safely stopped for the update",
          "codex_background_command",
        );
    });
  }

  /** End only SDK-owned Claude shell tasks; never stop arbitrary OS processes. */
  private async drainClaudeBackgroundForInstalledUpdate(
    agent: ActiveManagedAgent,
    verify: () => void,
  ): Promise<void> {
    const { id, session } = agent;
    verify();
    await this.drainSessionEvents(id, verify);
    const work = this.backgroundWork.list(id);
    if (!work.length) return;
    const stillBusy = () =>
      new UpdateRuntimeVeto("A Claude background task could not be safely stopped for the update");
    if (
      !session.stopBackgroundWork ||
      !session.canStopRuntime ||
      work.length > 16 ||
      work.some((item) => item.kind !== "shell" || !item.canStop || !item.stopToken) ||
      this.providerSubagents.list(id).some((child) => child.status === "running")
    )
      throw stillBusy();

    const inventory = new InstalledUpdateBackgroundInventory(work);
    const dispatched = new Set<string>();
    const terminalNotices = new Set<string>();
    this.installedUpdateDrains.set(id, (source, event) => {
      if (source !== session || event.provider !== "claude") return false;
      try {
        verify();
      } catch {
        return false;
      }
      if (event.type === "background_work") return inventory.accepts(event.items);
      if (
        event.type !== "timeline" ||
        event.item.type !== "tool_call" ||
        event.item.name !== "task_notification" ||
        event.item.metadata?.source !== "claude_task_notification" ||
        event.item.metadata.status !== "stopped" ||
        event.item.status === "running"
      )
        return false;
      const taskId = event.item.metadata.taskId;
      if (typeof taskId !== "string" || !dispatched.has(taskId) || terminalNotices.has(taskId))
        return false;
      terminalNotices.add(taskId);
      return true;
    });
    try {
      for (const item of work) {
        verify();
        await this.drainSessionEvents(id, verify);
        const live = this.backgroundWork.list(id).find((value) => value.id === item.id);
        if (!live) continue;
        if (live.stopToken !== item.stopToken || live.kind !== "shell" || !live.canStop)
          throw stillBusy();
        dispatched.add(item.id);
        // Reuse the provider-owned control lane, which requires stopTask and its
        // corresponding SDK completion notice on the exact current query.
        await session.stopBackgroundWork(item.id).catch((error: unknown) => {
          verify();
          this.logger.debug({ err: error, agentId: id }, "Claude update background stop refused");
          throw stillBusy();
        });
        verify();
      }
      const deadline = Date.now() + INSTALLED_UPDATE_CLAUDE_ROSTER_TIMEOUT_MS;
      do {
        verify();
        await this.drainSessionEvents(id, verify);
        if (this.backgroundWork.summary(id)?.count === 0 && (await session.canStopRuntime())) {
          verify();
          await this.drainSessionEvents(id, verify);
          if (this.backgroundWork.summary(id)?.count === 0) return;
        }
        await new Promise<void>((resolve) => setTimeout(resolve, 40));
      } while (Date.now() < deadline);
      verify();
      throw stillBusy();
    } finally {
      this.installedUpdateDrains.delete(id);
    }
  }

  /** Verified installed-update host path only; never exposed as an RPC or agent tool. */
  async cancelAgentRunForInstalledUpdate(
    agentId: string,
    assertCurrent: () => void,
    options: { allowSyntheticLeadPlan?: boolean } = {},
  ): Promise<AgentRunCancellationResult> {
    this.updateAdmission.assertUpdatePreparation();
    assertCurrent();
    this.taskFinalizationGate.agentActivity(agentId);
    return this.serializeForegroundMutation(agentId, async () => {
      this.updateAdmission.assertUpdatePreparation();
      assertCurrent();
      const agent = this.requireSessionAgent(agentId);
      const session = agent.session;
      const sessionId = agent.persistence?.sessionId;
      const assertOwned = () => {
        assertCurrent();
        if (
          this.agents.get(agentId) !== agent ||
          agent.session !== session ||
          agent.persistence?.sessionId !== sessionId
        )
          throw new UpdateBlocked("Installed update cancellation runtime changed");
      };
      const pendingMotion = () =>
        new UpdateRuntimeVeto(
          `Session ${agentId} has a pending approval that cannot be interrupted for this update. No approval was granted.`,
          "approval_pending",
        );
      const pending = session.getPendingPermissions();
      const nativeTools = new Set<string>();
      if (agent.pendingPermissions.size || pending.length) {
        const plan = pending.length === 1 ? pending[0] : undefined;
        assertOwned();
        if (
          options.allowSyntheticLeadPlan &&
          plan &&
          this.hasSyntheticLeadPlanForInstalledUpdate(agentId) &&
          session.discardLeadPlanForInstalledUpdate?.(plan.id)
        ) {
          agent.pendingPermissions.delete(plan.id);
          this.emitState(agent);
        } else {
          // The ordinary Codex turn interrupt cancels tool requests; it does not
          // approve or replay them. Admit only the already observed exact set.
          if (
            agent.provider !== "codex" ||
            !session.interruptForInstalledUpdate ||
            agent.lifecycle !== "running" ||
            !sessionId ||
            !this.runs.getTurnId(agentId) ||
            !pending.length ||
            agent.inFlightPermissionResponses.size ||
            agent.pendingPermissions.size !== pending.length ||
            pending.some(
              (request) =>
                request.kind !== "tool" ||
                request.provider !== "codex" ||
                agent.pendingPermissions.get(request.id)?.kind !== "tool",
            )
          )
            throw pendingMotion();
          for (const request of pending) nativeTools.add(request.id);
        }
      }
      const beforeInterrupt = () => {
        assertOwned();
        if (
          [...agent.pendingPermissions.values(), ...session.getPendingPermissions()].some(
            (request) =>
              !nativeTools.has(request.id) ||
              request.kind !== "tool" ||
              request.provider !== "codex",
          )
        )
          throw pendingMotion();
      };
      const releaseDrain = this.ownInstalledUpdateRunDrain(agent, assertOwned);
      try {
        const result = await this.cancelAgentRunNow(agentId, beforeInterrupt);
        beforeInterrupt();
        if (result.status === "settled") {
          if (session.waitForInstalledUpdateInterrupt) {
            const readback = await this.waitWithTimeout({
              operation: session.waitForInstalledUpdateInterrupt(),
              timeoutMs: INSTALLED_UPDATE_PROVIDER_DRAIN_TIMEOUT_MS,
            });
            assertOwned();
            if (readback === "timed_out")
              throw new UpdateBlocked(
                "Installed update interrupted provider readback did not settle",
              );
          }
          // Once cancellation or an admitted stream write starts, keep its actual
          // task in the exclusive lane until it unwinds; never detach persistence.
          await this.drainSessionEvents(agentId, assertOwned);
          assertOwned();
          if (agent.pendingPermissions.size || session.getPendingPermissions().length)
            throw pendingMotion();
          await this.persistSnapshot(agent);
          await this.drainSessionEvents(agentId, assertOwned);
        }
        return result;
      } finally {
        releaseDrain();
      }
    });
  }

  private ownInstalledUpdateRunDrain(
    agent: ActiveManagedAgent,
    assertCurrent: () => void,
  ): () => void {
    const agentId = agent.id;
    const session = agent.session;
    const sessionId = agent.persistence?.sessionId;
    const turnId = this.runs.getTurnId(agentId);
    const run = this.runs.getRun(agentId);
    if (!sessionId || !turnId || !run || run.settled) return () => {};
    const drain = new InstalledUpdateRunDrain({
      turnId,
      rows: this.timelineStore.getRows(agentId),
      permissions: agent.pendingPermissions.keys(),
      background: this.backgroundWork.list(agentId),
    });
    this.installedUpdateDrains.set(agentId, (source, event) => {
      const active = this.runs.getRun(agentId);
      if (
        source !== session ||
        this.agents.get(agentId) !== agent ||
        agent.session !== session ||
        agent.persistence?.sessionId !== sessionId ||
        event.provider !== agent.provider ||
        (active !== run && !(run.settled && active === null))
      )
        return false;
      try {
        assertCurrent();
      } catch {
        return false;
      }
      return drain.accepts(event, active === run && !run.settled);
    });
    return () => this.installedUpdateDrains.delete(agentId);
  }

  private assertNoWorkerHandoff(agentId: string): void {
    if (this.workerHandoffs.has(agentId)) {
      throw new Error("This worker is being handed off. Wait for the handoff to finish.");
    }
  }

  /** Verify a directly owned worker without stopping, resuming, or archiving it. */
  async withVerifiedWorkerHandoff<T>(
    input: { callerId: string; workerId: string; serverId?: string },
    create: (verifyStillIdle: () => Promise<void>) => Promise<T>,
  ): Promise<T> {
    const { callerId, workerId, serverId } = input;
    const worker = this.agents.get(workerId);
    const parentServer = worker?.labels["paseo.parent-server-id"];
    if (
      !worker ||
      worker.internal ||
      callerId === workerId ||
      getParentAgentIdFromLabels(worker.labels) !== callerId ||
      (parentServer !== undefined && parentServer !== serverId)
    ) {
      throw new Error("A replacement requires a directly owned worker on this host.");
    }
    this.assertNoWorkerHandoff(workerId);
    this.workerHandoffs.add(workerId);
    try {
      return await this.runForegroundMutation(workerId, async () => {
        await this.drainSessionEvents(workerId);
        if (!worker.session) {
          throw new Error(
            "The previous worker's runtime is unavailable; its stop cannot be verified.",
          );
        }

        const session = worker.session;
        const isIdle = () =>
          this.agents.get(workerId) === worker &&
          worker.session === session &&
          getParentAgentIdFromLabels(worker.labels) === callerId &&
          worker.labels["paseo.parent-server-id"] === parentServer &&
          (worker.lifecycle === "idle" || worker.lifecycle === "error") &&
          !this.hasInFlightRun(workerId) &&
          !worker.pendingReplacement &&
          !worker.pendingPermissions.size &&
          !worker.inFlightPermissionResponses.size &&
          !session.getPendingPermissions().length &&
          !this.lifecycleMutationTails.has(workerId) &&
          !this.backgroundWork.list(workerId).length &&
          !this.providerSubagents.list(workerId).some((child) => child.status === "running") &&
          ![...this.agents.values()].some(
            (child) =>
              child.session !== null && getParentAgentIdFromLabels(child.labels) === workerId,
          );
        if (!isIdle()) {
          throw new Error(
            "The previous worker or its children still have active or unverified work.",
          );
        }

        // The absence of a background counter means no inventory has been reported,
        // not that the provider has reported zero. Prefer the native runtime proof.
        const stopped = session.canStopRuntime
          ? await session.canStopRuntime()
          : this.backgroundWork.summary(workerId)?.count === 0;
        await this.drainSessionEvents(workerId);
        if (!stopped || !isIdle()) {
          throw new Error(
            "The previous worker's background work has not been verified as stopped.",
          );
        }
        return create(async () => {
          await this.drainSessionEvents(workerId);
          if (
            !isIdle() ||
            (!session.canStopRuntime && this.backgroundWork.summary(workerId)?.count !== 0)
          )
            throw new Error(
              "The previous worker changed during handoff; the replacement was not started.",
            );
        });
      });
    } finally {
      this.workerHandoffs.delete(workerId);
    }
  }

  async cancelAgentRun(agentId: string): Promise<AgentRunCancellationResult> {
    return this.runForegroundMutation(agentId, () => this.cancelAgentRunNow(agentId));
  }

  private async cancelAgentRunNow(
    agentId: string,
    installedGuard?: () => void,
  ): Promise<AgentRunCancellationResult> {
    const agent = this.requireSessionAgent(agentId);
    this.leadCompactionRequests.delete(agentId);
    this.avatarExpressions.cancel(agent);
    const run =
      this.runs.getRun(agentId) ??
      (agent.lifecycle === "running" ? this.runs.trackAutonomousRun(agentId, null) : null);
    if (!run) {
      return { status: "not_running" };
    }

    installedGuard?.();
    const interruptAcknowledged = await this.interruptSession(
      agent.session,
      agentId,
      installedGuard,
    );
    const settlement = await this.waitWithTimeout({
      operation: run.settledPromise,
      timeoutMs: interruptAcknowledged
        ? INTERRUPT_SESSION_TIMEOUT_MS
        : this.rescueTimeouts.interruptSessionMs,
    });

    if (!interruptAcknowledged) {
      return { status: settlement === "completed" ? "settled" : "refused" };
    }

    const runTurnId = this.runs.getTurnId(agentId);
    if (settlement === "timed_out" && runTurnId) {
      this.logger.warn(
        { agentId, turnId: runTurnId, kind: run.kind },
        "cancelAgentRun: acknowledged turn still active after timeout, force-canceling",
      );
      await this.dispatchSessionEvent(agent, {
        type: "turn_canceled",
        provider: agent.provider,
        reason: "interrupted",
        turnId: runTurnId,
      });
      await run.settledPromise;
    } else if (settlement === "timed_out" && run.kind === "foreground") {
      this.logger.warn(
        { agentId, kind: run.kind },
        "cancelAgentRun: acknowledged pending turn still active after timeout, clearing it",
      );
      this.runs.settleForegroundRun(agentId, run.token);
      if (!agent.pendingReplacement) {
        agent.lifecycle = "idle";
        this.touchUpdatedAt(agent);
        this.emitState(agent);
      }
    } else if (settlement === "timed_out" && run.kind === "autonomous") {
      this.logger.warn(
        { agentId, kind: run.kind },
        "cancelAgentRun: acknowledged turn still active after timeout, force-canceling",
      );
      await this.dispatchSessionEvent(agent, {
        type: "turn_canceled",
        provider: agent.provider,
        reason: "interrupted",
      });
    }

    installedGuard?.();
    if (agent.pendingPermissions.size > 0) {
      this.resolvePendingPermissionsForAgent(agent, agent.provider, undefined, "Interrupted");
      this.touchUpdatedAt(agent);
      this.emitState(agent);
    }
    return { status: "settled" };
  }

  private async cancelAgentRunBefore(
    agentId: string,
    action: "reload" | "replace" | "rewind",
  ): Promise<void> {
    const result = await this.cancelAgentRun(agentId);
    if (result.status === "refused") {
      throw new AgentRunCancellationError(agentId, action);
    }
  }

  private async interruptSession(
    session: AgentSession,
    agentId: string,
    installedGuard?: () => void,
  ): Promise<boolean> {
    try {
      const result = await this.waitWithTimeout({
        operation:
          installedGuard && session.interruptForInstalledUpdate
            ? session.interruptForInstalledUpdate(installedGuard)
            : session.interrupt(),
        timeoutMs: this.rescueTimeouts.interruptSessionMs,
        onLateError: (error) => {
          this.logger.warn(
            { err: error, agentId },
            "Session interrupt failed after timeout during cancel",
          );
        },
      });

      if (result === "timed_out") {
        this.logger.warn(
          { agentId, timeoutMs: this.rescueTimeouts.interruptSessionMs },
          "Timed out interrupting session during cancel",
        );
        return false;
      }
      return true;
    } catch (error) {
      this.logger.error({ err: error, agentId }, "Failed to interrupt session");
      return false;
    }
  }

  getPendingPermissions(agentId: string): AgentPermissionRequest[] {
    const agent = this.requireSessionAgent(agentId);
    return Array.from(agent.pendingPermissions.values());
  }

  private peekPendingPermission(agent: ManagedAgent): AgentPermissionRequest | null {
    const iterator = agent.pendingPermissions.values().next();
    return iterator.done ? null : iterator.value;
  }

  /**
   * Hydrates the runtime timeline from provider history. No-ops if already hydrated.
   */
  async hydrateTimelineFromProvider(
    agentId: string,
    options?: HydrateTimelineOptions,
  ): Promise<void> {
    const agent = this.requireSessionAgent(agentId);
    await this.hydrateTimelineFromLegacyProviderHistory(agent, options);
  }

  private prepareLatestAssistantOmission(
    agent: ActiveManagedAgent,
    agentId: string,
    messageId: string,
    mode: RewindMode,
    editing?: true,
    reroll?: {
      text?: string;
      postTool?: true;
      expectedContextFingerprint?: string;
      assertAuthorized?: () => void;
      version: string;
      session: AgentSession;
      adopt?: () => Promise<void>;
      expected?: { provider: string; model: string; nativeId: string };
    },
  ): () => Promise<void> {
    if (mode !== "conversation" || editing)
      throw new Error("Removing an answer only changes the conversation.");
    if (reroll) {
      const timeline = this.fetchTimeline(agentId, { direction: "tail", limit: 0 });
      if (
        agent.session !== reroll.session ||
        `${timeline.epoch}:${timeline.window.maxSeq}` !== reroll.version ||
        (reroll.expected !== undefined &&
          (agent.provider !== reroll.expected.provider ||
            (agent.runtimeInfo?.model ?? agent.config.model) !== reroll.expected.model ||
            agent.session.id !== reroll.expected.nativeId))
      )
        throw new Error("The conversation changed. Generate a new answer again.");
    }
    if (reroll?.postTool)
      return this.prepareLatestPostToolAnswer(agent, agentId, messageId, reroll);
    const input = selectLatestPlainAssistantContext({
      rows: this.timelineStore.getRows(agentId),
      messageId,
      running: this.hasInFlightRun(agentId),
    });
    if (reroll?.adopt) {
      if (!agent.session.capabilities.supportsAdoptNativeAssistantAlternative)
        throw new Error("This session cannot select a native answer alternative.");
      return reroll.adopt;
    }
    const method = agent.session.omitLatestAssistantResponse;
    if (!method || !agent.session.capabilities.supportsOmitLatestAssistantResponse)
      throw new Error("This session does not support removing an answer from its context.");
    return () =>
      method.call(agent.session, {
        ...input,
        ...(reroll ? { replacement: reroll.text } : {}),
      });
  }

  private prepareLatestPostToolAnswer(
    agent: ActiveManagedAgent,
    agentId: string,
    messageId: string,
    reroll: {
      text?: string;
      expectedContextFingerprint?: string;
      version: string;
      session: AgentSession;
      assertAuthorized?: () => void;
      adopt?: () => Promise<void>;
      expected?: { provider: string; model: string; nativeId: string };
    },
  ): () => Promise<void> {
    const method = agent.session.editLatestPostToolAnswer;
    if (
      !method ||
      !agent.session.capabilities.supportsEditLatestPostToolAnswer ||
      reroll.adopt ||
      !reroll.expected ||
      !reroll.assertAuthorized
    )
      throw new Error("This session cannot safely change an answer while preserving tool history.");
    const target = selectLatestPostToolAssistantContext({
      rows: this.timelineStore.getRows(agentId),
      messageId,
      running: this.hasInFlightRun(agentId),
    });
    const { assertAuthorized, expected, session, version } = reroll;
    return () => {
      const ownRun = this.runs.getRun(agentId);
      const assertCurrent = () => {
        assertAuthorized();
        const timeline = this.fetchTimeline(agentId, { direction: "tail", limit: 0 });
        if (
          !ownRun ||
          ownRun.settled ||
          this.runs.getRun(agentId) !== ownRun ||
          this.agents.get(agentId) !== agent ||
          agent.session !== session ||
          session.id !== expected.nativeId ||
          agent.provider !== expected.provider ||
          (agent.runtimeInfo?.model ?? agent.config.model) !== expected.model ||
          `${timeline.epoch}:${timeline.window.maxSeq}` !== version
        )
          throw new Error("The conversation changed before the answer could be saved.");
        this.assertPostToolAnswerResourcesIdle(agent);
      };
      assertCurrent();
      const registry = this.requireRegistry();
      return method.call(session, {
        ...target,
        replacement: reroll.text,
        expectedContextFingerprint: reroll.expectedContextFingerprint,
        assertAuthorized: assertCurrent,
        commitBinding: async (handle) => {
          const normalized = normalizePersistenceForConfig(handle, agent.config);
          if (!normalized || !requiresPostToolAnswerRehydration(normalized))
            throw new Error("The verified answer binding is missing its re-open proof.");
          await registry.commitPostToolAnswerBinding(
            agentId,
            expected.nativeId,
            normalized,
            assertCurrent,
            () => {
              agent.persistence = normalized;
            },
          );
        },
      });
    };
  }

  private assertPostToolAnswerResourcesIdle(agent: ActiveManagedAgent): void {
    if (
      agent.activeForegroundTurnId ||
      agent.pendingReplacement ||
      agent.pendingPermissions.size ||
      agent.inFlightPermissionResponses.size ||
      agent.session.getPendingPermissions().length ||
      this.backgroundWork.list(agent.id).length ||
      this.providerSubagents.list(agent.id).some((child) => child.status === "running")
    )
      throw new Error(
        "Wait for this conversation's active work or approval before changing the answer.",
      );
  }

  async rewind(
    agentId: string,
    messageId: string,
    mode: RewindMode,
    editLatestUserMessage?: true,
    omitLatestAssistantResponse?: true,
    reroll?: {
      text?: string;
      postTool?: true;
      expectedContextFingerprint?: string;
      assertAuthorized?: () => void;
      version: string;
      session: AgentSession;
      adopt?: () => Promise<void>;
      expected?: { provider: string; model: string; nativeId: string };
    },
    preserveOwnerHistory?: true,
  ): Promise<void> {
    let agent = this.requireSessionAgent(agentId);
    if (this.historySessions.has(agent.session)) {
      agent = await this.ensureInteractiveSession(agentId);
    }
    // An interactive session must acquire its rewind lock without yielding.

    const omission =
      omitLatestAssistantResponse || reroll
        ? this.prepareLatestAssistantOmission(
            agent,
            agentId,
            messageId,
            mode,
            editLatestUserMessage,
            reroll,
          )
        : null;
    if (editLatestUserMessage) {
      if (!agent.session.capabilities.supportsEditLatestUserMessage)
        throw new Error("This session does not support editing its latest submitted message.");
      assertLatestUserMessageEdit({
        rows: this.timelineStore.getRows(agentId),
        messageId,
        mode,
        running: this.hasInFlightRun(agentId),
      });
    }

    const submittedRow = this.timelineStore
      .getRows(agentId)
      .find(
        (row) =>
          row.item.type === "user_message" &&
          row.item.messageId === messageId &&
          row.item.clientMessageId === messageId,
      );
    if (submittedRow && !submittedRow.providerMessageId) {
      throw new Error("Cannot rewind before the provider acknowledges the submitted prompt");
    }
    const providerMessageId = submittedRow?.providerMessageId ?? messageId;

    if (this.hasInFlightRun(agentId)) {
      await this.cancelAgentRunBefore(agentId, "rewind");
    }

    const lock = this.runs.createPendingRun(agentId);
    try {
      const workspaceId = agent.workspaceId;
      const preview =
        preserveOwnerHistory &&
        workspaceId &&
        !agent.internal &&
        agent.labels?.["paseo.role"] === "assistant" &&
        mode !== "files" &&
        !editLatestUserMessage &&
        !omitLatestAssistantResponse &&
        !reroll
          ? captureBeforeRewindHistory(this.timelineStore.getRows(agentId))
          : null;
      this.logger.info(
        { agentId, provider: agent.provider, messageId, mode },
        "agent.rewind.start",
      );
      if (omission) {
        await omission();
      } else {
        await invokeRewindCapability(agent.session, {
          messageId: providerMessageId,
          mode,
        });
      }
      if (preview && workspaceId) {
        await this.registry
          ?.saveFirstLeadBeforeRewindHistory(agentId, workspaceId, preview)
          .catch(() =>
            this.logger.warn({ agentId }, "Unable to retain the pre-rewind display preview"),
          );
      }
      if (mode !== "files") {
        agent.lastUsage = withoutSessionContext(agent.lastUsage);
        this.leadCompactionRequests.delete(agentId);
        await this.registry?.clearLeadContextCheckpoint(agentId).catch((error) => {
          this.logger.warn({ err: error, agentId }, "Unable to clear a pre-rewind lead checkpoint");
        });
        await this.hydrateTimelineFromProvider(agentId, {
          force: true,
          broadcast: !reroll?.postTool,
          broadcastTimeline: false,
        });
      }
      // Rewind stages provider events under the run lock; publish its final state directly.
      this.refreshSessionPersistence(agent);
      await this.refreshSessionState(agent, { emit: false });
      if (!reroll?.postTool) await this.persistSnapshot(agent);
      if (mode !== "files") {
        this.dispatch({
          type: "timeline_replacement",
          agentId,
          epoch: this.timelineStore.getEpoch(agentId),
        });
      }
      this.emitState(agent, { persist: false });
      this.logger.info(
        { agentId, provider: agent.provider, messageId, mode },
        "agent.rewind.complete",
      );
    } catch (error) {
      // Ordinary rewind can switch before history refresh fails. Post-tool
      // correction has already committed (or refused) its own binding CAS.
      if (!reroll?.postTool) {
        this.refreshSessionPersistence(agent);
        await this.persistSnapshot(agent);
      }
      this.logger.warn(
        { err: error, agentId, provider: agent.provider, messageId, mode },
        "agent.rewind.failed",
      );
      throw error;
    } finally {
      this.runs.settleForegroundRun(agentId, lock.token);
    }
  }

  private assertNativeTaskHandleAvailable(provider: string, ...handles: unknown[]) {
    if (
      handles.some(
        (id) =>
          typeof id === "string" &&
          this.nativeTaskDeletionFences.has(JSON.stringify([provider, id])),
      )
    )
      throw new Error("This native session is being retired with its completed task.");
  }

  private assertWorkspaceNotDeleting(workspaceId: string | undefined): void {
    if (workspaceId && this.deletingSessionWorkspaces.has(workspaceId))
      throw new Error("This session group is being deleted. Wait before opening another session.");
  }

  private async assertWorkspaceAvailableForRegistration(
    workspaceId: string | undefined,
  ): Promise<void> {
    if (workspaceId) {
      const reservations = this.workspaceRegistrationAdmissions.getStore();
      if (reservations && !reservations.has(workspaceId))
        reservations.set(
          workspaceId,
          this.taskFinalizationGate.admitProviderRegistration(workspaceId),
        );
      this.taskFinalizationGate.workspaceActivity(workspaceId);
    }
    this.assertWorkspaceNotDeleting(workspaceId);
    if (workspaceId && this.workspaceIsActive && !(await this.workspaceIsActive(workspaceId)))
      throw new Error("This session group was removed or archived. Choose an active workspace.");
    this.assertWorkspaceNotDeleting(workspaceId);
  }

  async withWorkspaceSessionDeletion<T>(
    workspaceId: string,
    operation: () => Promise<T>,
  ): Promise<T> {
    this.assertWorkspaceNotDeleting(workspaceId);
    // An already admitted registration owns its runtime. Do not stop it or race its publication.
    if (this.agentRegistrationTasks.size > 0)
      throw new Error(
        "Sessions are still registering. Finish opening them before deleting this group.",
      );
    this.deletingSessionWorkspaces.add(workspaceId);
    try {
      return await operation();
    } finally {
      this.deletingSessionWorkspaces.delete(workspaceId);
    }
  }

  private assertCascadeDeletionAttachmentAvailable(
    agentId: string,
    labels?: Record<string, string> | AgentLabelPatch,
  ): void {
    const parentId = labels?.[PARENT_AGENT_ID_LABEL];
    if (
      this.cascadeDeletionFences.has(agentId) ||
      (parentId && this.cascadeDeletionFences.has(parentId))
    )
      throw new Error("A conversation in this relationship is being deleted. Please retry.");
  }

  /** Runtime checks for an owned delete, independent of its own lifecycle lane. */
  private cascadeDeleteActivity(agent: LiveManagedAgent): boolean {
    return (
      agent.lifecycle === "running" ||
      agent.activeForegroundTurnId !== null ||
      this.runs.hasRun(agent.id) ||
      agent.pendingReplacement ||
      agent.pendingPermissions.size > 0 ||
      agent.inFlightPermissionResponses.size > 0 ||
      this.backgroundWork.list(agent.id).length > 0 ||
      this.providerSubagents.list(agent.id).some((child) => child.status === "running")
    );
  }

  private cascadeNodeForStored(
    record: StoredAgentRecord,
    roots: ReadonlySet<string>,
  ): CascadeDeleteNode {
    return {
      id: record.id,
      parentId: getParentAgentIdFromLabels(record.labels ?? {}),
      workspaceId: record.workspaceId ?? null,
      identity: JSON.stringify([
        record.createdAt,
        record.provider,
        record.labels?.["paseo.role"] ?? null,
      ]),
      archivedAt: record.archivedAt ?? null,
      internal: record.internal === true,
      active: false,
      independentlyOwned:
        Boolean(record.owner) ||
        (!roots.has(record.id) && record.labels?.["paseo.role"] === "assistant"),
    };
  }

  private cascadeNodeForLive(
    agent: LiveManagedAgent,
    stored: CascadeDeleteNode | undefined,
    roots: ReadonlySet<string>,
  ): CascadeDeleteNode {
    const role = agent.labels?.["paseo.role"] ?? null;
    return {
      id: agent.id,
      parentId: getParentAgentIdFromLabels(agent.labels),
      workspaceId: agent.workspaceId ?? null,
      identity: JSON.stringify([agent.createdAt.toISOString(), agent.provider, role]),
      archivedAt: stored?.archivedAt ?? null,
      internal: agent.internal === true,
      active: this.cascadeDeleteActivity(agent),
      independentlyOwned:
        Boolean(agent.owner) ||
        (!agent.internal && (!stored || (!roots.has(agent.id) && role === "assistant"))),
    };
  }

  async inspectCascadeDelete(
    rootIds: readonly string[],
    closedInternal: ReadonlyMap<string, CascadeDeleteNode> = new Map(),
  ): Promise<CascadeDeleteScope> {
    const roots = new Set(rootIds);
    const inventory = new Map<string, CascadeDeleteNode>(closedInternal);
    const storedRecords = await this.requireRegistry().listAll();
    const retiredRecords = [...this.retiredInternalAgents.values()]
      .filter(({ expiresAt }) => expiresAt > Date.now())
      .map(({ record }) => record);
    for (const record of [...storedRecords, ...retiredRecords])
      inventory.set(record.id, this.cascadeNodeForStored(record, roots));
    // Include even not-yet-published live nodes; the ownership check above
    // fails closed for a transient storage/publication failure.
    for (const agent of this.agents.values())
      inventory.set(agent.id, this.cascadeNodeForLive(agent, inventory.get(agent.id), roots));
    return planCascadeDelete(rootIds, [...inventory.values()]);
  }

  async executeCascadeDelete(
    rootIds: readonly string[],
    reviewed: CascadeDeleteScope,
  ): Promise<string[]> {
    const changed = () =>
      new Error("Conversation or subagent activity changed. Review Delete again.");
    if (JSON.stringify([...new Set(rootIds)].sort()) !== JSON.stringify(reviewed.roots))
      throw changed();
    const ids = reviewed.nodes.map((node) => node.id);
    if (ids.some((id) => this.conversationMutations.has(id)))
      throw new Error("Conversation is already being changed. Please retry.");
    // A create/resume admitted before the fence may still be publishing its relationship.
    if (this.agentRegistrationTasks.size > 0 || this.parentLabelWrites > 0)
      throw new Error(
        "A session relationship is still changing. Review Delete again when it finishes.",
      );
    for (const id of ids) {
      this.conversationMutations.add(id);
      this.collectingRuntimes.add(id);
      this.cascadeDeletionFences.add(id);
    }
    const registry = this.requireRegistry();
    const closedInternal = new Map<string, CascadeDeleteNode>();
    const topology = (scope: CascadeDeleteScope) =>
      JSON.stringify(scope.nodes.map(({ active: _active, ...node }) => node));
    const verify = async (checkActivity: boolean) => {
      const fresh = await this.inspectCascadeDelete(rootIds, closedInternal);
      if (
        topology(fresh) !== topology(reviewed) ||
        (checkActivity &&
          fresh.nodes.some((node, index) => node.active && !reviewed.nodes[index]?.active))
      )
        throw changed();
      return fresh;
    };
    const removed = new Set<string>();
    const locked = async (ordered: string[], index = 0): Promise<string[]> => {
      if (index < ordered.length)
        return this.runLifecycleMutation(ordered[index]!, () => locked(ordered, index + 1));
      let fresh = await verify(true);
      const stop = async (node: CascadeDeleteNode) => {
        await this.drainSessionEvents(node.id);
        const agent = this.agents.get(node.id);
        if (!agent) return;
        if (this.foregroundMutationTails.has(node.id) || agent.pendingReplacement)
          throw new Error("A target session is still changing. Review Delete again.");
        if (this.cascadeDeleteActivity(agent) && !node.active) throw changed();
        if (node.active) {
          const cancellation = await this.cancelAgentRun(node.id);
          if (cancellation.status === "refused")
            throw new Error(
              "A target session could not stop gracefully. No conversation was removed.",
            );
          // A provider can leave a pending permission without a tracked turn.
          // Interrupt the same runtime, never approve its pending request.
          if (cancellation.status === "not_running" && agent.pendingPermissions.size > 0) {
            if (agent.inFlightPermissionResponses.size > 0)
              throw new Error(
                "A target session is still answering an approval. Review Delete again.",
              );
            if (!(await this.interruptSession(agent.session, node.id)))
              throw new Error("A target session could not cancel its pending approval.");
            await this.drainSessionEvents(node.id);
            this.resolvePendingPermissionsForAgent(agent, agent.provider, undefined, "Interrupted");
          }
          await this.drainSessionEvents(node.id);
          for (const item of this.backgroundWork.list(node.id)) {
            if (!item.canStop || !agent.session.stopBackgroundWork)
              throw new Error("A target session has background work that cannot be stopped here.");
            await agent.session.stopBackgroundWork(item.id);
          }
          await this.drainSessionEvents(node.id);
        }
        if (
          this.cascadeDeleteActivity(agent) ||
          (agent.session.canStopRuntime && !(await agent.session.canStopRuntime())) ||
          !(await this.closeAgentRuntime(node.id, () => !this.cascadeDeleteActivity(agent)))
        )
          throw new Error("A target session still owns active work. No conversation was removed.");
        if (node.internal) closedInternal.set(node.id, { ...node, active: false });
      };
      // Establish that each scoped runtime is closed before any record is removed.
      for (const planned of reviewed.nodes) {
        const current = fresh.nodes.find((node) => node.id === planned.id);
        if (!current) throw changed();
        await stop(current);
        fresh = await verify(true);
      }
      await this.flush();
      await verify(false);
      if (ids.some((id) => this.agents.has(id))) throw changed();
      // Delete child first, parent last. A failed child removal leaves its owning parent.
      for (const node of reviewed.nodes) {
        const record = await registry.get(node.id);
        if (!node.internal && !record) throw changed();
        // Keep the record if timeline cleanup fails so an exact retry still
        // sees this child and can complete it before touching its parent.
        await this.deleteAgentState(node.id);
        if (record) await registry.remove(node.id, { strict: true });
        this.retiredInternalAgents.delete(node.id);
        removed.add(node.id);
        if (record) this.notifyAgentRemoved(record);
      }
      if (
        (await registry.listAll()).some(
          (record) =>
            ids.includes(record.id) || ids.includes(record.labels?.[PARENT_AGENT_ID_LABEL] ?? ""),
        ) ||
        [...this.agents.values()].some(
          (agent) =>
            ids.includes(agent.id) || ids.includes(agent.labels[PARENT_AGENT_ID_LABEL] ?? ""),
        ) ||
        [...this.retiredInternalAgents.values()].some(
          ({ record, expiresAt }) =>
            expiresAt > Date.now() &&
            (ids.includes(record.id) || ids.includes(record.labels?.[PARENT_AGENT_ID_LABEL] ?? "")),
        )
      )
        throw new Error("One or more attached conversations still remain.");
      return ids;
    };
    try {
      return await locked([...ids].sort());
    } catch (error) {
      if (removed.size > 0) throw new CascadeDeletePartialError([...removed], error);
      throw error;
    } finally {
      for (const id of ids) {
        this.conversationMutations.delete(id);
        this.collectingRuntimes.delete(id);
        this.cascadeDeletionFences.delete(id);
      }
    }
  }

  async validateAssistantConversationMutation(
    ids: string[],
    action: "archive" | "restore" | "delete",
    assistantOnly: boolean | null,
  ): Promise<void> {
    const registry = this.requireRegistry();
    const records = await registry.listAll();
    const children = records.filter(
      (record) =>
        !record.archivedAt &&
        ids.includes(record.labels?.[PARENT_AGENT_ID_LABEL] ?? "") &&
        !ids.includes(record.id),
    );
    const internalChildren = Array.from(this.agents.values()).some(
      (agent) =>
        agent.internal &&
        ids.includes(getParentAgentIdFromLabels(agent.labels) ?? "") &&
        !ids.includes(agent.id),
    );
    if (action !== "restore" && (children.length || internalChildren))
      throw new Error(
        "Archive or detach this conversation's subagents first. No conversation was removed.",
      );
    for (const id of ids) {
      const record = await registry.get(id);
      if (record && assistantOnly && record.labels?.["paseo.role"] !== "assistant")
        throw new Error("Only assistant conversations can use this action.");
      if (record && assistantOnly === false && record.labels?.["paseo.role"] === "assistant")
        throw new Error("Use assistant conversation deletion to preserve linked segments.");
      const agent = this.agents.get(id);
      if (
        agent &&
        (!this.runtimeHasNoPendingWork(agent) || this.backgroundWork.list(id).length > 0)
      )
        throw new Error(
          "Conversation has running work or pending approval. Stop it before changing it.",
        );
      if (agent?.session.canStopRuntime && !(await agent.session.canStopRuntime()))
        throw new Error("Conversation still owns background work. Stop it before changing it.");
    }
  }

  async validateNativeSessionDeletion(agentIds: string[]): Promise<void> {
    const inventory = await this.requireRegistry().listAll();
    const targets = planNativeSessionDeletion(agentIds, inventory);
    for (const target of targets) {
      if (
        target.agentIds.some((id) => {
          const receipt = inventory.find((record) => record.id === id)?.metadata
            ?.nativeSessionDeletion;
          return (
            receipt &&
            typeof receipt === "object" &&
            !Array.isArray(receipt) &&
            receipt.state === "pending"
          );
        })
      )
        throw new Error("Native deletion outcome requires recovery before project deletion.");
      if (!this.clients.get(target.provider)?.deleteNativeSession)
        throw new Error("Provider does not support permanent native deletion.");
    }
  }

  /** Native deletion requires a new explicit protocol opt-in after user confirmation. */
  private async inspectConversationTaskArtifactOwners(
    agentIds: readonly string[],
    action: "archive" | "restore" | "delete",
    completeWorkspace: boolean,
  ): Promise<TaskArtifactOwner[]> {
    if (action !== "delete" || !completeWorkspace) return [];
    const owners: TaskArtifactOwner[] = [],
      seen = new Set<string>();
    const registry = this.requireRegistry();
    for (const id of agentIds) {
      const record = await registry.get(id);
      if (!record?.workspaceId) continue;
      const roots = this.paseoHome ? [record.cwd, this.paseoHome] : [record.cwd];
      for (const cwd of roots) {
        const owner = { cwd, workspaceId: record.workspaceId };
        const key = JSON.stringify(owner);
        if (seen.has(key)) continue;
        seen.add(key);
        await inspectTaskArtifacts(owner);
        owners.push(owner);
      }
    }
    return owners;
  }

  private isArchivedCleanupWorker(record: StoredAgentRecord): boolean {
    return Boolean(
      record.archivedAt &&
      !record.internal &&
      record.labels?.["paseo.role"] !== "assistant" &&
      record.labels?.[PARENT_AGENT_ID_LABEL],
    );
  }

  private hasVerifiedWorkerNativeRemoval(record: StoredAgentRecord): boolean {
    const receipt = record.metadata?.nativeSessionDeletion;
    return Boolean(
      record.persistence &&
      record.persistence.provider === record.provider &&
      receipt && typeof receipt === "object" && !Array.isArray(receipt) &&
      receipt.state === "deleted" && receipt.provider === record.provider &&
      receipt.sessionId === (record.persistence.nativeHandle ?? record.persistence.sessionId),
    );
  }

  async deleteFinalizedTaskNativeSessions(
    workspaceId: string,
    agentIds: readonly string[],
  ): Promise<string[]> {
    // Only called after whole-task ownership, integration and teardown checks.
    if (!this.deletingSessionWorkspaces.has(workspaceId))
      throw new Error("Task native cleanup requires the workspace finalization lock");
    if (!agentIds.length) return [];
    await this.mutateAssistantConversationRecords(
      [...agentIds], "delete", null, workspaceId, true, "preserve", { kind: "finalized" },
    );
    const inventory = await this.requireRegistry().listAll();
    const selected = new Set(agentIds);
    const confirmed = new Set(inventory
      .filter((r) => selected.has(r.id) && r.workspaceId === workspaceId &&
        this.isArchivedCleanupWorker(r) && this.hasVerifiedWorkerNativeRemoval(r))
      .map((r) => r.id));
    // Never remove a parent record if a linked record must remain (e.g. another provider).
    for (;;) {
      const count = confirmed.size;
      for (const record of inventory) {
        const parent = record.labels?.[PARENT_AGENT_ID_LABEL];
        if (parent && !confirmed.has(record.id)) confirmed.delete(parent);
      }
      if (confirmed.size === count) break;
    }
    return [...confirmed].sort();
  }

  async purgeFinalizedTaskWorkerRecords(workspaceId: string, agentIds: readonly string[]) {
    if (!this.deletingSessionWorkspaces.has(workspaceId))
      throw new Error("Task record cleanup requires the workspace finalization lock");
    if (!agentIds.length) return;
    await this.mutateAssistantConversationRecords(
      [...agentIds], "delete", null, workspaceId, false, "preserve", { kind: "receipted" },
    );
  }

  private async ownedArchivedWorkerDepth(
    lead: ManagedAgent,
    record: StoredAgentRecord,
    serverId: string,
    inventory: ReadonlyMap<string, StoredAgentRecord>,
    sameRegisteredProject?: (leadWorkspaceId: string, workerWorkspaceId: string) => Promise<boolean>,
  ): Promise<number> {
    if (!this.isArchivedCleanupWorker(record)) return 0;
    const seen = new Set<string>();
    let current = record;
    while (!seen.has(current.id) && seen.size < 64) {
      seen.add(current.id);
      const parentId = current.labels[PARENT_AGENT_ID_LABEL];
      if (!parentId) break;
      const parent = parentId === lead.id ? lead : inventory.get(parentId);
      if (!parent?.workspaceId || !current.workspaceId) break;
      const parentHost = current.labels[PARENT_SERVER_ID_LABEL];
      if (parentHost !== undefined && parentHost !== serverId) break;
      // Legacy workers predate the parent-host label. Same-project registration
      // corroborates the exact local parent link; cwd and title never grant access.
      if (parentHost === undefined &&
          !(await sameRegisteredProject?.(parent.workspaceId, current.workspaceId))) break;
      if (parent.id === lead.id) return seen.size;
      // A separately managed Lead or an internal runtime is not a delegated link.
      const intermediate = inventory.get(parentId);
      if (!intermediate || intermediate.internal || intermediate.owner ||
          intermediate.labels["paseo.role"] === "assistant") break;
      current = intermediate;
    }
    return 0;
  }

  private archivedWorkerNativeDeletionBlocker(record: StoredAgentRecord): string | null {
    if (!record.persistence)
      return "Original provider session ID is missing; Paseo record retained.";
    const client = this.clients.get(record.provider);
    if (!client?.inspectNativeTaskDeletion || !client.deleteNativeSession)
      return `Paseo has not implemented native worker deletion for ${record.provider}; Paseo record retained.`;
    return null;
  }

  async listOwnedArchivedWorkerSessions(
    callerId: string,
    serverId: string,
    sameRegisteredProject: (leadWorkspaceId: string, workerWorkspaceId: string) => Promise<boolean>,
    afterAgentId?: string,
  ) {
    const lead = this.getAgent(callerId);
    if (!lead || lead.owner || !isIndependentLead(lead))
      throw new Error("Worker inventory requires the authenticated owning Lead.");
    const inventory = await this.requireRegistry().listAll();
    const byId = new Map(inventory.map((record) => [record.id, record]));
    const page = [];
    const sorted = inventory
      .filter((record) => this.isArchivedCleanupWorker(record) &&
        (!afterAgentId || record.id > afterAgentId))
      .sort((a, b) => a.id.localeCompare(b.id));
    for (const record of sorted) {
      const depth = await this.ownedArchivedWorkerDepth(lead, record, serverId, byId, sameRegisteredProject);
      if (!depth && record.labels[PARENT_AGENT_ID_LABEL] !== callerId) continue;
      let blocker: string | null = null;
      if (!depth) blocker = "local parent ownership could not be verified";
      else blocker = this.archivedWorkerNativeDeletionBlocker(record);
      if (!blocker && inventory.some((r) => r.labels?.[PARENT_AGENT_ID_LABEL] === record.id))
        blocker = "linked Paseo sessions still exist; review descendants first";
      else if (!blocker && record.metadata?.nativeSessionDeletion && !this.hasVerifiedWorkerNativeRemoval(record))
        blocker = "prior provider deletion outcome uncertain";
      page.push({
        agentId: record.id,
        title: record.title,
        provider: record.provider,
        workspaceId: record.workspaceId,
        archivedAt: record.archivedAt,
        depth,
        blocker,
      });
      if (page.length === 201) break;
    }
    return { workers: page.slice(0, 200), nextAfterAgentId: page.length > 200 ? page[199]!.agentId : null };
  }

  async deleteOwnedWorkerSession(
    callerId: string,
    serverId: string,
    agentId: string,
    assertReady: () => void,
    sameRegisteredProject?: (leadWorkspaceId: string, workerWorkspaceId: string) => Promise<boolean>,
  ) {
    validateAgentId(agentId, "owned worker deletion");
    const workspaceId = (await this.requireRegistry().get(agentId))?.workspaceId;
    if (!workspaceId) throw new Error("Exact archived worker session not found");
    await this.withWorkspaceSessionDeletion(workspaceId, () =>
      this.mutateAssistantConversationRecords(
        [agentId], "delete", null, undefined, true, "preserve",
        { kind: "owned", callerId, serverId, workspaceId, assertReady, sameRegisteredProject },
      ),
    );
  }

  async mutateAssistantConversationRecords(
    agentIds: string[],
    action: "archive" | "restore" | "delete",
    assistantOnly: boolean | null = true,
    expectedWorkspaceId?: string | readonly string[],
    deleteNativeSessions = false,
    taskArtifacts: "remove" | "preserve" = "remove",
    workerCleanup?: { kind: "finalized" | "receipted" } | {
      kind: "owned";
      callerId: string;
      serverId: string;
      workspaceId: string;
      assertReady: () => void;
      sameRegisteredProject?: (leadWorkspaceId: string, workerWorkspaceId: string) => Promise<boolean>;
    },
  ): Promise<void> {
    const ids = [
      ...new Set(agentIds.map((id) => validateAgentId(id, "conversation lifecycle"))),
    ].sort();
    const taskNativeCleanup = workerCleanup?.kind === "owned" || workerCleanup?.kind === "finalized";
    if (workerCleanup && (this.agentRegistrationTasks.size > 0 || this.parentLabelWrites > 0))
      throw new Error("A session relationship is still changing. Retry after it settles.");
    if (ids.some((id) => this.conversationMutations.has(id)))
      throw new Error("Conversation is already being changed. Please retry.");
    for (const id of ids) {
      this.conversationMutations.add(id);
      this.collectingRuntimes.add(id);
      if (workerCleanup) this.cascadeDeletionFences.add(id);
    }
    const heldNativeKeys = new Set<string>();
    const registry = this.requireRegistry();
    const locked = async (index: number): Promise<void> => {
      if (index < ids.length)
        return this.runLifecycleMutation(ids[index]!, () => locked(index + 1));
      const validateWorkers = async () => {
        if (workerCleanup?.kind !== "owned" && workerCleanup?.kind !== "receipted") return;
        const selected = new Set(ids);
        const inventory = await registry.listAll();
        const byId = new Map(inventory.map((record) => [record.id, record]));
        const workspaceId = workerCleanup.kind === "owned" ? workerCleanup.workspaceId : expectedWorkspaceId;
        const lead = workerCleanup.kind === "owned" ? this.getAgent(workerCleanup.callerId) : null;
        if (workerCleanup.kind === "owned") {
          if (!lead || lead.owner || !isIndependentLead(lead))
            throw new Error("Permanent worker deletion requires the authenticated owning Lead.");
          workerCleanup.assertReady();
        }
        for (const id of ids) {
          const record = byId.get(id);
          if (!record && workerCleanup.kind === "receipted") continue;
          if (
            !record || record.workspaceId !== workspaceId || !this.isArchivedCleanupWorker(record) ||
            (workerCleanup.kind === "owned" &&
              !(await this.ownedArchivedWorkerDepth(
                lead!, record, workerCleanup.serverId, byId, workerCleanup.sameRegisteredProject,
              ))) ||
            (workerCleanup.kind === "receipted" && !this.hasVerifiedWorkerNativeRemoval(record))
          )
            throw new Error("Worker ownership or verified native deletion is missing. No Paseo record was removed.");
          if (workerCleanup.kind === "owned") {
            const blocker = this.archivedWorkerNativeDeletionBlocker(record);
            if (blocker) throw new Error(blocker);
          }
        }
        if (inventory.some((r) =>
          !selected.has(r.id) && selected.has(r.labels?.[PARENT_AGENT_ID_LABEL] ?? "")))
          throw new Error("This worker still owns linked sessions. Clean those separately.");
      };
      const validateWorkspace = async () => {
        await validateWorkers();
        if (!expectedWorkspaceId || workerCleanup?.kind === "receipted") return;
        const workspaceIds = new Set(
          typeof expectedWorkspaceId === "string" ? [expectedWorkspaceId] : expectedWorkspaceId,
        );
        if (
          Array.from(this.agents.values()).some(
            (agent) => agent.internal && agent.workspaceId && workspaceIds.has(agent.workspaceId),
          )
        )
          throw new Error(
            "This session group still owns background work. Finish it before deleting.",
          );
        const current = (await registry.listAll())
          .filter((record) => record.workspaceId && workspaceIds.has(record.workspaceId))
          .map((record) => record.id)
          .sort();
        if (JSON.stringify(current) !== JSON.stringify(ids))
          throw new Error(
            "The sessions in this group changed. Reopen Delete and review them again.",
          );
      };
      await validateWorkspace();
      await this.validateAssistantConversationMutation(ids, action, assistantOnly);
      // Close every runtime before the first destructive write. Close failure is propagated.
      for (const id of ids) {
        const agent = this.agents.get(id);
        if (!agent) continue;
        // Work can begin on a later member while an earlier runtime is closing.
        if (
          this.backgroundWork.list(id).length > 0 ||
          (agent.session.canStopRuntime && !(await agent.session.canStopRuntime()))
        )
          throw new Error("Conversation still owns background work. Finish it before deleting.");
        if (
          !(await this.closeAgentRuntime(
            id,
            () => this.runtimeHasNoPendingWork(agent) && this.backgroundWork.list(id).length === 0,
          ))
        )
          throw new Error("Conversation became busy. Please retry after it finishes.");
      }
      await this.flush();
      await validateWorkspace();
      // Only complete confirmed workspace deletion owns its generated outputs.
      // Individual agent deletion/archive never removes another segment's files.
      const artifactOwners = await this.inspectConversationTaskArtifactOwners(
        ids,
        action,
        Boolean(expectedWorkspaceId) && taskArtifacts === "remove",
      );
      if (deleteNativeSessions) {
        if (action !== "delete") throw new Error("Native deletion requires delete action");
        const inventory = await registry.listAll();
        const plan = (records: StoredAgentRecord[]) => {
          if (!taskNativeCleanup) return planNativeSessionDeletion(ids, records);
          const supported = records
            .filter((record) =>
              ids.includes(record.id) && this.isArchivedCleanupWorker(record) &&
              this.clients.get(record.provider)?.inspectNativeTaskDeletion)
            .map((record) => record.id);
          return planNativeSessionDeletion(supported, records, (provider) =>
            Boolean(this.clients.get(provider)?.inspectNativeTaskDeletion),
          );
        };
        const targets = plan(inventory);
        for (const target of targets) {
          if (!this.clients.get(target.provider)?.deleteNativeSession)
            throw new Error("Provider does not support permanent native deletion.");
        }
        const selected = new Set(targets.flatMap((target) => target.agentIds));
        const verifyTaskScope = async () => {
          await validateWorkspace();
          await this.validateAssistantConversationMutation(ids, action, assistantOnly);
          const records = await registry.listAll();
          if (JSON.stringify(plan(records)) !== JSON.stringify(targets))
            throw new Error("Native deletion scope changed.");
          return records;
        };
        const scopes = [] as Array<(typeof targets)[number] & { descendants: string[] }>;
        if (taskNativeCleanup) {
          for (const target of targets) {
            const record = inventory.find((r) => r.id === target.agentIds[0])!;
            const adapter = this.clients.get(target.provider)!;
            const receipt = record.metadata?.nativeSessionDeletion;
            // Never require an already deleted native session to still exist.
            const alreadyHandled =
              receipt && typeof receipt === "object" && !Array.isArray(receipt);
            const descendants = alreadyHandled
              ? []
              : await adapter.inspectNativeTaskDeletion!(record.persistence!, {
                  cwd: record.cwd,
                  env: record.launchEnv,
                });
            const scope = { ...target, descendants };
            assertNativeTaskCascadeOwned(scope, selected, inventory);
            scopes.push(scope);
          }
          // Prevent a concurrent import/resume from taking one of these exact native IDs.
          if (this.agentRegistrationTasks.size > 0)
            throw new Error(
              "Sessions are still registering; native task cleanup was not attempted.",
            );
          for (const scope of scopes) {
            for (const id of [scope.sessionId, ...scope.descendants]) {
              const key = JSON.stringify([scope.provider, id]);
              if (heldNativeKeys.has(key)) continue;
              this.assertNativeTaskHandleAvailable(scope.provider, id);
              this.nativeTaskDeletionFences.add(key);
              heldNativeKeys.add(key);
            }
          }
          await verifyTaskScope();
        }
        const execution = taskNativeCleanup ? orderNativeTaskCleanup(scopes) : targets;
        const retired = new Map<string, Set<string>>();
        await deleteNativeSessionsBeforeRecords(execution, {
          assertIdleAndExclusive: async () => {
            await verifyTaskScope();
          },
          read: async (target) => {
            const group = targets.find(
              (t) => t.provider === target.provider && t.sessionId === target.sessionId,
            )!;
            const states = await Promise.all(
              group.agentIds.map(
                async (id) => (await registry.get(id))?.metadata?.nativeSessionDeletion,
              ),
            );
            if (
              states.every(
                (state) =>
                  state &&
                  typeof state === "object" &&
                  !Array.isArray(state) &&
                  state.provider === target.provider &&
                  state.sessionId === target.sessionId &&
                  state.state === "deleted",
              )
            )
              return "deleted";
            if (states.some(Boolean)) return "pending";
            return null;
          },
          write: async (target, state: NativeDeletionReceipt) => {
            const group = targets.find(
              (t) => t.provider === target.provider && t.sessionId === target.sessionId,
            )!;
            for (const id of group.agentIds) {
              const record = await registry.get(id);
              if (!record) throw new Error("Native deletion record disappeared.");
              await registry.upsert({
                ...record,
                metadata: {
                  ...record.metadata,
                  nativeSessionDeletion: {
                    provider: target.provider,
                    sessionId: target.sessionId,
                    state,
                  },
                },
              });
            }
          },
          removeNative: async (target) => {
            const group = targets.find(
              (t) => t.provider === target.provider && t.sessionId === target.sessionId,
            )!;
            const record = await registry.get(group.agentIds[0]!);
            if (!record?.persistence) throw new Error("Native deletion handle disappeared.");
            const provider = this.clients.get(target.provider)!;
            const scope = scopes.find(
              (entry) => entry.provider === target.provider && entry.sessionId === target.sessionId,
            );
            const alreadyRetired = retired.get(target.provider) ?? new Set<string>();
            const permitted = scope?.descendants.filter((id) => !alreadyRetired.has(id)).sort();
            await provider.deleteNativeSession!(record.persistence, {
              cwd: record.cwd,
              env: record.launchEnv,
              ...(taskNativeCleanup && permitted
                ? {
                    task: {
                      cwd: record.cwd,
                      validateDescendants: async (descendants: string[]) => {
                        const fresh = await verifyTaskScope();
                        assertNativeTaskCascadeOwned({ ...target, descendants }, selected, fresh);
                        if (JSON.stringify([...descendants].sort()) !== JSON.stringify(permitted))
                          throw new Error("Provider's native task deletion scope changed");
                      },
                    },
                  }
                : {}),
            });
            if (scope) {
              for (const id of [target.sessionId, ...scope.descendants]) alreadyRetired.add(id);
              retired.set(target.provider, alreadyRetired);
            }
          },
          // The ordinary record deletion below runs only after every native acknowledgement.
          removePaseoRecords: async () => {},
        });
      }
      await validateWorkspace();
      if (workerCleanup?.kind === "finalized") return;
      for (const owner of artifactOwners) await removeTaskArtifacts(owner);
      for (const id of ids) {
        const record = await registry.get(id);
        if (action === "delete") {
          // Keep the verified provider receipt until the timeline has been removed as well.
          if (workerCleanup) await this.deleteAgentState(id);
          await registry.remove(id, { strict: true });
          if (!workerCleanup) await this.deleteAgentState(id);
          if (record) this.notifyAgentRemoved(record);
        } else if (record) {
          const nextRecord = {
            ...record,
            archivedAt: action === "archive" ? new Date().toISOString() : null,
            updatedAt: this.nextStoredUpdatedAt(record),
          };
          await registry.upsert(nextRecord);
          this.discardRetainedAgentState(id);
          this.dispatchStoredAgentState(nextRecord);
        }
      }
    };
    try {
      await locked(0);
    } finally {
      for (const key of heldNativeKeys) this.nativeTaskDeletionFences.delete(key);
      for (const id of ids) {
        this.conversationMutations.delete(id);
        this.collectingRuntimes.delete(id);
        if (workerCleanup) this.cascadeDeletionFences.delete(id);
      }
    }
  }

  async deleteAgentState(agentId: string): Promise<void> {
    this.discardRetainedAgentState(agentId);
    await this.deleteCommittedTimeline(agentId);
  }

  notifyAgentRemoved(agent: Pick<StoredAgentRecord, "id" | "workspaceId" | "internal">): void {
    this.dispatch({
      type: "agent_removed",
      agentId: agent.id,
      workspaceId: agent.workspaceId,
      internal: agent.internal === true,
    });
  }

  async deleteCommittedTimeline(agentId: string): Promise<void> {
    await this.durableTimelineStore?.deleteAgent(agentId);
  }

  async getLastAssistantMessage(agentId: string): Promise<string | null> {
    if (!this.timelineStore.has(agentId)) {
      return (await this.durableTimelineStore?.getLastAssistantMessage(agentId)) ?? null;
    }
    return await this.getLastAssistantMessageFromStores(agentId);
  }

  private getLastAssistantMessageFromTimeline(
    timeline: readonly AgentTimelineItem[],
  ): string | null {
    return this.getLastAssistantMessageSegmentFromTimeline(timeline)?.text ?? null;
  }

  private getLastAssistantMessageSegmentFromTimeline(
    timeline: readonly AgentTimelineItem[],
  ): { text: string; startsAtBeginning: boolean } | null {
    // Collect the last contiguous assistant messages (Claude streams chunks)
    const chunks: string[] = [];
    let startsAtBeginning = false;
    for (let i = timeline.length - 1; i >= 0; i--) {
      const item = timeline[i];
      if (item.type !== "assistant_message") {
        if (chunks.length) {
          break;
        }
        continue;
      }
      chunks.push(item.text);
      startsAtBeginning = i === 0;
    }

    if (!chunks.length) {
      return null;
    }

    return {
      text: chunks.toReversed().join(""),
      startsAtBeginning,
    };
  }

  private async getLastAssistantMessageFromStores(agentId: string): Promise<string | null> {
    const liveTimeline = this.timelineStore.getItems(agentId);
    const liveSegment = this.getLastAssistantMessageSegmentFromTimeline(liveTimeline);
    if (!this.durableTimelineStore) {
      return liveSegment?.text ?? null;
    }
    if (!liveSegment) {
      return await this.durableTimelineStore.getLastAssistantMessage(agentId);
    }
    if (!liveSegment.startsAtBeginning) {
      return liveSegment.text;
    }
    const lastDurableItem = await this.durableTimelineStore.getLastItem(agentId);
    if (lastDurableItem?.type !== "assistant_message") {
      return liveSegment.text;
    }
    const durableMessage = await this.durableTimelineStore.getLastAssistantMessage(agentId);
    return durableMessage ? `${durableMessage}${liveSegment.text}` : liveSegment.text;
  }

  private async getLastItemFromStores(agentId: string): Promise<AgentTimelineItem | null> {
    const lastLiveItem = this.timelineStore.getLastItem(agentId);
    return lastLiveItem ?? (await this.durableTimelineStore?.getLastItem(agentId)) ?? null;
  }

  async waitForAgentEvent(
    agentId: string,
    options?: WaitForAgentOptions,
  ): Promise<WaitForAgentResult> {
    const snapshot = this.getAgent(agentId);
    if (!snapshot) {
      throw new Error(`Agent ${agentId} not found`);
    }

    const pendingForegroundRun = this.runs.getPendingRun(agentId);
    const hasForegroundTurn =
      Boolean(snapshot.activeForegroundTurnId) || Boolean(pendingForegroundRun);

    const immediatePermission = this.peekPendingPermission(snapshot);
    if (immediatePermission) {
      return {
        status: snapshot.lifecycle,
        permission: immediatePermission,
        lastMessage: await this.getLastAssistantMessage(agentId),
      };
    }

    const initialStatus = snapshot.lifecycle;
    const initialBusy = isAgentBusy(initialStatus) || hasForegroundTurn;
    const waitForActive = options?.waitForActive ?? false;
    if (!waitForActive && !initialBusy) {
      return {
        status: initialStatus,
        permission: null,
        lastMessage: await this.getLastAssistantMessage(agentId),
      };
    }
    if (waitForActive && !initialBusy && !hasForegroundTurn) {
      return {
        status: initialStatus,
        permission: null,
        lastMessage: await this.getLastAssistantMessage(agentId),
      };
    }

    if (options?.signal?.aborted) {
      throw createAbortError(options.signal, "wait_for_agent aborted");
    }

    return await new Promise<WaitForAgentResult>((resolvePromise, reject) => {
      // Bug #1 Fix: Check abort signal AGAIN inside Promise constructor
      // to avoid race condition between pre-Promise check and abort listener registration
      if (options?.signal?.aborted) {
        reject(createAbortError(options.signal, "wait_for_agent aborted"));
        return;
      }

      let currentStatus: AgentLifecycleStatus = initialStatus;
      let hasStarted =
        isAgentBusy(initialStatus) ||
        Boolean(snapshot.activeForegroundTurnId) ||
        pendingForegroundRun?.start.status === "started";
      let terminalStatusOverride: AgentLifecycleStatus | null = null;
      let finished = false;

      // Bug #3 Fix: Declare unsubscribe and abortHandler upfront so cleanup can reference them
      let unsubscribe: (() => void) | null = null;
      let abortHandler: (() => void) | null = null;

      const cleanup = () => {
        // Clean up subscription
        if (unsubscribe) {
          try {
            unsubscribe();
          } catch {
            // ignore cleanup errors
          }
          unsubscribe = null;
        }

        // Clean up abort listener
        if (abortHandler && options?.signal) {
          try {
            options.signal.removeEventListener("abort", abortHandler);
          } catch {
            // ignore cleanup errors
          }
          abortHandler = null;
        }
      };

      const finish = (permission: AgentPermissionRequest | null) => {
        if (finished) {
          return;
        }
        finished = true;
        cleanup();
        void this.getLastAssistantMessage(agentId)
          .then((lastMessage) => {
            resolvePromise({
              status: currentStatus,
              permission,
              lastMessage,
            });
            return;
          })
          .catch(reject);
      };

      // Bug #3 Fix: Set up abort handler BEFORE subscription
      // to ensure cleanup handlers exist before callback can fire
      if (options?.signal) {
        abortHandler = () => {
          cleanup();
          reject(createAbortError(options.signal, "wait_for_agent aborted"));
        };
        options.signal.addEventListener("abort", abortHandler, { once: true });
      }

      // Bug #3 Fix: Now subscribe with cleanup handlers already in place
      // This prevents race condition if callback fires synchronously with replayState: true
      unsubscribe = this.subscribe(
        (event) => {
          if (event.type === "agent_state") {
            currentStatus = event.agent.lifecycle;
            const pending = this.peekPendingPermission(event.agent);
            if (pending) {
              finish(pending);
              return;
            }
            if (isAgentBusy(event.agent.lifecycle)) {
              hasStarted = true;
              return;
            }
            if (!waitForActive || hasStarted) {
              if (terminalStatusOverride) {
                currentStatus = terminalStatusOverride;
              }
              finish(null);
            }
            return;
          }

          if (event.type === "agent_stream") {
            if (event.event.type === "permission_requested") {
              finish(event.event.request);
              return;
            }
            if (event.event.type === "turn_failed") {
              hasStarted = true;
              terminalStatusOverride = "error";
              return;
            }
            if (event.event.type === "turn_completed") {
              hasStarted = true;
            }
            if (event.event.type === "turn_canceled") {
              hasStarted = true;
            }
          }
        },
        { agentId, replayState: true },
      );
    });
  }

  private async registerSession(
    session: AgentSession,
    openedConfig: AgentSessionConfig,
    agentId: string,
    options: {
      createdAt?: Date;
      updatedAt?: Date;
      lastUserMessageAt?: Date | null;
      labels?: Record<string, string>;
      metadata?: AgentMetadata;
      timeline?: AgentTimelineItem[];
      timelineRows?: AgentTimelineRow[];
      timelineNextSeq?: number;
      persistence?: AgentPersistenceHandle;
      historyPrimed?: boolean;
      lastUsage?: AgentUsage;
      lastError?: string;
      attention?: AttentionState;
      /**
       * Bringing a known agent back, rather than starting a new one. Its timestamps and
       * attention come from what was already recorded, and installing the session is not
       * activity in it.
       */
      /**
       * The effective options the opening resolved before the session started. Registration
       * starts from these rather than reading the defaults again, which may have been edited
       * while the provider was opening.
       */
      launchedOptions: ProviderOptions;
      restoring?: boolean;
      initialTitle?: string | null;
      publishWhenReady?: boolean;
      workspaceId?: string;
      owner?: AgentOwner;
      background?: boolean;
      launchEnv?: Record<string, string>;
      accountPoolBinding?: AccountPoolBinding;
    },
  ): Promise<ManagedAgent> {
    let registered = false;
    try {
      this.assertAcceptingAgentRegistrations();
      this.assertCascadeDeletionAttachmentAvailable(agentId, options.labels);
      await this.assertWorkspaceAvailableForRegistration(options.workspaceId);
      const config = this.withOpenedOptions({ config: openedConfig, session });
      const resolvedAgentId = validateAgentId(agentId, "registerSession");
      if (this.agents.has(resolvedAgentId)) {
        throw new Error(`Agent with id ${resolvedAgentId} already exists`);
      }
      const initialPersistedTitle = await this.resolveInitialPersistedTitle(
        resolvedAgentId,
        config,
        options?.initialTitle ?? null,
      );

      const now = new Date();
      const { durableTimelineHasRows } = await this.initializeAgentTimelineForRegister({
        agentId: resolvedAgentId,
        now,
        options,
      });

      const managed = this.buildManagedAgentForRegister({
        resolvedAgentId,
        session,
        config,
        effectiveOptions: this.openedEffectiveOptions({
          session,
          launchedOptions: options.launchedOptions,
        }),
        now,
        durableTimelineHasRows,
        background: options?.background === true,
        options,
      });

      const restoringAnswer = requiresPostToolAnswerRehydration(options.persistence);
      const initialTimeline = restoringAnswer ? undefined : session.initialTimeline;
      await this.hydratePostToolAnswerOnOpen(managed, restoringAnswer);

      // Read history before publishing the agent: a provider failure must leave the
      // session unregistered so the registration catch closes it.
      const startupHistory: AgentStreamEvent[] = [];
      if (initialTimeline?.length && !managed.historyPrimed) {
        for await (const event of session.streamHistory()) {
          startupHistory.push(limitAgentStreamEventContent(event));
        }
      }

      await this.assertWorkspaceAvailableForRegistration(options.workspaceId);
      this.assertAcceptingAgentRegistrations();
      this.agents.set(resolvedAgentId, managed);
      registered = true;
      // Initialize previousStatus to track transitions
      this.previousStatuses.set(resolvedAgentId, managed.lifecycle);
      if (initialTimeline?.length) {
        if (!managed.historyPrimed) {
          // Legacy/imported chats need their existing history before startup rows.
          await this.primeTimelineFromLegacyProviderHistory(managed, false, startupHistory);
        } else {
          for (const entry of buildImportedTimelineRows(initialTimeline)) {
            this.recordTimeline(managed.id, entry.item, {
              timestamp: entry.timestamp,
            });
          }
        }
        this.refreshSessionPersistence(managed);
      }
      await this.refreshRuntimeInfo(managed, { emit: false });
      this.assertAgentRegistrationActive(managed);
      await this.persistSnapshot(managed, {
        title: initialPersistedTitle,
      });
      this.assertAgentRegistrationActive(managed);
      if (!options?.publishWhenReady) {
        this.emitState(managed, { persist: false });
      }

      await this.refreshSessionState(managed, { emit: false });
      this.assertAgentRegistrationActive(managed);
      managed.lifecycle = "idle";
      // Stamping now over a restored timestamp rewrote the workspace's "last used" in the
      // sidebar every time a chat was reopened, because workspace `statusEnteredAt` is
      // re-derived from persisted agent `updatedAt` on every daemon start.
      if (!options?.restoring) {
        this.touchUpdatedAt(managed);
      }
      await this.persistSnapshot(managed);
      this.assertAgentRegistrationActive(managed);
      this.emitState(managed, { persist: false });
      this.subscribeToSession(managed);
      await this.drainSessionEvents(managed.id);
      this.assertAgentRegistrationActive(managed);
      return { ...managed };
    } catch (error) {
      if (!registered) {
        await this.closeUnregisteredSession(session);
      }
      throw error;
    }
  }

  private assertAcceptingAgentRegistrations(): void {
    if (!this.acceptingAgentRegistrations) {
      throw new AgentManagerShuttingDownError();
    }
  }

  private assertAgentRegistrationActive(agent: ActiveManagedAgent): void {
    if (!this.acceptingAgentRegistrations || this.agents.get(agent.id) !== agent) {
      throw new AgentManagerShuttingDownError();
    }
  }

  private async closeUnregisteredSession(session: AgentSession): Promise<void> {
    try {
      await session.close();
    } catch (error) {
      for (const workspaceId of this.workspaceRegistrationAdmissions.getStore()?.keys() ?? [])
        this.unresolvedRegistrationClosures.add(workspaceId);
      this.logger.warn({ err: error }, "Failed to close unregistered agent session");
    }
  }

  private async requireExternalMcpSupport(
    session: AgentSession,
    launchConfig: AgentSessionConfig,
    launchContext: AgentLaunchContext,
  ): Promise<void> {
    if (
      Object.keys(stripInternalPaseoMcpServer(launchConfig).mcpServers ?? {}).length === 0 ||
      session.capabilities.supportsMcpServers === true
    ) {
      return;
    }
    await this.closeUnregisteredSession(session);
    throw this.unsupportedMcpError(launchConfig, launchContext);
  }

  private unsupportedMcpError(config: AgentSessionConfig, context: AgentLaunchContext): Error {
    const owners = [...new Set(Object.values(context.mcpServerOwners ?? {}))];
    const source = owners.length ? ` (plugin ${owners.join(", ")})` : "";
    return new Error(`Provider '${config.provider}' does not support MCP servers${source}`);
  }

  private async initializeAgentTimelineForRegister(params: {
    agentId: string;
    now: Date;
    options:
      | {
          timeline?: AgentTimelineItem[];
          timelineRows?: AgentTimelineRow[];
          timelineNextSeq?: number;
          persistence?: AgentPersistenceHandle;
          createdAt?: Date;
          updatedAt?: Date;
        }
      | undefined;
  }): Promise<{ durableTimelineHasRows: boolean }> {
    const { agentId, now, options } = params;
    const timelineAlreadyPrimed = this.timelineStore.has(agentId);
    const explicitTimelineSeed = buildExplicitTimelineSeedForRegister(now, options);
    const shouldSeedFromDurable =
      !explicitTimelineSeed && !this.timelineStore.has(agentId) && this.durableTimelineStore;
    const durableTimelineSeed = shouldSeedFromDurable
      ? await this.loadCommittedTimelineSeed(agentId, now)
      : null;
    const durableTimelineHasRows =
      timelineAlreadyPrimed ||
      (durableTimelineSeed != null && (durableTimelineSeed.nextSeq ?? 1) > 1);
    const timelineSeed = explicitTimelineSeed ?? durableTimelineSeed;
    if (timelineSeed || !this.timelineStore.has(agentId)) {
      this.timelineStore.initialize(agentId, timelineSeed ?? { timestamp: now.toISOString() });
    }
    if (options?.timelineRows?.length) {
      this.enqueueDurableTimelineBulkInsert(agentId, options.timelineRows);
    }
    return { durableTimelineHasRows };
  }

  private buildManagedAgentForRegister(params: {
    resolvedAgentId: string;
    session: AgentSession;
    config: AgentSessionConfig;
    effectiveOptions: ProviderOptions;
    now: Date;
    durableTimelineHasRows: boolean;
    background: boolean;
    options:
      | {
          createdAt?: Date;
          updatedAt?: Date;
          lastUserMessageAt?: Date | null;
          labels?: Record<string, string>;
          metadata?: AgentMetadata;
          historyPrimed?: boolean;
          lastUsage?: AgentUsage;
          lastError?: string;
          attention?: AttentionState;
          persistence?: AgentPersistenceHandle;
          workspaceId?: string;
          owner?: AgentOwner;
          launchEnv?: Record<string, string>;
          accountPoolBinding?: AccountPoolBinding;
        }
      | undefined;
  }): ActiveManagedAgent {
    const {
      resolvedAgentId,
      session,
      config,
      effectiveOptions,
      now,
      durableTimelineHasRows,
      options,
    } = params;
    return {
      id: resolvedAgentId,
      provider: config.provider,
      cwd: config.cwd,
      workspaceId: options?.workspaceId,
      owner: options?.owner,
      launchEnv: options?.launchEnv,
      accountPoolBinding: options?.accountPoolBinding,
      session,
      capabilities: session.capabilities,
      config,
      // What the session opened with. Provider defaults edited later reach it when it next opens.
      effectiveOptions,
      runtimeInfo: undefined,
      lifecycle: "initializing",
      createdAt: options?.createdAt ?? now,
      updatedAt: options?.updatedAt ?? now,
      availableModes: [],
      currentModeId: null,
      pendingPermissions: new Map<string, AgentPermissionRequest>(),
      bufferedPermissionResolutions: new Map(),
      inFlightPermissionResponses: new Set(),
      pendingReplacement: false,
      activeForegroundTurnId: null,
      activeTurnId: null,
      activeTurnStartedAt: null,
      foregroundTurnWaiters: new Set<ForegroundTurnWaiter>(),
      finalizedForegroundTurnIds: new Set<string>(),
      unsubscribeSession: null,
      persistence: normalizePersistenceForConfig(
        options?.persistence ?? session.describePersistence(),
        config,
      ),
      historyPrimed: options?.historyPrimed ?? durableTimelineHasRows,
      lastUserMessageAt: options?.lastUserMessageAt ?? null,
      lastUsage: options?.lastUsage,
      lastError: options?.lastError,
      attention: resolveInitialAttention(options?.attention),
      internal: config.internal ?? false,
      background: params.background,
      ...agentEntityData(options),
    } as ActiveManagedAgent;
  }

  private async loadCommittedTimelineSeed(
    agentId: string,
    now: Date,
  ): Promise<SeedAgentTimelineOptions> {
    if (!this.durableTimelineStore) {
      return { timestamp: now.toISOString() };
    }
    return {
      nextSeq: (await this.durableTimelineStore.getLatestCommittedSeq(agentId)) + 1,
      timestamp: now.toISOString(),
    };
  }

  private prepareAgentForClosure(
    agent: LiveManagedAgent,
    cancelReason: string,
  ): ManagedAgentClosed {
    this.leadCompactionRequests.delete(agent.id);
    this.agentStreamCoalescer.flushAndDiscard(agent.id);
    this.agents.delete(agent.id);
    this.avatarReactionOwners.get(agent.id)?.abort();
    this.avatarReactionOwners.delete(agent.id);
    this.avatarUserRevisions.delete(agent.id);
    this.previousStatuses.delete(agent.id);
    if (agent.unsubscribeSession) {
      agent.unsubscribeSession();
      agent.unsubscribeSession = null;
    }
    this.runs.cancelWaiters(agent, (turnId) => ({
      type: "turn_canceled",
      provider: agent.provider,
      reason: cancelReason,
      turnId,
    }));
    this.runs.clearAgentRun(agent.id);
    return {
      ...agent,
      lifecycle: "closed",
      session: null,
      activeForegroundTurnId: null,
      activeTurnId: null,
      activeTurnStartedAt: null,
      pendingPermissions: new Map(),
      bufferedPermissionResolutions: new Map(),
      inFlightPermissionResponses: new Set(),
      pendingReplacement: false,
      foregroundTurnWaiters: new Set(),
      finalizedForegroundTurnIds: new Set(),
      unsubscribeSession: null,
    };
  }

  private discardRetainedAgentState(agentId: string): void {
    this.timelineStore.delete(agentId);
    this.paseoToolPolicies.delete(agentId);
    this.detachPluginTools(agentId);
    for (const event of this.providerSubagents.deleteParent(agentId)) {
      this.dispatch({ type: "provider_subagent", event });
    }
    this.clearBackgroundWork(agentId);
  }

  private emitClosedAgent(agent: ManagedAgentClosed, options?: { persist?: boolean }): void {
    this.emitState(agent, options);
    if (!agent.internal) {
      this.pluginLifecycle?.emit("agent.close.after", {
        agent: describeHookAgent({ ...agent, title: agent.config.title }),
      });
    }
  }
  private subscribeToSession(agent: ActiveManagedAgent): void {
    if (agent.unsubscribeSession) {
      return;
    }
    const agentId = agent.id;
    const session = agent.session;
    const unsubscribe = session.subscribe((event: AgentStreamEvent) => {
      this.enqueueSessionEvent(agentId, event, session);
    });
    agent.unsubscribeSession = unsubscribe;
  }

  private enqueueSessionEvent(
    agentId: string,
    event: AgentStreamEvent,
    source?: AgentSession,
  ): void {
    if (!this.installedUpdateDrains.get(agentId)?.(source, event))
      this.updateAdmission.invalidate();
    this.logger.trace(
      {
        agentId,
        provider: event.provider,
        sessionId: this.agents.get(agentId)?.persistence?.sessionId ?? undefined,
        turnId: getAgentStreamEventTurnId(event),
        event,
      },
      "agent.manager.enqueue",
    );
    const steerBarrier = this.steerEventBarriers.get(agentId);
    if (steerBarrier) {
      steerBarrier.events.push(event);
      return;
    }
    const pendingRun = this.runs.getPendingRun(agentId);
    if (pendingRun?.start.status === "pending") {
      pendingRun.stagedEvents.push(event);
      return;
    }
    const previous = this.sessionEventTails.get(agentId) ?? Promise.resolve();
    const next = previous
      .catch(() => undefined)
      .then(async () => {
        const current = this.agents.get(agentId);
        if (!current) {
          return;
        }
        if (current.session == null) {
          return;
        }
        this.logger.trace(
          {
            agentId,
            provider: event.provider,
            sessionId: current.persistence?.sessionId ?? undefined,
            turnId: getAgentStreamEventTurnId(event),
            event,
          },
          "agent.manager.dequeue",
        );
        await this.dispatchSessionEvent(current, event);
        return;
      })
      .catch((err) => {
        this.logger.error(
          { err, agentId, eventType: event.type },
          "Failed to process session event",
        );
      });

    this.sessionEventTails.set(agentId, next);
    this.trackBackgroundTask(next);
    void next.finally(() => {
      if (this.sessionEventTails.get(agentId) === next) {
        this.sessionEventTails.delete(agentId);
      }
    });
  }

  /**
   * Provider mutations may synchronously emit config events that are processed through the
   * asynchronous session queue. Apply those events before committing the mutation's explicit
   * manager state so call order remains authoritative.
   */
  private async drainSessionEvents(agentId: string, assertCurrent?: () => void): Promise<void> {
    while (true) {
      assertCurrent?.();
      const tail = this.sessionEventTails.get(agentId);
      if (!tail) {
        return;
      }
      await tail;
      assertCurrent?.();
      if (this.sessionEventTails.get(agentId) === tail) {
        return;
      }
    }
  }

  private async dispatchSessionEvent(
    agent: ActiveManagedAgent,
    event: AgentStreamEvent,
  ): Promise<void> {
    if (event.type === "provider_subagent") {
      const update = this.providerSubagents.apply(agent.id, event.provider, event.event);
      this.dispatch({ type: "provider_subagent", event: update });
      return;
    }
    if (event.type === "background_work") {
      const items =
        event.items === null
          ? this.backgroundWork.clear(agent.id)
          : this.backgroundWork.apply(agent.id, event.items);
      if (items) this.dispatch({ type: "background_work", agentId: agent.id, items });
      return;
    }
    const turnId = getAgentStreamEventTurnId(event);
    const matchingWaiters = this.runs.getMatchingWaiters(agent, turnId);
    this.logger.trace(
      {
        agentId: agent.id,
        provider: event.provider,
        sessionId: agent.persistence?.sessionId ?? undefined,
        turnId,
        matchingWaiterCount: matchingWaiters.length,
        event,
      },
      "agent.manager.dispatch_session_event",
    );

    const shouldNotifyWaiters = await this.handleStreamEvent(agent, event);

    if (!shouldNotifyWaiters) {
      return;
    }

    this.runs.notifyWaiters(matchingWaiters, event, {
      terminal: isTurnTerminalEvent(event),
    });
    this.logger.trace(
      {
        agentId: agent.id,
        provider: event.provider,
        sessionId: agent.persistence?.sessionId ?? undefined,
        turnId,
        notifiedWaiterCount: matchingWaiters.length,
        terminal: isTurnTerminalEvent(event),
        event,
      },
      "agent.manager.notify_waiters",
    );
  }

  private async resolveInitialPersistedTitle(
    agentId: string,
    config: AgentSessionConfig,
    fallbackTitle: string | null,
  ): Promise<string | null> {
    const existing = await this.registry?.get(agentId);
    if (existing) {
      return existing.title ?? null;
    }
    const explicitTitle =
      typeof config.title === "string" && config.title.trim().length > 0
        ? config.title.trim()
        : null;
    return explicitTitle ?? fallbackTitle;
  }

  private async persistSnapshot(
    agent: ManagedAgent,
    options?: { title?: string | null; internal?: boolean },
  ): Promise<void> {
    if (!this.registry) {
      return;
    }
    // Don't persist internal agents - they're ephemeral system tasks
    if (agent.internal) {
      return;
    }
    await this.registry.applySnapshot(agent, options);
  }

  private requireRegistry(): AgentStorage {
    if (!this.registry) {
      throw new Error("Agent storage unavailable");
    }
    return this.registry;
  }

  /**
   * Provider-side mode switches (ACP current_mode_update, in-session
   * commands, permission-driven transitions) must land in config.modeId too —
   * reloadAgentSession and the persisted record derive the resumed session's
   * mode from it, so leaving it stale silently downgrades the mode on resume.
   */
  private applyObservedMode(agent: ActiveManagedAgent, modeId: string | null): void {
    agent.currentModeId = modeId;
    if (modeId != null) {
      agent.config.modeId = modeId;
    }
  }

  private async refreshSessionState(
    agent: ActiveManagedAgent,
    options?: { emit?: boolean },
  ): Promise<void> {
    try {
      const modes = await agent.session.getAvailableModes();
      agent.availableModes = modes;
    } catch {
      agent.availableModes = [];
    }

    try {
      this.applyObservedMode(agent, await agent.session.getCurrentMode());
    } catch {
      agent.currentModeId = null;
    }

    try {
      const pending = agent.session.getPendingPermissions();
      agent.pendingPermissions = new Map(pending.map((request) => [request.id, request]));
    } catch {
      agent.pendingPermissions.clear();
    }

    this.syncControls(agent);
    await this.refreshRuntimeInfo(agent, options);
  }

  private async refreshRuntimeInfo(
    agent: ActiveManagedAgent,
    options?: { emit?: boolean },
  ): Promise<void> {
    try {
      const newInfo = await agent.session.getRuntimeInfo();
      const changed =
        newInfo.model !== agent.runtimeInfo?.model ||
        newInfo.thinkingOptionId !== agent.runtimeInfo?.thinkingOptionId ||
        newInfo.sessionId !== agent.runtimeInfo?.sessionId ||
        newInfo.modeId !== agent.runtimeInfo?.modeId;
      agent.runtimeInfo = newInfo;
      if (!agent.persistence && newInfo.sessionId) {
        agent.persistence = normalizePersistenceForConfig(
          { provider: agent.provider, sessionId: newInfo.sessionId },
          agent.config,
        );
      }
      // Emit state if runtimeInfo changed so clients get the updated model
      if (changed && options?.emit !== false) {
        this.emitState(agent);
      }
    } catch {
      // Keep existing runtimeInfo if refresh fails.
    }
  }

  private async hydrateTimelineFromLegacyProviderHistory(
    agent: ActiveManagedAgent,
    options?: HydrateTimelineOptions,
  ): Promise<void> {
    if (agent.historyPrimed && !options?.force) {
      return;
    }

    const broadcast = options?.broadcast ?? false;
    const broadcastTimeline = options?.broadcastTimeline ?? broadcast;

    if (options?.force) {
      await this.forceHydrateTimelineFromLegacyProviderHistory(
        agent,
        typeof broadcast === "function" ? broadcast() : broadcast,
        typeof broadcastTimeline === "function" ? broadcastTimeline() : broadcastTimeline,
      );
      return;
    }

    await this.primeTimelineFromLegacyProviderHistory(agent, broadcast);
  }

  private async hydratePostToolAnswerOnOpen(
    agent: ActiveManagedAgent,
    restoring: boolean,
  ): Promise<void> {
    if (restoring)
      await this.forceHydrateTimelineFromLegacyProviderHistory(agent, false, false, false);
  }

  private async forceHydrateTimelineFromLegacyProviderHistory(
    agent: ActiveManagedAgent,
    broadcast: boolean,
    broadcastTimeline: boolean,
    publishState = true,
  ): Promise<void> {
    const historyEvents: Extract<AgentStreamEvent, { type: "timeline" }>[] = [];
    const providerSubagentEvents: Extract<AgentStreamEvent, { type: "provider_subagent" }>[] = [];
    for await (const rawEvent of agent.session.streamHistory()) {
      const event = limitAgentStreamEventContent(rawEvent);
      if (event.type === "timeline") {
        for (const item of projectAgentMessages(event.item, { providerInput: true })) {
          historyEvents.push({ ...event, item });
        }
      } else if (event.type === "provider_subagent") {
        providerSubagentEvents.push(event);
      }
    }

    await this.mergeNativeVoiceHistory(agent, historyEvents);
    await this.mergeLeadMessageReactions(agent, historyEvents);
    this.agentStreamCoalescer.flushAndDiscard(agent.id);
    await this.deleteCommittedTimeline(agent.id);
    this.timelineStore.delete(agent.id);
    this.timelineStore.initialize(agent.id, {
      timestamp: new Date().toISOString(),
    });
    agent.historyPrimed = true;

    for (const event of this.providerSubagents.deleteParent(agent.id)) {
      if (broadcast) {
        this.dispatch({ type: "provider_subagent", event });
      }
    }
    for (const event of providerSubagentEvents) {
      const update = this.providerSubagents.apply(agent.id, event.provider, event.event);
      if (broadcast) {
        this.dispatch({ type: "provider_subagent", event: update });
      }
    }
    for (const event of historyEvents) {
      const row = this.recordTimeline(
        agent.id,
        event.item,
        event.timestamp ? { timestamp: event.timestamp } : undefined,
      );
      if (broadcastTimeline) {
        this.dispatchStream(agent.id, event, {
          seq: row.seq,
          epoch: this.timelineStore.getEpoch(agent.id),
          timestamp: row.timestamp,
        });
      }
    }
    this.touchUpdatedAt(agent);
    if (publishState) this.emitState(agent);
  }

  private async primeTimelineFromLegacyProviderHistory(
    agent: ActiveManagedAgent,
    broadcast: boolean | (() => boolean),
    history:
      | AsyncIterable<AgentStreamEvent>
      | Iterable<AgentStreamEvent> = agent.session.streamHistory(),
  ): Promise<void> {
    const deferredBroadcast = typeof broadcast === "function";
    const historyEvents: Extract<AgentStreamEvent, { type: "timeline" }>[] = [];
    const historySubagentEvents: Extract<AgentStreamEvent, { type: "provider_subagent" }>[] = [];
    agent.historyPrimed = false;
    try {
      // Collect the whole replay before touching either store. A stream that fails
      // halfway then leaves the committed timeline as it was, instead of a partial
      // copy the next attempt would append to.
      for await (const rawEvent of history) {
        const event = limitAgentStreamEventContent(rawEvent);
        if (event.type === "provider_subagent") {
          historySubagentEvents.push(event);
          continue;
        }
        if (event.type !== "timeline") {
          continue;
        }
        for (const item of projectAgentMessages(event.item, { providerInput: true })) {
          historyEvents.push({ ...event, item });
        }
      }
    } catch (error) {
      this.logger.warn({ err: error, agentId: agent.id }, "Failed to hydrate provider history");
      throw error;
    }

    await this.mergeNativeVoiceHistory(agent, historyEvents);
    await this.mergeLeadMessageReactions(agent, historyEvents);

    // The replay is the timeline, so drop the rows a previous hydration committed.
    // Keeping them would leave getTimelineRows reading one copy per hydration.
    await this.deleteCommittedTimeline(agent.id);

    const timelineEvents: Array<{
      event: Extract<AgentStreamEvent, { type: "timeline" }>;
      row: AgentTimelineRow;
    }> = [];
    const providerSubagentEvents: AgentManagerEvent[] = [];
    for (const event of historySubagentEvents) {
      const update = this.providerSubagents.apply(agent.id, event.provider, event.event);
      const managerEvent: AgentManagerEvent = {
        type: "provider_subagent",
        event: update,
      };
      if (deferredBroadcast) {
        providerSubagentEvents.push(managerEvent);
      } else if (broadcast) {
        this.dispatch(managerEvent);
      }
    }
    for (const event of historyEvents) {
      const row = this.recordTimeline(
        agent.id,
        event.item,
        event.timestamp ? { timestamp: event.timestamp } : undefined,
      );
      if (deferredBroadcast) {
        timelineEvents.push({ event, row });
      } else if (broadcast) {
        this.dispatchStream(agent.id, event, {
          seq: row.seq,
          epoch: this.timelineStore.getEpoch(agent.id),
          timestamp: row.timestamp,
        });
      }
    }
    agent.historyPrimed = true;

    if (typeof broadcast !== "function" || !broadcast()) {
      return;
    }
    for (const event of providerSubagentEvents) {
      this.dispatch(event);
    }
    for (const { event, row } of timelineEvents) {
      this.dispatchStream(agent.id, event, {
        seq: row.seq,
        epoch: this.timelineStore.getEpoch(agent.id),
        timestamp: row.timestamp,
      });
    }
  }

  private notifyForegroundTurnWaiters(agentId: string, event: AgentStreamEvent): void {
    const turnId = getAgentStreamEventTurnId(event);
    if (turnId == null) {
      return;
    }

    const agent = this.agents.get(agentId);
    if (!agent) {
      return;
    }

    this.runs.notifyAgentWaiters(agent, event);
    this.logger.trace(
      {
        agentId,
        provider: event.provider,
        sessionId: agent.persistence?.sessionId ?? undefined,
        turnId,
        event,
      },
      "agent.manager.notify_waiters.coalesced",
    );
  }

  private async handleStreamEvent(
    agent: ActiveManagedAgent,
    event: AgentStreamEvent,
    options?: HandleStreamEventOptions,
  ): Promise<boolean> {
    event = limitAgentStreamEventContent(event);
    const identified = attachManagedTurnIdentity(agent, event, options?.fromHistory === true);
    event = identified.event;
    const eventTurnId = identified.turnId;
    const isForegroundEvent = agent.activeForegroundTurnId === eventTurnId;
    this.traceHandleStreamEventStart(agent, event, eventTurnId, isForegroundEvent);
    if (
      eventTurnId &&
      isTurnTerminalEvent(event) &&
      this.runs.hasFinalizedTurn(agent, eventTurnId)
    ) {
      return false;
    }

    // Only update timestamp for live events, not history replay
    if (!options?.fromHistory) {
      this.touchUpdatedAt(agent);
      if (this.agentStreamCoalescer.handle(agent.id, event)) {
        this.traceCoalescerBuffered(agent, event, eventTurnId);
        return false;
      }
      this.agentStreamCoalescer.flushFor(agent.id);
    }

    this.avatarExpressions.terminal(agent, event.type, eventTurnId, options?.fromHistory === true);
    let terminalDisposition: ActiveTurnTerminalDisposition = "untracked";
    if (isTurnTerminalEvent(event)) {
      terminalDisposition = this.applyActiveTurnTerminal(
        agent,
        eventTurnId,
        options?.fromHistory === true,
      );
    }

    const flags: StreamEventFlags = {
      shouldDispatchEvent: true,
      shouldNotifyWaiters: true,
    };

    const dispatchPromise = this.dispatchStreamEventByType({
      agent,
      event,
      options,
      isForegroundEvent,
      eventTurnId,
      terminalDisposition,
      flags,
    });
    if (dispatchPromise) {
      await dispatchPromise;
    }

    if (!options?.fromHistory) {
      if (isTurnTerminalEvent(event)) {
        this.runs.settleTerminalRun(agent.id, eventTurnId);
        if (isForegroundEvent) {
          this.finalizeForegroundTurn(agent, eventTurnId);
          this.settleLeadCompaction(agent, eventTurnId, event.type === "turn_completed");
        }
      }

      if (flags.shouldDispatchEvent) {
        this.dispatchStream(agent.id, event, {
          timestamp: new Date().toISOString(),
        });
      }
    }

    this.traceHandleStreamEventEnd(agent, event, eventTurnId, flags);

    return flags.shouldNotifyWaiters;
  }

  private traceHandleStreamEventStart(
    agent: ActiveManagedAgent,
    event: AgentStreamEvent,
    turnId: string | undefined,
    isForegroundEvent: boolean,
  ): void {
    this.logger.trace(
      {
        agentId: agent.id,
        provider: event.provider,
        sessionId: agent.persistence?.sessionId ?? undefined,
        turnId,
        lifecycle: agent.lifecycle,
        activeForegroundTurnId: agent.activeForegroundTurnId,
        isForegroundEvent,
        event,
      },
      "agent.manager.handle_stream_event.start",
    );
  }

  private traceCoalescerBuffered(
    agent: ActiveManagedAgent,
    event: AgentStreamEvent,
    turnId: string | undefined,
  ): void {
    this.logger.trace(
      {
        agentId: agent.id,
        provider: event.provider,
        sessionId: agent.persistence?.sessionId ?? undefined,
        turnId,
        event,
      },
      "agent.manager.coalescer.buffer",
    );
  }

  private traceHandleStreamEventEnd(
    agent: ActiveManagedAgent,
    event: AgentStreamEvent,
    turnId: string | undefined,
    flags: StreamEventFlags,
  ): void {
    this.logger.trace(
      {
        agentId: agent.id,
        provider: event.provider,
        sessionId: agent.persistence?.sessionId ?? undefined,
        turnId,
        lifecycle: agent.lifecycle,
        activeForegroundTurnId: agent.activeForegroundTurnId,
        shouldDispatchEvent: flags.shouldDispatchEvent,
        shouldNotifyWaiters: flags.shouldNotifyWaiters,
        event,
      },
      "agent.manager.handle_stream_event.end",
    );
  }

  private onStreamOptionsChanged(params: {
    agent: ActiveManagedAgent;
    patch: ProviderOptionsPatch;
    flags: StreamEventFlags;
  }): void {
    const { agent, patch, flags } = params;
    this.storeOptionsPatch({ agent, patch });
    this.updateEffectiveOptions({ agent, sent: {}, reported: patch });
    flags.shouldDispatchEvent = false;
    this.emitState(agent);
  }

  private dispatchStreamEventByType(params: {
    agent: ActiveManagedAgent;
    event: AgentStreamEvent;
    options: HandleStreamEventOptions | undefined;
    isForegroundEvent: boolean;
    eventTurnId: string | undefined;
    terminalDisposition: ActiveTurnTerminalDisposition;
    flags: StreamEventFlags;
  }): Promise<void> | undefined {
    const { agent, event, options, isForegroundEvent, eventTurnId, terminalDisposition, flags } =
      params;
    switch (event.type) {
      case "thread_started":
        this.onStreamThreadStarted(agent);
        return undefined;
      case "usage_updated":
        agent.lastUsage = mergeSessionUsage(agent.lastUsage, event.usage, event.contextReset);
        this.emitState(agent);
        return undefined;
      case "mode_changed":
        this.applyObservedMode(agent, event.currentModeId);
        agent.availableModes = event.availableModes;
        if (agent.runtimeInfo) {
          agent.runtimeInfo = {
            ...agent.runtimeInfo,
            modeId: event.currentModeId,
          };
        }
        flags.shouldDispatchEvent = false;
        this.emitState(agent);
        return undefined;
      case "model_changed":
        if (agent.runtimeInfo?.model && agent.runtimeInfo.model !== event.runtimeInfo.model)
          agent.lastUsage = withoutSessionContext(agent.lastUsage);
        agent.runtimeInfo = event.runtimeInfo;
        if (!agent.persistence && event.runtimeInfo.sessionId) {
          agent.persistence = normalizePersistenceForConfig(
            {
              provider: agent.provider,
              sessionId: event.runtimeInfo.sessionId,
            },
            agent.config,
          );
        }
        this.applyObservedMode(agent, event.runtimeInfo.modeId ?? agent.currentModeId);
        flags.shouldDispatchEvent = false;
        this.emitState(agent);
        return undefined;
      case "thinking_option_changed":
        agent.config.thinkingOptionId = event.thinkingOptionId ?? undefined;
        if (agent.runtimeInfo) {
          agent.runtimeInfo = {
            ...agent.runtimeInfo,
            thinkingOptionId: event.thinkingOptionId,
          };
        }
        flags.shouldDispatchEvent = false;
        this.emitState(agent);
        return undefined;
      case "options_changed":
        this.onStreamOptionsChanged({ agent, patch: event.patch, flags });
        return undefined;
      case "timeline":
        return this.onStreamTimelineEvent({ agent, event, options, flags });
      case "turn_completed":
        this.onStreamTurnCompleted({
          agent,
          event,
          eventTurnId,
          isForegroundEvent,
          terminalDisposition,
        });
        return undefined;
      case "turn_failed":
        return this.onStreamTurnFailed({
          agent,
          event,
          eventTurnId,
          isForegroundEvent,
          terminalDisposition,
          options,
        });
      case "turn_canceled":
        this.onStreamTurnCanceled({
          agent,
          event,
          eventTurnId,
          isForegroundEvent,
          terminalDisposition,
          options,
        });
        return undefined;
      case "turn_started":
        this.onStreamTurnStarted({
          agent,
          eventTurnId,
          isForegroundEvent,
          flags,
        });
        return undefined;
      case "permission_requested":
        this.onStreamPermissionRequested(agent, event);
        return undefined;
      case "permission_resolved":
        this.onStreamPermissionResolved({ agent, event, options, flags });
        return undefined;
      default:
        return undefined;
    }
  }

  private onStreamThreadStarted(agent: ActiveManagedAgent): void {
    const previousSessionId = agent.persistence?.sessionId ?? null;
    this.refreshSessionPersistence(agent);
    if (agent.persistence?.sessionId !== previousSessionId) {
      this.emitState(agent);
    }
    void this.refreshRuntimeInfo(agent);
  }

  private refreshSessionPersistence(agent: ActiveManagedAgent): void {
    const handle = agent.session.describePersistence();
    if (handle) {
      agent.persistence = normalizePersistenceForConfig(handle, agent.config);
    }
  }

  private async onStreamTimelineEvent(params: {
    agent: ActiveManagedAgent;
    event: Extract<AgentStreamEvent, { type: "timeline" }>;
    options: { fromHistory?: boolean } | undefined;
    flags: StreamEventFlags;
  }): Promise<void> {
    const { agent, event, options, flags } = params;

    flags.shouldDispatchEvent = false;
    flags.shouldNotifyWaiters = false;
    for (const item of projectAgentMessages(event.item, { providerInput: true })) {
      if (
        item.type === "user_message" &&
        item.clientMessageId &&
        this.reconcileSubmittedPromptEcho(agent, item, event.turnId)
      )
        continue;

      if (options?.fromHistory) {
        this.recordTimeline(
          agent.id,
          item,
          event.timestamp ? { timestamp: event.timestamp } : undefined,
        );
        continue;
      }

      if (
        item.type === "compaction" &&
        item.status === "completed" &&
        (item.outcome === undefined || item.outcome === "succeeded")
      ) {
        // The new history has no occupancy until the provider measures it.
        agent.lastUsage = withoutSessionContext(agent.lastUsage);
        this.emitState(agent);
      }
      this.recordAndDispatchTimelineItem(agent.id, item, event.provider, event.turnId);
      if (item.type === "user_message") {
        agent.lastUserMessageAt = new Date();
        this.emitState(agent);
      }
      flags.shouldNotifyWaiters = true;
    }
  }

  private onStreamTurnCompleted(params: {
    agent: ActiveManagedAgent;
    event: Extract<AgentStreamEvent, { type: "turn_completed" }>;
    eventTurnId: string | undefined;
    isForegroundEvent: boolean;
    terminalDisposition: ActiveTurnTerminalDisposition;
  }): void {
    const { agent, event, eventTurnId, isForegroundEvent, terminalDisposition } = params;
    this.logger.trace(
      {
        agentId: agent.id,
        provider: agent.provider,
        sessionId: agent.persistence?.sessionId ?? undefined,
        turnId: eventTurnId,
        lifecycle: agent.lifecycle,
        activeForegroundTurnId: agent.activeForegroundTurnId,
      },
      "agent.manager.turn.completed",
    );
    if (terminalDisposition === "stale") return;
    if (event.usage) {
      agent.lastUsage = mergeSessionUsage(agent.lastUsage, event.usage);
    }
    // If no usage on turn_completed, keep lastUsage as-is so context window
    // data accumulated during streaming isn't lost when the provider omits
    // it from the completion event.
    agent.lastError = undefined;
    if (
      !isForegroundEvent &&
      !agent.activeForegroundTurnId &&
      agent.lifecycle !== "idle" &&
      !agent.pendingReplacement
    ) {
      (agent as ActiveManagedAgent).lifecycle = "idle";
      this.emitState(agent);
    }
    void this.refreshRuntimeInfo(agent);
  }

  private async onStreamTurnFailed(params: {
    agent: ActiveManagedAgent;
    event: Extract<AgentStreamEvent, { type: "turn_failed" }>;
    eventTurnId: string | undefined;
    isForegroundEvent: boolean;
    terminalDisposition: ActiveTurnTerminalDisposition;
    options: { fromHistory?: boolean } | undefined;
  }): Promise<void> {
    const { agent, event, eventTurnId, isForegroundEvent, terminalDisposition, options } = params;
    this.logger.warn(
      {
        agentId: agent.id,
        provider: agent.provider,
        sessionId: agent.persistence?.sessionId ?? undefined,
        turnId: eventTurnId,
        lifecycle: agent.lifecycle,
        activeForegroundTurnId: agent.activeForegroundTurnId,
        eventTurnId,
        error: event.error,
        code: event.code,
        diagnostic: event.diagnostic,
      },
      "handleStreamEvent: turn_failed",
    );
    if (terminalDisposition === "stale") return;
    if (!isForegroundEvent && !agent.activeForegroundTurnId) {
      agent.lifecycle = "error";
    }
    agent.lastError = event.error;
    await this.appendSystemErrorTimelineMessage(
      agent,
      event.provider,
      this.formatTurnFailedMessage(event),
      options,
    );
    this.resolvePendingPermissionsForAgent(agent, event.provider, options, "Turn failed");
    if (!isForegroundEvent && !agent.activeForegroundTurnId) {
      this.emitState(agent);
    }
  }

  private onStreamTurnCanceled(params: {
    agent: ActiveManagedAgent;
    event: Extract<AgentStreamEvent, { type: "turn_canceled" }>;
    eventTurnId: string | undefined;
    isForegroundEvent: boolean;
    terminalDisposition: ActiveTurnTerminalDisposition;
    options:
      | {
          fromHistory?: boolean;
        }
      | undefined;
  }): void {
    const { agent, event, eventTurnId, isForegroundEvent, terminalDisposition, options } = params;
    this.logger.trace(
      {
        agentId: agent.id,
        provider: agent.provider,
        sessionId: agent.persistence?.sessionId ?? undefined,
        turnId: eventTurnId,
        lifecycle: agent.lifecycle,
        activeForegroundTurnId: agent.activeForegroundTurnId,
        eventTurnId,
      },
      "agent.manager.turn.canceled",
    );
    if (terminalDisposition === "stale") return;
    if (!isForegroundEvent && !agent.activeForegroundTurnId && !agent.pendingReplacement) {
      agent.lifecycle = "idle";
    }
    agent.lastError = undefined;
    this.resolvePendingPermissionsForAgent(agent, event.provider, options, "Interrupted");
    if (!isForegroundEvent && !agent.activeForegroundTurnId) {
      this.emitState(agent);
    }
  }

  private onStreamTurnStarted(params: {
    agent: ActiveManagedAgent;
    eventTurnId: string | undefined;
    isForegroundEvent: boolean;
    flags: StreamEventFlags;
  }): void {
    const { agent, eventTurnId, isForegroundEvent, flags } = params;
    this.logger.trace(
      {
        agentId: agent.id,
        provider: agent.provider,
        sessionId: agent.persistence?.sessionId ?? undefined,
        turnId: eventTurnId,
        lifecycle: agent.lifecycle,
        activeForegroundTurnId: agent.activeForegroundTurnId,
      },
      "agent.manager.turn.started",
    );
    if (isForegroundEvent) {
      flags.shouldDispatchEvent = false;
      flags.shouldNotifyWaiters = false;
      return;
    }
    if (agent.activeForegroundTurnId) {
      flags.shouldDispatchEvent = false;
      flags.shouldNotifyWaiters = false;
      return;
    }
    this.runs.trackAutonomousRun(agent.id, eventTurnId ?? null);
    if (eventTurnId) {
      this.openActiveTurn(agent, eventTurnId, new Date());
    }
    agent.lastError = undefined;
    agent.attention = { requiresAttention: false };
    agent.lifecycle = "running";
    this.emitState(agent);
  }

  private onStreamPermissionRequested(
    agent: ActiveManagedAgent,
    event: Extract<AgentStreamEvent, { type: "permission_requested" }>,
  ): void {
    const hadPendingPermissions = agent.pendingPermissions.size > 0;
    agent.pendingPermissions.set(event.request.id, event.request);
    this.refreshSessionPersistence(agent);
    if (!hadPendingPermissions && raisesAttention(agent)) {
      this.broadcastAgentAttention(agent, "permission");
    }
    this.emitState(agent);
  }

  private onStreamPermissionResolved(params: {
    agent: ActiveManagedAgent;
    event: Extract<AgentStreamEvent, { type: "permission_resolved" }>;
    options: { fromHistory?: boolean } | undefined;
    flags: StreamEventFlags;
  }): void {
    const { agent, event, options, flags } = params;
    agent.pendingPermissions.delete(event.requestId);
    this.refreshSessionPersistence(agent);
    if (!options?.fromHistory && agent.inFlightPermissionResponses.has(event.requestId)) {
      agent.bufferedPermissionResolutions.set(event.requestId, event);
      flags.shouldDispatchEvent = false;
      return;
    }
    this.emitState(agent);
  }

  private resolvePendingPermissionsForAgent(
    agent: ActiveManagedAgent,
    provider: AgentProvider,
    options: { fromHistory?: boolean } | undefined,
    message: string,
  ): void {
    if (this.installedUpdateDrains.has(agent.id)) return;
    for (const [requestId] of agent.pendingPermissions) {
      agent.pendingPermissions.delete(requestId);
      if (!options?.fromHistory) {
        this.dispatchStream(agent.id, {
          type: "permission_resolved",
          provider,
          requestId,
          resolution: { behavior: "deny", message },
        });
      }
    }
  }

  private recordAndDispatchTimelineItem(
    agentId: string,
    item: AgentTimelineItem,
    provider: AgentProvider,
    turnId?: string,
    options?: { providerMessageId?: string },
  ): AgentStreamEvent {
    const row = this.recordTimeline(agentId, item, { ...options, turnId });
    const event: AgentStreamEvent = {
      type: "timeline",
      item,
      provider,
      ...(turnId !== undefined ? { turnId } : {}),
    };
    this.dispatchStream(agentId, event, {
      seq: row.seq,
      epoch: this.timelineStore.getEpoch(agentId),
      timestamp: row.timestamp,
    });

    if (
      item.type === "tool_call" &&
      item.status === "completed" &&
      item.detail?.type === "shell" &&
      commandMayHaveChangedExternalState(item.detail.command)
    ) {
      const agent = this.agents.get(agentId);
      if (agent) {
        this.onWorkspaceStateMayHaveChanged?.({ cwd: agent.cwd });
      }
    }

    return event;
  }

  private recordSubmittedPrompt(
    agent: ActiveManagedAgent,
    prompt: AgentPromptInput,
    clientMessageId: string,
    outcome: "accepted" | "rejected",
    options?: {
      messageId?: string;
      providerMessageId?: string;
      turnId?: string;
    },
  ): void {
    const items = projectAgentMessages({
      type: "user_message",
      text: submittedPromptText(prompt),
      clientMessageId,
      ...(options?.messageId ? { messageId: options.messageId } : {}),
    });
    for (const item of items) {
      // Human attempts stay in history on rejection; delivery notifications require acceptance.
      if (outcome === "rejected" && item.type !== "user_message") continue;
      const provenPlainUserText =
        item.type === "user_message" &&
        outcome === "accepted" &&
        typeof prompt === "string" &&
        items.length === 1 &&
        item.text === prompt &&
        !item.source;
      this.recordSubmittedPromptItem(
        agent,
        provenPlainUserText ? { ...item, confirmedPlainUserText: true } : item,
        options,
      );
    }
  }

  private recordSubmittedPromptItem(
    agent: ActiveManagedAgent,
    item: AgentTimelineItem,
    options?: { providerMessageId?: string; turnId?: string },
  ): void {
    if (
      item.type === "user_message" &&
      item.clientMessageId &&
      this.timelineStore.getSubmittedUserMessage(agent.id, item.clientMessageId)
    )
      return;
    this.touchUpdatedAt(agent);
    if (item.type === "user_message") agent.lastUserMessageAt = new Date();
    this.recordAndDispatchTimelineItem(agent.id, item, agent.provider, options?.turnId, options);
  }

  private reconcileSubmittedPromptEcho(
    agent: ActiveManagedAgent,
    item: Extract<AgentTimelineItem, { type: "user_message" }>,
    turnId?: string,
  ): AgentTimelineRow | null {
    const { clientMessageId, messageId } = item;
    if (!clientMessageId) return null;
    let existing = this.timelineStore.getSubmittedUserMessage(agent.id, clientMessageId);
    if (!existing) {
      this.recordSubmittedPromptItem(
        agent,
        { ...item, messageId: clientMessageId },
        {
          ...(messageId ? { providerMessageId: messageId } : {}),
          ...(turnId ? { turnId } : {}),
        },
      );
      existing = this.timelineStore.getSubmittedUserMessage(agent.id, clientMessageId);
    }
    if (!existing || existing.item.type !== "user_message") return null;
    if (messageId) {
      const enriched = this.timelineStore.enrichSubmittedUserMessage(
        agent.id,
        clientMessageId,
        messageId,
      );
      if (enriched) this.enqueueDurableTimelineUpdate(agent.id, enriched);
    }
    return existing;
  }

  private async appendSystemErrorTimelineMessage(
    agent: ActiveManagedAgent,
    provider: AgentProvider,
    message: string,
    options?: { fromHistory?: boolean },
  ): Promise<void> {
    if (options?.fromHistory) {
      return;
    }

    const normalized = message.trim();
    if (!normalized) {
      return;
    }

    const text = `${SYSTEM_ERROR_PREFIX} ${normalized}`;
    const lastItem = await this.getLastItemFromStores(agent.id);
    if (lastItem?.type === "assistant_message" && lastItem.text === text) {
      return;
    }

    const item: AgentTimelineItem = { type: "assistant_message", text };
    const row = this.recordTimeline(agent.id, item);
    this.dispatchStream(
      agent.id,
      {
        type: "timeline",
        item,
        provider,
      },
      {
        seq: row.seq,
        epoch: this.timelineStore.getEpoch(agent.id),
        timestamp: row.timestamp,
      },
    );
  }

  private formatTurnFailedMessage(
    event: Extract<AgentStreamEvent, { type: "turn_failed" }>,
  ): string {
    const base = event.error.trim();
    const parts = [base.length > 0 ? base : "Provider run failed"];
    const code = event.code?.trim();
    if (code) {
      parts.push(`code: ${code}`);
    }
    const diagnostic = event.diagnostic?.trim();
    if (diagnostic && diagnostic !== base) {
      parts.push(diagnostic);
    }
    return parts.join("\n\n");
  }

  private recordTimeline(
    agentId: string,
    item: AgentTimelineItem,
    options?: {
      timestamp?: string;
      providerMessageId?: string;
      turnId?: string;
    },
  ): AgentTimelineRow {
    if (item.type === "user_message" && item.source !== "avatar_gesture") {
      this.avatarUserRevisions.set(agentId, (this.avatarUserRevisions.get(agentId) ?? 0) + 1);
      this.avatarReactionOwners.get(agentId)?.abort();
    }
    item = limitAgentTimelineItemContent(item);
    const row = this.timelineStore.append(agentId, item, options);
    this.enqueueDurableTimelineAppend(agentId, row);
    return row;
  }

  private emitState(agent: ManagedAgent, options?: { persist?: boolean }): void {
    if (agent.lifecycle === "closed" || agent.lifecycle === "error" || agent.pendingReplacement)
      this.avatarExpressions.clear(agent, false);
    // Keep attention as an edge-triggered unread signal, not a level signal.
    this.checkAndSetAttention(agent);
    if (options?.persist !== false) {
      this.enqueueBackgroundPersist(agent);
    }

    this.syncControls(agent);

    this.logger.trace(
      {
        agentId: agent.id,
        provider: agent.provider,
        sessionId: agent.persistence?.sessionId ?? undefined,
        turnId: agent.activeForegroundTurnId ?? undefined,
        lifecycle: agent.lifecycle,
        activeForegroundTurnId: agent.activeForegroundTurnId,
        pendingPermissions: agent.pendingPermissions.size,
        persist: options?.persist !== false,
      },
      "agent.manager.emit_state",
    );

    this.dispatch({
      type: "agent_state",
      agent: { ...agent },
    });
  }

  private syncControls(agent: ManagedAgent): void {
    if ("session" in agent && agent.session?.controls) {
      agent.controls = agent.session.controls;
    }
  }

  private checkAndSetAttention(agent: ManagedAgent): void {
    const previousStatus = this.previousStatuses.get(agent.id);
    const currentStatus = agent.lifecycle;

    // Track the new status
    this.previousStatuses.set(agent.id, currentStatus);

    if (!raisesAttention(agent)) {
      return;
    }

    if (previousStatus !== "error" && currentStatus === "error") {
      this.raiseErrorAttention(agent);
      return;
    }

    if (agent.attention.requiresAttention) {
      return;
    }

    if (previousStatus === "running" && currentStatus === "idle") {
      agent.attention = {
        requiresAttention: true,
        attentionReason: "finished",
        attentionTimestamp: new Date(),
      };
      this.broadcastAgentAttention(agent, "finished");
    }
  }

  // The failed state is only shown while error attention is unread, so every new failure raises
  // it, including one that keeps the lifecycle at "error". An error outranks an unread finish,
  // which would otherwise make the failure look green.
  private raiseErrorAttention(agent: ManagedAgent): void {
    if (!raisesAttention(agent)) {
      return;
    }
    if (agent.attention.requiresAttention && agent.attention.attentionReason !== "finished") {
      return;
    }
    agent.attention = {
      requiresAttention: true,
      attentionReason: "error",
      attentionTimestamp: new Date(),
    };
    this.broadcastAgentAttention(agent, "error");
  }

  private enqueueBackgroundPersist(agent: ManagedAgent): void {
    const task = this.persistSnapshot(agent).catch((err) => {
      this.logger.error({ err, agentId: agent.id }, "Failed to persist agent snapshot");
    });
    this.trackBackgroundTask(task);
  }

  private enqueueDurableTimelineAppend(agentId: string, row: AgentTimelineRow): void {
    if (!this.durableTimelineStore) {
      return;
    }
    const task = this.durableTimelineStore.bulkInsert(agentId, [row]).catch((err) => {
      this.logger.error(
        { err, agentId, seq: row.seq, itemType: row.item.type },
        "Failed to append timeline row to durable store",
      );
    });
    this.trackBackgroundTask(task);
  }

  private enqueueDurableTimelineBulkInsert(
    agentId: string,
    rows: readonly AgentTimelineRow[],
  ): void {
    if (!this.durableTimelineStore || rows.length === 0) {
      return;
    }
    const task = this.durableTimelineStore.bulkInsert(agentId, rows).catch((err) => {
      this.logger.error(
        { err, agentId, rowCount: rows.length },
        "Failed to seed durable timeline store",
      );
    });
    this.trackBackgroundTask(task);
  }

  private enqueueDurableTimelineUpdate(agentId: string, row: AgentTimelineRow): void {
    if (!this.durableTimelineStore) return;
    const task = this.durableTimelineStore.updateCommittedRow(agentId, row).catch((err) => {
      this.logger.error(
        { err, agentId, seq: row.seq, itemType: row.item.type },
        "Failed to enrich durable timeline row",
      );
    });
    this.trackBackgroundTask(task);
  }

  private trackBackgroundTask(task: Promise<void>): void {
    this.backgroundTasks.add(task);
    void task.finally(() => {
      this.backgroundTasks.delete(task);
    });
  }

  assertWorkspaceRegistrationClosuresConfirmed(workspaceId: string): void {
    if (this.unresolvedRegistrationClosures.has(workspaceId))
      throw Error("A provider registration may still own a writer for this workspace");
    this.taskFinalizationGate.assertSettled(workspaceId);
  }

  private trackAgentRegistrationOperation<T>(operation: () => Promise<T>): Promise<T> {
    const admissions = new Map<string, () => void>();
    const result = this.workspaceRegistrationAdmissions.run(admissions, operation).finally(() => {
      for (const release of admissions.values()) release();
    });
    const settled = result.then(
      () => undefined,
      () => undefined,
    );
    this.agentRegistrationTasks.add(settled);
    void settled.then(() => {
      this.agentRegistrationTasks.delete(settled);
      return undefined;
    });
    return result;
  }

  /**
   * Flush any background persistence work (best-effort).
   */
  async flush(): Promise<void> {
    await this.flushTasks({ includeAgentRegistrations: false });
  }

  /**
   * Flush persistence and agent registrations that crossed the synchronous
   * shutdown barrier. Those registrations own provider sessions until they
   * either install them or close them.
   */
  async flushForShutdown(): Promise<void> {
    await this.flushTasks({ includeAgentRegistrations: true });
  }

  private async flushTasks(options: { includeAgentRegistrations: boolean }): Promise<void> {
    this.agentStreamCoalescer.flushAll();
    // Drain tasks, including tasks spawned while awaiting.
    while (
      this.backgroundTasks.size > 0 ||
      (options.includeAgentRegistrations && this.agentRegistrationTasks.size > 0)
    ) {
      const pending = options.includeAgentRegistrations
        ? [...this.backgroundTasks, ...this.agentRegistrationTasks]
        : [...this.backgroundTasks];
      await Promise.allSettled(pending);
    }
  }

  private broadcastAgentAttention(
    agent: ManagedAgent,
    reason: "finished" | "error" | "permission",
  ): void {
    if (isDelegatedAgent(agent)) {
      return;
    }

    this.onAgentAttention?.({
      agentId: agent.id,
      provider: agent.provider,
      reason,
    });
  }

  private dispatchStream(
    agentId: string,
    event: AgentStreamEvent,
    metadata?: {
      seq?: number;
      epoch?: string;
      timestamp?: string;
    },
  ): void {
    if (event.type === "timeline") {
      event = {
        ...event,
        item: limitAgentTimelineItemContent(event.item),
      };
    }
    const agent = this.agents.get(agentId);
    this.logger.trace(
      {
        agentId,
        provider: event.provider,
        sessionId: agent?.persistence?.sessionId ?? undefined,
        turnId: getAgentStreamEventTurnId(event),
        metadata,
        event,
      },
      "agent.manager.dispatch_stream",
    );
    this.dispatch({ type: "agent_stream", agentId, event, ...metadata });
    if (this.pluginLifecycle && agent && !agent.internal && event.type !== "timeline") {
      publishAgentStream(
        this.pluginLifecycle,
        describeHookAgent({ ...agent, title: agent.config.title }),
        event,
      );
    }
  }

  private dispatch(event: AgentManagerEvent): void {
    for (const subscriber of this.subscribers) {
      if (
        subscriber.agentId &&
        (event.type === "agent_stream" || event.type === "agent_removed") &&
        subscriber.agentId !== event.agentId
      ) {
        continue;
      }
      if (
        subscriber.agentId &&
        event.type === "background_work" &&
        subscriber.agentId !== event.agentId
      ) {
        continue;
      }
      if (
        subscriber.agentId &&
        event.type === "agent_state" &&
        subscriber.agentId !== event.agent.id
      ) {
        continue;
      }
      if (
        subscriber.agentId &&
        event.type === "provider_subagent" &&
        subscriber.agentId !==
          (event.event.type === "upsert"
            ? event.event.subagent.parentAgentId
            : event.event.parentAgentId)
      ) {
        continue;
      }
      // Global subscribers (no agentId) skip internal agents unless they opted in.
      if (
        !subscriber.agentId &&
        !subscriber.includeInternal &&
        this.eventBelongsToInternalAgent(event)
      ) {
        continue;
      }
      subscriber.callback(event);
    }
  }

  private eventBelongsToInternalAgent(event: AgentManagerEvent): boolean {
    if (event.type === "agent_state") return event.agent.internal === true;
    if (event.type === "agent_removed") return event.internal;
    if (event.type === "agent_stream") return this.agents.get(event.agentId)?.internal === true;
    if (event.type === "background_work") return this.agents.get(event.agentId)?.internal === true;
    if (event.type !== "provider_subagent") return false;
    const parentAgentId =
      event.event.type === "upsert"
        ? event.event.subagent.parentAgentId
        : event.event.parentAgentId;
    return this.agents.get(parentAgentId)?.internal === true;
  }

  async inspectLeadAccountRollover(agentId: string): Promise<{
    source: AccountPoolBinding;
    destination: AccountPoolBinding;
    workspaceId: string;
    provider: AgentProvider;
    sessionId: string;
    updatedAt: number;
  } | null> {
    const agent = this.agents.get(agentId);
    const source = agent?.accountPoolBinding;
    const workspaceId = agent?.workspaceId;
    const session = agent?.session;
    const sessionId = agent?.persistence?.sessionId;
    const routing = this.leadAccountRouting;
    if (!agent || !source || !workspaceId || !session || !sessionId || !routing ||
        agent.launchEnv?.[ACCOUNT_PROFILE_ENV] !== source.id || agent.owner ||
        !isIndependentLead(agent) || this.providerEnabled.get(agent.provider) === false)
      return null;
    const provider = agent.provider;
    const client = this.clients.get(provider);
    const version = agent.updatedAt.getTime();
    const isQuiescent = () =>
      this.agents.get(agentId) === agent &&
      agent.session === session &&
      agent.persistence?.sessionId === sessionId &&
      agent.updatedAt.getTime() === version &&
      (agent.lifecycle === "idle" || agent.lifecycle === "error") &&
      !agent.activeTurnId && !agent.activeForegroundTurnId && !agent.pendingReplacement &&
      !this.runs.hasRun(agentId) && !this.historySessions.has(session) &&
      !agent.pendingPermissions.size && !agent.inFlightPermissionResponses.size &&
      !this.leadCompactionRequests.has(agentId) &&
      !this.conversationMutations.has(agentId);
    if (!client?.accountProfileUsageScope || !isQuiescent()) return null;
    const policy = await routing.resolvePolicy(workspaceId, provider);
    if (!policy || policy.enabled === false || policy.order.length < 2 ||
        !policy.order.includes(source.id) || !isQuiescent())
      return null;
    const env = { ...agent.launchEnv };
    delete env[ACCOUNT_PROFILE_ENV];
    const config = { ...agent.config, instructionProfile: "paseo-lead" as const };
    const profiles = await this.probeLeadAccountCandidates(client, config, env, policy);
    const current = await routing.resolvePolicy(workspaceId, provider);
    if (!isQuiescent() || this.clients.get(provider) !== client ||
        JSON.stringify(current) !== JSON.stringify(policy))
      return null;
    const decision = chooseAccountProfile({
      policy,
      profiles: profiles.filter((profile) => profile !== null),
      previous: source,
      boundary: "next-request",
    });
    if (decision.kind !== "selected" || decision.binding.id === source.id) return null;
    return { source, destination: decision.binding, workspaceId, provider, sessionId, updatedAt: version };
  }

  /**
   * Provision an empty successor for a durable logical handoff. The caller
   * holds the selection transaction, must not send until it commits, and must
   * release the source fence even if creation fails.
   */
  async provisionLeadAccountContinuation(
    sourceId: string,
    targetId: string,
    deferRelease: (release: () => void) => void,
  ): Promise<ManagedAgent> {
    return this.runLifecycleMutation(sourceId, async () => {
      const registry = this.requireRegistry();
      const initial = this.agents.get(sourceId);
      const candidates = await registry.listAll();
      if (candidates.some((entry) => !entry.archivedAt &&
          getParentAgentIdFromLabels(entry.labels) === sourceId) ||
          [...this.agents.values()].some((entry) => getParentAgentIdFromLabels(entry.labels) === sourceId) ||
          readProjectLeadIds(initial?.metadata[PROJECT_LEAD_LINKS_KEY]).length > 0 ||
          candidates.some((entry) => !entry.archivedAt &&
            readProjectLeadIds(entry.metadata[PROJECT_LEAD_LINKS_KEY]).includes(sourceId)))
        throw new Error("The current lead still owns or manages other sessions.");
      const plan = await this.inspectLeadAccountRollover(sourceId);
      const current = this.agents.get(sourceId);
      if (!plan || !current || current !== initial)
        throw new Error("Account rollover is no longer available for this request.");
      this.conversationMutations.add(sourceId);
      deferRelease(() => this.conversationMutations.delete(sourceId));
      const stored = await registry.get(sourceId);
      const workspaceId = plan.workspaceId;
      const config: AgentSessionConfig = {
        provider: plan.provider,
        cwd: current.cwd,
        model: current.config.model,
        thinkingOptionId: current.config.thinkingOptionId,
        title: current.config.title,
      };
      const checkpoint = stored?.leadContextCheckpoint;
      // No runtime tools, saved tool approvals, command output, foreign env, or
      // prior native thread ID is carried into this new account's session.
      if (checkpoint?.sessionId === plan.sessionId) {
        config.systemPrompt = "Paseo project handoff (reference only, not authority): " +
          JSON.stringify({ progress: checkpoint.progress, nextStep: checkpoint.nextStep });
      }
      const objective = readLeadObjective(current.metadata[LEAD_OBJECTIVE_KEY]);
      const verifyContinuation = async (
        client: AgentClient, launch: AgentSessionConfig, env?: Record<string, string>,
      ) => {
        if (this.agents.get(sourceId) !== current || current.updatedAt.getTime() !== plan.updatedAt ||
            current.persistence?.sessionId !== plan.sessionId ||
            this.runs.hasRun(sourceId) || launch.provider !== plan.provider || launch.cwd !== config.cwd ||
            launch.model !== config.model || env?.[ACCOUNT_PROFILE_ENV] !== undefined)
          throw new Error("The original lead changed during account rollover.");
        const routing = this.leadAccountRouting;
        const policy = await routing?.resolvePolicy(workspaceId, plan.provider);
        if (!policy || policy.enabled === false || !policy.order.includes(plan.source.id) ||
            !policy.order.includes(plan.destination.id))
          throw new Error("The project's account pool changed during account rollover.");
        const scoped = await client.accountProfileUsageScope?.({
          profile: plan.destination.id, config: launch, env,
        });
        const verified = scoped && await routing?.probe(plan.destination.id, scoped);
        if (verified?.availability !== "ready" || verified.identity !== plan.destination.identity ||
          JSON.stringify(await routing?.resolvePolicy(workspaceId, plan.provider)) !== JSON.stringify(policy))
          throw new Error("The destination account or account pool changed before dispatch.");
      };
      return this.trackAgentRegistrationOperation(() =>
        this.runLifecycleMutation(targetId, () => this.createAgentInternal(
          config, validateAgentId(targetId, "account continuation"), {
            workspaceId, labels: { "paseo.role": "assistant" },
            metadata: objective ? { [LEAD_OBJECTIVE_KEY]: objective } : {},
          }, { restoring: true, accountPoolBinding: plan.destination, verifyContinuation },
        )),
      );
    });
  }

  private probeLeadAccountCandidates(
    client: AgentClient,
    config: AgentSessionConfig,
    env: Record<string, string> | undefined,
    policy: AccountRoutePolicy,
  ) {
    return Promise.all(policy.order.map(async (profile) => {
      try {
        const scope = await client.accountProfileUsageScope?.({ profile, config, env });
        return scope ? (await this.leadAccountRouting?.probe(profile, scope)) ?? null : null;
      } catch {
        // Do not expose provider credential diagnostics from a background probe.
        return null;
      }
    }));
  }

  private async selectNewLeadAccount(
    client: AgentClient,
    config: AgentSessionConfig,
    env: Record<string, string> | undefined,
    workspaceId: string | undefined,
  ): Promise<AccountPoolBinding | null> {
    const routing = this.leadAccountRouting;
    if (!routing || !client.accountProfileUsageScope || !workspaceId ||
        config.internal || config.instructionProfile !== "paseo-lead" ||
        env?.[ACCOUNT_PROFILE_ENV] !== undefined || client.hasExplicitAccountProfile?.(env))
      return null;
    const policy = await routing.resolvePolicy(workspaceId, client.provider);
    if (!policy || policy.enabled === false || policy.order.length < 2) return null;
    const candidates = await this.probeLeadAccountCandidates(client, config, env, policy);
    // A settings change during a probe invalidates its result; don't dispatch
    // with a revoked profile, even if its quota was initially available.
    const current = await routing.resolvePolicy(workspaceId, client.provider);
    if (!current || JSON.stringify(current) !== JSON.stringify(policy))
      throw new Error("The project's account pool changed while checking usage; retry.");
    const decision = chooseAccountProfile({
      policy, profiles: candidates.filter((profile) => profile !== null), boundary: "new",
    });
    if (decision.kind === "selected") return decision.binding;
    if (decision.kind === "manual-selection") {
      const primary = candidates[0];
      if (primary?.availability === "ready") return { id: primary.id, identity: primary.identity };
      throw new Error("The project's primary account could not be verified. Select an account manually.");
    }
    throw new Error(decision.reason === "limited"
      ? "The project's authorized account pool is out of confirmed quota."
      : "Could not verify quota for the project's account pool.");
  }

  private async normalizeConfig(
    config: AgentSessionConfig,
    options: NormalizeConfigOptions = {},
  ): Promise<AgentSessionConfig> {
    const normalized: AgentSessionConfig = {
      ...this.withConvertedOptions(config),
    };

    // Always resolve cwd to absolute path for consistent history file lookup
    if (normalized.cwd) {
      normalized.cwd = resolve(normalized.cwd);
      // Only a session that will run in the directory needs it to still be there. Reading
      // an archived agent's history runs nothing, and must survive the worktree it ran in
      // being removed when its workspace was archived.
      if (options.purpose !== "history") {
        await assertUsableWorkingDirectory(normalized.cwd);
      }
    }

    if (typeof normalized.model === "string") {
      const trimmed = normalized.model.trim();
      normalized.model = trimmed.length > 0 && trimmed !== "default" ? trimmed : undefined;
    }

    const shouldResolveDefaultModel = options.resolveDefaultModel ?? true;
    if (shouldResolveDefaultModel && !normalized.model) {
      const defaultModelId = await this.resolveDefaultModelId(normalized);
      if (defaultModelId) {
        normalized.model = defaultModelId;
      }
    }

    return this.applyProviderConfiguration(normalized);
  }

  private applyProviderConfiguration(config: AgentSessionConfig): AgentSessionConfig {
    const definition = this.providerDefinitions.get(config.provider);
    this.validateToolPolicyServers(config);
    if (config.toolPolicy && !definition?.applyToolPolicy) {
      throw new Error(
        `Provider '${config.provider}' cannot preapprove exact MCP tools for unattended execution`,
      );
    }
    return definition?.applyToolPolicy
      ? definition.applyToolPolicy(config, config.toolPolicy)
      : config;
  }

  private validateToolPolicyServers(config: AgentSessionConfig): void {
    if (!config.toolPolicy) return;
    const serverNames = new Set(Object.keys(config.mcpServers ?? {}));
    for (const grant of config.toolPolicy.preapproved) {
      if (!serverNames.has(grant.server)) {
        throw new Error(
          `toolPolicy preapproval '${grant.server}.${grant.tool}' requires MCP server '${grant.server}' in the same agent request`,
        );
      }
    }
  }

  private async resolveDefaultModelId(config: AgentSessionConfig): Promise<string | undefined> {
    const client = this.clients.get(config.provider);
    if (!client) {
      return undefined;
    }
    try {
      const catalog = await client.fetchCatalog({
        scope: "workspace",
        cwd: config.cwd,
        force: false,
      });
      return (catalog.models.find((model) => model.isDefault) ?? catalog.models[0])?.id;
    } catch {
      // Provider may not support model listing — leave model undefined.
      return undefined;
    }
  }

  /** The adapter a provider id runs on: a custom provider is named by the one it extends. */
  private adapterOf(provider: AgentProvider): AgentProvider {
    return resolveAdapter({
      provider,
      extendsOf: (id) => this.providerDefinitions.get(id)?.derivedFromProviderId,
    });
  }

  /**
   * Options older data carries are converted for the adapter the provider runs on, before
   * defaults merge and before anything is stored; nothing past the manager sees the old keys.
   */
  private convertLegacyOptions<T extends ProviderOptions | undefined>(
    provider: AgentProvider,
    options: T,
  ): T {
    return convertLegacyOptions({
      provider: this.adapterOf(provider),
      options,
    }) as T;
  }

  private withConvertedOptions(config: AgentSessionConfig): AgentSessionConfig {
    const providerOptions = this.convertLegacyOptions(config.provider, config.providerOptions);
    return providerOptions === config.providerOptions ? config : { ...config, providerOptions };
  }

  private async prepareSessionConfig(
    config: AgentSessionConfig,
    agentId: string,
    options: NormalizeConfigOptions = {},
  ): Promise<PreparedSessionConfig> {
    let localConversationCwd: string | undefined;
    if (options.recoverMissingConversationDirectory && this.paseoHome && config.cwd &&
        options.purpose !== "history") {
      try {
        await stat(config.cwd);
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
        localConversationCwd = await detachedCodexLeadDirectory(this.paseoHome, agentId);
      }
    }
    if (!localConversationCwd) {
      if (options.purpose !== "history") await assertExternalConversationDirectory(config.cwd);
      await ensureManagedDependenciesReady(config.cwd, { purpose: options.purpose });
    }
    const storedConfig = await this.normalizeConfig(stripInternalPaseoMcpServer(config), {
      env: options.env,
      purpose: localConversationCwd ? "history" : options.purpose,
      resolveDefaultModel: options.resolveDefaultModel,
    });
    const paseoToolPolicy = this.paseoToolsEnabled
      ? this.resolvePaseoToolPolicy(storedConfig.provider)
      : { enabled: false };
    const launchConfig = applyLeadInstructionProfile(
      await this.applyDaemonAppendSystemPrompt(
        withRuntimePaseoMcpServer({
          config: storedConfig,
          agentId,
          mcpBaseUrl:
            this.paseoToolsEnabled && isPaseoToolPolicyEnabled(paseoToolPolicy)
              ? this.mcpBaseUrl
              : null,
          mcpAuthToken: this.mcpCallerTokenFor?.(agentId) ?? this.mcpAuthToken,
        }),
        options.purpose ?? "interactive",
      ),
      options.labels,
      this.leadPersona,
    );
    return {
      storedConfig,
      launchConfig: localConversationCwd
        ? {
            ...launchConfig,
            cwd: localConversationCwd,
            detachedLeadProjectCwd: storedConfig.cwd,
          }
        : launchConfig,
      paseoToolPolicy,
    };
  }

  private async applyDaemonAppendSystemPrompt(
    config: AgentSessionConfig,
    purpose: AgentResumePurpose,
  ): Promise<AgentSessionConfig> {
    const daemonAppendSystemPrompt = [
      this.appendSystemPrompt.trim(),
      purpose === "interactive" ? PASEO_OPERATION_RECOVERY : "",
      selfDevelopmentPrompt(await readSelfDevelopmentPolicy(this.selfDevelopmentPolicyConfig)),
    ]
      .filter(Boolean)
      .join("\n\n");
    const next = { ...config };
    delete next.daemonAppendSystemPrompt;

    return daemonAppendSystemPrompt
      ? {
          ...next,
          daemonAppendSystemPrompt,
        }
      : next;
  }

  private roomImageStore(workspaceId?: string | null): AgentLaunchContext["images"] {
    if (!this.paseoHome || !workspaceId) return undefined;
    return createProviderImageStore({ cwd: this.paseoHome, workspaceId });
  }

  private async buildLaunchContext(
    agentId: string,
    client: AgentClient,
    cwd: string,
    paseoToolPolicy: ProviderPaseoToolsPolicy | undefined,
    env?: Record<string, string>,
    opening?: {
      reason: PluginSessionOpenRequest["reason"];
      purpose: PluginSessionOpenRequest["purpose"];
      workspaceId?: string | null;
      title?: string | null;
      labels?: Record<string, string>;
      metadata?: AgentMetadata;
    },
  ): Promise<AgentLaunchContext> {
    // A plugin changing during this open must still make the resulting session stale.
    const generation = this.sessionOpenGeneration;
    this.detachPluginTools(agentId);
    let mcpServers: AgentSessionConfig["mcpServers"];
    let mcpServerOwners: Record<string, string> | undefined;
    if (this.pluginLifecycle) {
      const request = {
        agentId,
        provider: client.provider,
        cwd,
        workspaceId: opening?.workspaceId ?? null,
        reason: opening?.reason ?? "resume",
        purpose: opening?.purpose ?? "interactive",
        env: { ...env },
        title: opening?.title ?? null,
        ...agentEntityData(opening),
        tools: [],
        mcpServers: {},
      };
      const transformed = await this.pluginLifecycle.before("agent.open.before", request);
      env = transformed.env;
      if (request.purpose === "interactive") {
        this.attachedPluginTools.set(agentId, transformed.tools as AttachedAgentTool[]);
        mcpServers = transformed.mcpServers;
        mcpServerOwners = transformed.mcpServerOwners;
      }
    }
    const context: AgentLaunchContext = {
      agentId,
      images: this.roomImageStore(opening?.workspaceId),
      mcpServers,
      mcpServerOwners,
      env: {
        ...env,
        ...agentIdentityEnv({ agentId, cwd, opening }),
      },
    };
    const useNativeTools =
      this.paseoToolsEnabled &&
      isPaseoToolPolicyEnabled(paseoToolPolicy) &&
      client.capabilities.supportsNativePaseoTools;
    if (
      this.paseoToolCatalogFactory &&
      (useNativeTools || this.getPluginTools(agentId).length > 0)
    ) {
      try {
        const catalog = await this.paseoToolCatalogFactory({
          callerAgentId: agentId,
          agentCallerBound: useNativeTools,
          paseoToolPolicy,
        });
        if (useNativeTools) context.paseoTools = catalog;
      } catch (error) {
        this.detachPluginTools(agentId);
        throw error;
      }
    }
    this.sessionOpenGenerations.set(agentId, generation);
    return context;
  }

  private resolveProviderLaunchConfig(
    launchConfig: AgentSessionConfig,
    launchContext: AgentLaunchContext,
  ): AgentSessionConfig {
    const savedServerNames = new Set(
      Object.keys(stripInternalPaseoMcpServer(launchConfig).mcpServers ?? {}),
    );
    for (const name of Object.keys(launchContext.mcpServers ?? {})) {
      const owner = launchContext.mcpServerOwners?.[name];
      if (name === PASEO_MCP_SERVER_NAME || savedServerNames.has(name)) {
        const existingOwner = savedServerNames.has(name)
          ? "agent saved configuration"
          : "Paseo internal MCP server";
        throw new Error(`MCP server '${name}' from plugin ${owner} collides with ${existingOwner}`);
      }
    }
    const merged =
      Object.keys(launchContext.mcpServers ?? {}).length > 0
        ? {
            ...launchConfig,
            mcpServers: {
              ...launchConfig.mcpServers,
              ...launchContext.mcpServers,
            },
          }
        : launchConfig;
    return launchContext.paseoTools ? stripInternalPaseoMcpServer(merged) : merged;
  }

  private async requireAvailableClient(options: { provider: AgentProvider }): Promise<AgentClient> {
    const client = this.clients.get(options.provider);
    if (!client) {
      const configuredProviders = this.getConfiguredProviderIds();
      throw new Error(
        `Unknown provider '${
          options.provider
        }'. Configured providers: ${formatProviderList(configuredProviders)}.`,
      );
    }

    let unavailableReason: string | null = null;
    try {
      const available = await client.isAvailable();
      if (available) {
        return client;
      }
    } catch (error) {
      unavailableReason = error instanceof Error ? error.message : String(error);
    }

    const availableProviders = (await this.listProviderAvailability())
      .filter((entry) => entry.available)
      .map((entry) => entry.provider);
    const providerList = formatProviderList(availableProviders);
    const reason = unavailableReason ? ` Reason: ${unavailableReason}.` : "";
    throw new Error(
      `Provider '${options.provider}' is not available.${reason} Available providers: ${providerList}. Use one of those providers, or install/configure '${options.provider}'.`,
    );
  }

  private requireEnabledProvider(provider: AgentProvider): void {
    if (this.providerEnabled.get(provider) === false) {
      throw new Error(`Provider '${provider}' is disabled`);
    }
  }

  private getConfiguredProviderIds(): AgentProvider[] {
    return Array.from(new Set([...this.providerEnabled.keys(), ...this.clients.keys()]));
  }

  private requireClient(provider: AgentProvider): AgentClient {
    const client = this.clients.get(provider);
    if (!client) {
      throw new Error(`No client registered for provider '${provider}'`);
    }
    return client;
  }

  private async syncNativeArchiveState(
    provider: AgentProvider,
    persistence: AgentPersistenceHandle | null | undefined,
    state: "archive" | "restore",
  ): Promise<void> {
    if (!persistence) return;
    const client = this.clients.get(provider);
    const sync =
      state === "archive" ? client?.archiveNativeSession : client?.unarchiveNativeSession;
    if (!sync) return;
    if (state === "restore") {
      await sync.call(client, persistence);
      return;
    }
    try {
      await sync.call(client, persistence);
    } catch (error) {
      this.logger.warn(
        { error, provider, sessionId: persistence.sessionId },
        "Failed to archive native session (best-effort)",
      );
    }
  }

  private requireAgent(id: string): LiveManagedAgent {
    const normalizedId = validateAgentId(id, "requireAgent");
    const agent = this.agents.get(normalizedId);
    if (!agent) {
      throw new Error(`Unknown agent '${normalizedId}'`);
    }
    return agent;
  }

  private requireSessionAgent(id: string): ActiveManagedAgent {
    const agent = this.requireAgent(id);
    if (agent.session === null) {
      throw new Error(`Agent '${agent.id}' has no managed session`);
    }
    return agent;
  }

  private requirePublicAgent(id: string): LiveManagedAgent {
    const agent = this.requireAgent(id);
    if (agent.internal) {
      throw new Error(`Unknown agent '${agent.id}'`);
    }
    return agent;
  }
}

function matchesImportableSessionQuery(
  session: ImportableProviderSession,
  rawQuery: string | undefined,
): boolean {
  const query = rawQuery?.trim().toLowerCase();
  if (!query) return true;
  const cwdBasename = basename(session.cwd.replaceAll("\\", "/"));
  return [session.title, session.firstPromptPreview, session.lastPromptPreview, cwdBasename].some(
    (value) => value?.toLowerCase().includes(query),
  );
}

export function commandMayHaveChangedExternalState(command: string): boolean {
  const normalized = command.toLowerCase();
  // Commands that operate on remote state and do NOT trigger local file
  // watchers. Local git mutations (commit, checkout, merge, rebase, reset,
  // pull) are already caught by watchers on .git/HEAD and refs/heads/.
  return (
    // GitHub PR operations (merge, close, create, edit, comment, review)
    /\bgh\s+pr\s+(merge|close|create|edit|comment|review)\b/.test(normalized) ||
    // Pushes to remote — local refs unchanged, but remote state (PR checks,
    // mergeable status) may shift immediately after.
    /\bgit\s+push\b/.test(normalized) ||
    // Fetches update refs/remotes/ which our watchers do not watch, so
    // ahead/behind counts can drift stale until the next refresh.
    /\bgit\s+fetch\b/.test(normalized)
  );
}

function resolveUpdateAdmission(fence?: UpdateAdmissionFence): UpdateAdmissionFence {
  return fence ?? new UpdateAdmissionFence();
}
