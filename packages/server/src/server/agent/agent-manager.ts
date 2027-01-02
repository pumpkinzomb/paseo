import { pendingMcpReload } from "./mcp-restart.js";
import {
  managementRecord,
  automaticManagerTools,
  automaticSwitchDefaults,
} from "./session-role.js";
import { defaultAssistantSelection } from "../default-assistant/index.js";
import { isNotificationOnlyPrompt } from "./agent-messages/envelope.js";
import { promptAddressingAudience } from "./agent-messages/envelope.js";
import { createProviderImageStore } from "./providers/provider-image-output.js";
import {
  CascadeDeletePartialError,
  planCascadeDelete,
  type CascadeDeleteNode,
  type CascadeDeleteScope,
} from "./cascade-delete.js";
import { applyLeadInstructionProfile } from "./lead-instruction-profile.js";
import {
  readSelfDevelopmentPolicy,
  assertSelfDevelopmentCwd,
  selfDevelopmentPrompt,
} from "./self-development-policy.js";
import {
  ensureManagedDependenciesReady,
  needsManagedDependencyCheck,
} from "../../utils/managed-dependencies-ready.js";
import {
  LEAD_OBJECTIVE_KEY,
  parseLeadObjectiveCommand,
  readLeadObjective,
  updateLeadObjective,
  withLeadObjective,
} from "./lead-objective.js";
import {
  isSameUsageLaunch,
  type UsageLaunchIdentity,
  type UsageAccountLocator,
} from "./stored-usage-account.js";
import { UpdateAdmissionFence, UpdateBlocked, UpdateRuntimeVeto } from "../update-quiescence.js";
import {
  InstalledUpdateBackgroundInventory,
  InstalledUpdateRunDrain,
} from "./installed-update-run-drain.js";
import { agentDockerPath } from "./agent-docker-path.js";
import { PASEO_OPERATION_RECOVERY } from "./operation-recovery.js";
import { detachedCodexLeadDirectory } from "./providers/codex/lead-runtime.js";
import { ProjectLeadRequests, type ProjectLeadDirection } from "./project-lead-requests.js";
import { ACCOUNT_PROFILE_ENV } from "./account-profile.js";
import {
  chooseAccountProfile,
  type AccountPoolBinding,
  type AccountRoutePolicy,
  type AccountRouteProfile,
} from "./account-profile-router.js";
import {
  isActiveProjectAgent,
  isIndependentLead,
  PROJECT_LEAD_LINKS_KEY,
  readProjectLeadIds,
  readRemoteProjectLeads,
  REMOTE_PROJECT_LEADS_KEY,
  type RemoteProjectLead,
} from "@getpaseo/protocol/project-lead-links";
import {
  OWNER_PROJECT_LEAD_LINKS_KEY,
  planProjectLeadLink,
  readOwnerProjectLeadLinks,
  type ProjectLeadLinkChange,
} from "./project-lead-links.js";
import type { LeadMessageReaction } from "@getpaseo/protocol/message-reaction";
import {
  COMPACTION_KEY,
  CUSTOM_COMPACTION_KEY,
  paseoCheckpointCeiling,
  compactionSetting,
  reachedPaseoCompactionCeiling,
  canRetryAutomaticCompaction,
  type CompactionSample,
} from "./context-compaction-policy.js";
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
import type {
  AvatarExpressionCue,
  AvatarExpressionInput,
  AvatarPresenceInput,
} from "@getpaseo/protocol/avatar-expression";
import { AvatarExpressionRuntime } from "./avatar-expression.js";
import { setImmediate as yieldImmediate } from "node:timers/promises";
import type {
  AttachedAgentTool,
  PluginSessionsRuntime,
  SessionOpenAgentFacts,
  SessionOpenWireRequest,
} from "../plugins/agent-tools.js";
import { LaunchWrapUnsupportedError, ProviderOptionsValidationError } from "./provider-options.js";
import {
  inspectTaskArtifacts,
  removeTaskArtifacts,
  type TaskArtifactOwner,
  type AgentToolResult,
} from "@getpaseo/plugin/server";
import { WorkspaceTaskFinalizationGate } from "../workspace-task-finalization-gate.js";
import {
  captureStoredSessionContext,
  readStoredSessionContext,
  resumeContextConfig,
} from "./stored-session-context.js";
import { planNativeSessionDeletion } from "./native-session-deletion.js";
import {
  assertNativeTaskCascadeOwned,
  orderNativeTaskCleanup,
} from "./native-task-cleanup-plan.js";
import {
  deleteNativeSessionsBeforeRecords,
  type NativeDeletionReceipt,
} from "./native-session-deletion-transaction.js";
import type { RuntimeCleanupCandidate } from "./idle-runtime-cleanup/index.js";
import { AgentNotFoundError, ensureAgentLoaded } from "./agent-loading.js";
import {
  AgentModeUnavailableError,
  AgentTurnBusyError,
  AgentTurnChangedError,
} from "./agent-prompt.js";
import { TimelineProjection } from "./timeline-projection.js";
import { lastAssistantMessageText } from "./assistant-message.js";
import type { PluginLifecycle } from "../plugins/lifecycle/index.js";
import { describeHookAgent, publishAgentStream } from "../plugins/lifecycle/index.js";
import { applyRecordPatch } from "../record-patch.js";
import type {
  PluginSessionOpenCapabilities,
  PluginSessionOpenRequest,
} from "@getpaseo/plugin/server";
import { randomUUID } from "node:crypto";
import { basename, resolve } from "node:path";

import { access, stat } from "node:fs/promises";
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
import type { ProviderPaseoToolsPolicy } from "@getpaseo/protocol/provider-config";
import { z } from "zod";
import type { TerminalManager } from "../../terminal/terminal-manager.js";

import {
  AgentTurnStartCanceledError,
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
  type TimelineDelivery,
  type AgentMetric,
  type AgentUsage,
  type AgentRuntimeInfo,
  type ConversationRewindResult,
  type ImportedTimelineEntry,
  type ImportableProviderSession,
  type ListImportableSessionsOptions,
  type ProviderSwitchContextSummary,
  type ProviderSwitchTimelineItem,
  RewindAppliedError,
  RewindNotAppliedError,
} from "./agent-sdk-types.js";
import {
  buildArchivedAgentRecord,
  hasBlockingArchiveRequest,
  withArchivedQuestionsDismissed,
  type ArchivedStoredAgentRecord,
} from "./agent-archive.js";
import type { JsonValue, ProviderOptions, UploadedImage } from "@getpaseo/protocol/agent-types";
import { toStoredAgentRecord } from "./agent-projections.js";
import { sanitizeAgentMetrics, withModelMetric } from "./agent-metrics.js";
import {
  applyProviderOptionsPatch,
  exposeFeatureValuesToHook,
  convertLegacyOptions,
  convertLegacyClaudeUltracode,
  MalformedLegacyOptionError,
  resolveAdapter,
  foldHookFeatureValues,
  type ProviderOptionsPatch,
} from "./option-controls.js";
import { answerFromToolPolicy, inheritToolPolicy, preapprovedMcpTools } from "./tool-policy.js";
import { startAgentRun } from "./agent-prompt.js";
import {
  appendUniquePreviousSession,
  type SerializableAgentConfig,
  type StoredAgentRecord,
  type AgentStorage,
} from "./agent-storage.js";
import {
  buildProviderSwitchHandoff,
  HANDOFF_TAIL_LIMIT,
  prependHandoffAttachment,
  promptHasChatHistoryAttachment,
  renderProviderPromptText,
} from "./provider-switch/index.js";
import type { AgentOwner } from "./agent-owner.js";
import type {
  AgentTimelineFetchOptions,
  AgentTimelineFetchResult,
  AgentTimelineRow,
} from "./agent-timeline-store-types.js";
import {
  AgentTimeline,
  type DeliveryEvidence,
  type DeliveryKeys,
  type TimelineAppendResult,
  type TimelineCommit,
  type TimelineHead,
  type TimelinePrompts,
  type TimelineEntry,
  type TimelineIngestResult,
  type TimelineProviderSwitchIntent,
  type TimelineRetirementCommit,
  type TimelineRewindIntent,
  type TimelineScope,
} from "./timeline/index.js";
import {
  AGENT_STREAM_COALESCE_DEFAULT_WINDOW_MS,
  AgentStreamCoalescer,
} from "./agent-stream-coalescer.js";
import { limitAgentTimelineItemContent } from "./agent-timeline-content.js";
import {
  AgentRunState,
  type ForegroundPromptStart,
  type ForegroundTurnWaiter,
  type PendingForegroundRun,
  type SessionEvent,
} from "./agent-run-state.js";
import {
  invokeRewindCapability,
  RewindOutcomeUnknownError,
  type RewindMode,
} from "./rewind/rewind.js";
import {
  getNotificationOnlySourceAgentIds,
  parseAgentMessage,
  projectAgentMessages,
  type AgentPromptSource,
} from "./agent-messages/index.js";
import { isStaleProviderSessionError } from "./stale-provider-session-error.js";
import { DefaultProviderExecutableNotFoundError } from "./provider-launch-config.js";
import { AgentMcpTokenRegistry } from "./mcp-token-registry.js";
import {
  hasInternalPaseoMcpServer,
  PASEO_MCP_SERVER_NAME,
  stripInternalPaseoMcpServer,
  withRuntimePaseoMcpServer,
  bindNativePaseoCatalog,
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
  AgentBackgroundWorkStore,
  isDaemonBackgroundWorkItem,
  type AgentBackgroundWorkItem,
  type DaemonBackgroundWorkInput,
  type DaemonBackgroundWorkKey,
} from "./background-work/index.js";
import { countedBackgroundWork } from "@getpaseo/protocol/agent-state-bucket";
import { withTimeout } from "../../utils/promise-timeout.js";
import {
  buildConfigOverrides,
  buildSessionConfig,
  extractAttention,
} from "../persistence-hooks.js";

const RELOAD_SESSION_CLOSE_TIMEOUT_MS = 3_000;
const INTERRUPT_SESSION_TIMEOUT_MS = 15_000;
const FORCE_CAPABLE_STOP_INTERRUPT_TIMEOUT_MS = 30_000;
const FORCE_INTERRUPT_MIN_ELAPSED_MS = 2_000;
const FORCE_INTERRUPT_RESCUE_TIMEOUT_MS = 10_000;
const INTERRUPT_SETTLEMENT_TIMEOUT_MS = 2_000;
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

/** How settling an open rewind ended: nothing open, retired, abandoned unchanged, or still open. */
type RewindSettlement = "none" | "retired" | "abandoned" | "open";

interface ActiveStopCancellation {
  canForce: boolean;
  startedAt: number;
  forceRequested: boolean;
  forcePromise: Promise<void> | null;
  forceStarted: Promise<void>;
  notifyForceStarted: () => void;
  startForce: (() => Promise<void> | null) | null;
  resultPromise: Promise<AgentRunCancellationResult>;
}

function submittedPlainText(prompt: AgentPromptInput): string | null {
  if (typeof prompt === "string") return prompt;
  if (prompt.length !== 1) return null;
  const block = prompt[0];
  return block?.type === "text" && !("mimeType" in block) ? block.text : null;
}

// Compare the same display projection on both sides. Neko may have attached
// private context before dispatch, and avatar/objective context after it.
function projectedPlainText(text: string | null): string | null {
  if (text === null) return null;
  const items = projectAgentMessages({ type: "user_message", text });
  const item = items[0];
  return items.length === 1 && item?.type === "user_message" && !item.source ? item.text : null;
}
function isExactPlainSubmittedItem(
  item: AgentTimelineItem,
  confirmedPlain: boolean,
  plainPrompt: string | null,
): item is Extract<AgentTimelineItem, { type: "user_message" }> {
  return (
    confirmedPlain && item.type === "user_message" && !item.source && plainPrompt === item.text
  );
}

function submittedPromptText(prompt: AgentPromptInput): string {
  if (typeof prompt === "string") {
    return prompt;
  }
  if (!Array.isArray(prompt)) {
    return "";
  }
  return prompt
    .flatMap((block) => (block.type === "text" && !("mimeType" in block) ? [block.text] : []))
    .join("\n")
    .trim();
}

function toSerializableAgentConfig(config: AgentSessionConfig): SerializableAgentConfig {
  return {
    ...(config.modeId ? { modeId: config.modeId } : {}),
    ...(config.model ? { model: config.model } : {}),
    ...(config.thinkingOptionId ? { thinkingOptionId: config.thinkingOptionId } : {}),
    ...(config.providerOptions !== undefined ? { providerOptions: config.providerOptions } : {}),
    ...(config.toolPolicy ? { toolPolicy: structuredClone(config.toolPolicy) } : {}),
    ...(config.systemPrompt ? { systemPrompt: config.systemPrompt } : {}),
    ...(config.mcpServers ? { mcpServers: config.mcpServers } : {}),
  };
}

/** The session lists the modes it accepts. A mode it does not list can never succeed. */
function nextAgentUpdatedAt(previousMs: number) {
  const now = Date.now();
  return new Date(previousMs >= now ? previousMs + 1 : now);
}
function assertModeListed(params: {
  agent: Pick<ManagedAgent, "provider" | "availableModes" | "availableModesLoaded">;
  modeId: string;
  cause?: unknown;
}): void {
  const { agent, modeId, cause } = params;
  if (!agent.availableModesLoaded) return;
  if (agent.availableModes.length === 0) {
    const message =
      cause instanceof Error && cause.message
        ? cause.message
        : `${agent.provider} does not expose selectable modes`;
    throw new AgentModeUnavailableError(message, cause !== undefined ? { cause } : undefined);
  }
  if (agent.availableModes.some((mode) => mode.id === modeId)) return;
  const valid = agent.availableModes.map((mode) => mode.id).join(", ");
  throw new AgentModeUnavailableError(
    `Invalid mode "${modeId}" for ${agent.provider}. Valid modes are: ${valid}`,
    cause !== undefined ? { cause } : undefined,
  );
}

export class AgentManagerShuttingDownError extends Error {
  constructor() {
    super("Agent manager is shutting down");
    this.name = "AgentManagerShuttingDownError";
  }
}

/**
 * Thrown when a provider switch committed (the live agent is now on the target provider)
 * but starting the first turn on the new provider failed.
 */
export class AgentProviderSwitchStartError extends Error {
  constructor(
    readonly agent: ManagedAgent,
    cause: unknown,
  ) {
    super(cause instanceof Error ? cause.message : String(cause), { cause });
    this.name = "AgentProviderSwitchStartError";
  }
}

/** A provider switch named the provider the agent is already on. */
export class AgentAlreadyOnProviderError extends Error {
  constructor(agentId: string, provider: AgentProvider) {
    super(`Agent ${agentId} is already using provider '${provider}'`);
    this.name = "AgentAlreadyOnProviderError";
  }
}

export interface SwitchAgentProviderInput {
  toProvider: AgentProvider;
  model?: string | null;
  modeId?: string | null;
  thinkingOptionId?: string | null;
  providerOptions?: ProviderOptions | null;
  prompt: AgentPromptInput;
  messageId: string;
  /**
   * Cut a running turn for the switch instead of rejecting it. The cut is not a Stop. A target
   * that is disabled or unavailable leaves the turn running.
   */
  interruptRunning?: boolean;
  /** Revalidate delegated identity and authorization before launch and commit. */
  assertSourceCurrent?: (record: {
    provider: AgentProvider;
    workspaceId?: string | null;
    internal?: boolean;
  }) => void;
  /**
   * Optional hook invoked while the switch still holds exclusive admission on `agentId`,
   * after the target session is registered. Callers pass `switchReservationToken` into
   * `startAgentRun` / `streamAgent` so the first turn atomically swaps the switch reservation
   * for its foreground run without waking `waitForAgentEvent` mid-handoff. Must not invoke
   * lifecycle-mutating `AgentManager` methods on `agentId`.
   */
  admitFirstTurn?: (
    switched: SwitchAgentProviderResult,
    switchReservationToken: string,
  ) => Promise<void>;
}

export interface SwitchAgentProviderResult {
  agent: ManagedAgent;
  handoffPrompt: AgentPromptInput;
  markerSeq: number;
  context: ProviderSwitchContextSummary;
}

const INSTALLED_UPDATE_PROVIDER_DRAIN_TIMEOUT_MS = 5_000;
const INSTALLED_UPDATE_CLAUDE_ROSTER_TIMEOUT_MS = 1_500;

type RunCancellationCause = "reload" | "replace" | "rewind" | "stop" | "switch";

export class AgentRunCancellationError extends Error {
  constructor(agentId: string, action: RunCancellationCause) {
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

interface ResumeAgentOptions {
  createdAt?: Date;
  updatedAt?: Date;
  lastUserMessageAt?: Date | null;
  labels?: Record<string, string>;
  metadata?: AgentMetadata;
  workspaceId?: string;
  owner?: AgentOwner;
  background?: boolean;
  attention?: AttentionState;
  internal?: boolean;
  approveProjectResources?: boolean;
}

interface PluginToolCall {
  pluginId: string;
  toolName: string;
  agentId: string;
  input: unknown;
  signal?: AbortSignal;
}

interface StopAgentBackgroundWorkOptions {
  agentId: string;
  itemId: string;
  stopToken: string;
  canManageAutomation?: boolean;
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
  resolveDefaultModel?: boolean;
  env?: Record<string, string>;
  recoverMissingConversationDirectory?: boolean;
  labels?: Record<string, string>;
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
  return (
    (provider === "codex" || provider === "claude") &&
    !agent.owner &&
    !agent.internal &&
    !isDelegatedAgent(agent) &&
    (cwd.startsWith("/Volumes/") || isIndependentLead(agent))
  );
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

export type UsageObservedListener = (
  agentId: string,
  observation: Extract<AgentStreamEvent, { type: "usage_observed" }>,
) => void;

export type AgentManagerEvent =
  | { type: "agent_state"; agent: ManagedAgent }
  | {
      type: "agent_removed";
      agentId: string;
      workspaceId?: string;
      internal: boolean;
      title?: string | null;
      wasActive?: boolean;
      hasQueuedMessageFrom?: (subscriberAgentId: string) => boolean;
    }
  | { type: "provider_subagent"; event: ProviderSubagentStoreEvent }
  | {
      type: "timeline_replacement";
      agentId: string;
      epoch: string;
      retirementCount: number;
    }
  | {
      /** Active rows anchored in `[retireFromSeq, seq)` left the conversation; they stay stored. */
      type: "timeline_retirement";
      agentId: string;
      epoch: string;
      seq: number;
      retireFromSeq: number;
      /** Retirements of this history so far, including this one. */
      retirementCount: number;
    }
  | {
      type: "background_work";
      agentId: string;
      items: AgentBackgroundWorkItem[];
    }
  /** The agents `agentId` awaits a finish notification from changed in number. */
  | { type: "waiting_on"; agentId: string }
  | {
      type: "agent_stream";
      agentId: string;
      event: AgentStreamEvent;
      seq?: number;
      epoch?: string;
      /** Retirements of the history when this row committed; present with `seq`. */
      retirementCount?: number;
      timestamp?: string;
    };

export type AgentSubscriber = (event: AgentManagerEvent) => void;

export interface SubscribeOptions {
  agentId?: string;
  replayState?: boolean;
  /** Receive events for internal agents too. Off by default for global subscribers. */
  includeInternal?: boolean;
}

type ProviderSubagentStreamEvent = Extract<AgentStreamEvent, { type: "provider_subagent" }>;

interface ProviderHistory {
  entries: TimelineEntry[];
  subagents: ProviderSubagentStreamEvent[];
  sessionMetrics?: AgentMetric[];
}

/** What Reload agent found in the provider's history; see `reconcileProviderHistory`. */
export type ProviderHistoryReconcile =
  | { kind: "unchanged" }
  | { kind: "appended" }
  | { kind: "diverged"; reason: string }
  | { kind: "rewind_open" };

export type ImportablePersistedAgentQueryOptions = Omit<ListImportableSessionsOptions, "signal"> & {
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

export interface AgentAttentionEvent {
  agentId: string;
  provider: AgentProvider;
  reason: "finished" | "error" | "permission";
  finishedTurnId?: string;
  /** When the agent's current unread attention started; null when the agent is read. */
  attentionTimestamp: Date | null;
}

export type AgentAttentionCallback = (event: AgentAttentionEvent) => void;

/** Which agents each agent awaits updates from. Agent subscriptions own the answer. */
export interface AwaitedAgents {
  awaitedCount(agentId: string): number;
  localAwaitedCount?(agentId: string): number;
  onAwaitedChange(listener: (agentId: string) => void): () => void;
  beginAgentArchive?(agentId: string): () => void;
}

export interface AgentArchivedContext {
  actorAgentId?: string;
  title?: string | null;
  wasActive: boolean;
  hasQueuedMessageFrom?: (subscriberAgentId: string) => boolean;
}

export type AgentArchivedCallback = (
  agentId: string,
  context?: AgentArchivedContext,
) => Promise<void> | void;

export interface AgentRemovedContext {
  title?: string | null;
  wasActive: boolean;
  hasQueuedMessageFrom?: (subscriberAgentId: string) => boolean;
}

export type AgentRemovedCallback = (
  agentId: string,
  context?: AgentRemovedContext,
) => Promise<void> | void;

export type AgentParentChangedCallback = (
  agentId: string,
  nextParentId?: string,
) => Promise<void> | void;

export interface ArchivedQueueBoundary {
  /** Message IDs currently queued or awaiting startup purge for `agentId`. */
  pendingIds(agentId: string): readonly string[];
  /** Sources of messages currently queued in memory for `agentId`, captured before clearing. */
  pendingSources?(agentId: string): ReadonlyArray<AgentPromptSource | null>;
  /** Clears the recipient's durable queue on archive and reports whether storage succeeded. */
  clearArchived(
    agentId: string,
    options?: { actorAgentId?: string; recipientTitle?: string | null },
  ): Promise<{ cleared: true } | { cleared: false; unclearedIds: readonly string[] }>;
}

interface LifecycleMutationTail {
  settled: Promise<void>;
  archive?: {
    requestedArchivedAt?: string;
    result: Promise<{ archivedAt: string }>;
  };
}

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
  nativeSessionStoreKey?: AgentClient["nativeSessionStoreKey"];
  enabled: boolean;
  derivedFromProviderId?: string | null;
}
type ProviderEnabledMap = Partial<Record<AgentProvider, ProviderEnabledFlag>>;
type ProviderClientMap = Partial<Record<AgentProvider, AgentClient>>;

export interface CreateAgentOptions {
  /** Local workflow reservation must not open over a live or stored identity. */
  requireUnusedId?: boolean;
  /** Runtime-only intent from an interactive user-session boundary. */
  approveProjectResources?: boolean;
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
  updateAdmission?: UpdateAdmissionFence;
  leadPersona?: string;
  pluginLifecycle?: PluginLifecycle;
  /** An internal workspace makes every agent created inside it internal. */
  clients?: ProviderClientMap;
  providerDefinitions?: ProviderEnabledMap;
  idFactory?: () => string;
  registry?: AgentStorage;
  codexManagerFullAccess?: (workspaceId: string, cwd: string) => Promise<boolean>;
  projectGitRoots?: (workspaceId: string, cwd: string, managed: boolean) => Promise<string[]>;
  workspaceIsActive?: (workspaceId: string) => Promise<boolean>;
  leadAccountRouting?: {
    resolvePolicy(workspaceId: string, provider: AgentProvider): Promise<AccountRoutePolicy | null>;
    probe(
      profile: string,
      scope: NonNullable<Awaited<ReturnType<NonNullable<AgentClient["accountProfileUsageScope"]>>>>,
    ): Promise<AccountRouteProfile | null>;
  };
  onAgentAttention?: AgentAttentionCallback;
  onWorkspaceStateMayHaveChanged?: (params: { cwd: string }) => void;
  timeline?: AgentTimeline;
  terminalManager?: TerminalManager | null;
  mcpBaseUrl?: string;
  mcpTokenRegistry?: AgentMcpTokenRegistry;
  commonMcpServers?: NonNullable<AgentSessionConfig["mcpServers"]>;
  paseoHome?: string;
  pluginSessions?: PluginSessionsRuntime;
  paseoToolsEnabled?: boolean;
  paseoToolCatalogFactory?: PaseoToolCatalogFactory;
  hasActiveVoiceTools?: (agentId: string) => boolean;
  resolvePaseoToolPolicy?: (provider: AgentProvider) => ProviderPaseoToolsPolicy | undefined;
  /** Resolve project-resource trust by opaque workspace ID. Missing/error is untrusted. */
  resolveWorkspaceProjectResourceApproval?: (workspaceId: string, cwd: string) => Promise<boolean>;
  appendSystemPrompt?: string;
  agentStreamCoalesceWindowMs?: number;
  rescueTimeouts?: AgentManagerRescueTimeouts;
  beforeSteerUnavailableFallback?: (input: {
    agentId: string;
    expectedTurnId: string;
  }) => Promise<void>;
  logger: Logger;
}

export type ActiveTurnSteerDispatchResult =
  | { status: "inactive" | "steered" | "busy" }
  | { status: "replaced"; iterator: AsyncGenerator<AgentStreamEvent> };

export interface AgentPromptSubmissionOptions extends Omit<
  AgentRunOptions,
  "cursorLeadPersona" | "cursorAddressingAudience"
> {
  /** Daemon timeline metadata for uploaded image attachments; never forwarded to providers. */
  uploadedImages?: readonly UploadedImage[];
  /** Per-message uploaded images for multi-row queued batches so images never leak across rows. */
  uploadedImagesByMessageId?: ReadonlyMap<string, readonly UploadedImage[]>;
}

export interface AgentPromptSteerOptions extends Omit<AgentSteerOptions, "cursorLeadPersona"> {
  /** Daemon timeline metadata for uploaded image attachments; never forwarded to providers. */
  uploadedImages?: readonly UploadedImage[];
  /** Per-message uploaded images for multi-row queued batches so images never leak across rows. */
  uploadedImagesByMessageId?: ReadonlyMap<string, readonly UploadedImage[]>;
  /** Whether unavailable/rejected mid-turn steering may cancel and replace the running turn. */
  allowReplace?: boolean;
}

function stripSteerOptions(
  options?: AgentPromptSteerOptions,
): AgentPromptSubmissionOptions | undefined {
  if (!options) return undefined;
  const { clearPendingPermissions: _, allowReplace: _allowReplace, ...runOptions } = options;
  return runOptions;
}

function formatSubmittedTimelineItem(input: {
  item: AgentTimelineItem;
  clientMessageId: string;
  messageId: string | undefined;
  perMessageImages: ReadonlyMap<string, readonly UploadedImage[]> | undefined;
}): AgentTimelineItem {
  const { item, clientMessageId, messageId, perMessageImages } = input;
  if (item.type !== "user_message") return item;
  const rowClientMessageId = item.clientMessageId ?? messageId ?? clientMessageId;
  const rowImages = perMessageImages ? [...(perMessageImages.get(rowClientMessageId) ?? [])] : null;
  return {
    ...item,
    ...(messageId ? { messageId: item.clientMessageId ?? messageId } : {}),
    ...(rowImages && rowImages.length > 0 ? { images: rowImages } : {}),
  };
}

function toProviderRunOptions(options?: AgentPromptSubmissionOptions): AgentRunOptions | undefined {
  if (!options) return undefined;
  const { uploadedImages: _, uploadedImagesByMessageId: _byMsg, ...providerOptions } = options;
  return providerOptions;
}

function toProviderSteerOptions(options?: AgentPromptSteerOptions): AgentSteerOptions | undefined {
  if (!options) return undefined;
  const {
    uploadedImages: _,
    uploadedImagesByMessageId: _byMsg,
    allowReplace: _allowReplace,
    ...providerOptions
  } = options;
  return providerOptions;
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
  delivery?: TimelineDelivery;
  fromHistory?: boolean;
}

interface StreamEventDispatch {
  agent: ActiveManagedAgent;
  event: AgentStreamEvent;
  options: HandleStreamEventOptions | undefined;
  isForegroundEvent: boolean;
  eventTurnId: string | undefined;
  terminalDisposition: ActiveTurnTerminalDisposition;
  flags: StreamEventFlags;
}

interface ManagedAgentBase {
  avatarExpression?: AvatarExpressionCue | null;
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
  availableModesLoaded?: boolean;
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
  /** Requests the tool policy answered, whose resolution no client has to hear about. */
  policyAnsweredPermissions: Set<string>;
  /** Claims the next turn across a replacement or ready queued follow-up without falsifying raw lifecycle. */
  pendingTurnClaim: "replacement" | "queued_follow_up" | null;
  persistence: AgentPersistenceHandle | null;
  lastUserMessageAt: Date | null;
  activeTurnId: string | null;
  activeTurnStartedAt: Date | null;
  lastUsage?: AgentUsage;
  /** Provider-owned session metrics, replaced whole on every provider update. */
  sessionMetrics?: AgentMetric[];
  lastError?: string;
  lastSettledTurnId?: string | null;
  lastSettledNotificationSource?: string;
  /**
   * Set when a timeline write the run did not wait for failed, so the history is missing items.
   * Kept as `lastError` and an error lifecycle through the turn's end; the next run clears it.
   */
  historySaveError?: string;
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
      // A notice with no open run is a display turn of its own.
      const turnId =
        agent.activeForegroundTurnId ??
        agent.activeTurnId ??
        (event.item.type === "notification" ? randomUUID() : undefined);
      return turnId ? { event: { ...event, turnId }, turnId } : { event, turnId };
    }
    default:
      return { event, turnId: undefined };
  }
}

function streamEventRecordsActivity({
  event,
  lifecycle,
}: {
  event: AgentStreamEvent;
  lifecycle: ActiveManagedAgent["lifecycle"];
}): boolean {
  // A reopened runtime can announce its thread and replay its token count without a turn.
  return (
    event.type !== "thread_started" && (event.type !== "usage_updated" || lifecycle === "running")
  );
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

type SessionEventQueueItem =
  | ({ kind: "event" } & SessionEvent)
  | { kind: "barrier"; wait: Promise<unknown> };

const MAX_PROVIDER_SUBAGENT_TIMELINE_BATCH = 256;

const SYSTEM_ERROR_PREFIX = "[System Error]";
const HISTORY_SAVE_ERROR_PREFIX = "Conversation history could not be saved";

function normalizePersistenceForConfig(
  handle: AgentPersistenceHandle | null,
  config: AgentSessionConfig,
): AgentPersistenceHandle | null {
  if (!handle) {
    return null;
  }
  const {
    mcpServers: _launchMcpServers,
    pluginAppendSystemPrompt: _pluginAppendSystemPrompt,
    daemonAppendSystemPrompt: _daemonAppendSystemPrompt,
    ...metadata
  } = handle.metadata ?? {};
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
  events: SessionEvent[];
}

const STARTING_OR_RUNNING: Set<AgentLifecycleStatus> = new Set(["initializing", "running"]);
const AgentIdSchema = z.guid();

// Not the protocol's isAgentBusy, which also counts what the agent waits on after its turn.
function isStartingOrRunning(status: AgentLifecycleStatus): boolean {
  return STARTING_OR_RUNNING.has(status);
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
function reviewContext(opening?: { labels?: Record<string, string>; metadata?: AgentMetadata }) {
  return {
    compactionThreshold: compactionSetting(opening?.metadata?.[COMPACTION_KEY]),
    projectAutoReview: opening?.labels?.["paseo.project-auto-review"] === "true",
  };
}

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

function toTimelineEntry(event: Extract<AgentStreamEvent, { type: "timeline" }>): TimelineEntry {
  return {
    item: event.item,
    provider: event.provider,
    ...(event.timestamp ? { timestamp: event.timestamp } : {}),
  };
}

/** The live event that publishes a row committed from provider history. */
function historyEvent(provider: AgentProvider, commit: TimelineCommit): AgentStreamEvent {
  return {
    type: "timeline",
    provider,
    item: commit.row.item,
    ...(commit.row.turnMetrics ? { turnMetrics: commit.row.turnMetrics } : {}),
  };
}

function projectImportedTimelineEntries(
  provider: AgentProvider,
  entries: readonly ImportedTimelineEntry[],
): TimelineEntry[] {
  const projected: TimelineEntry[] = [];
  // Finds the footer row a turn's stats belong on, by the same rule live turns use.
  const projection = new TimelineProjection();
  for (const entry of entries) {
    for (const item of projectAgentMessages(entry.item)) {
      const timelineEntry: TimelineEntry = {
        item,
        provider,
        ...(entry.timestamp ? { timestamp: entry.timestamp } : {}),
      };
      projected.push(timelineEntry);
      projection.append({
        seq: projected.length,
        timestamp: entry.timestamp ?? "",
        item,
      });
    }
    if (entry.turnMetrics) {
      const metrics = sanitizeAgentMetrics(entry.turnMetrics);
      if (metrics.length > 0) {
        const footer = projection.stampTurnMetrics(metrics);
        if (footer) {
          projected[footer.seqEnd - 1] = {
            ...projected[footer.seqEnd - 1],
            turnMetrics: metrics,
          };
        }
      }
    }
  }
  return projected;
}

function resolveImportedAgentTitle(
  config: AgentSessionConfig,
  entries: readonly Pick<TimelineEntry, "item">[],
): string | null {
  const initialPrompt = getFirstUserMessageTextFromEntries(entries);
  if (!initialPrompt) {
    return null;
  }
  const { explicitTitle, provisionalTitle } = resolveCreateAgentTitles({
    configTitle: config.title,
    initialPrompt,
  });
  return explicitTitle ?? provisionalTitle ?? null;
}

function getFirstUserMessageTextFromEntries(
  entries: readonly Pick<TimelineEntry, "item">[],
): string | null {
  for (const entry of entries) {
    const item = entry.item;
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
  return (
    child.labels["paseo.work-assignment"] === "true" ||
    isCrossWorkspace ||
    hasOpenAgentTab(child.labels)
  );
}

function isEligibleHandoffRecord(
  record: StoredAgentRecord | null | undefined,
): record is StoredAgentRecord & { workspaceId: string } {
  return Boolean(
    record?.workspaceId &&
    !record.owner &&
    !record.internal &&
    !record.background &&
    !record.archivedAt,
  );
}

function hasHandoffLeadRole(record: StoredAgentRecord) {
  return managementRecord(record);
}

function detachedAgentLabelPatch(labels: Record<string, string>): AgentLabelPatch {
  const patch: AgentLabelPatch = {
    [PARENT_AGENT_ID_LABEL]: null,
    [PARENT_SERVER_ID_LABEL]: null,
    "paseo.work-assignment": null,
  };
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

function toPersistenceHandle(
  stored: NonNullable<StoredAgentRecord["persistence"]>,
): AgentPersistenceHandle {
  return {
    provider: stored.provider,
    sessionId: stored.sessionId,
    ...(stored.nativeHandle !== undefined ? { nativeHandle: stored.nativeHandle } : {}),
    ...(stored.metadata ? { metadata: stored.metadata } : {}),
  };
}

function toResumeConfigFromStored(storedRecord: StoredAgentRecord): AgentSessionConfig {
  return {
    provider: storedRecord.provider,
    cwd: storedRecord.cwd,
    ...buildConfigOverrides(storedRecord),
  };
}

function toResumeOptionsFromStored(storedRecord: StoredAgentRecord) {
  return {
    createdAt: new Date(storedRecord.createdAt),
    updatedAt: new Date(storedRecord.updatedAt),
    lastUserMessageAt: storedRecord.lastUserMessageAt
      ? new Date(storedRecord.lastUserMessageAt)
      : null,
    labels: storedRecord.labels,
    metadata: storedRecord.metadata,
    workspaceId: storedRecord.workspaceId,
    owner: storedRecord.owner,
    background: storedRecord.background,
    attention: extractAttention(storedRecord),
    lastSettledTurnId: storedRecord.lastSettledTurnId ?? null,
    lastSettledNotificationSource: storedRecord.lastSettledNotificationSource,
    approveProjectResources: !storedRecord.archivedAt,
  };
}

function resolveSwitchTargetConfig(
  input: SwitchAgentProviderInput,
  source: (
    | ReturnType<typeof extractSwitchSourceFromLive>
    | ReturnType<typeof extractSwitchSourceFromStored>
  ) & { persistedTitle: string | null },
  existingLive: ActiveManagedAgent | null,
  storedRecord: StoredAgentRecord | null,
) {
  const defaults = input.modeId
    ? undefined
    : automaticSwitchDefaults(
        source,
        source.fromProvider,
        existingLive?.currentModeId ?? storedRecord?.lastModeId ?? source.baseConfig?.modeId,
        existingLive?.effectiveOptions ?? source.baseConfig?.providerOptions ?? undefined,
        input.toProvider,
      );
  return buildSwitchTargetSessionConfig(
    defaults
      ? {
          ...input,
          modeId: defaults.modeId,
          providerOptions: {
            ...defaults.providerOptions,
            ...input.providerOptions,
          },
        }
      : input,
    source,
  );
}

function switchMarkerDetails(
  runtime: { model?: string | null } | undefined | null,
  config: AgentSessionConfig,
  from: AgentPersistenceHandle | null,
  to: AgentPersistenceHandle | null,
) {
  return {
    toModel: runtime?.model ?? config.model ?? null,
    fromSessionId: from?.sessionId ?? null,
    toSessionId: to?.sessionId ?? null,
  };
}

function buildSwitchTargetSessionConfig(
  input: SwitchAgentProviderInput,
  source: {
    cwd: string;
    baseConfig: Partial<AgentSessionConfig> | StoredAgentRecord["config"] | undefined;
    internal: boolean;
    persistedTitle: string | null;
  },
): AgentSessionConfig {
  return stripInternalPaseoMcpServer({
    provider: input.toProvider,
    cwd: source.cwd,
    ...(input.model ? { model: input.model } : {}),
    ...(input.modeId ? { modeId: input.modeId } : {}),
    ...(input.thinkingOptionId ? { thinkingOptionId: input.thinkingOptionId } : {}),
    ...(input.providerOptions ? { providerOptions: input.providerOptions } : {}),
    ...(source.baseConfig?.toolPolicy ? { toolPolicy: source.baseConfig.toolPolicy } : {}),
    ...(source.baseConfig?.systemPrompt ? { systemPrompt: source.baseConfig.systemPrompt } : {}),
    ...(source.baseConfig?.mcpServers ? { mcpServers: source.baseConfig.mcpServers } : {}),
    ...(source.internal ? { internal: true } : {}),
    ...(source.persistedTitle ? { title: source.persistedTitle } : {}),
  });
}

function buildInitialRegisterPersistOptions(
  title: string | null,
  previousSessions: AgentPersistenceHandle[] | undefined,
): { title: string | null; previousSessions?: AgentPersistenceHandle[] } {
  return previousSessions !== undefined ? { title, previousSessions } : { title };
}

function extractSwitchSourceFromLive(
  live: ActiveManagedAgent,
  storedRecord: StoredAgentRecord | null,
) {
  return {
    fromProvider: live.provider,
    fromPersistence: live.persistence ?? null,
    fromModel: live.runtimeInfo?.model ?? live.config.model ?? null,
    cwd: live.cwd,
    workspaceId: live.workspaceId,
    labels: live.labels,
    metadata: live.metadata,
    owner: live.owner,
    background: live.background,
    launchEnv: live.launchEnv,
    createdAt: live.createdAt,
    lastUserMessageAt: live.lastUserMessageAt,
    lastSettledTurnId: live.lastSettledTurnId ?? storedRecord?.lastSettledTurnId ?? null,
    lastSettledNotificationSource: live.lastSettledNotificationSource,
    baseConfig: live.config as Partial<AgentSessionConfig>,
    internal: Boolean(live.internal || storedRecord?.internal),
    titleCandidate: live.config.title ?? storedRecord?.title ?? undefined,
    storedTitle: storedRecord?.title ?? null,
  };
}

function extractSwitchSourceFromStored(storedRecord: StoredAgentRecord) {
  return {
    fromProvider: storedRecord.provider,
    fromPersistence: storedRecord.persistence
      ? toPersistenceHandle(storedRecord.persistence)
      : null,
    fromModel: storedRecord.runtimeInfo?.model ?? storedRecord.config?.model ?? null,
    cwd: storedRecord.cwd,
    workspaceId: storedRecord.workspaceId,
    labels: storedRecord.labels ?? {},
    metadata: storedRecord.metadata ?? {},
    owner: storedRecord.owner,
    background: storedRecord.background ?? false,
    launchEnv: storedRecord.launchEnv,
    createdAt: new Date(storedRecord.createdAt),
    lastUserMessageAt: storedRecord.lastUserMessageAt
      ? new Date(storedRecord.lastUserMessageAt)
      : null,
    lastSettledTurnId: storedRecord.lastSettledTurnId ?? null,
    lastSettledNotificationSource: storedRecord.lastSettledNotificationSource,
    baseConfig: storedRecord.config ?? undefined,
    internal: Boolean(storedRecord.internal),
    titleCandidate: storedRecord.title ?? undefined,
    storedTitle: storedRecord.title ?? null,
  };
}

const PROVIDER_AVAILABILITY_TTL_MS = 60_000;
const PROVIDER_AVAILABILITY_ERROR_TTL_MS = 10_000;

export class AgentManager {
  private readonly pluginLifecycle: PluginLifecycle | undefined;
  private readonly retiredInternalAgents = new Map<
    string,
    RetiredInternalAgent & { expiresAt: number }
  >();
  private readonly sessionStoreProviders = new Map<AgentProvider, readonly AgentProvider[]>();
  private readonly clients = new Map<AgentProvider, AgentClient>();
  private readonly providerAvailabilityCache = new Map<
    AgentProvider,
    { result: ProviderAvailability; expiresAtMs: number }
  >();
  private readonly providerAvailabilityInFlight = new Map<
    AgentProvider,
    { generation: number; promise: Promise<ProviderAvailability> }
  >();
  private readonly providerAvailabilityGeneration = new Map<AgentProvider, number>();
  private readonly draftCommandsInFlight = new Map<string, Promise<AgentSlashCommand[]>>();
  private readonly draftControlsInFlight = new Map<string, Promise<AgentDraftControls>>();
  private readonly providerEnabled = new Map<AgentProvider, boolean>();
  private readonly providerDefinitions = new Map<AgentProvider, ProviderEnabledFlag>();
  private readonly agents = new Map<string, LiveManagedAgent>();
  readonly updateAdmission: UpdateAdmissionFence;
  private readonly installedUpdateDrains = new Map<
    string,
    (source: AgentSession | undefined, event: AgentStreamEvent) => boolean
  >();
  private leadPersona: string | undefined;
  private readonly avatarReactionOwners = new Map<string, AbortController>();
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
  private readonly timeline: AgentTimeline;
  private readonly providerSubagents: ProviderSubagentStore;
  /**
   * Provider children each parent's current runtime reported running. A stored descriptor's status
   * is only the last report, possibly from provider history or an earlier runtime, so workspace
   * activity and idle cleanup read this instead.
   */
  private readonly pendingProviderStarts = new Set<Promise<unknown>>();
  private readonly runningProviderSubagents = new Map<string, Set<string>>();
  private readonly backgroundWork = new AgentBackgroundWorkStore();
  private awaitedAgents?: AwaitedAgents;
  private readonly agentsAwaitingInitialSnapshotPersist = new Set<string>();
  private readonly sessionEventTails = new Map<string, Promise<void>>();
  private readonly sessionEventQueues = new Map<string, SessionEventQueueItem[]>();
  private readonly steerEventBarriers = new Map<string, SteerEventBarrier>();
  private readonly foregroundMutationTails = new Map<string, Promise<void>>();
  private readonly replacementMutationTails = new Map<string, Promise<void>>();
  private readonly runs = new AgentRunState();
  private readonly leadCompactionGate = new LeadCompactionGate();
  private readonly automaticCompactionSamples = new WeakMap<AgentSession, CompactionSample>();
  private readonly leadCompactionRequests = new Map<
    string,
    { turnId: string; session: AgentSession; sessionId: string }
  >();
  private readonly subscribers = new Set<SubscriptionRecord>();
  private readonly stopListeners = new Set<(agentId: string) => void>();
  private queuedFollowUpHook: {
    hasReadyFollowUp: (agentId: string) => boolean;
    onForegroundTurnFinalized: (agentId: string) => void;
  } | null = null;
  private readonly usageListeners = new Set<UsageObservedListener>();
  private readonly idFactory: () => string;
  private readonly registry?: AgentStorage;
  private readonly paseoHome?: string;
  private readonly projectLeadRequests?: ProjectLeadRequests;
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
  private readonly runtimeCleanupIdentities = new WeakMap<
    AgentSession,
    { readonly openedAt: number }
  >();
  private readonly collectingRuntimes = new Set<string>();
  private readonly workerHandoffs = new Set<string>();
  private readonly conversationMutations = new Set<string>();
  private readonly cascadeDeletionFences = new Set<string>();
  private readonly nativeTaskDeletionFences = new Set<string>();
  private parentLabelWrites = 0;
  private readonly activeProviderSwitches = new Map<
    string,
    Set<{
      handedOff: boolean;
      waitPromise: Promise<void>;
      resolveWait: () => void;
    }>
  >();
  private readonly providerSwitchReservations = new Map<
    string,
    {
      token: string;
      promise: Promise<void>;
      resolve: () => void;
      onRelease?: () => void;
    }
  >();
  private readonly lifecycleMutationTails = new Map<string, LifecycleMutationTail>();
  private readonly pendingCancellations = new Map<string, Promise<unknown>>();
  private readonly activeStopCancellations = new Map<string, ActiveStopCancellation>();
  private readonly timedOutStopRuns = new WeakSet<object>();
  private readonly pendingSubmittedPrompts = new Map<
    string,
    { displayText: string; providerPromptText: string }
  >();
  private readonly agentStreamCoalescer: AgentStreamCoalescer;
  private mcpBaseUrl: string | null;
  private readonly mcpTokenRegistry: AgentMcpTokenRegistry;
  private readonly launchingAgents = new Set<string>();
  private readonly selfDevelopmentPolicyConfig = process.env.PASEO_SELF_DEVELOPMENT_POLICY;
  private readonly pluginSessions: PluginSessionsRuntime | undefined;
  private paseoToolsEnabled = true;
  private paseoToolCatalogFactory: PaseoToolCatalogFactory | null = null;
  private hasActiveVoiceTools: (agentId: string) => boolean = () => false;
  private readonly paseoToolPolicies = new Map<string, ProviderPaseoToolsPolicy | undefined>();
  private readonly resolvePaseoToolPolicy: (
    provider: AgentProvider,
  ) => ProviderPaseoToolsPolicy | undefined;
  private appendSystemPrompt: string;
  private onAgentAttention?: AgentAttentionCallback;
  private onAgentArchived?: AgentArchivedCallback;
  private onAgentRemoved?: AgentRemovedCallback;
  private onAgentParentChanged?: AgentParentChangedCallback;
  private archivedQueueBoundary?: ArchivedQueueBoundary;
  private onWorkspaceStateMayHaveChanged?: (params: { cwd: string }) => void;
  private logger: Logger;
  private readonly rescueTimeouts: Required<AgentManagerRescueTimeouts>;
  private readonly forceCapableStopInterruptMs: number;
  private readonly beforeSteerUnavailableFallback?: AgentManagerOptions["beforeSteerUnavailableFallback"];
  private readonly resolveWorkspaceProjectResourceApproval:
    | AgentManagerOptions["resolveWorkspaceProjectResourceApproval"]
    | undefined;
  private acceptingAgentRegistrations = true;
  private readonly codexManagerFullAccess?: AgentManagerOptions["codexManagerFullAccess"];
  private readonly projectGitRoots?: AgentManagerOptions["projectGitRoots"];
  private readonly workspaceIsActive?: AgentManagerOptions["workspaceIsActive"];
  private readonly leadAccountRouting?: AgentManagerOptions["leadAccountRouting"];
  private readonly commonMcpServers: NonNullable<AgentManagerOptions["commonMcpServers"]>;

  readonly taskFinalizationGate = new WorkspaceTaskFinalizationGate();

  constructor(options: AgentManagerOptions) {
    this.paseoHome = options.paseoHome;
    if (this.paseoHome)
      this.projectLeadRequests = new ProjectLeadRequests(
        resolve(this.paseoHome, "project-lead-link-requests.json"),
      );
    this.codexManagerFullAccess = options.codexManagerFullAccess;
    this.projectGitRoots = options.projectGitRoots;
    this.workspaceIsActive = options.workspaceIsActive;
    this.leadAccountRouting = options.leadAccountRouting;
    this.commonMcpServers = { ...options.commonMcpServers };
    this.updateAdmission = options.updateAdmission ?? new UpdateAdmissionFence();
    this.leadPersona = options.leadPersona;
    this.pluginLifecycle = options.pluginLifecycle;
    this.pluginSessions = options.pluginSessions;
    this.timeline = options.timeline ?? new AgentTimeline();
    this.providerSubagents = new ProviderSubagentStore(this.timeline);
    this.idFactory = options.idFactory ?? (() => randomUUID());
    this.registry = options.registry;
    this.onAgentAttention = options.onAgentAttention;
    this.onWorkspaceStateMayHaveChanged = options.onWorkspaceStateMayHaveChanged;
    this.mcpBaseUrl = options.mcpBaseUrl ?? null;
    this.mcpTokenRegistry = options.mcpTokenRegistry ?? new AgentMcpTokenRegistry();
    this.configurePaseoTools(options);
    this.resolvePaseoToolPolicy = options.resolvePaseoToolPolicy ?? (() => undefined);
    this.resolveWorkspaceProjectResourceApproval = options.resolveWorkspaceProjectResourceApproval;
    this.appendSystemPrompt = options.appendSystemPrompt ?? "";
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
    this.forceCapableStopInterruptMs =
      options.rescueTimeouts?.interruptSessionMs ?? FORCE_CAPABLE_STOP_INTERRUPT_TIMEOUT_MS;
    this.beforeSteerUnavailableFallback = options.beforeSteerUnavailableFallback;
    this.agentStreamCoalescer = new AgentStreamCoalescer({
      windowMs: options.agentStreamCoalesceWindowMs ?? AGENT_STREAM_COALESCE_DEFAULT_WINDOW_MS,
      timers: { setTimeout, clearTimeout },
      onFlush: ({ agentId, item, provider, turnId }) => {
        this.trackTimelineWrite(
          agentId,
          this.recordAndDispatchTimelineItem(agentId, item, provider, turnId, {
            notifyWaiters: true,
          }),
        );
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
    this.hasActiveVoiceTools = options.hasActiveVoiceTools ?? (() => false);
  }

  registerClient(provider: AgentProvider, client: AgentClient): void {
    this.clients.set(provider, client);
    this.invalidateProviderAvailability(provider);
  }

  invalidateProviderAvailability(provider?: AgentProvider): void {
    if (provider !== undefined) {
      this.providerAvailabilityGeneration.set(
        provider,
        (this.providerAvailabilityGeneration.get(provider) ?? 0) + 1,
      );
      this.providerAvailabilityCache.delete(provider);
      this.providerAvailabilityInFlight.delete(provider);
      return;
    }

    const keys = new Set<AgentProvider>([
      ...this.clients.keys(),
      ...this.providerAvailabilityCache.keys(),
      ...this.providerAvailabilityInFlight.keys(),
      ...this.providerAvailabilityGeneration.keys(),
    ]);
    for (const key of keys) {
      this.providerAvailabilityGeneration.set(
        key,
        (this.providerAvailabilityGeneration.get(key) ?? 0) + 1,
      );
    }
    this.providerAvailabilityCache.clear();
    this.providerAvailabilityInFlight.clear();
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
    this.sessionStoreProviders.clear();
    for (const [provider, client] of Object.entries(input.clients)) {
      if (client) this.clients.set(provider, client);
    }
    // Disabling a profile removes its client, but its unarchived agents still own threads.
    const stores = new Map<string, AgentProvider[]>();
    for (const provider of this.getConfiguredProviderIds()) {
      const key =
        this.clients.get(provider)?.nativeSessionStoreKey?.() ??
        this.providerDefinitions.get(provider)?.nativeSessionStoreKey?.();
      if (!key) continue;
      const group = stores.get(key) ?? [];
      group.push(provider);
      stores.set(key, group);
    }
    for (const group of stores.values()) {
      // The first id represents this store for import filtering and serialization.
      group.sort();
      for (const provider of group) this.sessionStoreProviders.set(provider, group);
    }
    this.invalidateProviderAvailability();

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

  getSessionStoreProviders(provider: AgentProvider): readonly AgentProvider[] {
    return this.sessionStoreProviders.get(provider) ?? [provider];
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

  setAgentRemovedCallback(callback: AgentRemovedCallback): void {
    this.onAgentRemoved = callback;
  }

  setAgentParentChangedCallback(callback: AgentParentChangedCallback): void {
    this.onAgentParentChanged = callback;
  }

  setArchivedQueueBoundary(boundary: ArchivedQueueBoundary): void {
    this.archivedQueueBoundary = boundary;
  }

  /** Removes archived queue IDs whose durable queue rows were confirmed purged at startup. */
  async removeArchivedQueueIds(agentId: string, ids: readonly string[]): Promise<void> {
    if (!this.registry || !ids.length) return;
    try {
      await this.runLifecycleMutation(agentId, () =>
        this.registry!.setArchivedQueueIds(agentId, ids, { mode: "remove" }),
      );
    } catch (error) {
      this.logger.warn({ err: error, agentId }, "Could not remove purged archived queue ids");
    }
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

  isPaseoToolsEnabled(): boolean {
    return this.paseoToolsEnabled;
  }

  setPaseoToolCatalogFactory(factory: PaseoToolCatalogFactory | null): void {
    this.paseoToolCatalogFactory = factory;
  }

  /**
   * Reopens an idle agent whose plugin attachment changed in a way the running provider session cannot pick up:
   * env, instructions, MCP servers, or tool definitions. A plugin change that leaves the agent's launch as it was
   * keeps the session, with its background work and subagents. A changed launch waits until that work ends.
   */
  async reloadStalePluginSession(agentId: string): Promise<void> {
    if (!(await this.needsPluginSessionReload(agentId))) return;
    await this.trackAgentRegistrationOperation(() =>
      this.runLifecycleMutation(agentId, async () => {
        if (!(await this.needsPluginSessionReload(agentId))) return;
        const session = this.getAgent(agentId)?.session;
        if (!session || !(await this.canStopPluginSession(agentId, session))) return;
        if (this.getAgent(agentId)?.session !== session || !this.isPluginSessionIdle(agentId)) {
          return;
        }
        await this.reloadSession(agentId);
      }),
    );
  }

  private async canStopPluginSession(agentId: string, session: AgentSession): Promise<boolean> {
    if (!session.canStopRuntime) return true;
    try {
      return await withTimeout(
        session.canStopRuntime(),
        10_000,
        `Runtime safety probe timed out for ${agentId}`,
      );
    } catch (error) {
      this.logger.debug(
        { agentId, err: error },
        "Could not confirm runtime safety for plugin reopen",
      );
      return false;
    }
  }

  private async needsPluginSessionReload(agentId: string): Promise<boolean> {
    const agent = this.getAgent(agentId);
    if (!agent || agent.lifecycle === "closed" || this.hasInFlightRun(agentId)) return false;
    return (await this.refreshPluginTools(agentId)).stale && this.isPluginSessionIdle(agentId);
  }

  private isPluginSessionIdle(agentId: string): boolean {
    const agent = this.getAgent(agentId);
    if (!agent || agent.lifecycle === "closed" || this.hasInFlightRun(agentId)) return false;
    const backgroundWorkItemCount = this.backgroundWork
      .list(agentId)
      .filter((item) => !isDaemonBackgroundWorkItem(item)).length;
    const runningSubagentCount = this.runningProviderSubagents.get(agentId)?.size ?? 0;
    if (backgroundWorkItemCount === 0 && runningSubagentCount === 0) return true;
    // Reopening closes the provider process, and its shells, monitors and subagents with it. The session stays stale,
    // so the first idle prompt after that work ends reopens it. Daemon-owned items (heartbeats) outlive the session.
    this.logger.info(
      { agentId, backgroundWorkItemCount, runningSubagentCount },
      "Deferring stale plugin session reopen while background work is active",
    );
    return false;
  }

  getPluginTools(agentId: string): readonly AttachedAgentTool[] {
    return this.pluginSessions?.sessionTools(agentId) ?? [];
  }

  /**
   * Brings a live session's plugin tools up to date with the running plugins. A plugin restart gives it a new
   * instance; only that plugin's open is rerun for the session, without reopening it or interrupting its turn.
   */
  async refreshPluginTools(agentId: string): Promise<{ stale: boolean }> {
    if (!this.pluginSessions) return { stale: false };
    return this.pluginSessions.refreshSession(agentId, {
      reservedToolNames: () => this.reservedAgentToolNames(agentId),
      agentFacts: () => this.pluginOpenAgentFacts(agentId),
    });
  }

  /** The agent fields a reopen would put in its plugin open request. */
  private async pluginOpenAgentFacts(agentId: string): Promise<SessionOpenAgentFacts> {
    const agent = this.requireAgent(agentId);
    return {
      workspaceId: agent.workspaceId ?? null,
      title: await this.resolveInitialPersistedTitle(agentId, agent.config, null),
      background: agent.background === true,
      ...agentEntityData(agent),
    };
  }

  /**
   * Resolves the plugin's current instance of the tool at call time, so a launch-time catalog reaches a restarted
   * plugin and never a different plugin that took the name.
   */
  async executePluginTool({
    pluginId,
    toolName,
    agentId,
    input,
    signal,
  }: PluginToolCall): Promise<AgentToolResult> {
    const agent = this.getAgent(agentId);
    if (!agent || agent.lifecycle === "closed") throw new Error(`Agent is not live: ${agentId}`);
    if (!this.pluginSessions) throw new Error("Plugin tools are unavailable");
    await this.refreshPluginTools(agentId);
    const tool = this.getPluginTools(agentId).find(
      (entry) => entry.pluginId === pluginId && entry.name === toolName,
    );
    if (!tool)
      return {
        isError: true,
        text: `Plugin tool is not available: ${toolName}`,
      };
    const record = await this.registry?.get(agentId);
    return this.pluginSessions.callTool(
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

  /**
   * Paseo's own tool names for the agent, including the ones its provider disables. The catalog also lists the
   * agent's plugin tools; the plugin session owner settles those names between plugins itself.
   */
  private async reservedAgentToolNames(agentId: string): Promise<ReadonlySet<string>> {
    if (!this.paseoToolCatalogFactory) return new Set();
    const pluginToolNames = new Set(this.getPluginTools(agentId).map((tool) => tool.name));
    const catalog = await this.paseoToolCatalogFactory({
      callerAgentId: agentId,
      paseoToolPolicy: {},
    });
    return new Set([...catalog.tools.keys()].filter((name) => !pluginToolNames.has(name)));
  }

  private detachPluginTools(agentId: string): void {
    this.pluginSessions?.closeSession(agentId);
  }

  getPaseoToolPolicy(agentId: string): ProviderPaseoToolsPolicy | undefined {
    return this.paseoToolPolicies.get(agentId);
  }

  private syncAgentMcpTokenAfterLaunch(agentId: string, launchConfig: AgentSessionConfig): void {
    if (!hasInternalPaseoMcpServer(launchConfig)) {
      this.mcpTokenRegistry.revoke(agentId);
    }
  }

  /**
   * Returns the active per-agent MCP capability token if one is issued for the
   * agent, without minting a new token.
   */
  getAgentMcpToken(agentId: string): string | null {
    return this.mcpTokenRegistry.get(agentId);
  }

  /**
   * Returns whether `agentId` is currently launching or running as a live,
   * non-closed agent eligible to use a per-agent MCP capability token.
   */
  isAgentMcpCallerActive(agentId: string): boolean {
    return this.launchingAgents.has(agentId) || this.agents.has(agentId);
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

      const len = this.timeline.residentSize({ agentId: agent.id });
      if (len === null) {
        continue;
      }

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
    agent.updatedAt = nextAgentUpdatedAt(agent.updatedAt.getTime());
    return agent.updatedAt;
  }

  private nextStoredUpdatedAt(record: StoredAgentRecord): string {
    return nextAgentUpdatedAt(Date.parse(record.updatedAt)).toISOString();
  }

  hasPendingPermissions(agentId: string): boolean {
    return (this.agents.get(agentId)?.pendingPermissions.size ?? 0) > 0;
  }

  /**
   * The agent's session can take a prompt into a running turn. A session declares it by offering
   * steerActiveTurn. A provider can still refuse one steer; the prompt then replaces the turn.
   */
  canSteer(agentId: string): boolean {
    return Boolean(this.agents.get(agentId)?.session?.steerActiveTurn);
  }

  private reserveProviderSwitch(
    agentId: string,
    onRelease?: () => void,
  ): { token: string; release: () => void } {
    let resolveReservation!: () => void;
    const promise = new Promise<void>((res) => {
      resolveReservation = res;
    });
    const token = randomUUID();
    const reservation = {
      token,
      promise,
      resolve: resolveReservation,
      onRelease,
    };
    this.providerSwitchReservations.set(agentId, reservation);
    return {
      token,
      release: () => this.releaseProviderSwitchReservation(agentId, token),
    };
  }

  private releaseProviderSwitchReservation(agentId: string, token: string): void {
    const current = this.providerSwitchReservations.get(agentId);
    if (!current || current.token !== token) return;
    this.providerSwitchReservations.delete(agentId);
    current.onRelease?.();
    current.resolve();
  }

  private hasActiveProviderSwitch(agentId: string): boolean {
    return (this.activeProviderSwitches.get(agentId)?.size ?? 0) > 0;
  }

  private findPendingProviderSwitchWait(agentId: string): Promise<void> | null {
    const entries = this.activeProviderSwitches.get(agentId);
    if (!entries) return null;
    for (const entry of entries) {
      if (!entry.handedOff) return entry.waitPromise;
    }
    return null;
  }

  private hasOtherProviderSwitchReservation(agentId: string, ignoreToken?: string): boolean {
    const current = this.providerSwitchReservations.get(agentId);
    return current !== undefined && current.token !== ignoreToken;
  }

  hasPendingTurnWork(agentId: string): boolean {
    const agent = this.agents.get(agentId);
    if (!agent || agent.lifecycle !== "running") {
      return false;
    }
    return !this.runs.isNotificationOnlyRun(agentId);
  }

  wasTurnNotificationOnly(agentId: string, turnId: string): boolean {
    return this.runs.wasTurnNotificationOnly(agentId, turnId);
  }

  isRunTriggeredOnlyByNotificationFrom(
    agentId: string,
    excludedSourceIds: ReadonlySet<string>,
  ): boolean {
    return this.runs.isRunTriggeredOnlyByNotificationFrom(agentId, excludedSourceIds);
  }

  wasTurnTriggeredOnlyByNotificationFrom(
    agentId: string,
    turnId: string,
    subscriberAgentId: string,
  ): boolean {
    return this.runs.wasTurnTriggeredOnlyByNotificationFrom(agentId, turnId, subscriberAgentId);
  }

  hasInFlightRun(agentId: string, options?: { ignoreSwitchReservationToken?: string }): boolean {
    if (this.hasOtherProviderSwitchReservation(agentId, options?.ignoreSwitchReservationToken)) {
      return true;
    }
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

  /**
   * Notify before a running turn is stopped with no prompt replacing it: Stop and `cancel_agent`,
   * not a replacing prompt, a reload, or a rewind. Listeners run before the agent settles.
   */
  onStop(listener: (agentId: string) => void): () => void {
    this.stopListeners.add(listener);
    return () => this.stopListeners.delete(listener);
  }

  /**
   * Coordinates foreground turn end with the message delivery queue so a ready queued follow-up
   * claims the next turn seamlessly without flashing idle to clients.
   */
  setQueuedFollowUpHook(
    hook: {
      hasReadyFollowUp: (agentId: string) => boolean;
      onForegroundTurnFinalized: (agentId: string) => void;
    } | null,
  ): void {
    this.queuedFollowUpHook = hook;
  }

  /** Releases a queued follow-up turn claim when no ready follow-up remains and emits idle state. */
  releasePendingTurnClaim(agentId: string): void {
    const agent = this.agents.get(agentId);
    if (!agent || agent.pendingTurnClaim !== "queued_follow_up") return;
    if (this.hasInFlightRun(agentId)) return;
    if (this.queuedFollowUpHook?.hasReadyFollowUp(agentId)) return;
    agent.pendingTurnClaim = null;
    this.touchUpdatedAt(agent);
    this.emitState(agent);
  }

  /** Account usage an agent's provider observed while working (see `usage_observed`). */
  onUsageObserved(listener: UsageObservedListener): () => void {
    this.usageListeners.add(listener);
    return () => this.usageListeners.delete(listener);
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
        const cancellation = new AbortController();
        try {
          const sessions = await withTimeout(
            client.listImportableSessions!({
              signal: cancellation.signal,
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
          cancellation.abort(error);
          // Some providers read history without a CLI, so only skip when listing needs one.
          if (error instanceof DefaultProviderExecutableNotFoundError) {
            return { sessions: [], error: null };
          }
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

  async listProviderAvailability(options?: {
    forceRefresh?: boolean;
  }): Promise<ProviderAvailability[]> {
    return Promise.all(
      Array.from(this.clients.keys()).map((provider) =>
        this.getProviderAvailability(provider, options),
      ),
    );
  }

  async getProviderAvailability(
    provider: AgentProvider,
    options?: { forceRefresh?: boolean },
  ): Promise<ProviderAvailability> {
    const client = this.clients.get(provider);
    if (!client) {
      return {
        provider,
        available: false,
        error: `No client registered for provider '${provider}'`,
      };
    }

    const forceRefresh = options?.forceRefresh === true;
    if (!forceRefresh) {
      const cached = this.providerAvailabilityCache.get(provider);
      if (cached && Date.now() < cached.expiresAtMs) {
        return cached.result;
      }
      const inFlight = this.providerAvailabilityInFlight.get(provider);
      if (inFlight) {
        return inFlight.promise;
      }
    } else {
      this.invalidateProviderAvailability(provider);
    }

    const generation = this.providerAvailabilityGeneration.get(provider) ?? 0;
    const probe = (async (): Promise<ProviderAvailability> => {
      let result: ProviderAvailability;
      let ttlMs = PROVIDER_AVAILABILITY_TTL_MS;
      try {
        const available = await client.isAvailable();
        result = {
          provider,
          available,
          error: null,
        };
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error);
        this.logger.warn({ err: error, provider }, "Failed to check provider availability");
        result = {
          provider,
          available: false,
          error: message,
        };
        ttlMs = PROVIDER_AVAILABILITY_ERROR_TTL_MS;
      }
      if ((this.providerAvailabilityGeneration.get(provider) ?? 0) === generation) {
        this.providerAvailabilityCache.set(provider, {
          result,
          expiresAtMs: Date.now() + ttlMs,
        });
      }
      return result;
    })().finally(() => {
      const current = this.providerAvailabilityInFlight.get(provider);
      if (current && current.generation === generation && current.promise === probe) {
        this.providerAvailabilityInFlight.delete(provider);
      }
    });

    this.providerAvailabilityInFlight.set(provider, {
      generation,
      promise: probe,
    });
    return probe;
  }

  private async requireProviderAvailableForSession(
    provider: AgentProvider,
    options?: { recheckIfUnavailable?: boolean },
  ): Promise<void> {
    let availability = await this.getProviderAvailability(provider);
    if (!availability.available && options?.recheckIfUnavailable) {
      availability = await this.getProviderAvailability(provider, {
        forceRefresh: true,
      });
    }
    if (!availability.available) {
      throw new Error(
        `Provider '${provider}' is not available. Please ensure the CLI is installed.`,
      );
    }
  }

  private draftRequestKey(config: AgentSessionConfig): string {
    return JSON.stringify([
      config.provider,
      config.cwd,
      config.model ?? null,
      config.modeId ?? null,
      config.thinkingOptionId ?? null,
      config.providerOptions ?? null,
    ]);
  }

  async listDraftCommands(config: AgentSessionConfig): Promise<AgentSlashCommand[]> {
    const normalizedConfig = await this.normalizeConfig(config, {
      resolveDefaultModel: false,
    });
    const client = this.requireClient(normalizedConfig.provider);
    if (!normalizedConfig.model) {
      return [];
    }
    await this.requireProviderAvailableForSession(normalizedConfig.provider);

    const requestKey = this.draftRequestKey(normalizedConfig);
    const existing = this.draftCommandsInFlight.get(requestKey);
    if (existing) {
      return existing;
    }

    const pending = (async (): Promise<AgentSlashCommand[]> => {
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
    })().finally(() => {
      if (this.draftCommandsInFlight.get(requestKey) === pending) {
        this.draftCommandsInFlight.delete(requestKey);
      }
    });

    this.draftCommandsInFlight.set(requestKey, pending);
    return pending;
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
    await this.requireProviderAvailableForSession(normalizedConfig.provider);

    const requestKey = this.draftRequestKey(normalizedConfig);
    const existing = this.draftControlsInFlight.get(requestKey);
    if (existing) {
      return existing;
    }

    const pending = (async (): Promise<AgentDraftControls> => {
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
    })().finally(() => {
      if (this.draftControlsInFlight.get(requestKey) === pending) {
        this.draftControlsInFlight.delete(requestKey);
      }
    });

    this.draftControlsInFlight.set(requestKey, pending);
    return pending;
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
    const storedBindingChanged = () =>
      record.persistence?.sessionId !== sessionId ||
      record.persistence.provider !== provider ||
      record.provider !== provider ||
      (record.config?.model ?? null) !== model;
    if (storedBindingChanged()) return;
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
    const contextChanged = (current: typeof record) =>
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
      this.providerEnabled.get(provider) === false;
    const current = await this.registry?.get(record.id);
    if (!current || contextChanged(current)) return;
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

  private requireContextAgent(agentId: string) {
    const agent = this.requireSessionAgent(agentId);
    if (
      agent.internal ||
      agent.owner ||
      agent.background ||
      this.historySessions.has(agent.session)
    ) {
      throw new Error("This tool requires an active conversation.");
    }
    return agent;
  }

  async reactToOwnCurrentMessage(agentId: string, emoji: LeadMessageReaction) {
    return this.runLifecycleMutation(agentId, async () => {
      const agent = this.requireContextAgent(agentId);
      const session = agent.session;
      const sessionId = session.id ?? session.describePersistence()?.sessionId;
      const turnId = agent.activeForegroundTurnId;
      if (!sessionId || !turnId) throw new Error("A reaction requires an active user turn.");
      const scope = { agentId };
      const head = await this.timeline.describe(scope);
      if (!head || head.rewind || head.providerSwitch)
        throw new Error("This conversation is changing. Reply normally.");
      const matches = (await this.timeline.readRows(scope)).filter(
        (row) =>
          row.seq > head.activeSegmentStartSeq &&
          row.item.type === "user_message" &&
          row.turnId === turnId &&
          row.item.clientMessageId &&
          !row.rejected &&
          !row.item.source &&
          !row.item.avatarGesture &&
          !row.item.avatarAction,
      );
      // A steer can attach more than one human prompt to a turn: do not guess.
      const row = matches.length === 1 ? matches[0] : undefined;
      if (!row?.providerMessageId || row.item.type !== "user_message")
        throw new Error(
          "The current user message has no stable provider identity for a reaction. Reply normally.",
        );
      if (row.item.leadReaction === emoji) return { reacted: true as const, emoji };
      const isCurrent = () => {
        const current = this.agents.get(agentId);
        return (
          current?.session === session &&
          current.activeForegroundTurnId === turnId &&
          !current.internal &&
          !current.owner &&
          !this.historySessions.has(session)
        );
      };
      await this.requireRegistry().saveLeadMessageReaction(
        agentId,
        {
          sessionId,
          provider: agent.provider,
          messageId: row.providerMessageId,
          emoji,
        },
        () => {
          if (!isCurrent()) throw new Error("The active user message changed.");
        },
      );
      const revision = await this.timeline.setLeadMessageReaction(scope, {
        seq: row.seq,
        reaction: emoji,
        epoch: head.epoch,
        admits: isCurrent,
      });
      if (!revision) throw new Error("The active user message changed.");
      this.dispatch({
        type: "timeline_replacement",
        agentId,
        epoch: revision.epoch,
        retirementCount: revision.retirementCount,
      });
      return { reacted: true as const, emoji };
    });
  }

  async readOwnLeadContext(agentId: string) {
    const agent = this.requireContextAgent(agentId);
    const session = agent.session;
    const record = await this.requireRegistry().get(agentId);
    if (this.requireContextAgent(agentId).session !== session)
      throw new Error("The lead session changed. Check its status again.");
    const checkpoint = record?.leadContextCheckpoint;
    const sessionId = session.id ?? session.describePersistence()?.sessionId ?? null;
    return {
      provider: agent.provider,
      model: agent.runtimeInfo?.model ?? agent.config.model ?? null,
      context: summarizeLeadContext(agent.lastUsage),
      canRequestCompaction:
        agent.labels["paseo.role"] === "assistant" &&
        !agent.labels[PARENT_AGENT_ID_LABEL] &&
        this.supportsLeadCompaction(agent),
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
      const agent = this.requireContextAgent(agentId);
      const session = agent.session;
      const sessionId = session.id ?? session.describePersistence()?.sessionId;
      if (!sessionId) throw new Error("The provider has not established a native session yet.");
      const turnId = agent.activeForegroundTurnId;
      const assertCurrent = () => {
        this.assertCascadeDeletionAttachmentAvailable(agentId);
        if (
          this.conversationMutations.has(agentId) ||
          this.requireContextAgent(agentId).session !== session ||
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

  // Codex owns the lifecycle events for its native /compact command. Run it
  // between turns and never send slash-command text as a user prompt.
  private scheduleCodexCompaction(agent: ActiveManagedAgent) {
    const { session, id } = agent;
    const used = agent.lastUsage?.contextWindowUsedTokens;
    const due = () => this.isCompactionDue(agent);
    const max = agent.lastUsage?.contextWindowMaxTokens;
    if (!used || !max || agent.internal || !session.tryHandleOutOfBand) return;
    if (!due()) {
      this.automaticCompactionSamples.delete(session);
      return;
    }
    const setting = agent.metadata?.[COMPACTION_KEY];
    setImmediate(() => {
      void this.runForegroundMutation(id, async () => {
        if (
          this.agents.get(id) !== agent ||
          agent.session !== session ||
          agent.lifecycle !== "idle" ||
          agent.pendingTurnClaim ||
          agent.pendingPermissions.size ||
          agent.activeForegroundTurnId ||
          this.runs.hasRun(id) ||
          this.conversationMutations.has(id) ||
          this.cascadeDeletionFences.has(id)
        )
          return;
        if (
          !due() ||
          used !== agent.lastUsage?.contextWindowUsedTokens ||
          max !== agent.lastUsage?.contextWindowMaxTokens ||
          setting !== agent.metadata?.[COMPACTION_KEY]
        )
          return;
        const sample = { used, max, setting };
        if (!canRetryAutomaticCompaction(this.automaticCompactionSamples.get(session), sample))
          return;
        const action = session.tryHandleOutOfBand?.("/compact");
        if (!action) return;
        this.automaticCompactionSamples.set(session, sample);
        await action.run({
          compactionTrigger: "auto",
          emit: (event) => this.enqueueSessionEvent(id, event, session),
        });
      }).catch((err) =>
        this.logger.warn({ err, agentId: id }, "Codex automatic compaction skipped"),
      );
    });
  }

  private isCompactionDue(agent: ActiveManagedAgent) {
    return reachedPaseoCompactionCeiling(
      agent.lastUsage,
      agent.metadata?.[COMPACTION_KEY],
      agent.provider,
    );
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
    if (!this.isCompactionDue(agent)) {
      this.automaticCompactionSamples.delete(agent.session);
      if (!requested) return;
    }
    if (!requested && agent.provider === "codex" && !agent.session.runManagedCompaction)
      return this.scheduleCodexCompaction(agent);
    const sessionId = agent.session.id ?? agent.session.describePersistence()?.sessionId;
    if (
      !requested &&
      (!sessionId ||
        !agent.session.runManagedCompaction ||
        !agent.session.canRunAutomaticCompaction)
    )
      return;
    const request = requested ?? { turnId, session: agent.session, sessionId };
    setImmediate(() => {
      void this.runForegroundMutation(agent.id, async () => {
        // User prompting, closing, changing model or updating wins. This is
        // optional maintenance, not an obstacle to the user's next turn.
        const compactionTargetChanged = () =>
          this.agents.get(agent.id) !== agent ||
          agent.session !== request.session ||
          (agent.session.id ?? agent.session.describePersistence()?.sessionId) !==
            request.sessionId ||
          agent.lifecycle !== "idle" ||
          Boolean(agent.pendingTurnClaim) ||
          agent.pendingPermissions.size > 0 ||
          agent.activeForegroundTurnId ||
          this.runs.hasRun(agent.id) ||
          this.conversationMutations.has(agent.id) ||
          this.cascadeDeletionFences.has(agent.id) ||
          (requested
            ? Boolean(agent.internal || agent.owner || agent.background)
            : agent.config.internal === true);
        if (compactionTargetChanged()) return;
        let automaticSample: CompactionSample | undefined;
        if (requested) {
          if (beforeCheckpoint(agent)) return;
        } else {
          if (
            !reachedPaseoCompactionCeiling(
              agent.lastUsage,
              agent.metadata?.[COMPACTION_KEY],
              agent.provider,
            )
          )
            return;
          const usedTokens = agent.lastUsage?.contextWindowUsedTokens;
          const max = agent.lastUsage?.contextWindowMaxTokens;
          if (!usedTokens || !max) return;
          const sample = { used: usedTokens, max, setting: agent.metadata?.[COMPACTION_KEY] };
          if (
            !canRetryAutomaticCompaction(this.automaticCompactionSamples.get(agent.session), sample)
          )
            return;
          const automaticCompactionInvalidated = () =>
            request.session !== agent.session ||
            agent.lifecycle !== "idle" ||
            agent.activeForegroundTurnId ||
            this.runs.hasRun(agent.id) ||
            Boolean(agent.pendingTurnClaim) ||
            agent.pendingPermissions.size > 0 ||
            this.cascadeDeletionFences.has(agent.id) ||
            this.conversationMutations.has(agent.id) ||
            !reachedPaseoCompactionCeiling(
              agent.lastUsage,
              agent.metadata?.[COMPACTION_KEY],
              agent.provider,
            ) ||
            sample.used !== agent.lastUsage?.contextWindowUsedTokens ||
            sample.max !== agent.lastUsage?.contextWindowMaxTokens ||
            sample.setting !== agent.metadata?.[COMPACTION_KEY];
          if (
            !(await request.session.canRunAutomaticCompaction?.()) ||
            automaticCompactionInvalidated()
          )
            return;
          automaticSample = sample;
        }
        const compact = request.session.runManagedCompaction?.bind(request.session);
        if (!compact) return;
        await this.leadCompactionGate.start(agent.id, compact, (event) => {
          if (event.phase === "started" && automaticSample)
            this.automaticCompactionSamples.set(request.session, automaticSample);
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
    await this.lifecycleMutationTails.get(agentId)?.settled;
    await this.inFlightAgentCloses?.get(agentId)?.catch(() => undefined);
  }

  async getTimeline(id: string): Promise<AgentTimelineItem[]> {
    await this.requireHistory(id);
    const rows = await this.timeline.readRows({ agentId: id });
    return rows.map((row) => row.item);
  }

  async getTimelineRows(id: string): Promise<AgentTimelineRow[]> {
    await this.requireHistory(id);
    return await this.timeline.readRows({ agentId: id });
  }

  /** What the agent's history shows of messages sent to it, without reading the rest of it. */
  async findDeliveryEvidence(id: string, keys: DeliveryKeys): Promise<DeliveryEvidence> {
    await this.requireHistory(id);
    return await this.timeline.findDeliveryEvidence({ agentId: id }, keys);
  }

  /** The agent's active prompt rows and timeline head, without its replies or tool output. */
  async getTimelinePrompts(id: string): Promise<TimelinePrompts> {
    await this.requireHistory(id);
    return await this.timeline.readPrompts({ agentId: id });
  }

  /** The timeline head of a loaded agent, or null when this agent is not loaded. Never loads. */
  async getLoadedTimelineHead(id: string): Promise<TimelineHead | null> {
    if (!this.getAgent(id)) return null;
    return await this.timeline.describe({ agentId: id });
  }

  async fetchTimeline(
    id: string,
    options?: AgentTimelineFetchOptions,
  ): Promise<AgentTimelineFetchResult> {
    await this.requireHistory(id);
    return await this.timeline.fetch({ agentId: id }, options);
  }

  async listProviderSubagents(
    parentAgentId: string,
    options?: { includeArchived?: boolean },
  ): Promise<ProviderSubagentDescriptor[]> {
    this.requirePublicParent(parentAgentId);
    return await this.providerSubagents.list(parentAgentId, options);
  }

  async archiveProviderSubagents(
    parentAgentId: string,
    options?: {
      subagentIds?: readonly string[];
      parentSubagentId?: string | null;
      archivedAt?: string;
    },
  ): Promise<{
    archived: Array<{ subagentId: string; archivedAt: string }>;
    skippedIds: string[];
  }> {
    this.requirePublicParent(parentAgentId);
    const result = await this.providerSubagents.archiveFinished(parentAgentId, options);
    for (const event of result.events) {
      this.publishProviderSubagent(event);
    }
    return {
      archived: result.archived,
      skippedIds: result.skippedIds,
    };
  }

  /** Read committed history for a disconnected volume without opening its provider. */
  async fetchDisconnectedTimeline(
    record: StoredAgentRecord,
    options?: AgentTimelineFetchOptions,
  ): Promise<AgentTimelineFetchResult | null> {
    if (record.internal || !(await externalConversationDirectoryMissing(record.cwd))) return null;
    const scope = { agentId: record.id };
    const head = await this.timeline.describe(scope);
    if (!head || head.size === 0) return null;
    return await this.timeline.fetch(scope, options);
  }

  listAgentBackgroundWork(agentId: string): AgentBackgroundWorkItem[] {
    const agent = this.agents.get(agentId);
    if (agent?.internal || (!agent && !this.backgroundWork.summary(agentId))) {
      throw new Error(`Unknown agent '${agentId}'`);
    }
    return this.backgroundWork.list(agentId);
  }

  setDaemonBackgroundWork(input: DaemonBackgroundWorkInput): void {
    this.publishBackgroundWork(input.agentId, this.backgroundWork.setDaemonBackgroundWork(input));
  }

  removeDaemonBackgroundWork(key: DaemonBackgroundWorkKey): void {
    this.publishBackgroundWork(key.agentId, this.backgroundWork.removeDaemonBackgroundWork(key));
  }

  async stopAgentBackgroundWork({
    agentId,
    itemId,
    stopToken,
    canManageAutomation,
  }: StopAgentBackgroundWorkOptions): Promise<void> {
    if (isDaemonBackgroundWorkItem({ id: itemId })) {
      if (this.agents.get(agentId)?.internal) throw new Error(`Unknown agent '${agentId}'`);
      if (!canManageAutomation)
        throw new Error("Managing automation is required to stop daemon background work");
      await this.backgroundWork.stopDaemon(agentId, itemId, stopToken);
      return;
    }
    this.requirePublicAgent(agentId);
    // Inventory events share the session queue; drain events already received before
    // authorizing the token, including a reconnect's ownership revocation.
    await this.sessionEventTails.get(agentId)?.catch(() => undefined);
    const { session } = this.requirePublicAgent(agentId);
    if (!session?.stopBackgroundWork) throw new Error("Background work cannot be stopped");
    const providerItemId = this.backgroundWork.authorizeProviderStop(agentId, itemId, stopToken);
    await session.stopBackgroundWork(providerItemId);
  }

  async readOriginalLeadHistory(
    handle: AgentPersistenceHandle,
    options: { allowSourceRoot: boolean },
  ) {
    if (handle.provider !== "codex") return null;
    return (await this.clients.get("codex")?.readOriginalLeadHistory?.(handle, options)) ?? null;
  }

  getAgentBackgroundWorkSummary(agentId: string) {
    return this.backgroundWork.summary(agentId);
  }

  /**
   * Whatever the agent started and still waits to hear from: its counted background work plus the
   * agents it awaits a finish notification from. Clients read this one number.
   */
  getAgentWaitingOn(agentId: string): number {
    return (
      countedBackgroundWork(this.backgroundWork.summary(agentId)) +
      (this.awaitedAgents?.awaitedCount(agentId) ?? 0)
    );
  }

  /**
   * Subset of `getAgentWaitingOn` backed by work on this host (counted background work plus local
   * awaited agents, excluding remote-host subscriptions). Used by cross-host subscribers to prevent
   * mutual cross-host cycles from latching at `waitingOn > 0`.
   */
  getAgentLocalWaitingOn(agentId: string): number {
    return (
      countedBackgroundWork(this.backgroundWork.summary(agentId)) +
      (this.awaitedAgents?.localAwaitedCount?.(agentId) ??
        this.awaitedAgents?.awaitedCount(agentId) ??
        0)
    );
  }

  /** Counts the agents each agent awaits, and announces a change in that count. */
  setAwaitedAgents(awaited: AwaitedAgents): void {
    this.awaitedAgents = awaited;
    awaited.onAwaitedChange((agentId) => this.dispatch({ type: "waiting_on", agentId }));
  }

  /** The live session started work that will start another turn by itself. */
  hasPendingWakeup(agentId: string): boolean {
    return this.agents.get(agentId)?.session.hasPendingWakeup?.() ?? false;
  }

  private publishBackgroundWork(agentId: string, items: AgentBackgroundWorkItem[] | null): void {
    if (items) this.dispatch({ type: "background_work", agentId, items });
  }

  private clearProviderBackgroundWork(agentId: string): void {
    this.publishBackgroundWork(agentId, this.backgroundWork.clear(agentId));
  }

  /** The children each loaded public agent's current runtime reports running. */
  async listProviderSubagentActivity(): Promise<ProviderSubagentDescriptor[]> {
    // A provider can already be persisting a start before it enters the live set.
    if (this.pendingProviderStarts.size) await Promise.allSettled(this.pendingProviderStarts);
    if (!this.runningProviderSubagents.size) return [];
    interface ParentActivity {
      ids: ReadonlySet<string>;
      children: ProviderSubagentDescriptor[];
    }
    const reads: ParentActivity[] = [];
    const batch: Promise<ParentActivity>[] = [];
    for (const parent of this.agents.values()) {
      if (parent.internal) continue;
      const ids = this.runningProviderSubagents.get(parent.id);
      if (!ids?.size) continue;
      batch.push(
        this.providerSubagents.list(parent.id, { ids }).then((children) => ({ ids, children })),
      );
      if (batch.length === 128) {
        reads.push(...(await Promise.all(batch)));
        batch.length = 0;
        await yieldImmediate();
      }
    }
    reads.push(...(await Promise.all(batch)));
    // Closing a runtime detaches its set, even if a replacement reports the same child IDs.
    return reads.flatMap(({ ids, children }) =>
      children.filter(
        (child) =>
          this.runningProviderSubagents.get(child.parentAgentId) === ids && ids.has(child.id),
      ),
    );
  }

  async getProviderSubagent(
    parentAgentId: string,
    subagentId: string,
  ): Promise<ProviderSubagentDescriptor | null> {
    this.requirePublicParent(parentAgentId);
    return await this.providerSubagents.get(parentAgentId, subagentId);
  }

  async fetchProviderSubagentTimeline(
    parentAgentId: string,
    subagentId: string,
    options?: AgentTimelineFetchOptions,
  ): Promise<AgentTimelineFetchResult> {
    this.requirePublicParent(parentAgentId);
    await this.requireHistory(parentAgentId);
    return this.providerSubagents.fetchTimeline(parentAgentId, subagentId, options);
  }

  async createAgent(
    config: AgentSessionConfig,
    agentId: string | undefined,
    options: CreateAgentOptions,
  ): Promise<ManagedAgent> {
    // A fork/new agent is never implicitly a coordinator.
    if (
      options.metadata &&
      (Object.hasOwn(options.metadata, PROJECT_LEAD_LINKS_KEY) ||
        Object.hasOwn(options.metadata, REMOTE_PROJECT_LEADS_KEY) ||
        Object.hasOwn(options.metadata, OWNER_PROJECT_LEAD_LINKS_KEY))
    ) {
      const {
        [PROJECT_LEAD_LINKS_KEY]: _link,
        [REMOTE_PROJECT_LEADS_KEY]: _remote,
        [OWNER_PROJECT_LEAD_LINKS_KEY]: _ownerLink,
        ...metadata
      } = options.metadata;
      options = { ...options, metadata };
    }
    const resolvedAgentId = validateAgentId(agentId ?? this.idFactory(), "createAgent");
    return this.trackAgentRegistrationOperation(() =>
      this.runLifecycleMutation(resolvedAgentId, async () => {
        if (
          options.requireUnusedId &&
          (this.agents.has(resolvedAgentId) || (await this.requireRegistry().get(resolvedAgentId)))
        ) {
          throw new Error("Reserved worker identity already exists");
        }
        return this.createAgentInternal(config, resolvedAgentId, options);
      }),
    );
  }

  /**
   * Opens a stored agent whose provider left no session to resume: its first session, created
   * from the record as it is when the lane reaches it. A write queued ahead (`setMetadata`,
   * `setLabels`) is in that record; one queued behind applies to the live agent.
   */
  createAgentFromRecord(agentId: string, purpose?: AgentResumePurpose): Promise<ManagedAgent> {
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
        return this.createAgentInternal(
          config,
          resolvedAgentId,
          {
            approveProjectResources: !record.archivedAt,
            labels: record.labels,
            metadata: record.metadata,
            workspaceId: record.workspaceId,
            owner: record.owner,
            background: record.background,
            env: record.launchEnv,
          },
          // The stored agent's history is still its own; registration keeps it.
          {
            history: "keep",
            restoring: true,
            publishWhenReady: purpose === "history",
            accountPoolBinding: record.accountPoolBinding,
          },
        );
      }),
    );
  }

  private createAgentInternal(
    config: AgentSessionConfig,
    resolvedAgentId: string,
    options: CreateAgentOptions,
    origin: {
      history?: "discard" | "keep";
      publishWhenReady?: boolean;
      restoring?: true;
      accountPoolBinding?: AccountPoolBinding;
      verifyContinuation?: (
        client: AgentClient,
        config: AgentSessionConfig,
        env?: Record<string, string>,
      ) => Promise<void>;
    } = {},
  ): Promise<ManagedAgent> {
    return this.launchAgent(resolvedAgentId, () =>
      this.createAgentSession(config, resolvedAgentId, options, origin),
    );
  }

  private async applyCreatePluginHook(config: AgentSessionConfig, options: CreateAgentOptions) {
    if (!this.pluginLifecycle || config.internal) return { config, options };
    const sent = exposeFeatureValuesToHook(config);
    const request = await this.pluginLifecycle.before("agent.create.before", {
      config: sent,
      env: options.env,
      metadata: options.metadata ?? {},
      workspaceId: options.workspaceId ?? null,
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
    return { config, options };
  }

  private async createAgentSession(
    config: AgentSessionConfig,
    resolvedAgentId: string,
    options: CreateAgentOptions,
    origin: NonNullable<Parameters<AgentManager["createAgentInternal"]>[3]>,
  ): Promise<ManagedAgent> {
    this.assertAcceptingAgentRegistrations();
    this.assertWorkspaceNotDeleting(options.workspaceId);
    this.reserveWorkspaceProviderRegistration(options.workspaceId);
    this.assertCascadeDeletionAttachmentAvailable(resolvedAgentId, options.labels);
    config = this.withConvertedOptions(config);
    ({ config, options } = await this.applyCreatePluginHook(config, options));
    if (this.selfDevelopmentPolicyConfig && !origin.restoring) {
      await assertSelfDevelopmentCwd(
        await readSelfDevelopmentPolicy(this.selfDevelopmentPolicyConfig),
        config.cwd,
      );
    }
    config = await this.withInheritedToolPolicy(config, options.labels);
    if (origin.history === "keep") this.discardRuntimeState(resolvedAgentId);
    else await this.deleteAgentState(resolvedAgentId);
    const { storedConfig, launchConfig, paseoToolPolicy } = await this.prepareSessionConfig(
      config,
      resolvedAgentId,
      {
        env: options.env,
        labels: options.labels,
      },
    );
    this.requireEnabledProvider(storedConfig.provider);
    const client = await this.requireAvailableClient({
      provider: storedConfig.provider,
    });
    this.paseoToolPolicies.set(resolvedAgentId, paseoToolPolicy);
    const { launchContext, paseoToolsDelivery, bindManagerSession } = await this.buildLaunchContext(
      resolvedAgentId,
      client,
      launchConfig,
      paseoToolPolicy,
      options.env,
      {
        reason: "create",
        purpose: "interactive",
        workspaceId: options.workspaceId ?? null,
        title: options.initialTitle ?? storedConfig.title ?? null,
        background: options.background,
        owner: options.owner,
        labels: options.labels ?? {},
        metadata: options.metadata ?? {},
        approveProjectResources: options.approveProjectResources === true,
        internal: storedConfig.internal === true,
      },
    );
    await origin.verifyContinuation?.(client, launchConfig, launchContext.env);
    const selectedAccount = origin.verifyContinuation
      ? origin.accountPoolBinding
      : !origin.restoring &&
        isIndependentLead({
          labels: options.labels ?? {},
          workspaceId: options.workspaceId,
          internal: storedConfig.internal,
          background: options.background,
        }) &&
        (await this.selectNewLeadAccount(
          client,
          launchConfig,
          launchContext.env,
          options.workspaceId,
        ));
    if (selectedAccount) {
      launchContext.env = {
        ...launchContext.env,
        [ACCOUNT_PROFILE_ENV]: selectedAccount.id,
      };
      options = {
        ...options,
        env: { ...options.env, [ACCOUNT_PROFILE_ENV]: selectedAccount.id },
      };
    }
    await this.assertWorkspaceAvailableForNewProvider(options.workspaceId);
    const providerLaunchConfig = this.resolveProviderLaunchConfig(
      launchConfig,
      launchContext,
      paseoToolsDelivery,
    );
    const createOptions = this.buildCreateSessionOptions(options);
    const launchedOptions = this.launchOptionsFor({
      client,
      own: storedConfig.providerOptions,
    });
    const session = await client.createSession(providerLaunchConfig, launchContext, createOptions);
    await this.requireExternalMcpSupport(session, providerLaunchConfig, launchContext);
    const agent = await this.registerSession(session, storedConfig, resolvedAgentId, {
      launchedOptions,
      bindManagerSession,
      labels: options.labels,
      metadata: options.metadata,
      initialTitle: options.initialTitle,
      workspaceId: options.workspaceId,
      owner: options.owner,
      background: options.background,
      launchEnv: options.env ? { ...options.env } : undefined,
      accountPoolBinding: selectedAccount || origin.accountPoolBinding,
      publishWhenReady: origin.publishWhenReady,
    });
    this.syncAgentMcpTokenAfterLaunch(resolvedAgentId, providerLaunchConfig);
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
    options?: ResumeAgentOptions,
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

  private resumeAgentFromPersistenceInternal(
    handle: AgentPersistenceHandle,
    overrides: Partial<AgentSessionConfig> | undefined,
    agentId: string,
    options?: ResumeAgentOptions,
    resumeOptions?: AgentResumeSessionOptions,
  ): Promise<ManagedAgent> {
    return this.launchAgent(agentId, () =>
      this.resumeAgentSession(handle, overrides, agentId, options, resumeOptions),
    );
  }

  private async resumeAgentSession(
    handle: AgentPersistenceHandle,
    overrides?: Partial<AgentSessionConfig>,
    agentId?: string,
    options?: ResumeAgentOptions,
    resumeOptions?: AgentResumeSessionOptions,
  ): Promise<ManagedAgent> {
    this.assertAcceptingAgentRegistrations();
    const resolvedAgentId = validateAgentId(
      agentId ?? this.idFactory(),
      "resumeAgentFromPersistence",
    );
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
    const requestedPurpose = resumeOptions?.purpose;
    const purpose = await resolveResumePurpose(record, requestedPurpose, mergedConfig.cwd);
    const currentResumeOptions = {
      purpose,
    } satisfies AgentResumeSessionOptions;

    const launchEnv = record?.launchEnv;
    const workspaceId = resolveResumeWorkspaceId({ options, record });
    this.assertWorkspaceNotDeleting(workspaceId);
    this.reserveWorkspaceProviderRegistration(workspaceId, purpose !== "history");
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
    await this.requireProviderAvailableForSession(handle.provider, {
      recheckIfUnavailable: true,
    });
    this.paseoToolPolicies.set(resolvedAgentId, paseoToolPolicy);
    const resumeOpening = () => ({
      reason: "resume" as const,
      purpose,
      workspaceId,
      title: record?.title ?? mergedConfig.title ?? null,
      background: record?.background ?? options?.background,
      owner: record?.owner ?? options?.owner,
      archivedAt: record?.archivedAt,
      ...agentEntityData(record ?? options),
      approveProjectResources: options?.approveProjectResources === true,
      internal: isInternalResume(storedConfig, record, options),
    });
    const { launchContext, paseoToolsDelivery, bindManagerSession } = await this.buildLaunchContext(
      resolvedAgentId,
      client,
      launchConfig,
      paseoToolPolicy,
      launchEnv,
      resumeOpening(),
    );
    const providerLaunchConfig = this.resolveProviderLaunchConfig(
      launchConfig,
      launchContext,
      paseoToolsDelivery,
    );
    const launchedOptions = this.launchOptionsFor({
      client,
      own: storedConfig.providerOptions,
    });
    let replacementHandle: AgentPersistenceHandle | undefined;
    const session = await client
      .resumeSession(
        handle,
        resumeContextConfig(providerLaunchConfig, handle, record),
        launchContext,
        currentResumeOptions,
      )
      .catch(async (error: unknown) => {
        // Cursor can issue a native session ID before it has saved anything to resume.
        // Only replace the missing runtime of a proven-empty, app-owned Lead.
        if (
          handle.provider !== "cursor" ||
          purpose !== "interactive" ||
          resumeOptions?.purpose === "history" ||
          !record ||
          !isIndependentLead(record) ||
          record.lastUserMessageAt != null ||
          record.persistence?.sessionId !== handle.sessionId ||
          !(error instanceof Error) ||
          !("code" in error) ||
          error.code !== -32602 ||
          !error.message.includes(`Session "${handle.sessionId}" not found`)
        ) {
          throw error;
        }
        const head = await this.timeline.describe({ agentId: resolvedAgentId });
        if (head?.seq !== 0 || head.rewind || head.providerSwitch) throw error;

        const fresh = await client.createSession(providerLaunchConfig, launchContext);
        const persistence = fresh.describePersistence();
        if (!persistence || persistence.sessionId === handle.sessionId) {
          await this.closeUnregisteredSession(fresh);
          throw error;
        }
        replacementHandle = persistence;
        this.logger.info({ agentId: resolvedAgentId }, "Reopened a blank Cursor Lead");
        return fresh;
      });
    if (purpose === "history") this.historySessions.add(session);
    if (launchConfig.detachedLeadProjectCwd)
      this.detachedLeadSessionDirectories.set(session, launchConfig.cwd);
    await this.requireExternalMcpSupport(session, providerLaunchConfig, launchContext);
    const resolveResumeHandle = () =>
      replacementHandle ??
      (purpose === "interactive" && session.persistenceUpdatedOnResume
        ? (session.describePersistence() ?? handle)
        : handle);
    const effectiveResumeHandle = resolveResumeHandle();
    const registered = await this.registerSession(session, storedConfig, resolvedAgentId, {
      launchedOptions,
      bindManagerSession,
      ...options,
      // The caller read its metadata and attention before this turn in the lane; a setMetadata
      // or attention clear queued ahead of it has saved a newer record, the one the open hooks saw.
      ...(record
        ? {
            metadata: record.metadata,
            attention: extractAttention(record),
            // Shown until the reopened session reports its own.
            sessionMetrics: record.sessionMetrics,
            storedRuntimeInfo: record.runtimeInfo,
          }
        : {}),
      workspaceId,
      launchEnv,
      accountPoolBinding: record?.accountPoolBinding,
      persistence: effectiveResumeHandle,
      lastUsage:
        record &&
        effectiveResumeHandle.provider === handle.provider &&
        effectiveResumeHandle.sessionId === handle.sessionId
          ? await this.readHistoricalSessionContext(
              record,
              handle.provider,
              handle.sessionId,
              storedConfig.model ?? null,
            )
          : undefined,
      restoring: true,
      importMissingHistory: true,
      // A history read can need an interactive runtime when the working directory still exists.
      // Its status must still reflect the read, which does not start a turn.
      publishWhenReady: requestedPurpose === "history",
    });
    this.syncAgentMcpTokenAfterLaunch(resolvedAgentId, providerLaunchConfig);
    return await this.settleStoredRewind(registered);
  }

  importProviderSession(input: {
    provider: AgentProvider;
    providerHandleId: string;
    cwd: string;
    workspaceId: string;
    labels?: Record<string, string>;
  }): Promise<ManagedAgent> {
    const resolvedAgentId = validateAgentId(this.idFactory(), "importProviderSession");
    return this.trackAgentRegistrationOperation(() =>
      this.launchAgent(resolvedAgentId, () => this.importAgentSession(input, resolvedAgentId)),
    );
  }

  private async importAgentSession(
    input: {
      provider: AgentProvider;
      providerHandleId: string;
      cwd: string;
      workspaceId: string;
      labels?: Record<string, string>;
    },
    resolvedAgentId: string,
  ): Promise<ManagedAgent> {
    this.assertAcceptingAgentRegistrations();
    this.assertWorkspaceNotDeleting(input.workspaceId);
    this.reserveWorkspaceProviderRegistration(input.workspaceId);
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
      { resolveDefaultModel: false },
    );
    this.paseoToolPolicies.set(resolvedAgentId, paseoToolPolicy);
    const { launchContext, paseoToolsDelivery, bindManagerSession } = await this.buildLaunchContext(
      resolvedAgentId,
      client,
      launchConfig,
      paseoToolPolicy,
      undefined,
      {
        reason: "import",
        purpose: "interactive",
        workspaceId: input.workspaceId,
        labels: input.labels ?? {},
        approveProjectResources: true,
      },
    );
    const providerLaunchConfig = this.resolveProviderLaunchConfig(
      launchConfig,
      launchContext,
      paseoToolsDelivery,
    );
    const launchedOptions = this.launchOptionsFor({
      client,
      own: storedConfig.providerOptions,
    });
    await this.assertWorkspaceAvailableForNewProvider(input.workspaceId);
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
      const runtimeInfo = await imported.session.getRuntimeInfo();
      const importedConfig = await this.normalizeConfig(
        stripInternalPaseoMcpServer({
          ...imported.config,
          model: runtimeInfo.model ?? imported.config.model,
        }),
        { resolveDefaultModel: false },
      );
      const importedEntries = projectImportedTimelineEntries(input.provider, imported.timeline);
      const initialTitle = resolveImportedAgentTitle(importedConfig, importedEntries);

      handedToRegistration = true;
      const agent = await this.registerSession(imported.session, importedConfig, resolvedAgentId, {
        launchedOptions,
        bindManagerSession,
        labels: input.labels,
        workspaceId: input.workspaceId,
        providerHistory: importedEntries,
        sessionMetrics: imported.sessionMetrics,
        persistence: imported.persistence,
        initialTitle,
        publishWhenReady: true,
      });
      this.syncAgentMcpTokenAfterLaunch(resolvedAgentId, providerLaunchConfig);
      for (const update of await this.providerSubagents.applyBatch(
        agent.id,
        imported.providerSubagentEvents ?? [],
      )) {
        this.publishProviderSubagent(update);
      }
      return agent;
    } finally {
      if (!handedToRegistration) {
        await this.closeUnregisteredSession(imported.session);
      }
    }
  }

  /**
   * Hot-reloads an active agent session, optionally with config overrides (voice-mode toggles and
   * similar config swaps). The timeline is kept as it is. Reload agent then brings in what the
   * provider's history adds with `reconcileProviderHistory`.
   */
  reloadAgentSession(
    agentId: string,
    overrides?: Partial<AgentSessionConfig>,
    options?: { rehydrateFromDisk?: boolean; requireVoiceSpeak?: boolean },
  ): Promise<ManagedAgent> {
    return this.trackAgentRegistrationOperation(() =>
      this.runLifecycleMutation(agentId, async () => {
        await this.reconcilePendingProviderSwitchUnlocked(agentId);
        return (await this.reloadSession(agentId, overrides, options)).agent;
      }),
    );
  }

  /**
   * Reconciles any open durable provider-switch intent left behind by a crash or partial failure.
   * Safe to call before loading a stored agent or inspecting its history.
   */
  async reconcilePendingProviderSwitch(agentId: string): Promise<void> {
    const scope: TimelineScope = { agentId };
    const head = await this.timeline.describe(scope);
    if (!head?.providerSwitch) return;
    await this.runLifecycleMutation(agentId, () =>
      this.reconcilePendingProviderSwitchUnlocked(agentId),
    );
  }

  private async reconcilePendingProviderSwitchUnlocked(agentId: string): Promise<void> {
    const scope: TimelineScope = { agentId };
    const head = await this.timeline.describe(scope);
    const intent = head?.providerSwitch;
    if (!intent) return;
    if (intent.phase === "preparing") {
      await this.timeline.abandonProviderSwitch(scope, intent.id);
      return;
    }
    if (this.registry) {
      const record = await this.registry.get(agentId);
      if (record) {
        const previousSessions = appendUniquePreviousSession(
          record.previousSessions,
          intent.fromPersistence,
        );
        const repaired: StoredAgentRecord = {
          ...record,
          provider: intent.toProvider,
          config: intent.toConfig ?? null,
          lastModeId: intent.toConfig?.modeId ?? null,
          persistence: intent.targetPersistence ?? null,
          ...(previousSessions ? { previousSessions } : {}),
          controls: undefined,
          runtimeInfo: undefined,
          sessionMetrics: undefined,
          lastStatus: "closed",
          updatedAt: new Date().toISOString(),
        };
        await this.registry.upsert(repaired);
      }
    }
    await this.timeline.completeProviderSwitch(scope, intent.id);
  }

  /**
   * Switches an existing Paseo agent to a fresh session on a different provider under the same
   * `agentId`, preserving visible history, recording a durable `provider_switch` marker, and
   * returning the handoff-enriched prompt for turn 1 on the new provider.
   */
  switchAgentProvider(
    agentId: string,
    input: SwitchAgentProviderInput,
  ): Promise<SwitchAgentProviderResult> {
    const resolvedAgentId = validateAgentId(agentId, "switchAgentProvider");
    let resolveWait!: () => void;
    const waitPromise = new Promise<void>((res) => {
      resolveWait = res;
    });
    const activeSwitch = { handedOff: false, waitPromise, resolveWait };
    const markHandedOff = () => {
      if (activeSwitch.handedOff) return;
      activeSwitch.handedOff = true;
      activeSwitch.resolveWait();
    };
    let entries = this.activeProviderSwitches.get(resolvedAgentId);
    if (!entries) {
      entries = new Set();
      this.activeProviderSwitches.set(resolvedAgentId, entries);
    }
    entries.add(activeSwitch);
    return this.trackAgentRegistrationOperation(() =>
      this.runLifecycleMutation(resolvedAgentId, () =>
        this.launchAgent(resolvedAgentId, () =>
          this.switchAgentProviderUnlocked(resolvedAgentId, input, markHandedOff),
        ),
      ).finally(() => {
        markHandedOff();
        entries.delete(activeSwitch);
        if (entries.size === 0 && this.activeProviderSwitches.get(resolvedAgentId) === entries) {
          this.activeProviderSwitches.delete(resolvedAgentId);
        }
      }),
    );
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
      throw new Error(
        "This workspace is being updated. Retry opening the session after it finishes.",
      );
  }

  private async assertWorkspaceAvailableForNewProvider(
    workspaceId: string | undefined,
  ): Promise<void> {
    this.assertWorkspaceNotDeleting(workspaceId);
    if (workspaceId && this.workspaceIsActive && !(await this.workspaceIsActive(workspaceId)))
      throw new Error("This session group was removed or archived. Choose an active workspace.");
    this.assertWorkspaceNotDeleting(workspaceId);
  }

  async withWorkspaceSessionDeletion<T>(
    workspaceId: string,
    operation: () => Promise<T>,
    scope: "group" | "task" = "group",
  ): Promise<T> {
    this.assertWorkspaceNotDeleting(workspaceId);
    if (scope === "task") this.assertWorkspaceRegistrationClosuresConfirmed(workspaceId);
    else if (this.agentRegistrationTasks.size > 0)
      throw new Error(
        "Sessions are still registering. Finish opening them before changing the workspace.",
      );
    this.deletingSessionWorkspaces.add(workspaceId);
    try {
      return await operation();
    } finally {
      this.deletingSessionWorkspaces.delete(workspaceId);
    }
  }

  private assertSourceAgentIdleForSwitch(
    agentId: string,
    existingLive: ActiveManagedAgent | null,
  ): void {
    this.assertCascadeDeletionAttachmentAvailable(agentId);
    this.assertNoWorkerHandoff(agentId);
    if (!existingLive) return;
    if (this.hasInFlightRun(agentId) || existingLive.activeForegroundTurnId) {
      throw new AgentTurnBusyError(`Cannot switch provider while agent ${agentId} is running`);
    }
    if (existingLive.pendingPermissions.size > 0) {
      throw new Error(
        `Cannot switch provider while agent ${agentId} has pending permission requests`,
      );
    }
  }

  /** Cut a running turn for a switch, once the target is known to be usable. */
  private async interruptRunForSwitch(agentId: string, toProvider: AgentProvider): Promise<void> {
    if (!this.hasInFlightRun(agentId)) return;
    this.requireEnabledProvider(toProvider);
    await this.requireAvailableClient({ provider: toProvider });
    await this.cancelAgentRunBefore(agentId, "switch");
  }

  private async ensureSourceAgentReadyForSwitch(
    agentId: string,
    scope: TimelineScope,
    storedRecord: StoredAgentRecord | null,
  ): Promise<ActiveManagedAgent | null> {
    if (storedRecord?.archivedAt) {
      throw new Error(`Agent is archived: ${agentId}`);
    }
    const existingLive = this.agents.get(agentId) ?? null;
    if (existingLive) {
      this.assertSourceAgentIdleForSwitch(agentId, existingLive);
      await this.settleOpenRewind(existingLive, { judge: false });
      return existingLive;
    }
    if (!storedRecord) {
      throw new AgentNotFoundError(agentId);
    }
    return await this.prepareDormantAgentForSwitch(agentId, scope, storedRecord);
  }

  private async prepareDormantAgentForSwitch(
    agentId: string,
    scope: TimelineScope,
    storedRecord: StoredAgentRecord,
  ): Promise<ActiveManagedAgent | null> {
    const existingHead = await this.timeline.describe(scope);
    if (existingHead?.rewind) {
      if (!existingHead.rewind.cut) {
        throw new RewindOutcomeUnknownError();
      }
      const completion = await this.timeline.completeRewind(scope, existingHead.rewind.id, {
        publish: (commit) => this.publishRetirement(agentId, commit),
      });
      if (completion.kind === "unpublished") {
        this.logger.error(
          { err: completion.error, agentId },
          "Failed to publish committed rewind before provider switch",
        );
      }
      return null;
    }
    if (existingHead) {
      return null;
    }
    if (!storedRecord.persistence) {
      await this.timeline.open(scope);
      return null;
    }
    const handle = toPersistenceHandle(storedRecord.persistence);
    await this.resumeAgentFromPersistenceInternal(
      handle,
      toResumeConfigFromStored(storedRecord),
      agentId,
      toResumeOptionsFromStored(storedRecord),
    );
    return this.requireSessionAgent(agentId);
  }

  private async extractSwitchSourceContext(
    agentId: string,
    existingLive: ActiveManagedAgent | null,
    storedRecord: StoredAgentRecord | null,
  ) {
    const raw = existingLive
      ? extractSwitchSourceFromLive(existingLive, storedRecord)
      : extractSwitchSourceFromStored(storedRecord!);
    const persistedTitle = await this.resolveInitialPersistedTitle(
      agentId,
      {
        provider: raw.fromProvider,
        cwd: raw.cwd,
        title: raw.titleCandidate,
      },
      raw.storedTitle,
    );
    return {
      ...raw,
      persistedTitle,
    };
  }

  private async closeLiveSessionForSwitch(
    existingLive: ActiveManagedAgent | null,
    agentId: string,
  ): Promise<void> {
    if (!existingLive) return;
    await this.closeReloadedSession(existingLive.session, agentId);
    await this.drainSessionEvents(agentId);
    await this.cancelRunningProviderSubagents(agentId);
    this.clearProviderBackgroundWork(agentId);
    await this.prepareAgentForClosure(existingLive, "provider switched");
  }

  private async ensureSwitchedAgentLiveForRetry(
    agentId: string,
    existingLive: ActiveManagedAgent | null,
    storedRecord: StoredAgentRecord | null,
  ): Promise<ManagedAgent> {
    if (existingLive) {
      return { ...existingLive };
    }
    if (!storedRecord) {
      throw new AgentNotFoundError(agentId);
    }
    if (storedRecord.persistence) {
      return await this.resumeAgentFromPersistenceInternal(
        toPersistenceHandle(storedRecord.persistence),
        toResumeConfigFromStored(storedRecord),
        agentId,
        toResumeOptionsFromStored(storedRecord),
      );
    }
    return await this.createAgentInternal(
      toResumeConfigFromStored(storedRecord),
      agentId,
      {
        approveProjectResources: !storedRecord.archivedAt,
        labels: storedRecord.labels,
        metadata: storedRecord.metadata,
        workspaceId: storedRecord.workspaceId,
        owner: storedRecord.owner,
        background: storedRecord.background,
        env: storedRecord.launchEnv,
      },
      {
        history: "keep",
        restoring: true,
        accountPoolBinding: storedRecord.accountPoolBinding,
      },
    );
  }

  private async tryResumeCommittedEmptySegmentSwitch(
    agentId: string,
    scope: TimelineScope,
    input: SwitchAgentProviderInput,
    existingLive: ActiveManagedAgent | null,
    storedRecord: StoredAgentRecord | null,
    source: {
      fromProvider: AgentProvider;
      persistedTitle: string | null;
      cwd: string;
    },
    markHandedOff: () => void,
  ): Promise<SwitchAgentProviderResult | null> {
    const activeHead = await this.timeline.describe(scope);
    if (!activeHead || activeHead.activeSegmentStartSeq <= 0) {
      return null;
    }
    const activeTail = await this.timeline.fetch(scope, {
      direction: "tail",
      limit: HANDOFF_TAIL_LIMIT,
      wholeTurns: true,
    });
    const hasPromptInSegment = activeTail.rows.some(
      (row) => row.seq > activeHead.activeSegmentStartSeq && row.item.type === "user_message",
    );
    if (hasPromptInSegment) {
      return null;
    }
    const agent = await this.ensureSwitchedAgentLiveForRetry(agentId, existingLive, storedRecord);
    const markerRow = activeTail.rows.find(
      (row) => row.seq === activeHead.activeSegmentStartSeq && row.item.type === "provider_switch",
    );
    const fromProvider =
      markerRow?.item.type === "provider_switch"
        ? markerRow.item.fromProvider
        : source.fromProvider;
    const handoff = buildProviderSwitchHandoff({
      rows: activeTail.rows.filter((row) => row.seq < activeHead.activeSegmentStartSeq),
      hasOlder: activeTail.hasOlder,
      fromProvider,
      toProvider: input.toProvider,
      agentTitle: source.persistedTitle,
      cwd: source.cwd,
    });
    const result: SwitchAgentProviderResult = {
      agent,
      handoffPrompt: prependHandoffAttachment(input.prompt, handoff.attachment),
      markerSeq: activeHead.activeSegmentStartSeq,
      context: handoff.summary,
    };
    if (input.admitFirstTurn) {
      await this.runWithSwitchAdmissionLock(
        agentId,
        (token) => input.admitFirstTurn!(result, token),
        markHandedOff,
      );
    }
    return result;
  }

  private async runWithSwitchAdmissionLock<T>(
    agentId: string,
    fn: (switchReservationToken: string) => Promise<T>,
    onRelease?: () => void,
  ): Promise<T> {
    const reservation = this.reserveProviderSwitch(agentId, onRelease);
    try {
      return await fn(reservation.token);
    } finally {
      reservation.release();
    }
  }

  private async commitProviderSwitchMarker(
    agentId: string,
    scope: TimelineScope,
    intentId: string,
    markerItem: ProviderSwitchTimelineItem,
    targetPersistence: AgentPersistenceHandle | null,
  ): Promise<number> {
    const commitResult = await this.timeline.commitProviderSwitch(scope, intentId, {
      markerEntry: { provider: markerItem.toProvider, item: markerItem },
      targetPersistence,
      publish: (commit) =>
        this.publishTimelineEvent(
          agentId,
          {
            type: "timeline",
            item: markerItem,
            provider: markerItem.toProvider,
          },
          commit,
        ),
    });
    if (commitResult.kind === "absent") {
      throw new Error(`Provider switch intent '${intentId}' disappeared before commit`);
    }
    if (commitResult.kind === "unpublished") {
      this.logger.error(
        { err: commitResult.error, agentId },
        "Failed to publish committed provider switch marker",
      );
    }
    return commitResult.row.seq;
  }

  private async buildActiveSwitchHandoff(
    scope: TimelineScope,
    existingLive: ActiveManagedAgent | null,
    source: {
      fromProvider: AgentProvider;
      persistedTitle: string | null;
      cwd: string;
    },
    toProvider: AgentProvider,
  ) {
    if (existingLive) {
      await this.settleOpenRewind(existingLive, { judge: false });
    }
    const tail = await this.timeline.fetch(scope, {
      direction: "tail",
      limit: HANDOFF_TAIL_LIMIT,
      wholeTurns: true,
    });
    return buildProviderSwitchHandoff({
      rows: tail.rows,
      hasOlder: tail.hasOlder,
      fromProvider: source.fromProvider,
      toProvider,
      agentTitle: source.persistedTitle,
      cwd: source.cwd,
    });
  }

  private async switchAgentProviderUnlocked(
    agentId: string,
    input: SwitchAgentProviderInput,
    markHandedOff: () => void,
  ): Promise<SwitchAgentProviderResult> {
    this.assertAcceptingAgentRegistrations();
    await this.reconcilePendingProviderSwitchUnlocked(agentId);

    const scope: TimelineScope = { agentId };
    const storedRecord = this.registry ? await this.registry.get(agentId) : null;
    const assertOriginalSwitchSource = () => {
      const currentSource = this.agents.get(agentId) ?? storedRecord;
      if (input.assertSourceCurrent) {
        if (!currentSource || storedRecord?.archivedAt)
          throw new Error("Delegated switch target changed");
        input.assertSourceCurrent(currentSource);
      }
    };
    assertOriginalSwitchSource();
    if (input.interruptRunning) await this.interruptRunForSwitch(agentId, input.toProvider);
    const existingLive = await this.ensureSourceAgentReadyForSwitch(agentId, scope, storedRecord);
    const source = await this.extractSwitchSourceContext(agentId, existingLive, storedRecord);
    const recheckSource = () =>
      input.assertSourceCurrent?.({
        provider: source.fromProvider,
        workspaceId: source.workspaceId,
        internal: source.internal,
      });
    recheckSource();
    this.reserveWorkspaceProviderRegistration(source.workspaceId);
    if (input.toProvider === source.fromProvider) {
      const resumed = await this.tryResumeCommittedEmptySegmentSwitch(
        agentId,
        scope,
        input,
        existingLive,
        storedRecord,
        source,
        markHandedOff,
      );
      if (resumed) {
        return resumed;
      }
      throw new AgentAlreadyOnProviderError(agentId, input.toProvider);
    }

    this.requireEnabledProvider(input.toProvider);
    const targetClient = await this.requireAvailableClient({
      provider: input.toProvider,
    });

    const targetConfig = resolveSwitchTargetConfig(input, source, existingLive, storedRecord);
    const hadPreviousPaseoToolPolicy = this.paseoToolPolicies.has(agentId);
    const previousPaseoToolPolicy = this.paseoToolPolicies.get(agentId);
    const { storedConfig, launchConfig, paseoToolPolicy } = await this.prepareSessionConfig(
      targetConfig,
      agentId,
      {
        env: source.launchEnv,
      },
    );

    let targetSession: AgentSession | undefined;
    let intent: TimelineProviderSwitchIntent | null = null;
    let closedExisting = false;
    let committed = false;
    let handedToRegistration = false;
    let switchReservation: { token: string; release: () => void } | null = null;

    try {
      this.paseoToolPolicies.set(agentId, paseoToolPolicy);
      const { launchContext, paseoToolsDelivery, bindManagerSession } =
        await this.buildLaunchContext(
          agentId,
          targetClient,
          launchConfig,
          paseoToolPolicy,
          source.launchEnv,
          {
            reason: "create",
            purpose: "interactive",
            workspaceId: source.workspaceId ?? null,
            title: source.persistedTitle,
            background: source.background,
            owner: source.owner,
            labels: source.labels,
            metadata: source.metadata,
            approveProjectResources: !input.assertSourceCurrent,
            internal: source.internal === true,
          },
        );
      const providerLaunchConfig = this.resolveProviderLaunchConfig(
        launchConfig,
        launchContext,
        paseoToolsDelivery,
      );
      const launchedOptions = this.launchOptionsFor({
        client: targetClient,
        own: storedConfig.providerOptions,
      });

      recheckSource();
      targetSession = await targetClient.createSession(providerLaunchConfig, launchContext);
      await this.requireExternalMcpSupport(targetSession, providerLaunchConfig, launchContext);
      const targetRuntimeInfo = await targetSession.getRuntimeInfo().catch(() => undefined);
      const targetPersistence = normalizePersistenceForConfig(
        targetSession.describePersistence(),
        storedConfig,
      );

      // Re-verify idle right before committing/closing the source session, then immediately
      // reserve exclusive switch admission without yielding so no turn or rewind can sneak in
      // and waitForAgentEvent follows this chat seamlessly through session replacement.
      this.assertSourceAgentIdleForSwitch(agentId, existingLive);
      switchReservation = this.reserveProviderSwitch(agentId, markHandedOff);

      // Read handoff AFTER reserving switch admission and settling any open rewind so
      // the marker context and first prompt reflect the exact active history.
      const handoff = await this.buildActiveSwitchHandoff(
        scope,
        existingLive,
        source,
        input.toProvider,
      );

      recheckSource();
      intent = await this.timeline.beginProviderSwitch(scope, {
        messageId: input.messageId,
        fromProvider: source.fromProvider,
        fromPersistence: source.fromPersistence,
        fromModel: source.fromModel,
        toProvider: input.toProvider,
        toConfig: toSerializableAgentConfig(storedConfig),
        targetPersistence,
        context: handoff.summary,
      });

      recheckSource();
      await this.closeLiveSessionForSwitch(existingLive, agentId);
      closedExisting = existingLive !== null;
      this.assertAcceptingAgentRegistrations();

      const markerItem: ProviderSwitchTimelineItem = {
        type: "provider_switch",
        fromProvider: source.fromProvider,
        toProvider: input.toProvider,
        fromModel: source.fromModel,
        ...switchMarkerDetails(
          targetRuntimeInfo,
          storedConfig,
          source.fromPersistence,
          targetPersistence,
        ),
        context: handoff.summary,
      };
      recheckSource();
      const markerSeq = await this.commitProviderSwitchMarker(
        agentId,
        scope,
        intent.id,
        markerItem,
        targetPersistence,
      );
      committed = true;

      const previousSessions = appendUniquePreviousSession(
        storedRecord?.previousSessions,
        source.fromPersistence,
      );
      handedToRegistration = true;
      const switchedAgent = await this.registerSession(targetSession, storedConfig, agentId, {
        launchedOptions,
        bindManagerSession,
        labels: source.labels,
        metadata: source.metadata,
        workspaceId: source.workspaceId,
        owner: source.owner,
        background: source.background,
        launchEnv: source.launchEnv,
        createdAt: source.createdAt,
        updatedAt: new Date(),
        lastUserMessageAt: source.lastUserMessageAt,
        lastSettledTurnId: source.lastSettledTurnId,
        lastSettledNotificationSource: source.lastSettledNotificationSource,
        initialTitle: source.persistedTitle,
        previousSessions,
        restoring: true,
      });
      this.syncAgentMcpTokenAfterLaunch(agentId, providerLaunchConfig);

      await this.timeline.completeProviderSwitch(scope, intent.id);

      const result: SwitchAgentProviderResult = {
        agent: switchedAgent,
        handoffPrompt: prependHandoffAttachment(input.prompt, handoff.attachment),
        markerSeq,
        context: handoff.summary,
      };
      if (input.admitFirstTurn) {
        await input.admitFirstTurn(result, switchReservation.token);
      }
      return result;
    } catch (error) {
      if (!committed && intent) {
        await this.timeline.abandonProviderSwitch(scope, intent.id).catch(() => undefined);
      }
      throw error;
    } finally {
      switchReservation?.release();
      if (!handedToRegistration) {
        await this.cleanupFailedProviderSwitch({
          agentId,
          closedExisting,
          hadPreviousPaseoToolPolicy,
          previousPaseoToolPolicy,
          targetSession,
        });
      }
    }
  }

  private async cleanupFailedProviderSwitch(params: {
    agentId: string;
    closedExisting: boolean;
    hadPreviousPaseoToolPolicy: boolean;
    previousPaseoToolPolicy: ProviderPaseoToolsPolicy | undefined;
    targetSession: AgentSession | undefined;
  }): Promise<void> {
    // The closed agent drops its plugin record; a launch that never closed it leaves the rollback to launchAgent.
    if (params.closedExisting) {
      this.detachPluginTools(params.agentId);
      this.mcpTokenRegistry.revoke(params.agentId);
    }
    this.restoreToolPolicyOnSwitchFailure(
      params.agentId,
      params.hadPreviousPaseoToolPolicy,
      params.previousPaseoToolPolicy,
    );
    if (params.targetSession) {
      await this.closeUnregisteredSession(params.targetSession);
    }
  }

  private restoreToolPolicyOnSwitchFailure(
    agentId: string,
    hadPrevious: boolean,
    previous: ProviderPaseoToolsPolicy | undefined,
  ): void {
    if (hadPrevious) {
      this.paseoToolPolicies.set(agentId, previous);
    } else {
      this.paseoToolPolicies.delete(agentId);
    }
  }

  private reloadSession(
    agentId: string,
    overrides?: Partial<AgentSessionConfig>,
    options?: { rehydrateFromDisk?: boolean; requireVoiceSpeak?: boolean },
  ): Promise<{ agent: ManagedAgent; rewind: RewindSettlement }> {
    return this.launchAgent(agentId, () => this.reopenAgentSession(agentId, overrides, options));
  }

  /**
   * Runs one provider launch: create, resume, import, or reopen. Its plugin open takes over the session once
   * `registerSession` admits the agent. A launch that fails before then discards that open, so a session still
   * running keeps its plugin tools.
   */
  private async launchAgent<T>(agentId: string, launch: () => Promise<T>): Promise<T> {
    if (!this.workspaceRegistrationAdmissions.getStore()) {
      return this.trackAgentRegistrationOperation(() => this.launchAgent(agentId, launch));
    }
    this.launchingAgents.add(agentId);
    try {
      return await launch();
    } catch (error) {
      this.pluginSessions?.sessionLaunchFailed(agentId);
      if (!this.agents.has(agentId)) {
        this.mcpTokenRegistry.revoke(agentId);
      }
      throw error;
    } finally {
      this.launchingAgents.delete(agentId);
    }
  }

  private async reopenAgentSession(
    agentId: string,
    overrides?: Partial<AgentSessionConfig>,
    options?: { rehydrateFromDisk?: boolean; requireVoiceSpeak?: boolean },
  ): Promise<{ agent: ManagedAgent; rewind: RewindSettlement }> {
    this.assertAcceptingAgentRegistrations();
    let existing = this.requireSessionAgent(agentId);
    this.reserveWorkspaceProviderRegistration(existing.workspaceId);
    if (this.hasInFlightRun(agentId)) {
      await this.cancelAgentRunBefore(agentId, "reload");
      existing = this.requireSessionAgent(agentId);
    }
    // An open rewind is judged from the resumed session's history.
    const settleRewind = ((await this.timeline.describe({ agentId }))?.rewind ?? null) !== null;
    const preservedLastUsage = existing.lastUsage;
    const preservedSessionMetrics = existing.sessionMetrics;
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
          supportsDetachedConversation(
            handle?.provider,
            {
              ...existing,
              internal: existing.internal || existing.config.internal,
            },
            refreshConfig.cwd,
          ),
        ),
      },
    );
    const hadPreviousPaseoToolPolicy = this.paseoToolPolicies.has(agentId);
    const previousPaseoToolPolicy = this.paseoToolPolicies.get(agentId);
    const { launchContext, paseoToolsDelivery, bindManagerSession } = await this.buildLaunchContext(
      agentId,
      client,
      launchConfig,
      paseoToolPolicy,
      existing.launchEnv,
      {
        reason: "refresh",
        purpose: "interactive",
        workspaceId: existing.workspaceId,
        title: await this.resolveInitialPersistedTitle(agentId, existing.config, null),
        background: existing.background,
        owner: existing.owner,
        labels: existing.labels,
        metadata: existing.metadata,
        approveProjectResources: !existing.internal,
        internal: existing.internal === true,
      },
    );
    const providerLaunchConfig = this.resolveReloadLaunchConfig(
      existing,
      launchConfig,
      launchContext,
      paseoToolsDelivery,
      options,
    );

    let session: AgentSession | undefined;
    let closedExisting: ManagedAgentClosed | undefined;
    let handedToRegistration = false;
    try {
      // A persisted thread can have only one writer, even when its turn is idle.
      await this.closeReloadedSession(existing.session, agentId);
      await this.drainSessionEvents(agentId);
      await this.cancelRunningProviderSubagents(agentId);
      this.clearProviderBackgroundWork(agentId);
      closedExisting = await this.prepareAgentForClosure(existing, "agent reloaded");
      await this.persistSnapshot(closedExisting);
      this.assertAcceptingAgentRegistrations();

      this.paseoToolPolicies.set(agentId, paseoToolPolicy);
      const launchedOptions = this.launchOptionsFor({
        client,
        own: storedConfig.providerOptions,
      });
      session = handle
        ? await client.resumeSession(
            handle,
            resumeContextConfig(providerLaunchConfig, handle, existing),
            launchContext,
          )
        : await client.createSession(providerLaunchConfig, launchContext);
      await this.requireExternalMcpSupport(session, providerLaunchConfig, launchContext);
      this.assertVoiceSpeakSupportIfRequired(session, providerLaunchConfig, launchContext, options);
      this.assertAcceptingAgentRegistrations();
      if (launchConfig.detachedLeadProjectCwd)
        this.detachedLeadSessionDirectories.set(session, launchConfig.cwd);

      // Preserve existing labels and timeline during reload.
      handedToRegistration = true;
      const registered = this.registerSession(session, storedConfig, agentId, {
        launchedOptions,
        bindManagerSession,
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
        lastUsage: preservedLastUsage,
        sessionMetrics: preservedSessionMetrics,
        lastError: preservedLastError,
        lastSettledTurnId: existing.lastSettledTurnId ?? null,
        lastSettledNotificationSource: existing.lastSettledNotificationSource,
        attention: preservedAttention,
        restoring: true,
      }).then((snapshot) => {
        this.syncAgentMcpTokenAfterLaunch(agentId, providerLaunchConfig);
        return snapshot;
      });
      return settleRewind
        ? registered.then((snapshot) => this.settleRewindAfterResume(snapshot))
        : registered.then((agent) => ({ agent, rewind: "none" as const }));
    } catch (error) {
      if (closedExisting) {
        this.emitClosedAgent(closedExisting, { persist: false });
      } else if (this.agents.get(agentId) === existing) {
        existing.lifecycle = "error";
        existing.lastError = error instanceof Error ? error.message : String(error);
        existing.lastSettledTurnId = randomUUID();
        existing.lastSettledNotificationSource = undefined;
        this.raiseErrorAttention(existing);
        this.emitState(existing);
      }
      throw error;
    } finally {
      if (!handedToRegistration) {
        // The closed agent drops its plugin record; a launch that never closed it leaves the rollback to launchAgent.
        if (closedExisting) {
          this.detachPluginTools(agentId);
          this.mcpTokenRegistry.revoke(agentId);
        }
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

  /**
   * Brings in what the provider's own history adds to the agent's owned history, which is never
   * changed: rows the provider has after the owned conversation are appended as ordinary live rows.
   * A mismatch in the prompt sequence is reported as `diverged` and changes nothing.
   */
  reconcileProviderHistory(agentId: string): Promise<ProviderHistoryReconcile> {
    return this.runLifecycleMutation(agentId, async () => {
      const agent = this.requireSessionAgent(agentId);
      const history = await this.readProviderHistory(agent.session.streamHistory());
      const result = await this.timeline.reconcileProviderHistory({ agentId }, history.entries, {
        publish: (commits) => {
          for (const commit of commits) {
            this.publishTimelineEvent(agentId, historyEvent(agent.provider, commit), commit);
          }
        },
      });
      this.logger.info({ agentId, result: result.kind }, "agent.provider_history.reconciled");
      if (result.kind === "diverged" || result.kind === "rewind_open") {
        if (result.kind === "diverged") {
          this.logger.warn({ agentId, reason: result.reason }, "agent.provider_history.diverged");
        }
        return result;
      }
      if (result.kind === "unchanged") {
        if (history.sessionMetrics !== undefined) {
          agent.sessionMetrics = history.sessionMetrics;
          this.emitState(agent);
        }
        return result;
      }
      if (result.kind === "unpublished") {
        this.logger.error({ err: result.error, agentId }, "Failed to publish provider history");
      }
      await this.applyProviderSubagentHistory(agentId, history.subagents, {
        dispatch: true,
      });
      if (history.sessionMetrics !== undefined) {
        agent.sessionMetrics = history.sessionMetrics;
      }
      this.touchUpdatedAt(agent);
      this.emitState(agent);
      return { kind: "appended" };
    });
  }

  /** Whether the timeline holds the agent's history, so reads need no provider session. */
  async hasStoredHistory(agentId: string): Promise<boolean> {
    return (await this.timeline.describe({ agentId })) !== null;
  }

  /** Validates a reload's launch before it closes the running session. */
  private resolveReloadLaunchConfig(
    existing: ActiveManagedAgent,
    launchConfig: AgentSessionConfig,
    launchContext: AgentLaunchContext,
    paseoToolsDelivery: PaseoToolsDelivery,
    options?: { requireVoiceSpeak?: boolean },
  ): AgentSessionConfig {
    const providerLaunchConfig = this.resolveProviderLaunchConfig(
      launchConfig,
      launchContext,
      paseoToolsDelivery,
    );
    const mcpServers = stripInternalPaseoMcpServer(providerLaunchConfig).mcpServers ?? {};
    if (
      Object.keys(mcpServers).length > 0 &&
      existing.session.capabilities.supportsMcpServers !== true
    ) {
      throw this.unsupportedMcpError(providerLaunchConfig, launchContext);
    }
    this.assertVoiceSpeakSupportIfRequired(
      existing.session,
      providerLaunchConfig,
      launchContext,
      options,
    );
    return providerLaunchConfig;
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
        identity = Object.freeze({ openedAt: Date.now() });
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
        lastActivityAt: Math.max(updatedAt.getTime(), identity.openedAt),
        isEligible,
        hasPendingApproval: () =>
          this.agents.get(agent.id) === agent &&
          (agent.pendingPermissions.size > 0 ||
            agent.inFlightPermissionResponses.size > 0 ||
            agent.session.getPendingPermissions().length > 0),
        isBusyForeground: () => this.isInstalledUpdateKnownForeground(agent, false),
        isAwaitingApproval: () => this.isInstalledUpdateKnownForeground(agent, true),
        probeRuntimeStop: agent.session.probeRuntimeStop
          ? () => agent.session.probeRuntimeStop!(agent.persistence ?? null)
          : undefined,
        isUnstartedForInstalledUpdate: async () => {
          const isBlankLiveRegistration = () =>
            isEligible() &&
            !agent.persistence &&
            !agent.session.id &&
            !agent.session.describePersistence() &&
            agent.activeTurnId === null &&
            agent.lastUserMessageAt === null &&
            agent.lastUsage === undefined &&
            !agent.lastError &&
            this.backgroundWork.list(agent.id).length === 0;
          if (!isBlankLiveRegistration()) return false;
          const [record, children] = await Promise.all([
            this.registry?.get(agent.id),
            this.providerSubagents.list(agent.id),
          ]);
          if (
            !record ||
            record.internal ||
            record.archivedAt ||
            record.persistence ||
            children.length
          )
            return false;
          const head = await this.timeline.describe({ agentId: agent.id });
          return (
            head?.seq === 0 && !head.rewind && !head.providerSwitch && isBlankLiveRegistration()
          );
        },
        canStopRuntime: agent.session.canStopRuntime?.bind(agent.session),
        closeIfEligible: async (revalidate) => {
          if (!agent.persistence?.sessionId) return false;
          // Block prompt admission before entering the close lane. A skipped close also
          // releases this barrier, so the waiting prompt keeps the existing runtime.
          this.collectingRuntimes.add(agent.id);
          try {
            return Boolean(
              await this.runLifecycleMutation(agent.id, () =>
                this.closeAgentRuntime(agent.id, () => isEligible() && revalidate()),
              ),
            );
          } finally {
            this.collectingRuntimes.delete(agent.id);
          }
        },
      });
    }
    return candidates;
  }

  private isInstalledUpdateKnownForeground(
    agent: LiveManagedAgent,
    awaitingApproval: boolean,
  ): boolean {
    if (
      this.agents.get(agent.id) !== agent ||
      agent.internal ||
      agent.lifecycle !== "running" ||
      agent.activeForegroundTurnId === null ||
      !this.runs.hasRun(agent.id) ||
      Boolean(agent.pendingTurnClaim) ||
      this.lifecycleMutationTails.has(agent.id)
    )
      return false;
    const hasApproval =
      agent.pendingPermissions.size > 0 ||
      agent.inFlightPermissionResponses.size > 0 ||
      agent.session.getPendingPermissions().length > 0;
    return hasApproval === awaitingApproval;
  }

  private runtimeHasNoPendingWork(agent: LiveManagedAgent, forArchive = false): boolean {
    return (
      !this.workerHandoffs.has(agent.id) &&
      (agent.lifecycle === "idle" || agent.lifecycle === "error") &&
      !agent.internal &&
      agent.activeForegroundTurnId === null &&
      !this.runs.hasRun(agent.id) &&
      !this.providerSwitchReservations.has(agent.id) &&
      !agent.pendingTurnClaim &&
      (forArchive ? !hasBlockingArchiveRequest(agent) : agent.pendingPermissions.size === 0) &&
      agent.inFlightPermissionResponses.size === 0 &&
      (this.collectingRuntimes.has(agent.id) || !this.lifecycleMutationTails.has(agent.id)) &&
      !this.foregroundMutationTails.has(agent.id) &&
      !this.replacementMutationTails.has(agent.id) &&
      !this.sessionEventTails.has(agent.id) &&
      !this.runningProviderSubagents.has(agent.id)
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

  private async closeAgentRuntime(
    agentId: string,
    canClose?: () => boolean,
    options?: { emitState?: boolean },
  ): Promise<ManagedAgentClosed | null> {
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
    if (canClose && !canClose()) return null;
    // Retain ownership until shutdown succeeds. A failed close may still own a
    // native writer, so publishing a resumable closed snapshot would orphan it.
    await agent.session.close();
    await this.drainSessionEvents(agentId);
    await this.cancelRunningProviderSubagents(agentId);
    // close() drops the session's subscribers before the provider could report an empty list.
    this.clearProviderBackgroundWork(agentId);
    const closedAgent = await this.prepareAgentForClosure(agent, "agent closed");

    let persistError: unknown;
    try {
      await this.persistSnapshot(closedAgent);
    } catch (error) {
      persistError = error;
    }
    this.detachPluginTools(agentId);
    this.mcpTokenRegistry.revoke(agentId);
    this.emitClosedAgent(closedAgent, {
      persist: false,
      emitState: persistError !== undefined ? true : options?.emitState,
    });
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
    return closedAgent;
  }

  /**
   * Closing a runtime stops the children it reported running. A child it never reported keeps its
   * last reported status: nothing this daemon observed says how it ended.
   */
  private async cancelRunningProviderSubagents(parentAgentId: string): Promise<void> {
    const running = this.runningProviderSubagents.get(parentAgentId);
    this.runningProviderSubagents.delete(parentAgentId);
    if (!running?.size) return;
    for (const subagent of await this.providerSubagents.list(parentAgentId, {
      ids: running,
    })) {
      const event = await this.providerSubagents.apply(parentAgentId, subagent.provider, {
        type: "upsert",
        id: subagent.id,
        status: "canceled",
      });
      if (event) this.publishProviderSubagent(event);
    }
  }

  beginAgentArchive(agentId: string): () => void {
    return this.awaitedAgents?.beginAgentArchive?.(agentId) ?? (() => undefined);
  }

  /** Captures whether an agent currently has active work before archive/delete tears it down. */
  capturePreClosureActiveState(agentId: string): {
    wasActive: boolean;
    hasQueuedMessageFrom: (subscriberAgentId: string) => boolean;
  } {
    const hasOwnNonQueueWork =
      this.hasInFlightRun(agentId) ||
      this.getAgentWaitingOn(agentId) > 0 ||
      this.hasPendingWakeup(agentId) ||
      this.hasPendingPermissions(agentId);
    const pendingSources = this.archivedQueueBoundary?.pendingSources?.(agentId) ?? [];
    const pendingIdCount = this.archivedQueueBoundary?.pendingIds(agentId).length ?? 0;
    const hasAnyQueue = pendingSources.length > 0 || pendingIdCount > 0;
    const queuedMessageSenders = new Set<string>();
    for (const source of pendingSources) {
      if (source?.kind === "agent-message") {
        queuedMessageSenders.add(source.agentId);
      }
    }
    return {
      wasActive: hasOwnNonQueueWork || hasAnyQueue,
      hasQueuedMessageFrom: (subscriberAgentId: string) =>
        queuedMessageSenders.has(subscriberAgentId),
    };
  }

  async assertOrdinarySessions(ids: readonly string[], workspaceIds: readonly string[] = []) {
    const anchors = this.paseoHome
      ? await defaultAssistantSelection(this, this.paseoHome).lifecycleAnchors(ids, workspaceIds)
      : new Set(ids);
    for (const id of anchors) {
      const agent = this.agents.get(id) ?? (await this.registry?.get(id));
      if (agent?.labels?.["neko.coordinator"] === "true")
        throw Error("Personal coordinator is protected from ordinary archive and deletion.");
    }
  }

  async archiveAgent(
    agentId: string,
    archivedAt?: string,
    options?: { actorAgentId?: string },
  ): Promise<{ archivedAt: string }> {
    return this.runAgentArchive(agentId, archivedAt, () =>
      this.archiveAgentUnlocked(agentId, archivedAt, options),
    );
  }

  async archiveAgentForClient(
    agentId: string,
    options?: { actorAgentId?: string },
  ): Promise<{ archivedAt: string }> {
    return this.runAgentArchive(agentId, undefined, async () => {
      const preClosure = this.capturePreClosureActiveState(agentId);
      const releaseArchiveGuard = this.awaitedAgents?.beginAgentArchive?.(agentId);
      try {
        if (this.getAgent(agentId)) {
          if (this.hasInFlightRun(agentId))
            await this.cancelAgentRun(agentId, { allowForce: false });
          await this.clearAgentAttentionUnlocked(agentId).catch(() => undefined);
        }
        return await this.archiveAgentUnlocked(agentId, undefined, {
          ...options,
          preClosure,
        });
      } finally {
        releaseArchiveGuard?.();
      }
    });
  }

  /** A delegated archive is a soft change to exactly one inactive record. */
  async archiveIdleAgentForClient(
    agentId: string,
    assertAuthorized: () => Promise<unknown>,
  ): Promise<{ archivedAt: string }> {
    return this.runLifecycleMutation(agentId, async () => {
      await assertAuthorized();
      const current = this.getAgent(agentId);
      if (
        this.hasInFlightRun(agentId) ||
        current?.lifecycle === "initializing" ||
        (current &&
          (hasBlockingArchiveRequest(current) || this.listAgentBackgroundWork(agentId).length > 0))
      )
        throw new Error("This session has active work");
      return this.archiveAgentUnlocked(agentId, undefined, undefined, false);
    });
  }

  /**
   * Soft-archive the source of a conversation replacement, without stopping work
   * or touching child records. Only a server-owned accepted-replacement lookup
   * may supply the proof; do not forward request payloads or attachment metadata.
   */
  async archiveReplacedConversation(
    sourceAgentId: string,
    verifyAcceptedReplacement: () => Promise<{
      sourceAgentId: string;
      replacementAgentId: string;
      sourceUpdatedAt: string;
      sourceHead?: {
        epoch: string;
        endSeq: number | null;
        retirementCount: number;
      };
      workspaceId: string;
    } | null>,
  ): Promise<{ archivedAt: string }> {
    return this.runLifecycleMutation(sourceAgentId, async () => {
      const proof = await verifyAcceptedReplacement();
      if (
        !proof ||
        proof.sourceAgentId !== sourceAgentId ||
        proof.replacementAgentId === sourceAgentId
      )
        throw new Error("No verified conversation replacement");

      const registry = this.requireRegistry();
      const [source, replacement] = await Promise.all([
        registry.get(sourceAgentId),
        registry.get(proof.replacementAgentId),
      ]);
      if (
        !source ||
        source.internal ||
        source.archivedAt ||
        source.workspaceId !== proof.workspaceId
      )
        throw new Error("The source conversation changed");
      await this.assertConversationReplacementHead(
        sourceAgentId,
        proof.sourceHead,
        source.updatedAt,
        proof.sourceUpdatedAt,
      );
      // A real, accepted replacement may still be persisting its first
      // turn. Require the exact live or durable workspace identity.
      const replacementAgent = this.getAgent(proof.replacementAgentId) ?? replacement;
      if (
        !replacementAgent ||
        replacementAgent.internal ||
        replacement?.archivedAt ||
        replacementAgent.workspaceId !== proof.workspaceId
      )
        throw new Error("The replacement conversation changed");

      const live = this.getAgent(sourceAgentId);
      if (
        this.hasInFlightRun(sourceAgentId) ||
        live?.pendingPermissions.size ||
        this.queuedFollowUpHook?.hasReadyFollowUp(sourceAgentId)
      )
        throw new Error("The source conversation still has active work");

      return this.archiveAgentUnlocked(sourceAgentId, undefined, undefined, false);
    });
  }

  private async assertConversationReplacementHead(
    agentId: string,
    expected: { epoch: string; endSeq: number | null; retirementCount: number } | undefined,
    actualTimestamp: string,
    expectedTimestamp: string,
  ) {
    if (!expected) {
      if (actualTimestamp !== expectedTimestamp) throw new Error("The source conversation changed");
      return;
    }
    const head = await this.fetchTimeline(agentId, {
      direction: "tail",
      limit: 0,
    });
    if (
      head.epoch !== expected.epoch ||
      head.endSeq !== expected.endSeq ||
      head.retirementCount !== expected.retirementCount
    )
      throw new Error("The source conversation history changed");
  }

  private async runAgentArchive(
    agentId: string,
    requestedArchivedAt: string | undefined,
    archive: () => Promise<{ archivedAt: string }>,
  ): Promise<{ archivedAt: string }> {
    const current = this.lifecycleMutationTails.get(agentId)?.archive;
    if (current && current.requestedArchivedAt === requestedArchivedAt) return current.result;

    // Only consecutive archives share a result. The timestamp is visible before
    // the child cascade finishes, so duplicates must also wait for that outcome.
    const { result, tail } = this.enqueueLifecycleMutation(agentId, async () => {
      await this.assertOrdinarySessions([agentId]);
      return archive();
    });
    tail.archive = { requestedArchivedAt, result };
    return result;
  }

  private async archiveAgentUnlocked(
    agentId: string,
    requestedArchivedAt?: string,
    options?: {
      actorAgentId?: string;
      preClosure?: {
        wasActive: boolean;
        hasQueuedMessageFrom: (subscriberAgentId: string) => boolean;
      };
    },
    cascade = true,
  ): Promise<{ archivedAt: string }> {
    await this.assertOrdinarySessions([agentId]);
    const preClosure = options?.preClosure ?? this.capturePreClosureActiveState(agentId);
    const agent = this.agents.get(agentId);
    if (!agent) {
      // A concurrent archive or runtime close may have retired or unloaded the live entry
      // while this call waited behind it in the agent's lifecycle lane.
      const retiredInternal = this.getRetiredInternalAgent(agentId);
      if (retiredInternal) {
        return { archivedAt: retiredInternal.record.archivedAt };
      }
      if (this.registry) {
        const stored = await this.registry.get(agentId);
        if (stored) {
          if (stored.archivedAt) {
            return { archivedAt: stored.archivedAt };
          }
          const archived = await this.archiveSnapshotUnlocked(
            agentId,
            requestedArchivedAt ?? new Date().toISOString(),
            options,
            cascade,
          );
          if (!archived.archivedAt) {
            throw new Error(`Agent missing archivedAt after archive: ${agentId}`);
          }
          return { archivedAt: archived.archivedAt };
        }
      }
      validateAgentId(agentId, "archiveAgent");
      throw new Error(`Unknown agent '${agentId}'`);
    }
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
      if (cascade) await this.cascadeArchiveChildren(record);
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

    const archivedRecord = await this.markRecordArchived(stored, requestedArchivedAt, {
      actorAgentId: options?.actorAgentId,
      preClosure,
    });
    const { archivedAt } = archivedRecord;
    agent.updatedAt = new Date(archivedRecord.updatedAt);
    await this.closeAgentRuntime(agentId);
    await this.syncNativeArchiveState(stored, "archive");
    // The history and provider children stay: an archived chat reads them without its provider.
    this.paseoToolPolicies.delete(agentId);

    if (cascade) await this.cascadeArchiveChildren(archivedRecord);
    this.runs.discardAgentHistory(agentId);

    return { archivedAt };
  }

  // Children created via the MCP `create_agent` tool carry the parent-agent-id
  // label pointing back at the caller. Archiving the parent cascades to those
  // children so subagent fleets don't outlive their orchestrator. Detached
  // handoff agents omit this label, so they stand outside the cascade.
  private async cascadeArchiveChildren(
    parent: Pick<ArchivedStoredAgentRecord, "id" | "workspaceId" | "archivedAt">,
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
          await this.archiveAgentUnlocked(currentChild.id, parent.archivedAt);
        } else {
          await this.archiveSnapshotUnlocked(currentChild.id, parent.archivedAt);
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
        await this.archiveAgentUnlocked(current.id, parent.archivedAt);
      });
    }
  }

  private async markRecordArchived(
    record: StoredAgentRecord,
    archivedAt = new Date().toISOString(),
    options?: {
      actorAgentId?: string;
      preClosure?: {
        wasActive: boolean;
        hasQueuedMessageFrom: (subscriberAgentId: string) => boolean;
      };
    },
  ): Promise<ArchivedStoredAgentRecord> {
    const preClosure = options?.preClosure ?? this.capturePreClosureActiveState(record.id);
    const archivedRecord = await this.persistArchivedRecord(record, {
      archivedAt: record.archivedAt ?? archivedAt,
      updatedAt: archivedAt,
    });

    if (this.agents.has(record.id)) {
      this.notifyAgentState(record.id);
    } else if (!archivedRecord.internal) {
      this.dispatchStoredAgentState(archivedRecord);
    }

    await this.fireAgentArchived(record.id, {
      actorAgentId: options?.actorAgentId,
      title: archivedRecord.title,
      wasActive: preClosure.wasActive,
      hasQueuedMessageFrom: preClosure.hasQueuedMessageFrom,
    });

    return archivedRecord;
  }

  private async persistArchivedRecord(
    record: StoredAgentRecord,
    options: { archivedAt: string; updatedAt: string },
  ): Promise<ArchivedStoredAgentRecord> {
    const pendingIds = this.archivedQueueBoundary?.pendingIds(record.id);
    const archivedRecord = buildArchivedAgentRecord(record, {
      ...options,
      ...(pendingIds?.length ? { archivedQueueIds: pendingIds } : {}),
    });
    await this.requireRegistry().upsert(archivedRecord);
    if (!record.archivedAt && !record.internal) {
      this.pluginLifecycle?.emit("agent.archive.after", {
        agent: describeHookAgent(archivedRecord),
        archivedAt: archivedRecord.archivedAt,
      });
    }
    return archivedRecord;
  }

  private async fireAgentArchived(agentId: string, context?: AgentArchivedContext): Promise<void> {
    const boundary = this.archivedQueueBoundary;
    if (boundary) {
      let cleared = false;
      let unclearedIds: readonly string[] = [];
      try {
        const result = await boundary.clearArchived(
          agentId,
          context?.actorAgentId || context?.title !== undefined
            ? {
                ...(context?.actorAgentId ? { actorAgentId: context.actorAgentId } : {}),
                ...(context?.title !== undefined ? { recipientTitle: context.title } : {}),
              }
            : undefined,
        );
        cleared = result.cleared;
        if (!result.cleared) unclearedIds = result.unclearedIds;
      } catch (error) {
        this.logger.warn({ err: error, agentId }, "Could not clear archived agent's queue");
      }
      if (this.registry) {
        try {
          if (cleared) {
            await this.registry.setArchivedQueueIds(agentId, undefined);
          } else if (unclearedIds.length) {
            await this.registry.setArchivedQueueIds(agentId, unclearedIds, {
              mode: "merge",
            });
          }
        } catch (error) {
          this.logger.warn({ err: error, agentId }, "Could not persist archived queue ids");
        }
      }
    }
    const callback = this.onAgentArchived;
    if (!callback) {
      return;
    }
    try {
      await callback(agentId, context);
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
        policyAnsweredPermissions: new Set(),
        pendingTurnClaim: null,
        activeForegroundTurnId: null,
        activeTurnId: null,
        activeTurnStartedAt: null,
        foregroundTurnWaiters: new Set(),
        finalizedForegroundTurnIds: new Set(),
        unsubscribeSession: null,
        persistence: record.persistence ?? null,
        lastSettledTurnId: record.lastSettledTurnId ?? null,
        lastSettledNotificationSource: record.lastSettledNotificationSource,
        lastUserMessageAt: record.lastUserMessageAt ? new Date(record.lastUserMessageAt) : null,
        lastUsage: undefined,
        sessionMetrics: record.sessionMetrics,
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

  /**
   * Rejects a legacy settings mutation (no `expectedProvider`) that arrives while a provider
   * switch is in flight so edits for the departing provider cannot land on the target session.
   */
  assertSettingsMutationAllowedDuringSwitch(
    agentId: string,
    options?: { expectedProvider?: AgentProvider },
  ): void {
    if (!options?.expectedProvider && this.hasActiveProviderSwitch(agentId)) {
      throw new Error(
        `Cannot update settings while agent ${agentId} is switching providers without specifying expectedProvider`,
      );
    }
  }

  /** Throws AgentModeUnavailableError when the loaded agent's session does not list the mode. */
  assertModeAvailable(agentId: string, modeId: string): void {
    const agent = this.getAgent(agentId);
    if (agent) assertModeListed({ agent, modeId });
  }

  async setAgentMode(
    agentId: string,
    modeId: string,
    options?: { expectedProvider?: AgentProvider },
  ): Promise<AgentProviderNotice | null> {
    this.assertSettingsMutationAllowedDuringSwitch(agentId, options);
    if (!modeId.trim()) throw new AgentModeUnavailableError("Mode ID cannot be empty");
    return this.runLifecycleMutation(agentId, () =>
      this.withLiveInteractiveSessionUnlocked(
        agentId,
        async (agent) => {
          let notice: AgentProviderNotice | null;
          try {
            notice = (await agent.session.setMode(modeId)) ?? null;
          } catch (error) {
            if (!isStaleProviderSessionError(error))
              assertModeListed({ agent, modeId, cause: error });
            throw error;
          }
          await this.drainSessionEvents(agentId);
          const currentMode = (await agent.session.getCurrentMode()) ?? modeId;
          agent.config.modeId = currentMode ?? undefined;
          agent.currentModeId = currentMode;
          // Update runtimeInfo to reflect the new mode
          if (agent.runtimeInfo) {
            agent.runtimeInfo = { ...agent.runtimeInfo, modeId: currentMode };
          }
          this.refreshSessionPersistence(agent);
          this.touchUpdatedAt(agent);
          this.emitState(agent);
          return notice;
        },
        options,
      ),
    );
  }

  async setAgentModel(
    agentId: string,
    modelId: string | null,
    options?: {
      expectedProvider?: AgentProvider;
      assertCurrent?: (agent?: ManagedAgent) => void;
    },
  ): Promise<void> {
    options?.assertCurrent?.();
    this.assertSettingsMutationAllowedDuringSwitch(agentId, options);
    return this.runLifecycleMutation(agentId, () =>
      this.withLiveInteractiveSessionUnlocked(
        agentId,
        async (agent) => {
          const normalizedModelId =
            typeof modelId === "string" && modelId.trim().length > 0 ? modelId : null;

          options?.assertCurrent?.(agent);
          const selection = await agent.session.setModel?.(normalizedModelId);
          await this.drainSessionEvents(agentId);

          // A reset clears the preference even when the provider retains its active model.
          let effectiveModelId = normalizedModelId;
          if (normalizedModelId !== null && selection) effectiveModelId = selection.model;

          agent.config.model = effectiveModelId ?? undefined;
          if (agent.runtimeInfo) {
            agent.runtimeInfo = {
              ...agent.runtimeInfo,
              model: effectiveModelId,
            };
          }
          this.refreshSessionPersistence(agent);
          this.touchUpdatedAt(agent);
          this.emitState(agent);
        },
        options,
      ),
    );
  }

  async setAgentThinkingOption(
    agentId: string,
    thinkingOptionId: string | null,
    options?: { expectedProvider?: AgentProvider },
  ): Promise<AgentProviderNotice | null> {
    this.assertSettingsMutationAllowedDuringSwitch(agentId, options);
    return this.runLifecycleMutation(agentId, () =>
      this.withLiveInteractiveSessionUnlocked(
        agentId,
        async (agent) => {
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
        },
        options,
      ),
    );
  }

  /**
   * Applies an options patch to a running agent (see `AgentSession.applyOptions`). The provider
   * gets each key the patch touches, resolved against the `config.json` defaults, with `null`
   * where nothing is set. The patch and whatever the provider says it ended up with are stored in
   * one step once the provider accepts. Patches to one agent run one at a time, in arrival order.
   */
  async setAgentOptions(
    agentId: string,
    requested: ProviderOptionsPatch,
    options?: { expectedProvider?: AgentProvider },
  ): Promise<void> {
    this.assertSettingsMutationAllowedDuringSwitch(agentId, options);
    return this.runLifecycleMutation(agentId, () =>
      this.withLiveInteractiveSessionUnlocked(
        agentId,
        async (agent) => {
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
                  message:
                    "cannot change on a running session; it applies when the agent is opened",
                })),
              );
            }
            const set = Object.fromEntries(
              Object.entries(patch).filter(([, value]) => value != null),
            );
            const resolved = this.effectiveOptionsFor(agent.provider, set);
            sent = Object.fromEntries(
              Object.keys(patch).map((key) => [key, resolved[key] ?? null]),
            );
            const modelBefore = agent.runtimeInfo?.model;
            ended = (await agent.session.applyOptions(sent)) ?? {};
            // Changes the provider made on its own while applying are older than its final answer.
            await this.drainSessionEvents(agentId);
            await this.refreshRuntimeInfo(agent, { emit: false });
            // An option can choose the model too, as an fx connection does. Reopening the agent on
            // the earlier preference would send that model to the new connection.
            const modelAfter = agent.runtimeInfo?.model;
            if (agent.config.model && modelAfter && modelAfter !== modelBefore) {
              agent.config.model = modelAfter;
            }
          }
          this.storeOptionsPatch({ agent, patch: { ...patch, ...ended } });
          this.updateEffectiveOptions({ agent, sent, reported: ended });
          this.touchUpdatedAt(agent);
          this.emitState(agent);
        },
        options,
      ),
    );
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
    admitCommand?: () => Promise<void>,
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
      await admitCommand?.();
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
        await this.recordSubmittedPrompt(agent, text, messageId, "accepted");
      const notice = next?.objective ? `현재 목표: ${next.objective}` : "저장된 목표가 없어.";
      // Already inside runLifecycleMutation. Enqueuing another mutation deadlocks this command.
      await this.appendTimelineItemUnlocked(agentId, {
        type: "assistant_message",
        text: notice,
      });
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
      if (!coordinator || !target)
        throw Error("Choose two existing independent leads on this host.");
      await this.assertProjectLeadWorkspaceActive(coordinator.workspaceId);
      await this.assertProjectLeadWorkspaceActive(target.workspaceId);
      planProjectLeadLink(coordinator, records, {
        projectLeadId: pair.projectLeadId,
        linked: true,
      });
      return readProjectLeadIds(coordinator.metadata[PROJECT_LEAD_LINKS_KEY]).includes(
        pair.projectLeadId,
      );
    });
  }

  listProjectLeadRequests(actorId: string) {
    return this.requireProjectLeadRequests().list(actorId);
  }

  respondToProjectLeadRequest(
    actorId: string,
    requestId: string,
    decision: "accept" | "decline" | "withdraw",
    authorized: () => boolean,
  ) {
    return this.requireProjectLeadRequests().respond(
      actorId,
      requestId,
      decision,
      authorized,
      async (request) => {
        await this.changeProjectLeadLink(
          request.coordinatorId,
          { projectLeadId: request.projectLeadId, linked: true },
          authorized,
        );
      },
    );
  }

  private projectLeadLinkTail: Promise<unknown> = Promise.resolve();

  async withProjectLeadLinkSnapshot<T>(action: () => Promise<T>): Promise<T> {
    const operation = this.projectLeadLinkTail.then(action);
    this.projectLeadLinkTail = operation.catch(() => undefined);
    return operation;
  }

  async changeProjectLeadLink(
    coordinatorId: string,
    change: ProjectLeadLinkChange,
    authorized: () => boolean,
    origin?: "native_owner",
  ): Promise<boolean> {
    // Serialize the graph validation and mutation across coordinators.
    const operation = this.projectLeadLinkTail.then(() =>
      this.runLifecycleMutation(coordinatorId, async () => {
        const records = await this.requireRegistry().listAll();
        const coordinator = records.find((record) => record.id === coordinatorId);
        if (!coordinator || !isActiveProjectAgent(coordinator))
          throw Error("Coordinator must be an active project agent");
        const next = planProjectLeadLink(coordinator, records, change);
        if (change.linked) {
          await this.assertProjectLeadWorkspaceActive(coordinator.workspaceId);
          await this.assertProjectLeadWorkspaceActive(
            records.find((record) => record.id === change.projectLeadId)?.workspaceId,
          );
        }
        if (!authorized()) throw Error("Owner authorization expired");
        const current = readProjectLeadIds(coordinator.metadata[PROJECT_LEAD_LINKS_KEY]);
        const ownerLinks = readOwnerProjectLeadLinks(
          coordinator.metadata[OWNER_PROJECT_LEAD_LINKS_KEY],
        );
        let ownerLinkChanged = false;
        if (!change.linked && Object.hasOwn(ownerLinks, change.projectLeadId)) {
          delete ownerLinks[change.projectLeadId];
          ownerLinkChanged = true;
        } else if (
          change.linked &&
          origin === "native_owner" &&
          !Object.hasOwn(ownerLinks, change.projectLeadId)
        ) {
          ownerLinks[change.projectLeadId] = randomUUID();
          ownerLinkChanged = true;
        }
        if (
          !ownerLinkChanged &&
          next.length === current.length &&
          next.every((id, i) => id === current[i])
        )
          return false;
        const live = this.agents.get(coordinatorId);
        const value = next.length > 0 ? next : null;
        const patch = {
          [PROJECT_LEAD_LINKS_KEY]: value,
          ...(ownerLinkChanged
            ? {
                [OWNER_PROJECT_LEAD_LINKS_KEY]: Object.keys(ownerLinks).length ? ownerLinks : null,
              }
            : {}),
        };
        if (!live) {
          const record = await this.writeStoredMetadata(coordinatorId, {
            metadata: patch,
          });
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
      if (!coordinator || coordinator.owner || !isActiveProjectAgent(coordinator) || !authorized())
        throw Error("The coordinator is no longer an active project agent.");
      const live = this.agents.get(coordinatorId);
      const metadata = live?.metadata ?? coordinator.metadata;
      const current = readRemoteProjectLeads(metadata[REMOTE_PROJECT_LEADS_KEY]);
      const matches = (entry: RemoteProjectLead) =>
        entry.serverId === lead.serverId && entry.agentId === lead.agentId;
      if (current.some(matches) === linked) return false;
      const next = linked
        ? [...current, { ...lead, reportBindingId: randomUUID() }]
        : current.filter((entry) => !matches(entry));
      const entries: JsonValue[] = [];
      for (const entry of next) entries.push({ ...entry });
      const patch = { [REMOTE_PROJECT_LEADS_KEY]: entries };
      if (!live) {
        const record = await this.writeStoredMetadata(coordinatorId, {
          metadata: patch,
        });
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
      if (!record || !isActiveProjectAgent(record))
        throw Error("Report recipient is not an active project agent");
      await this.assertProjectLeadWorkspaceActive(record.workspaceId);
      const allowed = readRemoteProjectLeads(record.metadata[REMOTE_PROJECT_LEADS_KEY]).some(
        (entry) =>
          entry.serverId === subordinate.serverId &&
          entry.agentId === subordinate.agentId &&
          entry.workspaceId === subordinate.workspaceId &&
          entry.reportBindingId === subordinate.reportBindingId,
      );
      if (!allowed) throw Error("The coordinator no longer links this subordinate");
      return store();
    });
  }

  async listRememberedRemoteProjectLeads(coordinatorId: string): Promise<RemoteProjectLead[]> {
    const coordinator = await this.requireRegistry().get(coordinatorId);
    return coordinator && isActiveProjectAgent(coordinator)
      ? readRemoteProjectLeads(coordinator.metadata[REMOTE_PROJECT_LEADS_KEY])
      : [];
  }

  async listLinkedProjectLeads(coordinatorId: string) {
    const registry = this.requireRegistry();
    const coordinator = await registry.get(coordinatorId);
    if (!coordinator || !isActiveProjectAgent(coordinator)) return [];
    const records = await Promise.all(
      readProjectLeadIds(coordinator.metadata[PROJECT_LEAD_LINKS_KEY]).map((id) =>
        registry.get(id),
      ),
    );
    return records.flatMap((record) => {
      if (!record || !managementRecord(record)) return [];
      const live = this.agents.get(record.id);
      return [
        {
          agentId: record.id,
          title: live?.config.title ?? record.title ?? "Lead agent",
          workspaceId: record.workspaceId!,
          status: live?.lifecycle ?? record.lastStatus,
        },
      ];
    });
  }

  /** Ordinary work discovery; never use this roster to authenticate a grant or cleanup. */
  async listCoordinationProjectLeads(coordinatorId: string, serverId: string | undefined) {
    const registry = this.requireRegistry();
    const coordinator = await registry.get(coordinatorId);
    if (
      !coordinator?.workspaceId ||
      coordinator.owner ||
      coordinator.internal ||
      coordinator.background ||
      coordinator.archivedAt
    )
      return [];
    if (!managementRecord(coordinator)) return [];
    const linkedIds = new Set(readProjectLeadIds(coordinator.metadata[PROJECT_LEAD_LINKS_KEY]));
    const records = await registry.listActive({ includeArchived: false });
    return records.flatMap((record) => {
      if (
        record.id === coordinatorId ||
        !record.workspaceId ||
        record.owner ||
        record.internal ||
        record.background ||
        record.archivedAt ||
        !managementRecord(record)
      )
        return [];
      // Coordination discovery uses existing links and direct same-host children.
      // This is not an access or tracked-assignment binding.
      const parentServerId = record.labels[PARENT_SERVER_ID_LABEL];
      const directLocal =
        getParentAgentIdFromLabels(record.labels) === coordinatorId &&
        (parentServerId === undefined || parentServerId === serverId);
      if (!linkedIds.has(record.id) && !directLocal) return [];
      const live = this.agents.get(record.id);
      return [
        {
          agentId: record.id,
          title: live?.config.title ?? record.title ?? "Lead agent",
          workspaceId: record.workspaceId!,
          status: live?.lifecycle ?? record.lastStatus,
        },
      ];
    });
  }

  /** Changes the session's coordination designation without changing access or its relationship labels. */
  async setSessionCoordinationRole(
    agentId: string,
    role: "lead" | "worker",
    authorize: () => boolean,
  ): Promise<StoredAgentRecord> {
    return this.runLifecycleMutation(agentId, async () => {
      if (!authorize())
        throw Error("Owner authorization is required to change the coordination role.");
      const current = await this.requireRegistry().get(agentId);
      const live = this.agents.get(agentId);
      if (
        !current?.workspaceId ||
        current.archivedAt ||
        current.internal ||
        current.background ||
        current.owner
      )
        throw Error("Choose an active project session.");
      if (!authorize()) throw Error("Owner authorization to change the coordination role expired.");
      if (current.metadata["paseo.coordination-role"] === role) return current;
      const patch = { "paseo.coordination-role": role };
      if (!live) {
        const updated = await this.writeStoredMetadata(agentId, {
          metadata: patch,
        });
        this.dispatchStoredAgentState(updated);
        return updated;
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
      const updated = await this.requireRegistry().get(agentId);
      if (!updated) throw Error("The session disappeared while saving its coordination role.");
      return updated;
    });
  }

  /** Applies a plugin-metadata patch (null removes a key) and returns the stored result. */
  async setMetadata(
    agentId: string,
    patch: Record<string, JsonValue | null>,
  ): Promise<AgentMetadata> {
    if (
      Object.hasOwn(patch, PROJECT_LEAD_LINKS_KEY) ||
      Object.hasOwn(patch, REMOTE_PROJECT_LEADS_KEY) ||
      Object.hasOwn(patch, OWNER_PROJECT_LEAD_LINKS_KEY)
    )
      throw new Error("Use owner project lead controls to change supervision links.");
    if (
      Object.hasOwn(patch, COMPACTION_KEY) &&
      patch[COMPACTION_KEY] !== null &&
      compactionSetting(patch[COMPACTION_KEY]) === undefined
    )
      throw Error("Invalid session compaction threshold");
    if (Object.hasOwn(patch, COMPACTION_KEY))
      patch = { ...patch, [CUSTOM_COMPACTION_KEY]: patch[COMPACTION_KEY] == null ? null : true };
    if (Object.hasOwn(patch, "paseo.coordination-role"))
      throw new Error("Use owner controls to change a session's coordination role.");
    if (Object.hasOwn(patch, LEAD_OBJECTIVE_KEY))
      throw new Error("Use the lead objective command to update the agreed objective.");
    if (Object.hasOwn(patch, "nativeSessionDeletion"))
      throw new Error("Native deletion receipts are written only by the deletion transaction.");
    return this.runLifecycleMutation(agentId, async () => {
      const liveAgent = this.agents.get(agentId);
      if (liveAgent) {
        const previous = liveAgent.metadata;
        const updatedAt = liveAgent.updatedAt;
        liveAgent.metadata = applyRecordPatch<JsonValue>(liveAgent.metadata, patch);
        try {
          this.touchUpdatedAt(liveAgent);
          await this.persistSnapshot(liveAgent);
        } catch (error) {
          liveAgent.metadata = previous;
          liveAgent.updatedAt = updatedAt;
          throw error;
        }
        if (Object.hasOwn(patch, COMPACTION_KEY))
          liveAgent.session?.setCompactionThreshold?.(
            compactionSetting(liveAgent.metadata[COMPACTION_KEY]),
          );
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
      const previous = liveAgent.labels;
      const updatedAt = liveAgent.updatedAt;
      liveAgent.labels = applyRecordPatch(liveAgent.labels, patch);
      try {
        this.touchUpdatedAt(liveAgent);
        await this.persistSnapshot(liveAgent);
      } catch (error) {
        liveAgent.labels = previous;
        liveAgent.updatedAt = updatedAt;
        throw error;
      }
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
    await registry.upsert(nextRecord);
    return nextRecord;
  }

  private ownerWorkerHandoffOffers = new WeakMap<
    AgentSession,
    {
      workerId: string;
      previousLeadId: string;
      nextLeadId: string;
      serverId: string;
      expiresAt: number;
    }
  >();

  async offerLocalWorkerHandoff(input: Parameters<AgentManager["handoffLocalWorker"]>[0]) {
    if (!input.authorize()) throw Error("Only the owner can offer a worker handoff.");
    const current = await this.resolveLocalWorkerHandoff(input);
    if (
      current.parentId !== input.previousLeadId ||
      !(await input.sameActiveProject(current.workspaceIds))
    )
      throw Error("The worker and both Leads must belong to the same active project.");
    const session = this.agents.get(input.nextLeadId)?.session;
    if (!session || !input.authorize())
      throw Error("Open the receiving Lead before offering a handoff.");
    const { workerId, previousLeadId, nextLeadId, serverId } = input;
    const expiresAt = Date.now() + 15 * 60_000;
    this.ownerWorkerHandoffOffers.set(session, {
      workerId,
      previousLeadId,
      nextLeadId,
      serverId,
      expiresAt,
    });
    return { expiresAt };
  }

  readLocalWorkerHandoffOffer(leadId: string, serverId: string) {
    const session = this.agents.get(leadId)?.session;
    const offer = session && this.ownerWorkerHandoffOffers.get(session);
    return offer?.serverId === serverId &&
      offer.nextLeadId === leadId &&
      offer.expiresAt > Date.now()
      ? {
          workerId: offer.workerId,
          expiresAt: new Date(offer.expiresAt).toISOString(),
        }
      : null;
  }

  async acceptLocalWorkerHandoff(input: {
    workerId: string;
    leadId: string;
    serverId: string;
    callerCurrent: () => boolean;
    sameActiveProject: Parameters<AgentManager["handoffLocalWorker"]>[0]["sameActiveProject"];
  }) {
    const session = this.agents.get(input.leadId)?.session;
    const offer = session && this.ownerWorkerHandoffOffers.get(session);
    if (
      !session ||
      !offer ||
      offer.workerId !== input.workerId ||
      offer.serverId !== input.serverId
    )
      throw Error("There is no owner handoff offer for this worker in your current session.");
    const authorize = () =>
      input.callerCurrent() &&
      this.agents.get(input.leadId)?.session === session &&
      this.ownerWorkerHandoffOffers.get(session) === offer &&
      Date.now() < offer.expiresAt;
    const result = await this.handoffLocalWorker({
      ...offer,
      authorize,
      sameActiveProject: input.sameActiveProject,
    });
    if (this.ownerWorkerHandoffOffers.get(session) === offer)
      this.ownerWorkerHandoffOffers.delete(session);
    return { ...result, previousLeadId: offer.previousLeadId };
  }

  // This proof deliberately never survives replacement of either provider session.
  private workerHandoffReview = new WeakMap<
    AgentSession,
    {
      leadSession: AgentSession;
      leadId: string;
      workerWorkspaceId: string;
      leadWorkspaceId: string;
      serverId: string;
    }
  >();

  hasOwnerHandoffReadReview(workerId: string, leadId: string, serverId: string): boolean {
    const worker = this.agents.get(workerId);
    const lead = this.agents.get(leadId);
    if (!worker?.session || !lead?.session || !managementRecord(lead)) return false;
    const proof = this.workerHandoffReview.get(worker.session);
    return Boolean(
      proof &&
      proof.leadId === leadId &&
      proof.leadSession === lead.session &&
      proof.serverId === serverId &&
      proof.workerWorkspaceId === worker.workspaceId &&
      proof.leadWorkspaceId === lead.workspaceId &&
      getParentAgentIdFromLabels(worker.labels) === leadId &&
      worker.labels[PARENT_SERVER_ID_LABEL] === serverId,
    );
  }

  private rememberOwnerHandoffReadReview(input: Parameters<AgentManager["handoffLocalWorker"]>[0]) {
    const worker = this.agents.get(input.workerId);
    const lead = this.agents.get(input.nextLeadId);
    if (!worker?.session || !lead?.session || !worker.workspaceId || !lead.workspaceId) return;
    this.workerHandoffReview.set(worker.session, {
      leadSession: lead.session,
      leadId: input.nextLeadId,
      workerWorkspaceId: worker.workspaceId,
      leadWorkspaceId: lead.workspaceId,
      serverId: input.serverId,
    });
  }

  /** Owner-directed reassignment of one existing idle worker. Never moves permission requests. */
  async handoffLocalWorker(input: {
    workerId: string;
    previousLeadId: string;
    nextLeadId: string;
    serverId: string;
    authorize: () => boolean;
    sameActiveProject: (workspaceIds: readonly string[]) => Promise<boolean>;
  }): Promise<{ record: StoredAgentRecord; changed: boolean }> {
    return this.withProjectLeadLinkSnapshot(() =>
      this.runLifecycleMutation(input.workerId, async () => {
        this.assertNoWorkerHandoff(input.workerId);
        this.workerHandoffs.add(input.workerId);
        try {
          return await this.handoffLocalWorkerUnlocked(input);
        } finally {
          this.workerHandoffs.delete(input.workerId);
        }
      }),
    );
  }

  private async handoffLocalWorkerUnlocked(
    input: Parameters<AgentManager["handoffLocalWorker"]>[0],
  ): Promise<{ record: StoredAgentRecord; changed: boolean }> {
    if (!input.authorize()) throw Error("Only the project owner can hand off an existing worker.");
    const snapshot = await this.resolveLocalWorkerHandoff(input);
    if (!(await input.sameActiveProject(snapshot.workspaceIds))) {
      throw Error("The worker and both Leads must belong to the same active project.");
    }
    const current = await this.resolveLocalWorkerHandoff(input);
    if (JSON.stringify(current.workspaceIds) !== JSON.stringify(snapshot.workspaceIds)) {
      throw Error("The worker or Lead workspace changed. Check the current assignment.");
    }
    if (!input.authorize()) throw Error("Owner authorization expired before worker handoff.");
    if (current.parentId === input.nextLeadId) {
      await this.onAgentParentChanged?.(input.workerId, input.nextLeadId);
      return { record: current.worker, changed: false };
    }
    const live = this.agents.get(input.workerId);
    if (
      this.hasInFlightRun(input.workerId) ||
      this.hasPendingPermissions(input.workerId) ||
      (live?.inFlightPermissionResponses.size ?? 0) > 0 ||
      (live && getParentAgentIdFromLabels(live.labels) !== input.previousLeadId)
    ) {
      throw Error(
        "The worker has active work or pending approval. Handoff requires an idle worker.",
      );
    }
    this.assertCascadeDeletionAttachmentAvailable(input.previousLeadId);
    const result = await this.writeLabels(input.workerId, {
      [PARENT_AGENT_ID_LABEL]: input.nextLeadId,
      [PARENT_SERVER_ID_LABEL]: input.serverId,
    });
    if (!result.record) throw Error("Worker record unavailable after handoff.");
    if (!result.live) this.dispatchStoredAgentState(result.record);
    await this.onAgentParentChanged?.(input.workerId, input.nextLeadId);
    this.rememberOwnerHandoffReadReview(input);
    return { record: result.record, changed: true };
  }

  private async resolveLocalWorkerHandoff(
    input: Parameters<AgentManager["handoffLocalWorker"]>[0],
  ) {
    const records = await this.requireRegistry().listAll();
    const byId = new Map(records.map((record) => [record.id, record]));
    const [worker, previous, next] = [input.workerId, input.previousLeadId, input.nextLeadId].map(
      (id) => byId.get(id),
    );
    if (
      !isEligibleHandoffRecord(worker) ||
      !isEligibleHandoffRecord(previous) ||
      !isEligibleHandoffRecord(next) ||
      worker.id === previous.id ||
      worker.id === next.id ||
      previous.id === next.id ||
      !hasHandoffLeadRole(next) ||
      hasHandoffLeadRole(worker)
    ) {
      throw Error("Choose an active worker and two distinct Leads on the current host.");
    }
    const parentId = getParentAgentIdFromLabels(worker.labels);
    const parentHost = worker.labels[PARENT_SERVER_ID_LABEL];
    if (
      (parentId !== previous.id && parentId !== next.id) ||
      (parentHost && parentHost !== input.serverId)
    ) {
      throw Error("The worker is no longer assigned to the expected Lead on this host.");
    }
    if (
      records.some(
        (record) =>
          getParentAgentIdFromLabels(record.labels) === worker.id &&
          (!record.labels[PARENT_SERVER_ID_LABEL] ||
            record.labels[PARENT_SERVER_ID_LABEL] === input.serverId),
      )
    ) {
      throw Error(
        "Choose a worker without attached sessions; a handoff never moves a whole subtree.",
      );
    }
    const seen = new Set([worker.id]);
    for (let ancestor: StoredAgentRecord | undefined = next; ancestor; ) {
      if (seen.has(ancestor.id)) throw Error("A worker handoff cannot create a cycle.");
      seen.add(ancestor.id);
      const ancestorHost = ancestor.labels[PARENT_SERVER_ID_LABEL];
      const parent = getParentAgentIdFromLabels(ancestor.labels);
      if (!parent) break;
      if (ancestorHost && ancestorHost !== input.serverId)
        throw Error("Only same-host worker handoff is supported.");
      ancestor = byId.get(parent);
      if (!ancestor) throw Error("The receiving Lead's parent is unavailable.");
    }
    return {
      worker,
      parentId,
      workspaceIds: [worker.workspaceId, previous.workspaceId, next.workspaceId],
    };
  }

  /** Serialize reassignment with other Lead graph changes, including simultaneous swaps. */
  async changeWorkRole(
    agentId: string,
    role: { kind: "lead" } | { kind: "worker"; parentAgentId: string },
  ): Promise<void> {
    await this.withProjectLeadLinkSnapshot(() =>
      this.runLifecycleMutation(agentId, async () => {
        const registry = this.requireRegistry();
        const target = await registry.get(agentId);
        if (!isEligibleHandoffRecord(target)) throw Error("Select an active project agent.");
        if (role.kind === "worker") {
          const parent = await registry.get(role.parentAgentId);
          if (!isEligibleHandoffRecord(parent) || !hasHandoffLeadRole(parent))
            throw Error("Choose a different active Lead on the target host.");
          // A coordinating lead can itself report to a lead. Check the full
          // ancestor chain before moving this agent under it.
          const seen = new Set([agentId]);
          let ancestor: StoredAgentRecord | undefined = parent;
          while (ancestor) {
            if (seen.has(ancestor.id)) throw Error("A work role change cannot create a cycle.");
            seen.add(ancestor.id);
            const id = getParentAgentIdFromLabels(ancestor.labels);
            if (!id) break;
            ancestor = (await registry.get(id)) ?? undefined;
          }
        }
        // The parent lives on the target host. Clear stale remote routing on both transitions.
        const result = await this.writeLabels(agentId, {
          "paseo.role": role.kind === "lead" ? "assistant" : null,
          "paseo.work-assignment": role.kind === "worker" ? "true" : null,
          [PARENT_AGENT_ID_LABEL]: role.kind === "worker" ? role.parentAgentId : null,
          [PARENT_SERVER_ID_LABEL]: null,
        });
        if (!result.live && result.record) this.dispatchStoredAgentState(result.record);
        await this.onAgentParentChanged?.(
          agentId,
          role.kind === "worker" ? role.parentAgentId : undefined,
        );
      }),
    );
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
      await this.fireAgentDetached(agentId);
      return { record, live: true, previousParentAgentId };
    }

    const record = await registry.get(agentId);
    if (!record) {
      throw new Error(`Agent not found: ${agentId}`);
    }
    const previousParentAgentId = getParentAgentIdFromLabels(record.labels);
    const hasParentServer = Boolean(record.labels?.[PARENT_SERVER_ID_LABEL]);
    if (!previousParentAgentId && !hasParentServer) {
      return { record, live: false, previousParentAgentId: null };
    }

    const result = await this.writeLabels(agentId, detachedAgentLabelPatch(record.labels));
    if (!result.record) {
      throw new Error(`Agent not found in storage after detach: ${agentId}`);
    }
    await this.fireAgentDetached(agentId);
    return { record: result.record, live: false, previousParentAgentId };
  }

  private async fireAgentDetached(agentId: string): Promise<void> {
    if (!this.onAgentParentChanged) return;
    try {
      await this.onAgentParentChanged(agentId);
    } catch (error) {
      this.logger.warn({ err: error, agentId }, "onAgentParentChanged callback failed");
    }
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
    return this.runLifecycleMutation(agentId, () => this.clearAgentAttentionUnlocked(agentId));
  }

  private async clearAgentAttentionUnlocked(agentId: string): Promise<void> {
    const agent = this.agents.get(agentId);
    if (agent) {
      if (agent.attention.requiresAttention) {
        if ((await this.registry?.get(agentId))?.archivedAt) {
          return;
        }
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

  async archiveSnapshot(
    agentId: string,
    archivedAt: string,
    options?: { actorAgentId?: string },
  ): Promise<StoredAgentRecord> {
    return this.runLifecycleMutation(agentId, () =>
      this.archiveSnapshotUnlocked(agentId, archivedAt, options),
    );
  }

  private async archiveSnapshotUnlocked(
    agentId: string,
    archivedAt: string,
    options?: {
      actorAgentId?: string;
      preClosure?: {
        wasActive: boolean;
        hasQueuedMessageFrom: (subscriberAgentId: string) => boolean;
      };
    },
    cascade = true,
  ): Promise<StoredAgentRecord> {
    const registry = this.requireRegistry();
    await this.assertOrdinarySessions([agentId]);
    // A stored-only archive can have waited behind a persisted resume. Reuse the
    // live archive transition so its newly acquired runtime is closed as well.
    if (this.agents.has(agentId)) {
      await this.archiveAgentUnlocked(agentId, archivedAt, options, cascade);
      const archivedRecord = await registry.get(agentId);
      if (!archivedRecord) throw new Error(`Agent not found: ${agentId}`);
      return archivedRecord;
    }

    const record = await registry.get(agentId);
    if (!record) {
      throw new Error(`Agent not found: ${agentId}`);
    }
    const preClosure = options?.preClosure ?? this.capturePreClosureActiveState(agentId);

    // Archiving is the agent's latest change, as markRecordArchived records it for a loaded agent.
    const nextRecord = await this.persistArchivedRecord(record, {
      archivedAt,
      updatedAt: archivedAt,
    });

    await this.syncNativeArchiveState(record, "archive");

    this.paseoToolPolicies.delete(agentId);
    this.detachPluginTools(agentId);
    this.mcpTokenRegistry.revoke(agentId);
    if (!nextRecord.internal) this.dispatchStoredAgentState(nextRecord);

    await this.fireAgentArchived(agentId, {
      actorAgentId: options?.actorAgentId,
      title: nextRecord.title,
      wasActive: preClosure.wasActive,
      hasQueuedMessageFrom: preClosure.hasQueuedMessageFrom,
    });
    if (cascade) await this.cascadeArchiveChildren(nextRecord);

    return nextRecord;
  }

  async unarchiveSnapshot(
    agentId: string,
    updates?: { workspaceId?: string; labels?: AgentLabelPatch },
  ): Promise<boolean> {
    return this.runLifecycleMutation(agentId, () =>
      this.unarchiveSnapshotUnlocked(agentId, updates),
    );
  }

  private async unarchiveSnapshotUnlocked(
    agentId: string,
    updates?: { workspaceId?: string; labels?: AgentLabelPatch },
  ): Promise<boolean> {
    const registry = this.requireRegistry();
    const record = await registry.get(agentId);
    if (!record || !record.archivedAt) {
      return false;
    }

    const destinationWorkspaceId = updates?.workspaceId ?? record.workspaceId;
    this.assertWorkspaceNotDeleting(destinationWorkspaceId);
    if (updates?.workspaceId && updates.workspaceId !== record.workspaceId)
      await this.assertWorkspaceAvailableForNewProvider(updates.workspaceId);

    // Close and native restore share the lifecycle lane with persisted resume.
    // No new history or interactive runtime can acquire the writer between them.
    // Defer state emission across the close so closing an archived history runtime
    // does not broadcast a spurious archived removal before the unarchived snapshot lands.
    const closedAgent = this.agents.has(agentId)
      ? await this.closeAgentRuntime(agentId, undefined, { emitState: false })
      : null;

    let nextRecord: StoredAgentRecord;
    try {
      await this.syncNativeArchiveState(record, "restore");

      nextRecord = {
        ...withArchivedQuestionsDismissed(record),
        ...(updates?.workspaceId ? { workspaceId: updates.workspaceId } : {}),
        ...(updates?.labels ? { labels: applyRecordPatch(record.labels, updates.labels) } : {}),
        archivedAt: null,
        updatedAt: new Date().toISOString(),
      };
      await registry.upsert(nextRecord);
    } catch (error) {
      if (closedAgent) {
        this.emitState(closedAgent, { persist: false });
      }
      throw error;
    }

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

  /**
   * Replaces the prompt and tool policy kept for a closed agent, so its next open starts from them.
   * A reload that fails after closing the old session leaves the agent closed with the config it had
   * before the reload. A live agent is left alone: its config is the one its session runs with.
   */
  async rewriteClosedAgentConfig(options: {
    agentId: string;
    config: Pick<AgentSessionConfig, "systemPrompt" | "toolPolicy">;
  }): Promise<void> {
    const { agentId, config } = options;
    await this.runLifecycleMutation(agentId, async () => {
      if (this.agents.has(agentId)) return;
      const registry = this.requireRegistry();
      const record = await registry.get(agentId);
      if (!record) return;
      const { systemPrompt: _systemPrompt, toolPolicy: _toolPolicy, ...rest } = record.config ?? {};
      await registry.upsert({
        ...record,
        config: {
          ...rest,
          ...(config.systemPrompt ? { systemPrompt: config.systemPrompt } : {}),
          ...(config.toolPolicy ? { toolPolicy: structuredClone(config.toolPolicy) } : {}),
        },
      });
    });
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

    const record = await this.writeStoredMetadata(agentId, updates);
    if (!record.internal) this.dispatchStoredAgentState(record);
  }

  private async runLifecycleMutation<T>(agentId: string, mutation: () => Promise<T>): Promise<T> {
    return this.enqueueLifecycleMutation(agentId, mutation).result;
  }

  private enqueueLifecycleMutation<T>(
    agentId: string,
    mutation: () => Promise<T>,
  ): { result: Promise<T>; tail: LifecycleMutationTail } {
    // Parent cascade classifies a child inside the same lane used by open-tab
    // label writes, so a received ownership update cannot be overtaken.
    const previous = this.lifecycleMutationTails.get(agentId)?.settled ?? Promise.resolve();
    const result = previous.then(mutation);
    const tail: LifecycleMutationTail = {
      settled: result.then(
        () => undefined,
        () => undefined,
      ),
    };
    this.lifecycleMutationTails.set(agentId, tail);
    void tail.settled.finally(() => {
      if (this.lifecycleMutationTails.get(agentId) === tail) {
        this.lifecycleMutationTails.delete(agentId);
      }
    });
    return { result, tail };
  }

  async runAgent(
    agentId: string,
    prompt: AgentPromptInput,
    options?: AgentPromptSubmissionOptions,
  ): Promise<AgentRunResult> {
    try {
      return await this.runAgentOnce(agentId, prompt, options);
    } catch (error) {
      if (!isStaleProviderSessionError(error)) {
        throw error;
      }
      this.logger.info(
        { agentId, err: error },
        "Provider session went stale during runAgent; reopening from persistence",
      );
      await this.reloadAgentSession(agentId);
      return await this.runAgentOnce(agentId, prompt, options);
    }
  }

  private async runAgentOnce(
    agentId: string,
    prompt: AgentPromptInput,
    options?: AgentPromptSubmissionOptions,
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
    // Internal helpers intentionally have no persisted thread. Return the live
    // provider ID to the caller without making the thread resumable.
    const sessionId =
      agent.persistence?.sessionId ??
      (agent.config.internal && "session" in agent ? agent.session?.id : undefined);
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
    options?: AgentPromptSubmissionOptions,
    onAccepted?: () => boolean | void | Promise<boolean | void>,
  ): Promise<boolean> {
    this.assertCascadeDeletionAttachmentAvailable(agentId);
    this.assertNoWorkerHandoff(agentId);
    this.assertNoConversationClosing(agentId);
    const agent = await this.findOutOfBandRecipient(agentId);
    if (!agent) return false;
    this.assertNoConversationClosing(agentId);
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
    if (onAccepted) {
      const admitted = await onAccepted();
      if (admitted === false) {
        return false;
      }
    }
    this.touchUpdatedAt(agent);
    if (options?.clientMessageId) {
      await this.recordSubmittedPrompt(agent, prompt, options.clientMessageId, "accepted", {
        uploadedImages: options.uploadedImages,
        uploadedImagesByMessageId: options.uploadedImagesByMessageId,
      });
      this.emitState(agent);
    }
    const scope: TimelineScope = { agentId: agent.id };
    const dispatch = (event: AgentStreamEvent): void => {
      // Persist timeline items so they show up in fetchAgentTimeline; broadcast
      // for live subscribers. Other event types are broadcast only, after the
      // timeline items emitted before them.
      if (event.type === "timeline") {
        this.touchUpdatedAt(agent);
        const write = this.timeline
          .ingest(
            scope,
            { item: event.item, provider: event.provider },
            {
              publish: (commit) => this.publishTimelineEvent(agent.id, event, commit),
            },
          )
          .then((result) => this.reportUnpublished(agent.id, result));
        this.trackTimelineWrite(agent.id, write);
        return;
      }
      const timestamp = new Date().toISOString();
      const publish = (async () => {
        await this.timeline.settled(scope);
        this.dispatchStream(agent.id, event, { timestamp });
      })();
      this.trackTimelineWrite(agent.id, publish);
    };
    void this.runForegroundMutation(agentId, async () => {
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
      if (agentMessage?.source && handler.settlesOnReturn) {
        await this.timeline.settled(scope);
        if (agent.lifecycle === "idle" && !agent.activeForegroundTurnId) {
          this.emitState(agent, { persist: false });
        }
      }
    });
    return true;
  }

  private async findOutOfBandRecipient(agentId: string): Promise<ActiveManagedAgent | null> {
    const live = this.agents.get(agentId);
    if (
      live?.session &&
      this.hasUsableResidentRuntime(agentId) &&
      !this.historySessions.has(live.session)
    ) {
      return live;
    }
    if (!this.hasUsableResidentRuntime(agentId)) {
      await this.waitForAgentClose(agentId);
      const storage = this.requireRegistry();
      // Normal dispatch owns unarchiving. Decline without loading archived history.
      if ((await storage.get(agentId))?.archivedAt) return null;
      try {
        await ensureAgentLoaded(agentId, {
          agentManager: this,
          agentStorage: storage,
          logger: this.logger,
        });
      } catch (error) {
        // Normal dispatch loads the agent again, and keeps the message when that fails too.
        this.logger.warn({ err: error, agentId }, "Could not load agent for a queued message");
        return null;
      }
    }
    return this.runLifecycleMutation(agentId, async () => {
      const record = await this.registry?.get(agentId);
      // Restore closes any history session. Normal dispatch can reopen the stored agent.
      if (record && (record.archivedAt || !this.agents.get(agentId)?.session)) return null;
      return this.upgradeHistorySessionUnlocked(this.requireSessionAgent(agentId));
    });
  }

  async appendTimelineItem(
    agentId: string,
    item: AgentTimelineItem,
    timestamp?: string,
  ): Promise<{ seq: number; epoch: string; retirementCount: number }> {
    const id = validateAgentId(agentId, "appendTimelineItem");
    return this.runLifecycleMutation(id, () =>
      this.appendTimelineItemUnlocked(id, item, timestamp),
    );
  }

  private async appendTimelineItemUnlocked(
    agentId: string,
    item: AgentTimelineItem,
    timestamp?: string,
  ) {
    const agent = this.agents.get(agentId);
    const stored = !agent && item.type === "plugin" ? await this.registry?.get(agentId) : null;
    const provider = agent?.provider ?? stored?.provider;
    if (!provider || stored?.archivedAt || stored?.internal) {
      throw new Error(`Unknown agent '${agentId}'`);
    }
    item = limitAgentTimelineItemContent(item);
    if (agent) this.touchUpdatedAt(agent);
    const event: AgentStreamEvent = { type: "timeline", item, provider };
    const result = await this.timeline.ingest(
      { agentId },
      { item, provider, ...(timestamp ? { timestamp } : {}) },
      {
        publish: (commit) => this.publishTimelineEvent(agentId, event, commit),
      },
    );
    if (result.kind === "dropped") {
      throw new Error("Timeline item belongs to a rewound turn");
    }
    this.reportUnpublished(agentId, result);
    if (agent) {
      await this.persistSnapshot(agent);
    } else if (stored) {
      const updated = await this.writeStoredMetadata(agentId, {});
      this.dispatchStoredAgentState(updated);
    }
    return {
      seq: result.row.seq,
      epoch: result.epoch,
      retirementCount: result.retirementCount,
    };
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

  private async maybeAttachEmptySegmentHandoff(
    agent: ActiveManagedAgent,
    prompt: AgentPromptInput,
  ): Promise<AgentPromptInput> {
    if (promptHasChatHistoryAttachment(prompt)) return prompt;
    const scope: TimelineScope = { agentId: agent.id };
    const head = await this.timeline.describe(scope);
    if (!head || head.activeSegmentStartSeq <= 0) return prompt;
    const { rows: promptRows } = await this.timeline.readPrompts(scope);
    const hasAcceptedSegmentPrompt = promptRows.some(
      (row) =>
        row.seqStart > head.activeSegmentStartSeq &&
        (!row.rejected || row.providerMessageId !== undefined),
    );
    if (hasAcceptedSegmentPrompt) return prompt;

    const beforePage = await this.timeline.fetch(scope, {
      direction: "before",
      cursor: { epoch: head.epoch, seq: head.activeSegmentStartSeq },
      limit: HANDOFF_TAIL_LIMIT,
      wholeTurns: true,
    });
    const markerPage = await this.timeline.fetch(scope, {
      direction: "before",
      cursor: { epoch: head.epoch, seq: head.activeSegmentStartSeq + 1 },
      limit: 1,
    });
    const markerRow = markerPage.rows.find((r) => r.seqStart === head.activeSegmentStartSeq);
    const fromProvider =
      markerRow?.item.type === "provider_switch" ? markerRow.item.fromProvider : agent.provider;
    const stored = this.registry ? await this.registry.get(agent.id) : null;
    const handoff = buildProviderSwitchHandoff({
      rows: beforePage.rows,
      hasOlder: beforePage.hasOlder,
      fromProvider,
      toProvider: agent.provider,
      agentTitle: stored?.title ?? agent.config.title ?? null,
      cwd: agent.cwd,
    });
    return prependHandoffAttachment(prompt, handoff.attachment);
  }

  /** Host context belongs only to the provider submission, never the displayed message. */
  private async decorateVisibleConversationPrompt(
    agent: ActiveManagedAgent,
    prompt: AgentPromptInput,
  ): Promise<AgentPromptInput> {
    if (agent.internal || agent.owner || agent.labels[PARENT_AGENT_ID_LABEL]) return prompt;
    const text = submittedPromptText(prompt);
    if (text.trimStart().startsWith("/")) return prompt;
    let decorated = prompt;
    if (this.avatarPresence.hasObserved(agent.id)) {
      const scope = { agentId: agent.id };
      const recent = await this.timeline.describe(scope);
      if (recent) {
        const page = await this.timeline.fetch(scope, { limit: 48 });
        const replies = page.rows
          .flatMap((row) =>
            row.item.type === "assistant_message" && row.item.source === "avatar_reaction"
              ? [
                  {
                    timestamp: row.timestamp,
                    text: row.item.text.slice(0, 512),
                  },
                ]
              : [],
          )
          .slice(-4);
        if (!parseAvatarGesturePrompt(text)) decorated = withAvatarDialogue(decorated, replies);
      }
      decorated = withAvatarContext(decorated, await this.avatarPresence.visible(agent.id));
    }
    const objective =
      agent.labels["paseo.role"] === "assistant"
        ? readLeadObjective(agent.metadata[LEAD_OBJECTIVE_KEY])
        : null;
    return withLeadObjective(decorated, objective);
  }

  private trackPendingSubmittedPrompt(
    options: AgentRunOptions | undefined,
    effectivePrompt: AgentPromptInput,
    providerPromptText = renderProviderPromptText(effectivePrompt),
  ): void {
    if (!options?.clientMessageId) return;
    this.pendingSubmittedPrompts.set(options.clientMessageId, {
      displayText: submittedPromptText(effectivePrompt),
      providerPromptText,
    });
  }

  private clearPendingSubmittedPrompt(options: AgentRunOptions | undefined): void {
    if (options?.clientMessageId) {
      this.pendingSubmittedPrompts.delete(options.clientMessageId);
    }
  }

  private async continueManagedLead(
    agent: ActiveManagedAgent,
    prompt: AgentPromptInput,
    options: AgentPromptSubmissionOptions | undefined,
    admitted: () => boolean,
  ) {
    if (
      !options?.clientMessageId ||
      !agent.session.prepareManagedLead ||
      agent.labels["paseo.role"] !== "assistant" ||
      agent.internal ||
      agent.accountPoolBinding ||
      (agent.runtimeInfo?.extra?.paseoLeadRuntimeStatus ??
        agent.persistence?.metadata?.paseoLeadRuntimeStatus) !== "legacy-unisolated" ||
      promptAddressingAudience(prompt) !== "owner"
    )
      return;
    await this.prepareLeadContinuation(agent, admitted);
  }

  private validLeadContinuation(
    handle: AgentPersistenceHandle | null,
    info: AgentRuntimeInfo,
    previous: AgentPersistenceHandle,
  ) {
    return (
      handle &&
      handle.sessionId !== previous.sessionId &&
      info.sessionId === handle.sessionId &&
      info.extra?.paseoLeadRuntimeStatus === "isolated" &&
      handle.provider === previous.provider
    );
  }

  private async prepareLeadContinuation(agent: ActiveManagedAgent, admitted: () => boolean) {
    const source = agent.session;
    const previous = agent.persistence;
    if (!this.registry || !source.prepareManagedLead || !previous) return;
    const ready = () =>
      admitted() &&
      agent.session === source &&
      !agent.activeForegroundTurnId &&
      !agent.pendingPermissions.size &&
      !source.getPendingPermissions().length &&
      !this.runningProviderSubagents.get(agent.id)?.size &&
      !this.backgroundWork.list(agent.id).some((item) => !isDaemonBackgroundWorkItem(item));
    if (!ready()) return;
    let candidate: AgentSession | null = null;
    try {
      candidate = await source.prepareManagedLead();
      if (!candidate) {
        if (ready()) await this.refreshRuntimeInfo(agent, { emit: false });
        return;
      }
      const info = await candidate.getRuntimeInfo();
      const handle = normalizePersistenceForConfig(candidate.describePersistence(), agent.config);
      const stored = await this.registry.get(agent.id);
      if (
        !this.validLeadContinuation(handle, info, previous) ||
        !stored ||
        stored.persistence?.sessionId !== previous.sessionId ||
        !ready()
      )
        return;
      const previousSessions = appendUniquePreviousSession(stored.previousSessions, previous);
      await this.persistSnapshot(
        {
          ...agent,
          session: candidate,
          persistence: handle,
          runtimeInfo: info,
        },
        { previousSessions },
      );
      if (!ready()) {
        if (this.agents.get(agent.id) === agent && agent.session === source)
          await this.persistSnapshot(agent, {
            previousSessions: stored.previousSessions,
          });
        return;
      }
      agent.session = candidate;
      agent.runtimeInfo = info;
      agent.persistence = handle;
      candidate = null;
      agent.unsubscribeSession?.();
      agent.unsubscribeSession = null;
      this.subscribeToSession(agent);
      this.emitState(agent);
      await source
        .close()
        .catch(() =>
          this.logger.warn({ agentId: agent.id }, "Previous Codex lead process did not close"),
        );
    } catch {
      this.logger.warn({ agentId: agent.id }, "Could not complete managed lead transition");
    } finally {
      await candidate?.close().catch(() => {});
    }
  }

  private async startPendingForegroundTurn(params: {
    agent: ActiveManagedAgent;
    agentId: string;
    pendingRun: PendingForegroundRun;
    prompt: AgentPromptInput;
    options?: AgentPromptSubmissionOptions;
    promptStart?: ForegroundPromptStart;
  }): Promise<{
    turnId: string;
    effectivePrompt: AgentPromptInput;
    providerPromptText: string;
  } | null> {
    const { agent, agentId, pendingRun, prompt, options, promptStart } = params;
    if (promptStart?.admit?.() === false) {
      this.runs.settleForegroundRun(agentId, pendingRun.token);
      return null;
    }
    const lostAdmission = () => {
      if (
        !pendingRun.settled &&
        this.agents.get(agentId) === agent &&
        promptStart?.admit?.() !== false
      )
        return false;
      this.runs.settleForegroundRun(agentId, pendingRun.token);
      return true;
    };
    let effectivePrompt = prompt;
    const recordRejection = async () => {
      if (!options?.clientMessageId) return;
      await this.recordSubmittedPrompt(
        agent,
        effectivePrompt,
        options.clientMessageId,
        "rejected",
        {
          messageId: options.clientMessageId,
          uploadedImages: options.uploadedImages,
          uploadedImagesByMessageId: options.uploadedImagesByMessageId,
        },
      );
    };
    const settleStartError = async (error: unknown): Promise<null> => {
      this.clearPendingSubmittedPrompt(options);
      if (error instanceof AgentTurnStartCanceledError) {
        if (!pendingRun.settled) {
          await recordRejection();
          await this.handleStreamEvent(agent, {
            type: "turn_canceled",
            provider: agent.provider,
            reason: "interrupted",
          });
          const wakeFollowUp = this.finalizeForegroundTurn(agent, undefined, true);
          this.runs.settleForegroundRun(agentId, pendingRun.token);
          if (wakeFollowUp) this.queuedFollowUpHook?.onForegroundTurnFinalized(agent.id);
        }
        return null;
      }
      if (pendingRun.settled) {
        throw error;
      }
      if (isStaleProviderSessionError(error)) {
        // A stale native handle was refused, as opposed to an unknown transport timeout.
        promptStart?.clearProviderHandoff?.();
        this.runs.settleForegroundStart(pendingRun, {
          status: "failed",
          error: error.message,
          stale: true,
        });
        agent.pendingTurnClaim = null;
        if (!agent.activeForegroundTurnId) agent.lifecycle = "idle";
        this.runs.settleForegroundRun(agentId, pendingRun.token);
        throw error;
      }
      agent.pendingTurnClaim = null;
      const errorMsg = error instanceof Error ? error.message : "Failed to start turn";
      this.runs.settleForegroundStart(pendingRun, {
        status: "failed",
        error: errorMsg,
      });
      try {
        // A terminal rejection belongs after the submitted prompt even though no provider turn exists.
        await recordRejection();
        await this.handleStreamEvent(agent, {
          type: "turn_failed",
          provider: agent.provider,
          error: errorMsg,
        });
        const wakeFollowUp = this.finalizeForegroundTurn(agent);
        if (wakeFollowUp) this.queuedFollowUpHook?.onForegroundTurnFinalized(agent.id);
      } finally {
        // A steer waiting on this start is released only once the run is cleared.
        this.runs.settleForegroundRun(agentId, pendingRun.token);
      }
      throw error;
    };
    try {
      // Let the upstream rewind and run lanes remain the only owners of turn admission.
      await this.settleOpenRewind(agent, { judge: false });
      const maintenance = this.leadCompactionGate.waitForMaintenance(agentId);
      if (maintenance) await maintenance;
      if (lostAdmission()) return null;
      const cwd = this.detachedLeadSessionDirectories.get(agent.session) ?? agent.config.cwd;
      await assertExternalConversationDirectory(cwd);
      if (needsManagedDependencyCheck(cwd)) await ensureManagedDependenciesReady(cwd);
      await this.continueManagedLead(agent, prompt, options, () => !lostAdmission());
      effectivePrompt = await this.maybeAttachEmptySegmentHandoff(agent, prompt);
      const providerPrompt =
        options?.clientMessageId || this.avatarPresence.hasObserved(agent.id)
          ? await this.decorateVisibleConversationPrompt(agent, effectivePrompt)
          : effectivePrompt;
      // An admitted queued operation can lose ownership during disk, readiness or avatar awaits.
      if (lostAdmission()) return null;
      if (promptStart?.beforeProviderHandoff) {
        await promptStart.beforeProviderHandoff();
        if (lostAdmission()) return null;
      }
      const providerPromptText = renderProviderPromptText(providerPrompt);
      this.trackPendingSubmittedPrompt(options, effectivePrompt, providerPromptText);
      promptStart?.markProviderHandoff?.();
      const runOptions = toProviderRunOptions(options);
      // Re-read at dispatch, including queued turns and already-running/resumed Cursor sessions.
      const cursorLeadPersona = this.cursorPersonaForDispatch(agent);
      const result = await agent.session.startTurn(
        providerPrompt,
        this.adapterOf(agent.provider) === "cursor"
          ? {
              ...runOptions,
              cursorLeadPersona,
              cursorAddressingAudience: promptAddressingAudience(prompt),
            }
          : runOptions,
      );
      if (pendingRun.settled) {
        this.clearPendingSubmittedPrompt(options);
        throw new Error(`Agent ${agentId} run was canceled before its turn started`);
      }
      this.beginReviewOutput(agent, result.turnId, promptStart);
      return { turnId: result.turnId, effectivePrompt, providerPromptText };
    } catch (error) {
      return settleStartError(error);
    }
  }

  private cursorPersonaForDispatch(agent: ActiveManagedAgent) {
    return !agent.internal &&
      !agent.background &&
      !agent.owner &&
      !agent.labels[PARENT_AGENT_ID_LABEL] &&
      agent.labels["paseo.role"] === "assistant" &&
      this.adapterOf(agent.provider) === "cursor"
      ? resolveLeadPersona(this.leadPersona)
      : undefined;
  }

  private checksDetachedDirectory(agent: ActiveManagedAgent): boolean {
    return Boolean(
      this.paseoHome &&
      supportsDetachedConversation(
        agent.persistence?.provider,
        { ...agent, internal: agent.internal || agent.config.internal },
        agent.config.cwd,
      ),
    );
  }

  private canRefreshMcp(agent: ActiveManagedAgent) {
    return (
      pendingMcpReload.has(agent.session) &&
      !!agent.persistence &&
      !this.hasInFlightRun(agent.id) &&
      agent.pendingPermissions.size === 0 &&
      this.backgroundWork.list(agent.id).length === 0
    );
  }

  private needsSessionCheck(agent: ActiveManagedAgent) {
    return this.canRefreshMcp(agent) || this.checksDetachedDirectory(agent);
  }

  private async needsWorkingDirectoryReload(agent: ActiveManagedAgent): Promise<boolean> {
    if (!this.checksDetachedDirectory(agent)) return false;
    const usingFallback = this.detachedLeadSessionDirectories.has(agent.session);
    const originalExists = await access(agent.config.cwd).then(
      () => true,
      () => false,
    );
    if (!usingFallback) return !originalExists;
    // Reopen the same session after its original path comes back, without interrupting a turn.
    return (
      originalExists &&
      !this.hasInFlightRun(agent.id) &&
      this.backgroundWork.list(agent.id).length === 0
    );
  }

  private async ensureInteractiveSession(agentId: string): Promise<ActiveManagedAgent> {
    const agent = this.requireSessionAgent(agentId);
    const reopen = await this.needsWorkingDirectoryReload(agent);
    const cwd = this.detachedLeadSessionDirectories.get(agent.session) ?? agent.config.cwd;
    if (!reopen && needsManagedDependencyCheck(cwd)) await ensureManagedDependenciesReady(cwd);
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
    const reopen = await this.needsWorkingDirectoryReload(agent);
    if (
      (this.historySessions.has(agent.session) || reopen) &&
      (await this.registry?.get(agentId))?.archivedAt
    ) {
      throw new Error(`Agent is archived: ${agentId}`);
    }
    return this.upgradeHistorySessionUnlocked(agent);
  }

  private async upgradeHistorySessionUnlocked(
    agent: ActiveManagedAgent,
  ): Promise<ActiveManagedAgent> {
    const reopen = await this.needsWorkingDirectoryReload(agent);
    if (!this.historySessions.has(agent.session) && !reopen) return agent;
    if (reopen && this.hasInFlightRun(agent.id))
      throw new Error("Wait for the active conversation before reopening its project directory.");
    // Reload validates the directory before releasing readable history.
    await this.trackAgentRegistrationOperation(() => this.reloadSession(agent.id));
    return this.requireSessionAgent(agent.id);
  }

  /** Inside the agent's lane: transparently reopens a retired plugin session before applying config. */
  private async withLiveInteractiveSessionUnlocked<T>(
    agentId: string,
    operation: (agent: ActiveManagedAgent) => Promise<T>,
    options?: { expectedProvider?: AgentProvider },
  ): Promise<T> {
    const pendingCancellation = this.pendingCancellations.get(agentId);
    if (pendingCancellation) {
      await this.waitWithTimeout({
        operation: pendingCancellation.then(
          () => undefined,
          () => undefined,
        ),
        timeoutMs: this.rescueTimeouts.interruptSessionMs,
      });
    }
    const agent = await this.ensureInteractiveSessionUnlocked(agentId);
    if (options?.expectedProvider && agent.provider !== options.expectedProvider) {
      throw new Error(
        `Cannot update settings for provider '${options.expectedProvider}' because agent ${agentId} is now using '${agent.provider}'`,
      );
    }
    try {
      return await operation(agent);
    } catch (error) {
      if (!isStaleProviderSessionError(error)) throw error;
      await this.runs.getPendingRun(agentId)?.settledPromise.catch(() => undefined);
      if (this.hasInFlightRun(agentId)) throw error;
      await this.trackAgentRegistrationOperation(() => this.reloadSession(agentId));
      return await operation(this.requireSessionAgent(agentId));
    }
  }

  private async *streamAfterHistoryLoad(
    agentId: string,
    prompt: AgentPromptInput,
    options?: AgentPromptSubmissionOptions,
    promptStart?: ForegroundPromptStart,
  ): AsyncGenerator<AgentStreamEvent> {
    const original = this.requireSessionAgent(agentId);
    if (this.canRefreshMcp(original)) {
      await this.runLifecycleMutation(agentId, async () => {
        const live = this.requireSessionAgent(agentId);
        if (live.session !== original.session || !this.canRefreshMcp(live)) return;
        pendingMcpReload.delete(live.session);
        await this.trackAgentRegistrationOperation(() => this.reloadSession(agentId));
      });
    }
    const ready = await this.ensureInteractiveSession(agentId);
    yield* this.streamWithDirectoryCheck(agentId, prompt, options, promptStart, ready);
  }

  private async *streamAfterRuntimeCollection(
    agentId: string,
    prompt: AgentPromptInput,
    options?: AgentPromptSubmissionOptions,
    promptStart?: ForegroundPromptStart,
  ): AsyncGenerator<AgentStreamEvent> {
    await this.waitForAgentClose(agentId);
    await ensureAgentLoaded(agentId, {
      agentManager: this,
      agentStorage: this.requireRegistry(),
      logger: this.logger,
    });
    yield* this.streamAgent(agentId, prompt, options, promptStart);
  }

  streamAgent(
    agentId: string,
    prompt: AgentPromptInput,
    options?: AgentPromptSubmissionOptions,
    promptStart?: ForegroundPromptStart,
  ): AsyncGenerator<AgentStreamEvent> {
    return this.streamWithDirectoryCheck(agentId, prompt, options, promptStart);
  }

  private streamWithDirectoryCheck(
    agentId: string,
    prompt: AgentPromptInput,
    options?: AgentPromptSubmissionOptions,
    promptStart?: ForegroundPromptStart,
    checked?: ActiveManagedAgent,
  ): AsyncGenerator<AgentStreamEvent> {
    this.updateAdmission.assertOpen();
    this.assertCascadeDeletionAttachmentAvailable(agentId);
    this.assertNoConversationClosing(agentId);
    this.assertNoWorkerHandoff(agentId);
    if (this.collectingRuntimes.has(agentId) || (!this.agents.has(agentId) && this.registry))
      return this.streamAfterRuntimeCollection(agentId, prompt, options, promptStart);
    const existingAgent = this.requireSessionAgent(agentId);
    if (
      this.historySessions.has(existingAgent.session) ||
      (existingAgent !== checked && this.needsSessionCheck(existingAgent))
    )
      return this.streamAfterHistoryLoad(agentId, prompt, options, promptStart);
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
    const switchReservationToken = promptStart?.switchReservationToken;
    if (
      existingAgent.activeForegroundTurnId ||
      this.runs.hasRun(agentId) ||
      this.hasOtherProviderSwitchReservation(agentId, switchReservationToken)
    ) {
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
      throw new AgentTurnBusyError(`Agent ${agentId} already has an active run`);
    }

    const agent = existingAgent;
    agent.lastError = undefined;
    agent.historySaveError = undefined;

    const notificationSources = getNotificationOnlySourceAgentIds(prompt);
    const pendingRun = this.runs.createPendingRun(agentId, {
      notificationOnly: notificationSources !== null,
      notificationOnlySources: notificationSources,
    });
    promptStart?.bind(pendingRun);
    if (switchReservationToken) {
      this.releaseProviderSwitchReservation(agentId, switchReservationToken);
    }

    const streamForwarder = async function* streamForwarder(this: AgentManager) {
      let turnStream: ReturnType<AgentRunState["createTurnStream"]> | null = null;
      const startedTurn = await this.startPendingForegroundTurn({
        agent,
        agentId,
        pendingRun,
        prompt,
        options,
        promptStart,
      });
      if (startedTurn === null) {
        const canceledEvent: AgentStreamEvent = {
          type: "turn_canceled",
          provider: agent.provider,
          reason: "interrupted",
        };
        yield canceledEvent;
        return;
      }
      const { turnId, effectivePrompt, providerPromptText } = startedTurn;

      agent.pendingTurnClaim = null;
      const turnStartedAt = new Date();
      agent.activeForegroundTurnId = turnId;
      this.openActiveTurn(agent, turnId, turnStartedAt);
      agent.attention = { requiresAttention: false };
      agent.lifecycle = "running";
      this.touchUpdatedAt(agent);
      const submittedPromptReady = this.publishAcceptedForegroundStart({
        agent,
        pendingRun,
        effectivePrompt,
        providerPromptText,
        turnId,
        turnStartedAt,
        options,
        promptStart,
      });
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
        if (submittedPromptReady) {
          await submittedPromptReady;
        }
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

  private publishAcceptedForegroundStart(params: {
    agent: ActiveManagedAgent;
    pendingRun: PendingForegroundRun;
    effectivePrompt: AgentPromptInput;
    providerPromptText: string;
    turnId: string;
    turnStartedAt: Date;
    options: AgentPromptSubmissionOptions | undefined;
    promptStart: ForegroundPromptStart | undefined;
  }): Promise<void> | undefined {
    const {
      agent,
      pendingRun,
      effectivePrompt,
      providerPromptText,
      turnId,
      turnStartedAt,
      options,
      promptStart,
    } = params;
    const stagedSubmittedPromptEcho = options?.clientMessageId
      ? pendingRun.stagedEvents
          .map(({ event }) => event)
          .find(
            (event): event is Extract<AgentStreamEvent, { type: "timeline" }> =>
              event.type === "timeline" &&
              event.item.type === "user_message" &&
              event.item.clientMessageId === options.clientMessageId,
          )
      : undefined;
    let submittedPromptReady: Promise<void> | undefined;
    if (options?.clientMessageId) {
      // Every accepted prompt (direct or queued) publishes canonical user_message(s) before
      // turn_started and holds staged/live turn output and start settlement behind that boundary.
      submittedPromptReady = this.publishAcceptedPromptAndTurnStart({
        agent,
        effectivePrompt,
        providerPromptText,
        clientMessageId: options.clientMessageId,
        turnId,
        turnStartedAt,
        options,
        stagedSubmittedPromptEcho,
      });
      promptStart?.holdStartUntil(submittedPromptReady);
    } else {
      this.dispatchStream(
        agent.id,
        { type: "turn_started", provider: agent.provider, turnId },
        { timestamp: turnStartedAt.toISOString() },
      );
      if (options?.clientMessageId) {
        this.publishAcceptedPromptInBackground({
          agent,
          effectivePrompt,
          providerPromptText,
          clientMessageId: options.clientMessageId,
          turnId,
          options,
          stagedSubmittedPromptEcho,
        });
      }
    }
    this.runs.settleForegroundStart(pendingRun, { status: "started", turnId });
    for (const { event: stagedEvent, delivery } of pendingRun.stagedEvents.splice(0)) {
      const isAcceptedTurnStart =
        stagedEvent.type === "turn_started" && getAgentStreamEventTurnId(stagedEvent) === turnId;
      if (isAcceptedTurnStart || stagedEvent === stagedSubmittedPromptEcho) {
        continue;
      }
      this.enqueueSessionEvent(agent.id, stagedEvent, undefined, delivery);
    }
    if (!submittedPromptReady) {
      this.emitState(agent);
    }
    return submittedPromptReady;
  }

  private publishAcceptedPromptInBackground(params: {
    agent: ActiveManagedAgent;
    effectivePrompt: AgentPromptInput;
    providerPromptText: string;
    clientMessageId: string;
    turnId: string;
    options: AgentPromptSubmissionOptions;
    stagedSubmittedPromptEcho: Extract<AgentStreamEvent, { type: "timeline" }> | undefined;
  }): void {
    const {
      agent,
      effectivePrompt,
      providerPromptText,
      clientMessageId,
      turnId,
      options,
      stagedSubmittedPromptEcho,
    } = params;
    const echoItem =
      stagedSubmittedPromptEcho?.item.type === "user_message"
        ? stagedSubmittedPromptEcho.item
        : undefined;
    const recordWrite = this.recordSubmittedPrompt(
      agent,
      effectivePrompt,
      clientMessageId,
      "accepted",
      {
        messageId: clientMessageId,
        turnId,
        uploadedImages: options.uploadedImages,
        uploadedImagesByMessageId: options.uploadedImagesByMessageId,
        providerMessageId: echoItem?.messageId,
        providerPromptText: echoItem?.text ?? providerPromptText,
      },
    );
    this.trackTimelineWrite(agent.id, recordWrite);
    const cleanup = recordWrite
      .catch(() => undefined)
      .finally(() => {
        this.pendingSubmittedPrompts.delete(clientMessageId);
      });
    this.trackBackgroundTask(cleanup);
  }

  private publishAcceptedPromptAndTurnStart(params: {
    agent: ActiveManagedAgent;
    effectivePrompt: AgentPromptInput;
    providerPromptText: string;
    clientMessageId: string;
    turnId: string;
    turnStartedAt: Date;
    options: AgentPromptSubmissionOptions;
    stagedSubmittedPromptEcho: Extract<AgentStreamEvent, { type: "timeline" }> | undefined;
  }): Promise<void> {
    const {
      agent,
      effectivePrompt,
      providerPromptText,
      clientMessageId,
      turnId,
      turnStartedAt,
      options,
      stagedSubmittedPromptEcho,
    } = params;
    const echoItem =
      stagedSubmittedPromptEcho?.item.type === "user_message"
        ? stagedSubmittedPromptEcho.item
        : undefined;
    const recordWrite = this.recordSubmittedPrompt(
      agent,
      effectivePrompt,
      clientMessageId,
      "accepted",
      {
        messageId: clientMessageId,
        turnId,
        uploadedImages: options.uploadedImages,
        uploadedImagesByMessageId: options.uploadedImagesByMessageId,
        providerMessageId: echoItem?.messageId,
        providerPromptText: echoItem?.text ?? providerPromptText,
      },
    );
    this.trackTimelineWrite(agent.id, recordWrite);
    const promptReady = recordWrite
      .catch(() => undefined)
      .then(() => {
        this.dispatchStream(
          agent.id,
          { type: "turn_started", provider: agent.provider, turnId },
          { timestamp: turnStartedAt.toISOString() },
        );
        this.emitState(agent);
        return undefined;
      })
      .finally(() => {
        this.pendingSubmittedPrompts.delete(clientMessageId);
      });
    this.trackBackgroundTask(promptReady);
    // Hold staged and live session events behind the canonical prompt + turn_started boundary.
    this.enqueueSessionQueueItem(agent.id, {
      kind: "barrier",
      wait: promptReady,
    });
    return promptReady;
  }

  /** Returns true when a ready queued follow-up should be woken after `turn_completed` broadcasts. */
  private finalizeForegroundTurn(
    agent: ActiveManagedAgent,
    turnId?: string,
    canceled = false,
  ): boolean {
    const mutableAgent = agent;
    if (turnId) {
      this.runs.rememberFinalizedTurn(mutableAgent, turnId);
    }
    mutableAgent.activeForegroundTurnId = null;
    this.applyActiveTurnTerminal(mutableAgent, turnId);
    const terminalError = mutableAgent.lastError;
    const hasReplacementClaim = mutableAgent.pendingTurnClaim === "replacement" && !terminalError;
    const hasQueuedFollowUpClaim =
      !hasReplacementClaim &&
      !terminalError &&
      Boolean(this.queuedFollowUpHook?.hasReadyFollowUp(agent.id));
    if (hasReplacementClaim) {
      mutableAgent.pendingTurnClaim = "replacement";
    } else if (hasQueuedFollowUpClaim) {
      mutableAgent.pendingTurnClaim = "queued_follow_up";
    } else {
      mutableAgent.pendingTurnClaim = null;
    }
    // Keep raw lifecycle truthful: only an active replacement holds lifecycle "running".
    // A queued follow-up claim leaves lifecycle "idle" so in-flight run / Stop / wait checks see
    // no phantom turn, while wire snapshots and turn_completed carry nextTurnPending continuity.
    let nextLifecycle: "running" | "error" | "idle";
    if (hasReplacementClaim) {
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
        pendingTurnClaim: mutableAgent.pendingTurnClaim,
      },
      "agent.manager.finalize",
    );
    if (!mutableAgent.pendingTurnClaim) {
      this.touchUpdatedAt(mutableAgent);
      this.emitState(mutableAgent, { finishedTurnId: turnId, canceled });
      return false;
    }
    return hasQueuedFollowUpClaim;
  }

  private openActiveTurn(agent: ActiveManagedAgent, turnId: string, startedAt: Date): void {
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
    options?: AgentPromptSubmissionOptions,
    promptStart?: ForegroundPromptStart,
  ): Promise<AsyncGenerator<AgentStreamEvent>> {
    this.requireSessionAgent(agentId);
    return this.replaceRunInForegroundLane(agentId, prompt, options, promptStart);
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

  setLeadPersona(persona: string | undefined): void {
    if (this.leadPersona === persona) return;
    this.leadPersona = persona;
    for (const owner of this.avatarReactionOwners.values()) owner.abort();
  }

  hasContextualAvatarReplies(agentId: string): boolean {
    const agent = this.agents.get(agentId);
    return agent?.labels["paseo.role"] === "assistant" && Boolean(agent.session?.reactToAvatar);
  }

  async respondToAvatar(target: AvatarInteractionTarget, audit: AvatarActionAudit): Promise<void> {
    const release = this.updateAdmission.enter();
    if (!release) throw new UpdateBlocked("update_in_progress");
    const agentId = target.input.agentId;
    const scope = { agentId };
    const owner = new AbortController();
    try {
      const agent = this.requireSessionAgent(agentId);
      const session = agent.session;
      const react = session.reactToAvatar?.bind(session);
      if (!react || !this.hasContextualAvatarReplies(agentId)) {
        throw new Error("This conversation does not support contextual avatar replies");
      }
      this.avatarReactionOwners.get(agentId)?.abort();
      this.avatarReactionOwners.set(agentId, owner);
      const signal = AbortSignal.any([target.signal, owner.signal]);
      const persona = resolveLeadPersona(this.leadPersona);
      const valid = () =>
        !signal.aborted &&
        this.agents.get(agentId) === agent &&
        agent.session === session &&
        !["closed", "error", "initializing"].includes(agent.lifecycle) &&
        resolveLeadPersona(this.leadPersona) === persona &&
        !this.inFlightAgentCloses.has(agentId) &&
        !this.hasNativeAvatarInteractions(agentId);
      const head = await this.timeline.describe(scope);
      if (!head || head.rewind || head.providerSwitch || !(await target.validate()) || !valid()) {
        throw new Error("Avatar conversation changed");
      }
      const tail = await this.timeline.fetch(scope, {
        direction: "tail",
        limit: 48,
      });
      const messages = avatarReactionMessages(tail.rows);
      const guarded = { head, admit: valid };
      const write = async (item: AgentTimelineItem, timestamp: string) => {
        if (!(await target.validate()) || !valid()) throw new Error("Avatar conversation changed");
        const result = await this.timeline.ingest(
          scope,
          { item, provider: agent.provider, timestamp },
          {
            guarded,
            publish: (commit) =>
              this.publishTimelineEvent(
                agentId,
                { type: "timeline", provider: agent.provider, item },
                commit,
              ),
          },
        );
        if (result.kind === "dropped") throw new Error("Avatar conversation changed");
        this.reportUnpublished(agentId, result);
      };
      await write(this.avatarAuditItem(audit), new Date(audit.receivedAt).toISOString());
      if (!valid()) throw new Error("Avatar conversation changed");
      const messageId = randomUUID();
      let firstAt: string | undefined;
      let writes = Promise.resolve();
      const started = Date.now();
      try {
        const usage = await react({
          persona,
          messages,
          receivedAt: audit.receivedAt,
          action: avatarGestureAuditText(audit),
          working: this.hasInFlightRun(agentId),
          signal,
          onText: (delta) => {
            if (!valid()) throw new Error("Avatar conversation changed");
            firstAt ??= new Date().toISOString();
            const timestamp = firstAt;
            writes = writes.then(() =>
              write(
                {
                  type: "assistant_message",
                  source: "avatar_reaction",
                  messageId,
                  text: delta,
                },
                timestamp,
              ),
            );
            void writes.catch(() => owner.abort());
          },
        });
        await writes;
        if (!valid()) throw new Error("Avatar conversation changed");
        this.logger.info(
          {
            agentId,
            eventId: audit.eventId,
            ...usage,
            durationMs: Date.now() - started,
            source: "avatar_reaction",
          },
          "avatar.reaction.completed",
        );
      } finally {
        // Admitted partial output is already durable. Never mirror it to a second history writer.
        await writes.catch(() => undefined);
      }
    } finally {
      if (this.avatarReactionOwners.get(agentId) === owner)
        this.avatarReactionOwners.delete(agentId);
      release();
    }
  }

  async appendNativeVoiceCall(
    agentId: string,
    voiceCallId: string,
    startedAt: string,
  ): Promise<void> {
    await this.appendTimelineItem(
      agentId,
      {
        type: "notification",
        level: "info",
        message: "Voice call connected",
        voiceCallId,
      },
      startedAt,
    );
  }

  async appendNativeVoiceTranscript(
    agentId: string,
    role: "user" | "assistant",
    text: string,
    messageId: string,
    voiceCallId?: string,
  ): Promise<void> {
    if (role === "user") this.avatarReactionOwners.get(agentId)?.abort();
    await this.appendTimelineItem(agentId, {
      type: role === "user" ? "user_message" : "assistant_message",
      source: "native_voice",
      text,
      messageId,
      ...(voiceCallId ? { voiceCallId } : {}),
    });
  }

  private avatarAuditItem(input: AvatarActionAudit, voiceCallId?: string): AgentTimelineItem {
    return {
      type: "user_message",
      source: "avatar_gesture",
      text: avatarGestureAuditText(input),
      ...avatarActionFields(input),
      messageId: input.eventId,
      clientMessageId: input.eventId,
      ...(voiceCallId ? { voiceCallId } : {}),
    };
  }

  async appendNativeAvatarInteraction(
    agentId: string,
    input: AvatarActionAudit,
    voiceCallId?: string,
  ): Promise<void> {
    await this.appendTimelineItem(
      agentId,
      this.avatarAuditItem(input, voiceCallId),
      new Date(input.receivedAt).toISOString(),
    );
  }

  async setAvatarExpression(
    agentId: string,
    input: AvatarExpressionInput,
  ): Promise<AvatarExpressionCue> {
    const agent = this.requireSessionAgent(agentId);
    const turn = agent.activeTurnId;
    if (!(await this.avatarPresence.visible(agentId))) {
      throw new Error("Your avatar is not currently visible for this conversation.");
    }
    if (this.agents.get(agentId) !== agent || agent.activeTurnId !== turn) {
      throw new Error("Avatar expression turn changed.");
    }
    return this.avatarExpressions.set(agent, input);
  }

  async steerAgentRun(
    agentId: string,
    prompt: AgentPromptInput,
    options?: AgentPromptSteerOptions,
    validateBeforeSteer?: () => Promise<void>,
  ): Promise<SteerResult> {
    const agent = this.requireSessionAgent(agentId);
    const expectedTurnId = agent.activeForegroundTurnId ?? agent.activeTurnId;
    if (!expectedTurnId || !agent.session.steerActiveTurn) {
      return { status: "unavailable" };
    }
    const result = await this.runSteerAdmission(agent, expectedTurnId, async () => {
      if (validateBeforeSteer) {
        await validateBeforeSteer();
        if (
          this.agents.get(agentId) !== agent ||
          (agent.activeForegroundTurnId ?? agent.activeTurnId) !== expectedTurnId
        ) {
          throw new AgentTurnChangedError("Active turn changed before steering could be delivered");
        }
      }
      const admission = await agent.session.steerActiveTurn!(prompt, {
        ...toProviderSteerOptions(options),
        expectedTurnId,
      });
      if (admission.status === "accepted") {
        if (!isNotificationOnlyPrompt(prompt)) {
          this.reviewOutputs.delete(agent);
          this.runs.markHasRealWork(agent.id);
        }
        await this.recordAcceptedSteer(
          agent,
          prompt,
          options?.clientMessageId,
          expectedTurnId,
          admission.providerMessageId,
          options?.uploadedImages,
          options?.uploadedImagesByMessageId,
        );
      }
      return admission;
    });
    // An unavailable answer is only safe to fall back from while this admission
    // still owns the active turn. Never let an A admission replace a later B.
    if (result.status === "unavailable" && agent.activeTurnId !== expectedTurnId) {
      throw new AgentTurnChangedError("Active turn changed before steering could be delivered");
    }
    return result;
  }

  private assertNoConversationClosing(agentId: string): void {
    if (this.conversationMutations.has(agentId))
      throw new Error("This conversation is being archived or deleted. Retry after it finishes.");
  }

  async steerOrReplaceActiveTurn(
    agentId: string,
    prompt: AgentPromptInput,
    options?: AgentPromptSteerOptions,
    promptStart?: ForegroundPromptStart,
  ): Promise<ActiveTurnSteerDispatchResult> {
    this.assertCascadeDeletionAttachmentAvailable(agentId);
    this.assertNoConversationClosing(agentId);
    const allowReplace = options?.allowReplace ?? true;
    // A turn that is still starting has no id to steer yet. Replacing it would drop its
    // prompt, so wait until it is accepted (or fails) and steer the turn it became.
    await this.runs.waitForForegroundStart(agentId);
    this.assertCascadeDeletionAttachmentAvailable(agentId);
    this.assertNoConversationClosing(agentId);
    const agent = this.requireSessionAgent(agentId);
    const expectedTurnId = agent.activeForegroundTurnId ?? agent.activeTurnId;
    if (!expectedTurnId) {
      return { status: "inactive" };
    }

    const checkSteerAdmission = () => {
      if (promptStart?.admit?.() === false) throw new Error("Queued agent message was withdrawn");
    };
    const recordSteer = async (providerMessageId: string | undefined) => {
      if (!isNotificationOnlyPrompt(prompt)) {
        this.reviewOutputs.delete(agent);
        this.runs.markHasRealWork(agent.id);
      }
      await this.recordAcceptedSteer(
        agent,
        prompt,
        options?.clientMessageId,
        expectedTurnId,
        providerMessageId,
        options?.uploadedImages,
        options?.uploadedImagesByMessageId,
      );
    };
    const result = agent.session.steerActiveTurn
      ? await this.runSteerAdmission(agent, expectedTurnId, async () => {
          checkSteerAdmission();
          const providerPrompt =
            options?.clientMessageId || this.avatarPresence.hasObserved(agentId)
              ? await this.decorateVisibleConversationPrompt(agent, prompt)
              : prompt;
          this.assertSteerAdmissionOwnsTurn(agent, expectedTurnId);
          checkSteerAdmission();
          if (promptStart?.beforeProviderHandoff) {
            await promptStart.beforeProviderHandoff();
            this.assertSteerAdmissionOwnsTurn(agent, expectedTurnId);
            if (this.agents.get(agentId) !== agent || promptStart.admit?.() === false)
              throw new AgentTurnChangedError(
                "Active turn changed before steering could be delivered",
              );
          }
          promptStart?.markProviderHandoff?.();
          const admission = await agent.session.steerActiveTurn!(providerPrompt, {
            ...toProviderSteerOptions(options),
            expectedTurnId,
          });
          if (admission.status === "unavailable") promptStart?.clearProviderHandoff?.();
          if (admission.status === "accepted") await recordSteer(admission.providerMessageId);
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

    this.assertSteerAdmissionOwnsTurn(agent, expectedTurnId);
    if (!allowReplace) {
      return { status: "busy" };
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
        promptStart,
      ),
    };
  }

  private assertSteerAdmissionOwnsTurn(agent: ActiveManagedAgent, expectedTurnId: string): void {
    this.assertCascadeDeletionAttachmentAvailable(agent.id);
    if (agent.activeTurnId !== expectedTurnId) {
      throw new AgentTurnChangedError("Active turn changed before steering could be delivered");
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
      await this.timeline.settled({ agentId: agent.id });
      this.assertSteerAdmissionOwnsTurn(agent, expectedTurnId);
      const barrier: SteerEventBarrier = { events: [] };
      this.steerEventBarriers.set(agent.id, barrier);
      try {
        return await operation();
      } finally {
        if (this.steerEventBarriers.get(agent.id) === barrier) {
          this.steerEventBarriers.delete(agent.id);
        }
        for (const { event, delivery } of barrier.events) {
          this.enqueueSessionEvent(agent.id, event, undefined, delivery);
        }
        await this.drainSessionEvents(agent.id);
      }
    });
  }

  private async runForegroundMutation<T>(agentId: string, operation: () => Promise<T>): Promise<T> {
    return this.runQueuedMutation(this.foregroundMutationTails, agentId, operation);
  }

  private async runQueuedMutation<T>(
    tails: Map<string, Promise<void>>,
    agentId: string,
    operation: () => Promise<T>,
  ): Promise<T> {
    const previous = tails.get(agentId) ?? Promise.resolve();
    const run = previous.catch(() => undefined).then(operation);
    const tail = run.then(
      () => undefined,
      () => undefined,
    );
    tails.set(agentId, tail);
    try {
      return await run;
    } finally {
      if (tails.get(agentId) === tail) {
        tails.delete(agentId);
      }
    }
  }

  private async replaceAdmittedForegroundTurn(
    agent: ActiveManagedAgent,
    expectedTurnId: string,
    prompt: AgentPromptInput,
    options?: AgentPromptSubmissionOptions,
    promptStart?: ForegroundPromptStart,
  ): Promise<AsyncGenerator<AgentStreamEvent>> {
    this.assertSteerAdmissionOwnsTurn(agent, expectedTurnId);
    return this.replaceRunInForegroundLane(agent.id, prompt, options, promptStart, (live) =>
      this.assertSteerAdmissionOwnsTurn(live, expectedTurnId),
    );
  }

  /**
   * Cancels the current run and reserves its replacement in one foreground mutation, so a
   * concurrent replacement or Stop cannot land between the cancel and the new run's start.
   */
  private async replaceRunInForegroundLane(
    agentId: string,
    prompt: AgentPromptInput,
    options: AgentPromptSubmissionOptions | undefined,
    promptStart?: ForegroundPromptStart,
    assertAdmission?: (agent: ActiveManagedAgent) => void,
  ): Promise<AsyncGenerator<AgentStreamEvent>> {
    // Replacements queue in arrival order; each one holds the foreground lane only while
    // it cancels and reserves, so Stop is never stuck behind a replacement that is waiting.
    return this.runQueuedMutation(this.replacementMutationTails, agentId, () =>
      this.replaceRunWhenAdmitted(agentId, prompt, options, promptStart, assertAdmission),
    );
  }

  private async replaceRunWhenAdmitted(
    agentId: string,
    prompt: AgentPromptInput,
    options: AgentPromptSubmissionOptions | undefined,
    promptStart?: ForegroundPromptStart,
    assertAdmission?: (agent: ActiveManagedAgent) => void,
  ): Promise<AsyncGenerator<AgentStreamEvent>> {
    let stalledStart: PendingForegroundRun | null = null;
    for (;;) {
      const admission = await this.runForegroundMutation(agentId, async () => {
        // Resolve the agent inside the lane: a reload while this send waited replaces it.
        const agent = this.requireSessionAgent(agentId);
        // A run that is still starting has no turn to interrupt yet. Canceling it would drop
        // its prompt, so wait for it outside the lane, where Stop can still reach it. A start
        // that outlasts the rescue timeout is canceled like any other run.
        const starting = this.runs.getPendingRun(agent.id);
        if (starting && starting.start.status !== "started" && starting !== stalledStart) {
          return { status: "starting" as const, run: starting };
        }
        assertAdmission?.(agent);
        if (!this.hasInFlightRun(agent.id)) {
          return {
            status: "reserved" as const,
            iterator: this.streamAgent(agent.id, prompt, options, promptStart),
          };
        }
        agent.pendingTurnClaim = "replacement";
        agent.lifecycle = "running";
        this.touchUpdatedAt(agent);
        this.emitState(agent);
        try {
          const result = await this.cancelAgentRunNow({
            agentId: agent.id,
            cause: "replace",
          });
          if (result.status === "refused") {
            throw new AgentRunCancellationError(agent.id, "replace");
          }
          return {
            status: "reserved" as const,
            iterator: this.streamAgent(agent.id, prompt, options, promptStart),
          };
        } catch (error) {
          agent.pendingTurnClaim = null;
          throw error;
        }
      });
      if (admission.status === "reserved") {
        return admission.iterator;
      }
      const started = await this.waitWithTimeout({
        operation: Promise.race([admission.run.turnStartedPromise, admission.run.settledPromise]),
        timeoutMs: Math.min(
          INTERRUPT_SETTLEMENT_TIMEOUT_MS,
          this.rescueTimeouts.interruptSessionMs,
        ),
      });
      if (started === "timed_out") {
        stalledStart = admission.run;
      }
    }
  }

  private async recordAcceptedSteer(
    agent: ActiveManagedAgent,
    prompt: AgentPromptInput,
    clientMessageId: string | undefined,
    expectedTurnId: string,
    providerMessageId: string | undefined,
    uploadedImages?: readonly UploadedImage[],
    uploadedImagesByMessageId?: ReadonlyMap<string, readonly UploadedImage[]>,
  ): Promise<void> {
    if (!clientMessageId) {
      return;
    }
    await this.recordSubmittedPrompt(agent, prompt, clientMessageId, "accepted", {
      messageId: clientMessageId,
      turnId: expectedTurnId,
      uploadedImages,
      uploadedImagesByMessageId,
      ...(providerMessageId ? { providerMessageId } : {}),
    });
    this.emitState(agent);
  }

  async waitForAgentRunStart(agentId: string, options?: WaitForAgentStartOptions): Promise<void> {
    const snapshot = this.getAgent(agentId);
    if (!snapshot) {
      throw new Error(`Agent ${agentId} not found`);
    }

    // A failed start is final even while its failure is still being recorded and the
    // lifecycle still reads "running".
    const pendingRun = this.runs.getPendingRun(agentId);
    if (pendingRun?.start.status === "failed") {
      throw new Error(pendingRun.start.error);
    }
    if (
      (snapshot.lifecycle === "running" || pendingRun?.start.status === "started") &&
      !snapshot.pendingTurnClaim
    ) {
      return;
    }

    if (!snapshot.activeForegroundTurnId && !pendingRun && !snapshot.pendingTurnClaim) {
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
        if (currentPendingRun?.start.status === "failed") {
          finishErr(new Error(currentPendingRun.start.error));
          return true;
        }

        if (
          (current.lifecycle === "running" || currentPendingRun?.start.status === "started") &&
          !current.pendingTurnClaim
        ) {
          finishOk();
          return true;
        }

        if (current.lifecycle === "error" && !currentPendingRun) {
          finishErr(new Error(current.lastError ?? `Agent ${agentId} failed to start`));
          return true;
        }

        if (!currentPendingRun && !current.activeForegroundTurnId && !current.pendingTurnClaim) {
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
      agent.pendingPermissions.delete(requestId);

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
          !worker.pendingTurnClaim &&
          !this.conversationMutations.has(workerId) &&
          !this.cascadeDeletionFences.has(workerId) &&
          !this.collectingRuntimes.has(workerId) &&
          !this.historySessions.has(session) &&
          !worker.pendingPermissions.size &&
          !worker.inFlightPermissionResponses.size &&
          !session.getPendingPermissions().length &&
          !this.lifecycleMutationTails.has(workerId) &&
          !this.backgroundWork.list(workerId).length &&
          !this.runningProviderSubagents.has(workerId) &&
          ![...this.agents.values()].some(
            (child) =>
              child.session !== null && getParentAgentIdFromLabels(child.labels) === workerId,
          );
        const providerChildrenStopped = async () =>
          !(await this.providerSubagents.list(workerId)).some(
            (child) => child.status === "running",
          );
        if (!(await providerChildrenStopped()) || !isIdle()) {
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
          const hasStopped = session.canStopRuntime
            ? await session.canStopRuntime()
            : this.backgroundWork.summary(workerId)?.count === 0;
          const childrenStopped = await providerChildrenStopped();
          await this.drainSessionEvents(workerId);
          if (!hasStopped || !childrenStopped || !isIdle())
            throw new Error(
              "The previous worker changed during handoff; the replacement was not started.",
            );
        });
      });
    } finally {
      this.workerHandoffs.delete(workerId);
    }
  }

  /** Stop the running turn. Nothing replaces it, so `onStop` listeners hear about it first. */
  async cancelAgentRun(
    agentId: string,
    { allowForce = true }: { allowForce?: boolean } = {},
  ): Promise<AgentRunCancellationResult> {
    this.updateAdmission.assertOpen();
    return this.cancelRun(agentId, "stop", allowForce);
  }

  /** Used only by the local installed-update coordinator after its ingress fence is held. */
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
    const pending = agent.session.getPendingPermissions();
    return Boolean(
      requestId &&
      pending.length === 1 &&
      pending[0]?.id === requestId &&
      agent.pendingPermissions.get(requestId) === pending[0],
    );
  }

  hasBackgroundDrainForInstalledUpdate(agentId: string): boolean {
    const agent = this.agents.get(agentId);
    return Boolean(
      agent?.persistence?.sessionId &&
      (agent.session.drainBackgroundForInstalledUpdate ||
        (agent.provider === "claude" &&
          agent.session.stopBackgroundWork &&
          this.backgroundWork.list(agentId).length > 0)),
    );
  }

  async drainAgentBackgroundForInstalledUpdate(agentId: string, assertCurrent: () => void) {
    this.updateAdmission.assertUpdatePreparation();
    return this.runForegroundMutation(agentId, async () => {
      const agent = this.requireSessionAgent(agentId);
      const session = agent.session;
      const binding = agent.persistence;
      const verify = () => {
        this.updateAdmission.assertUpdatePreparation();
        assertCurrent();
        if (
          !binding?.sessionId ||
          this.agents.get(agentId) !== agent ||
          agent.session !== session ||
          agent.persistence !== binding ||
          agent.lifecycle !== "idle" ||
          agent.internal ||
          agent.owner ||
          this.runs.hasRun(agentId) ||
          Boolean(agent.pendingTurnClaim)
        )
          throw new UpdateBlocked("Installed update background runtime cannot safely stop");
        if (
          agent.pendingPermissions.size ||
          agent.inFlightPermissionResponses.size ||
          session.getPendingPermissions().length
        )
          throw new UpdateRuntimeVeto(
            "An approval arrived before background work could be stopped",
            "approval_pending",
          );
      };
      verify();
      if (agent.provider === "claude") {
        await this.drainClaudeBackgroundForInstalledUpdate(agent, verify);
      } else if (
        binding &&
        session.drainBackgroundForInstalledUpdate &&
        (await session.probeRuntimeStop?.(binding)) === "codex_background_command"
      ) {
        verify();
        const result = await session.drainBackgroundForInstalledUpdate(binding, verify);
        verify();
        if (result !== "ready")
          throw new UpdateRuntimeVeto(
            "An owned background command could not be safely stopped for the update",
            "codex_background_command",
          );
      }
    });
  }

  /** This avoids the ordinary Stop path: only an observed provider terminal event
   * settles the preexisting run, not an elapsed timeout or a generated status. */
  async cancelAgentRunForInstalledUpdate(
    agentId: string,
    assertCurrent: () => void,
    options: { allowSyntheticLeadPlan?: boolean } = {},
  ): Promise<AgentRunCancellationResult> {
    this.updateAdmission.assertUpdatePreparation();
    assertCurrent();
    this.taskFinalizationGate.agentActivity(agentId);
    return this.runForegroundMutation(agentId, async () => {
      const agent = this.requireSessionAgent(agentId);
      const session = agent.session;
      const sessionId = agent.persistence?.sessionId;
      const validate = () => {
        this.updateAdmission.assertUpdatePreparation();
        assertCurrent();
        if (
          !sessionId ||
          this.agents.get(agentId) !== agent ||
          agent.session !== session ||
          agent.persistence?.sessionId !== sessionId ||
          agent.internal ||
          agent.owner ||
          Boolean(agent.pendingTurnClaim) ||
          this.providerSwitchReservations.has(agentId)
        )
          throw new UpdateBlocked("Installed update cancellation runtime changed");
      };
      const pendingMotion = () =>
        new UpdateRuntimeVeto(
          "A pending approval cannot be interrupted for this update. No approval was granted.",
          "approval_pending",
        );
      validate();
      await this.drainSessionEvents(agentId);
      validate();
      const run = this.runs.getRun(agentId);
      const turnId = this.runs.getTurnId(agentId);
      const nativeTools = new Set<string>();
      const capturePendingNativeTools = () => {
        const pending = session.getPendingPermissions();
        if (
          pending.length ||
          agent.pendingPermissions.size ||
          agent.inFlightPermissionResponses.size
        ) {
          const plan = pending[0];
          if (
            options.allowSyntheticLeadPlan &&
            plan &&
            this.hasSyntheticLeadPlanForInstalledUpdate(agentId) &&
            session.discardLeadPlanForInstalledUpdate?.(plan.id)
          ) {
            agent.pendingPermissions.delete(plan.id);
            this.emitState(agent);
          } else {
            if (
              agent.provider !== "codex" ||
              !session.interruptForInstalledUpdate ||
              !run ||
              !turnId ||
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
      };
      capturePendingNativeTools();
      const verify = () => {
        validate();
        if (
          agent.inFlightPermissionResponses.size ||
          [...agent.pendingPermissions.values(), ...session.getPendingPermissions()].some(
            (request) =>
              !nativeTools.has(request.id) ||
              request.kind !== "tool" ||
              request.provider !== "codex",
          )
        )
          throw pendingMotion();
      };
      verify();
      if (!run)
        return agent.lifecycle === "running" ? { status: "refused" } : { status: "not_running" };
      if (!turnId || run.settled) return { status: "refused" };
      const rows = await this.timeline.readRows({ agentId });
      verify();
      if (
        this.runs.getRun(agentId) !== run ||
        this.runs.getTurnId(agentId) !== turnId ||
        run.settled
      )
        throw new UpdateBlocked("Installed update cancellation run changed");
      const drain = new InstalledUpdateRunDrain({
        turnId,
        rows,
        permissions: nativeTools,
        background: this.backgroundWork.list(agentId),
      });
      this.installedUpdateDrains.set(agentId, (source, event) => {
        const active = this.runs.getRun(agentId);
        if (
          source !== session ||
          event.provider !== agent.provider ||
          (active !== run && !(run.settled && active === null))
        )
          return false;
        try {
          validate();
        } catch {
          return false;
        }
        return drain.accepts(event, active === run && !run.settled);
      });
      try {
        verify();
        if (session.interruptForInstalledUpdate) await session.interruptForInstalledUpdate(verify);
        else await session.interrupt();
        const settled = await this.waitWithTimeout({
          operation: run.settledPromise,
          timeoutMs: INSTALLED_UPDATE_PROVIDER_DRAIN_TIMEOUT_MS,
        });
        if (session.waitForInstalledUpdateInterrupt)
          await session.waitForInstalledUpdateInterrupt();
        await this.drainSessionEvents(agentId);
        verify();
        if (settled === "timed_out" || !drain.observedTerminal)
          throw new UpdateBlocked(
            "Installed update did not observe the exact provider turn finish",
          );
        if (agent.pendingPermissions.size || session.getPendingPermissions().length)
          throw pendingMotion();
        await this.persistSnapshot(agent);
        await this.drainSessionEvents(agentId);
        verify();
        return { status: "settled" };
      } finally {
        this.installedUpdateDrains.delete(agentId);
      }
    });
  }

  /** Stop only named provider-shell work and demand a corresponding completion notice. */
  private async drainClaudeBackgroundForInstalledUpdate(
    agent: ActiveManagedAgent,
    verify: () => void,
  ): Promise<void> {
    const { id, session } = agent;
    verify();
    await this.drainSessionEvents(id);
    verify();
    const work = this.backgroundWork.list(id);
    if (!work.length) return;
    const stillBusy = () =>
      new UpdateRuntimeVeto("A Claude background task could not be safely stopped for the update");
    if (
      !session.stopBackgroundWork ||
      !session.canStopRuntime ||
      work.length > 16 ||
      work.some(
        (item) =>
          isDaemonBackgroundWorkItem(item) ||
          item.id.startsWith("provider:") ||
          item.kind !== "shell" ||
          !item.canStop ||
          !item.stopToken,
      ) ||
      (await this.providerSubagents.list(id)).some((child) => child.status === "running")
    )
      throw stillBusy();

    verify();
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
        await this.drainSessionEvents(id);
        verify();
        const live = this.backgroundWork.list(id).find((value) => value.id === item.id);
        if (!live) continue;
        if (live.stopToken !== item.stopToken || live.kind !== "shell" || !live.canStop)
          throw stillBusy();
        dispatched.add(item.id);
        // Reuse the provider-owned control lane, which requires stopTask and its
        // corresponding SDK completion notice on the exact current query.
        const providerItemId = this.backgroundWork.authorizeProviderStop(
          id,
          item.id,
          item.stopToken!,
        );
        await session.stopBackgroundWork(providerItemId).catch((error: unknown) => {
          verify();
          this.logger.debug({ err: error, agentId: id }, "Claude update background stop refused");
          throw stillBusy();
        });
        verify();
      }
      const deadline = Date.now() + INSTALLED_UPDATE_CLAUDE_ROSTER_TIMEOUT_MS;
      do {
        verify();
        await this.drainSessionEvents(id);
        verify();
        if (this.backgroundWork.summary(id)?.count === 0 && (await session.canStopRuntime())) {
          verify();
          await this.drainSessionEvents(id);
          verify();
          if (
            this.backgroundWork.summary(id)?.count === 0 &&
            [...dispatched].every((taskId) => terminalNotices.has(taskId))
          )
            return;
        }
        await new Promise<void>((wake) => setTimeout(wake, 40));
      } while (Date.now() < deadline);
      verify();
      throw stillBusy();
    } finally {
      this.installedUpdateDrains.delete(id);
    }
  }

  private async cancelRun(
    agentId: string,
    cause: RunCancellationCause,
    allowForce = false,
  ): Promise<AgentRunCancellationResult> {
    const explicitStop = cause === "stop" && allowForce;
    if (explicitStop) {
      const existingStop = this.activeStopCancellations.get(agentId);
      if (existingStop?.canForce) {
        const elapsedMs = Date.now() - existingStop.startedAt;
        if (!existingStop.forceRequested && elapsedMs < FORCE_INTERRUPT_MIN_ELAPSED_MS) {
          return existingStop.resultPromise;
        }
        existingStop.forceRequested = true;
        const forcePromise = existingStop.startForce?.();
        const [result] = await Promise.all([
          existingStop.resultPromise,
          forcePromise?.catch(() => undefined),
        ]);
        return result;
      }
    }

    let notifyForceStarted!: () => void;
    const forceStarted = new Promise<void>((resolveForce) => {
      notifyForceStarted = resolveForce;
    });
    const canForce =
      explicitStop && typeof this.agents.get(agentId)?.session.forceInterrupt === "function";
    const stopEntry: ActiveStopCancellation | undefined = explicitStop
      ? {
          canForce,
          startedAt: Date.now(),
          forceRequested: false,
          forcePromise: null,
          forceStarted,
          notifyForceStarted,
          startForce: null,
          resultPromise: Promise.resolve({ status: "settled" }),
        }
      : undefined;

    const cancellation = this.runForegroundMutation(agentId, () => {
      const target = this.requireSessionAgent(agentId);
      if (target.pendingTurnClaim === "replacement") {
        target.pendingTurnClaim = null;
      }
      return this.cancelAgentRunNow({ agentId, cause, stopEntry });
    });
    if (stopEntry) {
      stopEntry.resultPromise = cancellation;
      this.activeStopCancellations.set(agentId, stopEntry);
    }
    this.pendingCancellations.set(agentId, cancellation);
    try {
      return await cancellation;
    } finally {
      if (stopEntry && this.activeStopCancellations.get(agentId) === stopEntry) {
        this.activeStopCancellations.delete(agentId);
      }
      if (this.pendingCancellations.get(agentId) === cancellation) {
        this.pendingCancellations.delete(agentId);
      }
    }
  }

  private cancelPendingFollowUpClaim(
    agent: ActiveManagedAgent,
    cause: RunCancellationCause,
  ): AgentRunCancellationResult {
    if (cause === "stop") {
      for (const listener of this.stopListeners) listener(agent.id);
    }
    agent.pendingTurnClaim = null;
    this.touchUpdatedAt(agent);
    this.emitState(agent);
    return cause === "stop" ? { status: "settled" } : { status: "not_running" };
  }

  private async cancelAgentRunNow({
    agentId,
    cause,
    stopEntry,
  }: {
    agentId: string;
    cause: RunCancellationCause;
    stopEntry?: ActiveStopCancellation;
  }): Promise<AgentRunCancellationResult> {
    const agent = this.requireSessionAgent(agentId);
    const run =
      this.runs.getRun(agentId) ??
      (agent.lifecycle === "running" ? this.runs.trackAutonomousRun(agentId, null) : null);
    if (!run) {
      if (agent.pendingTurnClaim === "queued_follow_up") {
        return this.cancelPendingFollowUpClaim(agent, cause);
      }
      return this.providerSwitchReservations.has(agentId)
        ? { status: "refused" }
        : { status: "not_running" };
    }
    if (cause === "stop") {
      for (const listener of this.stopListeners) listener(agentId);
      if (stopEntry && typeof agent.session.forceInterrupt === "function") {
        stopEntry.canForce = true;
        if (this.timedOutStopRuns.has(run)) {
          stopEntry.forceRequested = true;
        }
      }
    }

    const interruptAcknowledged = await this.interruptSession({
      session: agent.session,
      agentId,
      stopEntry,
    });
    const settlement = await this.waitWithTimeout({
      operation: run.settledPromise,
      timeoutMs: Math.min(INTERRUPT_SETTLEMENT_TIMEOUT_MS, this.rescueTimeouts.interruptSessionMs),
    });

    if (!interruptAcknowledged) {
      if (settlement === "timed_out" && stopEntry?.canForce) {
        this.timedOutStopRuns.add(run);
      }
      return { status: settlement === "completed" ? "settled" : "refused" };
    }

    if (settlement === "timed_out") {
      await this.forceSettleTimedOutRun(agent, run);
    }

    if (agent.pendingPermissions.size > 0) {
      this.resolvePendingPermissionsForAgent(agent, agent.provider, undefined, "Interrupted");
      this.touchUpdatedAt(agent);
      this.emitState(agent);
    }
    return { status: "settled" };
  }

  private async forceSettleTimedOutRun(
    agent: ActiveManagedAgent,
    run: NonNullable<ReturnType<AgentRunState["getRun"]>>,
  ): Promise<void> {
    const runTurnId = this.runs.getTurnId(agent.id);
    if (runTurnId) {
      this.logger.warn(
        { agentId: agent.id, turnId: runTurnId, kind: run.kind },
        "cancelAgentRun: acknowledged turn still active after timeout, force-canceling",
      );
      await this.dispatchSessionEvent(agent, {
        type: "turn_canceled",
        provider: agent.provider,
        reason: "interrupted",
        turnId: runTurnId,
      });
      await run.settledPromise;
      return;
    }
    if (run.kind === "foreground") {
      this.logger.warn(
        { agentId: agent.id, kind: run.kind },
        "cancelAgentRun: acknowledged pending turn still active after timeout, clearing it",
      );
      this.runs.settleForegroundRun(agent.id, run.token);
      if (agent.pendingTurnClaim !== "replacement") {
        agent.lifecycle = "idle";
        this.touchUpdatedAt(agent);
        this.emitState(agent, { canceled: true });
      }
      return;
    }
    this.logger.warn(
      { agentId: agent.id, kind: run.kind },
      "cancelAgentRun: acknowledged turn still active after timeout, force-canceling",
    );
    await this.dispatchSessionEvent(agent, {
      type: "turn_canceled",
      provider: agent.provider,
      reason: "interrupted",
    });
  }

  private async cancelAgentRunBefore(
    agentId: string,
    action: "reload" | "rewind" | "switch",
  ): Promise<void> {
    const result = await this.cancelRun(agentId, action);
    if (result.status === "refused") {
      throw new AgentRunCancellationError(agentId, action);
    }
  }

  private async interruptSession({
    session,
    agentId,
    stopEntry,
  }: {
    session: AgentSession;
    agentId: string;
    stopEntry?: ActiveStopCancellation;
  }): Promise<boolean> {
    const timeoutMs = stopEntry?.canForce
      ? this.forceCapableStopInterruptMs
      : this.rescueTimeouts.interruptSessionMs;
    const startForce = () => {
      if (!stopEntry || typeof session.forceInterrupt !== "function") return null;
      stopEntry.forcePromise ??= this.forceInterruptSession(session, agentId);
      stopEntry.notifyForceStarted();
      return stopEntry.forcePromise;
    };
    if (stopEntry) {
      stopEntry.startForce = startForce;
      if (stopEntry.forceRequested) {
        const forcePromise = startForce();
        if (forcePromise) {
          try {
            await forcePromise;
            return true;
          } catch {
            return false;
          } finally {
            stopEntry.startForce = null;
          }
        }
      }
    }

    try {
      const interruptPromise = session.interrupt();
      const result = await this.waitWithTimeout({
        operation: stopEntry
          ? Promise.race([interruptPromise, stopEntry.forceStarted])
          : interruptPromise,
        timeoutMs,
        onLateError: (error) => {
          this.logger.warn(
            { err: error, agentId },
            "Session interrupt failed after timeout during cancel",
          );
        },
      });

      if (stopEntry?.forcePromise) {
        void interruptPromise.catch(() => undefined);
        try {
          await stopEntry.forcePromise;
          return true;
        } catch {
          return false;
        }
      }

      if (result === "timed_out") {
        this.logger.warn({ agentId, timeoutMs }, "Timed out interrupting session during cancel");
        return false;
      }
      return true;
    } catch (error) {
      if (stopEntry?.forcePromise) {
        try {
          await stopEntry.forcePromise;
          return true;
        } catch {
          return false;
        }
      }
      this.logger.error({ err: error, agentId }, "Failed to interrupt session");
      return false;
    } finally {
      if (stopEntry) {
        stopEntry.startForce = null;
      }
    }
  }

  private async forceInterruptSession(session: AgentSession, agentId: string): Promise<void> {
    if (!session.forceInterrupt) return;
    const timeoutMs = Math.max(
      this.rescueTimeouts.interruptSessionMs,
      FORCE_INTERRUPT_RESCUE_TIMEOUT_MS,
    );
    const result = await this.waitWithTimeout({
      operation: session.forceInterrupt(),
      timeoutMs,
      onLateError: (error) => {
        this.logger.warn(
          { err: error, agentId },
          "Session force-interrupt failed after timeout during cancel",
        );
      },
    });
    if (result === "timed_out") {
      this.logger.warn(
        { agentId, timeoutMs },
        "Timed out force-interrupting session during cancel",
      );
      throw new Error(`Timed out force-interrupting agent ${agentId}`);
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

  private hasUsableResidentRuntime(agentId: string) {
    return this.agents.has(agentId) && !this.collectingRuntimes.has(agentId);
  }
  async rewind(agentId: string, messageId: string, mode: RewindMode): Promise<void> {
    if (!this.hasUsableResidentRuntime(agentId) && this.registry) {
      const record = await this.registry.get(agentId);
      if (!record) throw new Error(`Unknown agent '${agentId}'`);
      if (record.archivedAt) throw new Error(`Agent is archived: ${agentId}`);
      await ensureAgentLoaded(agentId, {
        agentManager: this,
        agentStorage: this.registry,
        logger: this.logger,
      });
    }
    let agent = this.requireSessionAgent(agentId);
    if (this.historySessions.has(agent.session)) {
      agent = await this.ensureInteractiveSession(agentId);
    }
    // An interactive session acquires its rewind lock without yielding: without an active run,
    // the rewind holds the run from its call, so no prompt starts while it reads the history.
    const heldFromCall = this.hasInFlightRun(agentId)
      ? null
      : this.runs.createPendingRun(agentId, { holdsRewind: true });
    const scope: TimelineScope = { agentId };
    let providerMessageId: string;
    // Opening the rewind checks its target is active, before a running turn is canceled for it.
    let intent: TimelineRewindIntent | null = null;
    try {
      await this.reconcilePendingProviderSwitch(agentId);
      agent = this.requireSessionAgent(agentId);
      if (mode !== "files") await this.settleOpenRewind(agent, { judge: false });
      else await this.timeline.assertRewindTargetInActiveSegment(scope, messageId);
      providerMessageId = await this.resolveRewindTarget(agentId, messageId);
      if (mode !== "files") intent = await this.timeline.beginRewind(scope, messageId);
      if (!heldFromCall) await this.cancelAgentRunBefore(agentId, "rewind");
    } catch (error) {
      if (intent) await this.timeline.abandonRewind(scope, intent.id);
      if (heldFromCall) this.runs.settleForegroundRun(agentId, heldFromCall.token);
      throw error;
    }

    const lock = heldFromCall ?? this.runs.createPendingRun(agentId, { holdsRewind: true });
    try {
      this.logger.info(
        { agentId, provider: agent.provider, messageId, mode },
        "agent.rewind.start",
      );
      let outcome: "retired" | "unreported" = "retired";
      try {
        if (intent) {
          outcome = await this.rewindConversation(agent, intent, {
            providerMessageId,
            mode,
          });
        } else {
          await invokeRewindCapability(agent.session, {
            messageId: providerMessageId,
            mode,
          });
          await this.persistRewoundSession(agent);
        }
      } finally {
        this.runs.settleForegroundRun(agentId, lock.token);
      }
      // Reloading takes the agent's lifecycle lane, so it runs after the rewind releases the run.
      if (outcome === "unreported") await this.settleUnreportedRewind(agent);
      this.logger.info(
        { agentId, provider: agent.provider, messageId, mode },
        "agent.rewind.complete",
      );
    } catch (error) {
      // Native rewind can commit a fork before history refresh fails. Recovery
      // must resume that latest handle rather than the abandoned conversation.
      this.refreshSessionPersistence(agent);
      await this.persistSnapshot(agent);
      this.logger.warn(
        { err: error, agentId, provider: agent.provider, messageId, mode },
        "agent.rewind.failed",
      );
      throw error;
    }
  }

  /**
   * Provider outcome, then the persisted handle, then the retirement. A known failure abandons the
   * rewind; an unknown one leaves it open. An unreported one stays open for the resumed session's
   * history to settle. The provider call is never repeated for one rewind.
   */
  private async rewindConversation(
    agent: ActiveManagedAgent,
    intent: TimelineRewindIntent,
    target: { providerMessageId: string; mode: RewindMode },
  ): Promise<"retired" | "unreported"> {
    const scope: TimelineScope = { agentId: agent.id };
    let result: ConversationRewindResult;
    try {
      result = (await invokeRewindCapability(agent.session, {
        messageId: target.providerMessageId,
        mode: target.mode,
      })) ?? { kind: "at_target" };
    } catch (error) {
      if (error instanceof RewindNotAppliedError) {
        await this.timeline.abandonRewind(scope, intent.id);
        throw error;
      }
      if (error instanceof RewindAppliedError) {
        await this.timeline.recordRewindCut(scope, intent.id, error.cut);
        await this.completeRewind(agent, intent.id);
        throw error.cause ?? error;
      }
      throw new RewindOutcomeUnknownError({ cause: error });
    }
    if (result.kind === "unreported") {
      await this.persistRewoundSession(agent);
      return "unreported";
    }
    await this.timeline.recordRewindCut(scope, intent.id, result);
    await this.completeRewind(agent, intent.id);
    return "retired";
  }

  /**
   * The provider finished the rewind without saying what it removed. Reloading resumes its
   * persisted session, whose replayed prompts settle the open rewind. A session without a
   * persisted handle would resume as a new, empty conversation, which proves nothing.
   */
  private async settleUnreportedRewind(agent: ActiveManagedAgent): Promise<void> {
    if (!agent.persistence) throw new RewindOutcomeUnknownError();
    const { rewind } = await this.trackAgentRegistrationOperation(() =>
      this.runLifecycleMutation(agent.id, () => this.reloadSession(agent.id)),
    );
    if (rewind === "retired") return;
    if (rewind === "abandoned") {
      throw new RewindNotAppliedError(
        "The provider finished the rewind, but its history still contains the message",
      );
    }
    throw new RewindOutcomeUnknownError();
  }

  /** Persists the session the provider now continues, then commits the retirement. */
  private async completeRewind(agent: ActiveManagedAgent, intentId: string): Promise<void> {
    await this.persistRewoundSession(agent);
    const completion = await this.timeline.completeRewind({ agentId: agent.id }, intentId, {
      publish: (commit) => this.publishRetirement(agent.id, commit),
    });
    if (completion.kind === "unpublished") {
      this.logger.error(
        { err: completion.error, agentId: agent.id },
        "Failed to publish committed rewind",
      );
    }
  }

  private async persistRewoundSession(agent: ActiveManagedAgent): Promise<void> {
    // Rewind stages provider events under the run lock; publish its final state directly.
    this.refreshSessionPersistence(agent);
    await this.refreshSessionState(agent, { emit: false });
    await this.persistSnapshot(agent);
    this.emitState(agent, { persist: false });
  }

  /**
   * Settles a rewind left open by an earlier failure. A recorded provider outcome is committed
   * without calling the provider again. An unknown one is judged from the prompts the provider's
   * history replays when `judge` is set (a freshly resumed session); otherwise it stays open.
   */
  private async settleOpenRewind(
    agent: ActiveManagedAgent,
    options: { judge: boolean },
  ): Promise<RewindSettlement> {
    const scope: TimelineScope = { agentId: agent.id };
    const intent = (await this.timeline.describe(scope))?.rewind;
    if (!intent) return "none";
    if (intent.cut) {
      await this.completeRewind(agent, intent.id);
      return "retired";
    }
    if (!options.judge) throw new RewindOutcomeUnknownError();
    const verdict = await this.timeline.judgeRewind(
      scope,
      intent.id,
      await this.readProviderPromptIds(agent.session),
    );
    this.logger.info({ agentId: agent.id, intentId: intent.id, verdict }, "agent.rewind.judged");
    if (verdict.kind === "unchanged") {
      await this.timeline.abandonRewind(scope, intent.id);
      return "abandoned";
    }
    if (verdict.kind === "applied") {
      await this.timeline.recordRewindCut(scope, intent.id, verdict.cut);
      await this.completeRewind(agent, intent.id);
      return "retired";
    }
    return "open";
  }

  /** Stored history can hold a rewind an earlier runtime, or an earlier daemon, left open. */
  private async settleStoredRewind(agent: ManagedAgent): Promise<ManagedAgent> {
    if (!(await this.timeline.describe({ agentId: agent.id }))?.rewind) return agent;
    return (await this.settleRewindAfterResume(agent)).agent;
  }

  /**
   * Judges an open rewind from the history of a session that just resumed. The resume itself
   * succeeded; a rewind that still cannot settle stays open and is reported.
   */
  private async settleRewindAfterResume(
    snapshot: ManagedAgent,
  ): Promise<{ agent: ManagedAgent; rewind: RewindSettlement }> {
    let rewind: RewindSettlement = "open";
    try {
      rewind = await this.settleOpenRewind(this.requireSessionAgent(snapshot.id), { judge: true });
    } catch (error) {
      this.logger.warn({ err: error, agentId: snapshot.id }, "agent.rewind.settle_failed");
    }
    return { agent: this.getAgent(snapshot.id) ?? snapshot, rewind };
  }

  /** Runtime checks for an owned delete, independent of its own lifecycle lane. */
  private cascadeDeleteActivity(agent: LiveManagedAgent): boolean {
    return (
      agent.lifecycle === "running" ||
      agent.activeForegroundTurnId !== null ||
      this.runs.hasRun(agent.id) ||
      Boolean(agent.pendingTurnClaim) ||
      agent.pendingPermissions.size > 0 ||
      agent.inFlightPermissionResponses.size > 0 ||
      this.backgroundWork.list(agent.id).length > 0 ||
      this.runningProviderSubagents.has(agent.id) ||
      this.providerSwitchReservations.has(agent.id) ||
      this.workerHandoffs.has(agent.id)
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
    const roots = new Set(rootIds.map((id) => validateAgentId(id, "cascade delete")));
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
    const ids = reviewed.nodes.map((node) => validateAgentId(node.id, "cascade delete"));
    await this.assertOrdinarySessions(ids);
    if (ids.some((id) => this.workerHandoffs.has(id) || this.providerSwitchReservations.has(id)))
      throw new Error("A target session is switching or being handed off. Please retry.");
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
        if (
          this.foregroundMutationTails.has(node.id) ||
          this.replacementMutationTails.has(node.id) ||
          this.providerSwitchReservations.has(node.id) ||
          this.workerHandoffs.has(node.id) ||
          Boolean(agent.pendingTurnClaim)
        )
          throw new Error("A target session is still changing. Review Delete again.");
        if (this.cascadeDeleteActivity(agent) && !node.active) throw changed();
        if (node.active) {
          const stopActiveCascadeWork = async () => {
            const cancellation = await this.cancelAgentRun(node.id, {
              allowForce: false,
            });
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
              if (
                !(await this.interruptSession({
                  session: agent.session,
                  agentId: node.id,
                }))
              )
                throw new Error("A target session could not cancel its pending approval.");
              await this.drainSessionEvents(node.id);
              this.resolvePendingPermissionsForAgent(
                agent,
                agent.provider,
                undefined,
                "Interrupted",
              );
            }
            await this.drainSessionEvents(node.id);
            for (const item of this.backgroundWork.list(node.id)) {
              if (!item.canStop || !agent.session.stopBackgroundWork)
                throw new Error(
                  "A target session has background work that cannot be stopped here.",
                );
              await agent.session.stopBackgroundWork(item.id);
            }
            await this.drainSessionEvents(node.id);
          };
          await stopActiveCascadeWork();
        }
        const runningNative = (await this.providerSubagents.list(node.id)).some(
          (child) => child.status === "running",
        );
        if (
          runningNative ||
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
    if (action !== "restore") await this.assertOrdinarySessions(ids);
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
    const checkConversationKind = (record: Awaited<ReturnType<typeof registry.get>>) => {
      if (record && assistantOnly && record.labels?.["paseo.role"] !== "assistant")
        throw new Error("Only assistant conversations can use this action.");
      if (record && assistantOnly === false && record.labels?.["paseo.role"] === "assistant")
        throw new Error("Use assistant conversation deletion to preserve linked segments.");
    };
    for (const id of ids) {
      const record = await registry.get(id);
      checkConversationKind(record);
      const agent = this.agents.get(id);
      if (
        agent?.session &&
        (!this.runtimeHasNoPendingWork(agent, action === "archive") ||
          this.backgroundWork.list(id).length > 0)
      )
        throw new Error(
          "Conversation has running work or pending approval. Stop it before changing it.",
        );
      if (
        agent?.session?.canStopRuntime &&
        !(await agent.session.canStopRuntime({ forArchive: action === "archive" }))
      )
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
      record.labels?.["paseo.work-assignment"] !== "true" &&
      record.labels?.[PARENT_AGENT_ID_LABEL],
    );
  }

  private hasVerifiedWorkerNativeRemoval(record: StoredAgentRecord): boolean {
    const receipt = record.metadata?.nativeSessionDeletion;
    return Boolean(
      record.persistence &&
      record.persistence.provider === record.provider &&
      receipt &&
      typeof receipt === "object" &&
      !Array.isArray(receipt) &&
      receipt.state === "deleted" &&
      receipt.provider === record.provider &&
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
      [...agentIds],
      "delete",
      null,
      workspaceId,
      true,
      "preserve",
      { kind: "finalized" },
    );
    const inventory = await this.requireRegistry().listAll();
    const selected = new Set(agentIds);
    const confirmed = new Set(
      inventory
        .filter(
          (r) =>
            selected.has(r.id) &&
            r.workspaceId === workspaceId &&
            this.isArchivedCleanupWorker(r) &&
            this.hasVerifiedWorkerNativeRemoval(r),
        )
        .map((r) => r.id),
    );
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
      [...agentIds],
      "delete",
      null,
      workspaceId,
      false,
      "preserve",
      { kind: "receipted" },
    );
  }

  private async ownedArchivedWorkerDepth(
    lead: ManagedAgent,
    record: StoredAgentRecord,
    serverId: string,
    inventory: ReadonlyMap<string, StoredAgentRecord>,
    sameRegisteredProject?: (
      leadWorkspaceId: string,
      workerWorkspaceId: string,
    ) => Promise<boolean>,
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
      if (
        parentHost === undefined &&
        !(await sameRegisteredProject?.(parent.workspaceId, current.workspaceId))
      )
        break;
      if (parent.id === lead.id) return seen.size;
      // A separately managed Lead or an internal runtime is not a delegated link.
      const intermediate = inventory.get(parentId);
      if (
        !intermediate ||
        intermediate.internal ||
        intermediate.owner ||
        intermediate.labels["paseo.role"] === "assistant"
      )
        break;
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

  private protectedWorkerTarget(record: StoredAgentRecord, callerId: string) {
    return (
      record.id === callerId ||
      !!record.owner ||
      !!record.background ||
      record.labels?.["neko.coordinator"] === "true" ||
      record.metadata?.["paseo.coordination-role"] === "lead"
    );
  }

  private workerInventoryBlocker(
    record: StoredAgentRecord,
    inventory: StoredAgentRecord[],
    verified: boolean,
  ) {
    let blocker = this.archivedWorkerNativeDeletionBlocker(record);
    if (!verified) blocker = "local parent ownership could not be verified";
    if (!blocker && inventory.some((r) => r.labels?.[PARENT_AGENT_ID_LABEL] === record.id))
      blocker = "linked Paseo sessions still exist; review descendants first";
    else if (
      !blocker &&
      record.metadata?.nativeSessionDeletion &&
      !this.hasVerifiedWorkerNativeRemoval(record)
    )
      blocker = "prior provider deletion outcome uncertain";
    return blocker;
  }

  async listOwnedArchivedWorkerSessions(
    callerId: string,
    serverId: string,
    sameRegisteredProject: (leadWorkspaceId: string, workerWorkspaceId: string) => Promise<boolean>,
    afterAgentId?: string,
    canManage?: () => Promise<boolean>,
  ) {
    const managed = await canManage?.();
    const lead = this.getAgent(callerId);
    if (!lead || lead.owner || !(managed ?? managementRecord(lead)))
      throw new Error("Worker inventory requires the authenticated owning Lead.");
    const inventory = await this.requireRegistry().listAll();
    const byId = new Map(inventory.map((record) => [record.id, record]));
    const page = [];
    const sorted = inventory
      .filter(
        (record) =>
          !this.protectedWorkerTarget(record, callerId) &&
          this.isArchivedCleanupWorker(record) &&
          (!afterAgentId || record.id > afterAgentId),
      )
      .sort((a, b) => a.id.localeCompare(b.id));
    for (const record of sorted) {
      const depth = await this.ownedArchivedWorkerDepth(
        lead,
        record,
        serverId,
        byId,
        sameRegisteredProject,
      );
      if (!managed && !depth && record.labels[PARENT_AGENT_ID_LABEL] !== callerId) continue;
      const blocker = this.workerInventoryBlocker(record, inventory, !!managed || !!depth);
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
    if (managed && !(await canManage?.())) throw Error("Session management role changed.");
    return {
      workers: page.slice(0, 200),
      nextAfterAgentId: page.length > 200 ? page[199]!.agentId : null,
    };
  }

  async deleteOwnedWorkerSession(
    callerId: string,
    serverId: string,
    agentId: string,
    assertReady: () => void,
    sameRegisteredProject?: (
      leadWorkspaceId: string,
      workerWorkspaceId: string,
    ) => Promise<boolean>,
    canManage?: () => Promise<boolean>,
  ) {
    validateAgentId(agentId, "owned worker deletion");
    const workspaceId = (await this.requireRegistry().get(agentId))?.workspaceId;
    if (!workspaceId) throw new Error("Exact archived worker session not found");
    await this.withWorkspaceSessionDeletion(workspaceId, () =>
      this.mutateAssistantConversationRecords(
        [agentId],
        "delete",
        null,
        undefined,
        true,
        "preserve",
        {
          kind: "owned",
          callerId,
          serverId,
          workspaceId,
          assertReady,
          sameRegisteredProject,
          canManage,
        },
      ),
    );
  }

  // Only explicit lead conversation archive expands. Never expand delete, restore,
  // workspace cleanup, tab close, or a separate supervisory project link.
  async archiveLeadGroup(segments: string[], assistant: boolean, serverId?: string) {
    const checkChild = (child: StoredAgentRecord) => {
      const host = child.labels[PARENT_SERVER_ID_LABEL];
      if (
        (host && host !== serverId) ||
        child.internal ||
        child.labels["paseo.role"] === "assistant" ||
        child.metadata?.["paseo.coordination-role"] === "lead"
      )
        throw Error("Archive or detach independent conversations first.");
      if (this.backgroundWork.list(child.id).length || this.hasInFlightRun(child.id))
        throw Error("Subagent has running work or pending approval.");
    };
    const collect = async () => {
      const records = await this.requireRegistry().listAll();
      const byId = new Map(records.map((r) => [r.id, r]));
      const children = new Map<string, StoredAgentRecord[]>();
      for (const r of records) {
        const parent = r.labels?.[PARENT_AGENT_ID_LABEL];
        if (!parent || r.archivedAt) continue;
        const list = children.get(parent) ?? [];
        list.push(r);
        children.set(parent, list);
      }
      const group = new Set(segments);
      for (const id of segments) {
        const root = byId.get(id);
        if (
          !root ||
          (root.labels?.["paseo.role"] === "assistant") !== assistant ||
          (!assistant && root.metadata?.["paseo.coordination-role"] !== "lead")
        )
          throw Error("Lead changed during archive");
      }
      for (const parent of group) {
        for (const child of children.get(parent) ?? []) {
          if (group.has(child.id)) continue;
          checkChild(child);
          group.add(child.id);
        }
      }
      return [...group].sort();
    };
    const ids = await collect();
    await this.mutateAssistantConversationRecords(
      ids,
      "archive",
      null,
      undefined,
      false,
      "preserve",
      undefined,
      async () => {
        if (JSON.stringify(await collect()) !== JSON.stringify(ids))
          throw Error("Subagent group changed during archive");
      },
    );
    return ids;
  }

  async mutateAssistantConversationRecords(
    agentIds: string[],
    action: "archive" | "restore" | "delete",
    assistantOnly: boolean | null = true,
    expectedWorkspaceId?: string | readonly string[],
    deleteNativeSessions = false,
    taskArtifacts: "remove" | "preserve" = "remove",
    workerCleanup?:
      | { kind: "finalized" | "receipted" }
      | {
          kind: "owned";
          canManage?: () => Promise<boolean>;
          callerId: string;
          serverId: string;
          workspaceId: string;
          assertReady: () => void;
          sameRegisteredProject?: (
            leadWorkspaceId: string,
            workerWorkspaceId: string,
          ) => Promise<boolean>;
        },
    verifyArchiveGroup?: () => Promise<void>,
  ): Promise<void> {
    const ids = [
      ...new Set(agentIds.map((id) => validateAgentId(id, "conversation lifecycle"))),
    ].sort();
    const taskNativeCleanup =
      workerCleanup?.kind === "owned" || workerCleanup?.kind === "finalized";
    const fenceLinks = Boolean(workerCleanup || verifyArchiveGroup);
    if (fenceLinks && (this.agentRegistrationTasks.size > 0 || this.parentLabelWrites > 0))
      throw new Error("A session relationship is still changing. Retry after it settles.");
    if (ids.some((id) => this.conversationMutations.has(id)))
      throw new Error("Conversation is already being changed. Please retry.");
    for (const id of ids) {
      this.conversationMutations.add(id);
      this.collectingRuntimes.add(id);
      if (fenceLinks) this.cascadeDeletionFences.add(id);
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
        const workspaceId =
          workerCleanup.kind === "owned" ? workerCleanup.workspaceId : expectedWorkspaceId;
        const managed = workerCleanup.kind === "owned" && (await workerCleanup.canManage?.());
        const lead = workerCleanup.kind === "owned" ? this.getAgent(workerCleanup.callerId) : null;
        if (workerCleanup.kind === "owned") {
          if (!lead || lead.owner || !(managed ?? managementRecord(lead)))
            throw new Error(
              "Permanent worker deletion requires current management or verified ownership.",
            );
          workerCleanup.assertReady();
        }
        const validateSelectedWorkers = async () => {
          for (const id of ids) {
            const record = byId.get(id);
            if (!record && workerCleanup.kind === "receipted") continue;
            if (
              !record ||
              record.workspaceId !== workspaceId ||
              !this.isArchivedCleanupWorker(record) ||
              (workerCleanup.kind === "owned" &&
                this.protectedWorkerTarget(record, workerCleanup.callerId)) ||
              (workerCleanup.kind === "owned" &&
                !managed &&
                !(await this.ownedArchivedWorkerDepth(
                  lead!,
                  record,
                  workerCleanup.serverId,
                  byId,
                  workerCleanup.sameRegisteredProject,
                ))) ||
              (workerCleanup.kind === "receipted" && !this.hasVerifiedWorkerNativeRemoval(record))
            )
              throw new Error(
                "Worker ownership or verified native deletion is missing. No Paseo record was removed.",
              );
            if (workerCleanup.kind === "owned") {
              const blocker = this.archivedWorkerNativeDeletionBlocker(record);
              if (blocker) throw new Error(blocker);
            }
          }
        };
        await validateSelectedWorkers();
        if (
          inventory.some(
            (r) => !selected.has(r.id) && selected.has(r.labels?.[PARENT_AGENT_ID_LABEL] ?? ""),
          )
        )
          throw new Error("This worker still owns linked sessions. Clean those separately.");
      };
      await verifyArchiveGroup?.();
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
      const closeScopedRuntimes = async () => {
        for (const id of ids) {
          const agent = this.agents.get(id);
          if (!agent) continue;
          // Work can begin on a later member while an earlier runtime is closing.
          if (
            this.backgroundWork.list(id).length > 0 ||
            (agent.session.canStopRuntime &&
              !(await agent.session.canStopRuntime({ forArchive: action === "archive" })))
          )
            throw new Error("Conversation still owns background work. Finish it before deleting.");
          if (
            !(await this.closeAgentRuntime(
              id,
              () =>
                this.runtimeHasNoPendingWork(agent, action === "archive") &&
                this.backgroundWork.list(id).length === 0,
            ))
          )
            throw new Error("Conversation became busy. Please retry after it finishes.");
        }
      };
      await closeScopedRuntimes();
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
            .filter(
              (record) =>
                ids.includes(record.id) &&
                this.isArchivedCleanupWorker(record) &&
                this.clients.get(record.provider)?.inspectNativeTaskDeletion,
            )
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
          const collectOwnedNativeScopes = async () => {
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
          };
          await collectOwnedNativeScopes();
          // Prevent a concurrent import/resume from taking one of these exact native IDs.
          if (this.agentRegistrationTasks.size > 0)
            throw new Error(
              "Sessions are still registering; native task cleanup was not attempted.",
            );
          const holdNativeHandle = (provider: AgentProvider, id: string) => {
            const key = JSON.stringify([provider, id]);
            if (heldNativeKeys.has(key)) return;
            this.assertNativeTaskHandleAvailable(provider, id);
            this.nativeTaskDeletionFences.add(key);
            heldNativeKeys.add(key);
          };
          for (const scope of scopes) {
            for (const id of [scope.sessionId, ...scope.descendants])
              holdNativeHandle(scope.provider, id);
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
      const applyRecordChanges = async () => {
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
              ...withArchivedQuestionsDismissed(record),
              archivedAt: action === "archive" ? new Date().toISOString() : null,
              updatedAt: this.nextStoredUpdatedAt(record),
            };
            await registry.upsert(nextRecord);
            this.discardRetainedAgentState(id);
            this.dispatchStoredAgentState(nextRecord);
          }
        }
      };
      await applyRecordChanges();
    };
    try {
      await locked(0);
    } finally {
      for (const key of heldNativeKeys) this.nativeTaskDeletionFences.delete(key);
      for (const id of ids) {
        this.conversationMutations.delete(id);
        this.collectingRuntimes.delete(id);
        if (fenceLinks) this.cascadeDeletionFences.delete(id);
      }
    }
  }

  /** The prompt ids of the provider's current history, in order. Reads; records nothing. */
  private async readProviderPromptIds(session: AgentSession): Promise<string[]> {
    const ids: string[] = [];
    for await (const event of session.streamHistory()) {
      if (event.type !== "timeline" || event.item.type !== "user_message") continue;
      if (event.item.messageId && ids.at(-1) !== event.item.messageId)
        ids.push(event.item.messageId);
    }
    return ids;
  }

  /** The provider's id for the rewound prompt. Paseo-submitted prompts need its acknowledgement. */
  private async resolveRewindTarget(agentId: string, messageId: string): Promise<string> {
    const submittedRow = await this.timeline.findSubmittedPrompt({ agentId }, messageId);
    if (submittedRow?.item.type !== "user_message" || submittedRow.item.messageId !== messageId) {
      return messageId;
    }
    if (!submittedRow.providerMessageId) {
      throw new Error("Cannot rewind before the provider acknowledges the submitted prompt");
    }
    return submittedRow.providerMessageId;
  }

  async deleteAgentState(agentId: string): Promise<void> {
    await this.discardRetainedAgentState(agentId);
  }

  async notifyAgentRemoved(
    agent: Pick<StoredAgentRecord, "id" | "workspaceId" | "internal" | "title">,
    context?: {
      wasActive?: boolean;
      hasQueuedMessageFrom?: (subscriberAgentId: string) => boolean;
    },
  ): Promise<void> {
    this.runs.discardAgentHistory(agent.id);
    this.dispatch({
      type: "agent_removed",
      agentId: agent.id,
      workspaceId: agent.workspaceId,
      internal: agent.internal === true,
      ...(agent.title !== undefined ? { title: agent.title } : {}),
      ...(context?.wasActive !== undefined ? { wasActive: context.wasActive } : {}),
      ...(context?.hasQueuedMessageFrom
        ? { hasQueuedMessageFrom: context.hasQueuedMessageFrom }
        : {}),
    });
    const callback = this.onAgentRemoved;
    if (!callback) return;
    try {
      await callback(agent.id, {
        ...(agent.title !== undefined ? { title: agent.title } : {}),
        wasActive: context?.wasActive ?? false,
        ...(context?.hasQueuedMessageFrom
          ? { hasQueuedMessageFrom: context.hasQueuedMessageFrom }
          : {}),
      });
    } catch (error) {
      this.logger.warn({ err: error, agentId: agent.id }, "onAgentRemoved callback failed");
    }
  }

  async getLastAssistantMessage(agentId: string, turnId?: string): Promise<string | null> {
    const scope: TimelineScope = { agentId };
    if (!(await this.timeline.describe(scope))) {
      return null;
    }
    return await this.timeline.lastAssistantMessage(scope, turnId);
  }

  private getLastAssistantMessageFromTimeline(
    timeline: readonly AgentTimelineItem[],
  ): string | null {
    return lastAssistantMessageText(timeline.map((item) => ({ item })));
  }

  /** Wait until any in-flight provider switch for `agentId` has handed off into turn 1 or failed. */
  async waitForProviderSwitchUnlessAborted(
    agentId: string,
    signal: AbortSignal | undefined,
  ): Promise<void> {
    const wait = async () => {
      while (true) {
        const reservation = this.providerSwitchReservations.get(agentId);
        if (reservation) {
          await reservation.promise;
          continue;
        }
        const pendingSwitchWait = this.findPendingProviderSwitchWait(agentId);
        if (pendingSwitchWait) {
          await pendingSwitchWait;
          continue;
        }
        return;
      }
    };
    if (!signal) return await wait();
    if (signal.aborted) throw createAbortError(signal, "wait_for_agent aborted");
    let onAbort: () => void = () => undefined;
    const aborted = new Promise<never>((_resolve, reject) => {
      onAbort = () => reject(createAbortError(signal, "wait_for_agent aborted"));
      signal.addEventListener("abort", onAbort, { once: true });
    });
    try {
      await Promise.race([wait(), aborted]);
    } finally {
      signal.removeEventListener("abort", onAbort);
    }
  }

  /** Wait for an in-flight provider switch startup/reservation and/or starting foreground run. */
  private async waitForForegroundStart(agentId: string): Promise<void> {
    while (true) {
      const reservation = this.providerSwitchReservations.get(agentId);
      if (reservation) {
        await reservation.promise;
        continue;
      }
      const pendingSwitchWait = this.findPendingProviderSwitchWait(agentId);
      if (pendingSwitchWait) {
        await pendingSwitchWait;
        continue;
      }
      await this.runs.waitForForegroundStart(agentId);
      if (
        !this.providerSwitchReservations.has(agentId) &&
        !this.findPendingProviderSwitchWait(agentId)
      ) {
        return;
      }
    }
  }

  /** A provider start has no deadline of its own, so the caller's abort ends the wait for it. */
  private async waitForForegroundStartUnlessAborted(
    agentId: string,
    signal: AbortSignal | undefined,
  ): Promise<void> {
    if (!signal) return await this.waitForForegroundStart(agentId);
    if (signal.aborted) throw createAbortError(signal, "wait_for_agent aborted");
    let onAbort: () => void = () => undefined;
    const aborted = new Promise<never>((_resolve, reject) => {
      onAbort = () => reject(createAbortError(signal, "wait_for_agent aborted"));
      signal.addEventListener("abort", onAbort, { once: true });
    });
    try {
      await Promise.race([this.waitForForegroundStart(agentId), aborted]);
    } finally {
      signal.removeEventListener("abort", onAbort);
    }
  }

  async waitForAgentEvent(
    agentId: string,
    options?: WaitForAgentOptions,
  ): Promise<WaitForAgentResult> {
    if (
      !this.getAgent(agentId) &&
      !this.providerSwitchReservations.has(agentId) &&
      !this.hasActiveProviderSwitch(agentId)
    ) {
      throw new Error(`Agent ${agentId} not found`);
    }
    // A provider switch or starting run publishes its running state only once the replacement
    // session is registered and its turn starts. Until then the replayed state below is either
    // absent or the idle state before the run, which would fail or end the wait early.
    await this.waitForForegroundStartUnlessAborted(agentId, options?.signal);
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
    const initialBusy = isStartingOrRunning(initialStatus) || hasForegroundTurn;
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
        isStartingOrRunning(initialStatus) ||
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
        // The status is the one that finished the wait, not whatever arrives while the
        // last message is read.
        const status = currentStatus;
        void this.getLastAssistantMessage(agentId)
          .then((lastMessage) => {
            resolvePromise({
              status,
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
            if (isStartingOrRunning(event.agent.lifecycle)) {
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
      // The replayed state can finish the wait before `subscribe` returns.
      if (finished) cleanup();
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
      providerHistory?: readonly TimelineEntry[];
      persistence?: AgentPersistenceHandle;
      /**
       * Without history in the timeline, import the provider's own history into it before the
       * agent is registered. A failed read leaves the agent unregistered and the timeline absent.
       */
      importMissingHistory?: boolean;
      lastUsage?: AgentUsage;
      storedRuntimeInfo?: AgentRuntimeInfo;
      sessionMetrics?: AgentMetric[];
      lastError?: string;
      lastSettledTurnId?: string | null;
      lastSettledNotificationSource?: string;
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
      bindManagerSession: (agent: ActiveManagedAgent) => void;
      restoring?: boolean;
      initialTitle?: string | null;
      previousSessions?: AgentPersistenceHandle[];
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
      // Read history before publishing the agent: a provider failure must leave the
      // session unregistered so the registration catch closes it.
      const timelineInit = await this.initializeAgentTimelineForRegister({
        agentId: resolvedAgentId,
        session,
        now,
        // Nothing about an internal agent is on disk, its history included.
        inMemory: config.internal === true,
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
        background: options?.background === true,
        options:
          timelineInit.kind === "imported" &&
          timelineInit.sessionMetrics !== undefined &&
          options.sessionMetrics === undefined
            ? { ...options, sessionMetrics: timelineInit.sessionMetrics }
            : options,
      });

      this.assertAcceptingAgentRegistrations();
      this.runtimeCleanupIdentities.set(session, Object.freeze({ openedAt: Date.now() }));
      options.bindManagerSession(managed);
      this.agents.set(resolvedAgentId, managed);
      registered = true;
      // The agent now runs this launch, so its plugin open describes the running session.
      this.pluginSessions?.sessionLaunched(resolvedAgentId);
      // Initialize previousStatus to track transitions
      this.previousStatuses.set(resolvedAgentId, managed.lifecycle);
      await this.applyInitialRegisterTimeline(managed, session, timelineInit);
      await this.refreshRuntimeInfo(managed, { emit: false });
      this.assertAgentRegistrationActive(managed);
      await this.persistSnapshot(
        managed,
        buildInitialRegisterPersistOptions(initialPersistedTitle, options?.previousSessions),
      );
      this.assertAgentRegistrationActive(managed);
      if (!options?.publishWhenReady) {
        this.emitState(managed, { persist: false });
      }

      await this.refreshSessionState(managed, { emit: false });
      const heldRequests = this.holdToolPolicyRequests(managed);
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
      for (const request of heldRequests) {
        const { provider } = request;
        this.enqueueSessionEvent(managed.id, {
          type: "permission_requested",
          provider,
          request,
        });
      }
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

  private async applyInitialRegisterTimeline(
    managed: ActiveManagedAgent,
    session: AgentSession,
    timelineInit:
      | { kind: "created" }
      | { kind: "kept" }
      | {
          kind: "imported";
          subagents: ProviderSubagentStreamEvent[];
          sessionMetrics?: AgentMetric[];
        },
  ): Promise<void> {
    if (timelineInit.kind === "imported" && timelineInit.subagents.length > 0) {
      await this.applyProviderSubagentHistory(managed.id, timelineInit.subagents, {
        dispatch: false,
      });
    }
    if (session.initialTimeline?.length) {
      // Opening notices belong once on a newly created timeline; imported and kept histories
      // already carry them.
      if (timelineInit.kind === "created") {
        await this.timeline.append(
          { agentId: managed.id },
          projectImportedTimelineEntries(managed.provider, session.initialTimeline),
        );
      }
      this.refreshSessionPersistence(managed);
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

  private assertVoiceSpeakSupportIfRequired(
    session: AgentSession,
    launchConfig: AgentSessionConfig,
    launchContext: AgentLaunchContext,
    options?: { requireVoiceSpeak?: boolean },
  ): void {
    if (!options?.requireVoiceSpeak) {
      return;
    }
    const hasNativeSpeak = launchContext.paseoTools?.tools.has("speak") === true;
    const hasMcpSpeak =
      Boolean(launchConfig.mcpServers?.[PASEO_MCP_SERVER_NAME]) &&
      supportsHttpMcpServers(session.capabilities);
    if (hasNativeSpeak || hasMcpSpeak) {
      return;
    }
    throw new Error(
      `Voice mode is unavailable for provider '${launchConfig.provider}': the session does not expose Paseo's 'speak' tool (requires native Paseo tool support or HTTP MCP server support).`,
    );
  }

  /** Initializes or preserves the agent timeline before registration. */
  private async initializeAgentTimelineForRegister(params: {
    agentId: string;
    session: AgentSession;
    now: Date;
    inMemory: boolean;
    options:
      | {
          providerHistory?: readonly TimelineEntry[];
          persistence?: AgentPersistenceHandle;
          importMissingHistory?: boolean;
          createdAt?: Date;
          updatedAt?: Date;
        }
      | undefined;
  }): Promise<
    | { kind: "created" }
    | { kind: "kept" }
    | {
        kind: "imported";
        subagents: ProviderSubagentStreamEvent[];
        sessionMetrics?: AgentMetric[];
      }
  > {
    const { agentId, session, now, inMemory, options } = params;
    const scope: TimelineScope = { agentId };
    if (options?.providerHistory) {
      const result = await this.timeline.importHistory(scope, options.providerHistory, {
        timestamp: (options.updatedAt ?? options.createdAt ?? now).toISOString(),
        inMemory,
      });
      return result.kind === "imported" ? { kind: "imported", subagents: [] } : { kind: "kept" };
    }
    if (await this.timeline.describe(scope)) return { kind: "kept" };
    if (!options?.importMissingHistory) {
      await this.timeline.create(scope, { timestamp: now.toISOString() }, { inMemory });
      return { kind: "created" };
    }
    const history = await this.readProviderHistory(session.streamHistory());
    const entries = await this.mergeLegacyConversationAnnotations(
      agentId,
      session,
      history.entries,
    );
    const result = await this.timeline.importHistory(scope, entries, {
      timestamp: now.toISOString(),
      inMemory,
    });
    return result.kind === "imported"
      ? {
          kind: "imported",
          subagents: history.subagents,
          ...(history.sessionMetrics !== undefined
            ? { sessionMetrics: history.sessionMetrics }
            : {}),
        }
      : { kind: "kept" };
  }

  /** The old auxiliary store is read only for the first canonical import. */
  private async mergeLegacyConversationAnnotations(
    agentId: string,
    session: AgentSession,
    entries: readonly TimelineEntry[],
  ): Promise<TimelineEntry[]> {
    const annotations = (await this.registry?.readNativeVoiceTranscripts(agentId)) ?? [];
    const record = await this.registry?.get(agentId);
    const persistence = session.describePersistence();
    const sessionId = persistence?.sessionId ?? session.id;
    const provider = persistence?.provider ?? record?.provider;
    const reactions = new Map(
      (record?.leadMessageReactions ?? [])
        .filter((saved) => saved.sessionId === sessionId && saved.provider === provider)
        .map((saved) => [saved.messageId, saved.emoji] as const),
    );
    const byId = new Map(annotations.map((entry) => [entry.messageId, entry] as const));
    const seen = new Set<string>();
    const callIds = new Set<string>();
    const combined = entries.map((entry): TimelineEntry => {
      const item = entry.item;
      if (item.type === "notification" && item.voiceCallId) callIds.add(item.voiceCallId);
      if ((item.type !== "user_message" && item.type !== "assistant_message") || !item.messageId)
        return entry;
      const saved = byId.get(item.messageId);
      seen.add(item.messageId);
      if (saved?.role === (item.type === "user_message" ? "user" : "assistant")) {
        const audit = saved.avatarAction ?? saved.avatarGesture;
        return {
          ...entry,
          item: {
            ...item,
            source: saved.source ?? (audit ? "avatar_gesture" : "native_voice"),
            ...(saved.voiceCallId ? { voiceCallId: saved.voiceCallId } : {}),
            ...(audit && item.type === "user_message" ? avatarActionFields(audit) : {}),
          },
        };
      }
      const reactionMessageId = entry.providerMessageId ?? item.messageId;
      const reactionForVisibleUserMessage = () =>
        item.type === "user_message" && !item.source && !item.avatarGesture && !item.avatarAction
          ? reactions.get(reactionMessageId)
          : undefined;
      const reaction = reactionForVisibleUserMessage();
      return reaction && item.type === "user_message"
        ? { ...entry, item: { ...item, leadReaction: reaction } }
        : entry;
    });
    const insertUnseenAnnotations = () => {
      for (const saved of annotations) {
        const audit = saved.avatarAction ?? saved.avatarGesture;
        const callId = saved.voiceCallId ?? saved.messageId;
        if (seen.has(saved.messageId) || (saved.role === "call" && callIds.has(callId))) continue;
        seen.add(saved.messageId);
        if (saved.role === "call") callIds.add(callId);
        const item: AgentTimelineItem =
          saved.role === "call"
            ? {
                type: "notification",
                level: "info",
                message: "Voice call connected",
                voiceCallId: callId,
              }
            : {
                type: saved.role === "user" ? "user_message" : "assistant_message",
                source: saved.source ?? (audit ? "avatar_gesture" : "native_voice"),
                text: saved.text,
                messageId: saved.messageId,
                ...(saved.voiceCallId ? { voiceCallId: saved.voiceCallId } : {}),
                ...(audit && saved.role === "user"
                  ? {
                      ...avatarActionFields(audit),
                      clientMessageId: audit.eventId,
                    }
                  : {}),
              };
        // Preserve provider order, including entries without timestamps.
        const next = combined.findIndex(
          (entry) => entry.timestamp && entry.timestamp > saved.timestamp,
        );
        combined.splice(next < 0 ? combined.length : next, 0, {
          item,
          timestamp: saved.timestamp,
          provider,
        });
      }
    };
    insertUnseenAnnotations();
    return combined;
  }

  /**
   * Reads a provider history to its end before anything is written, so a stream that fails
   * halfway changes nothing.
   */
  private async readProviderHistory(
    stream: AsyncIterable<AgentStreamEvent>,
  ): Promise<ProviderHistory> {
    const history: ProviderHistory = { entries: [], subagents: [] };
    // Finds the footer row a replayed turn's stats belong on, by the same rule live turns use.
    const projection = new TimelineProjection();
    for await (const rawEvent of stream) {
      const event = limitAgentStreamEventContent(rawEvent);
      if (event.type === "provider_subagent") {
        history.subagents.push(event);
      } else if (event.type === "timeline") {
        for (const item of projectAgentMessages(event.item, {
          providerInput: true,
        })) {
          history.entries.push(toTimelineEntry({ ...event, item }));
          projection.append({
            seq: history.entries.length,
            timestamp: event.timestamp ?? "",
            item,
          });
        }
      } else if (event.type === "turn_completed") {
        const metrics = sanitizeAgentMetrics(event.metrics);
        if (metrics.length > 0) {
          const footer = projection.stampTurnMetrics(metrics);
          if (footer) {
            history.entries[footer.seqEnd - 1] = {
              ...history.entries[footer.seqEnd - 1],
              turnMetrics: metrics,
            };
          }
        }
      } else if (event.type === "session_metrics_updated") {
        history.sessionMetrics = sanitizeAgentMetrics(event.metrics);
      }
    }
    return history;
  }

  private async applyProviderSubagentHistory(
    agentId: string,
    events: readonly ProviderSubagentStreamEvent[],
    options: { dispatch: boolean },
  ): Promise<void> {
    for (const update of await this.providerSubagents.applyHistory(agentId, events)) {
      if (options.dispatch) this.dispatch({ type: "provider_subagent", event: update });
    }
  }

  private buildManagedAgentForRegister(params: {
    resolvedAgentId: string;
    session: AgentSession;
    config: AgentSessionConfig;
    effectiveOptions: ProviderOptions;
    now: Date;
    background: boolean;
    options:
      | {
          createdAt?: Date;
          updatedAt?: Date;
          lastUserMessageAt?: Date | null;
          labels?: Record<string, string>;
          metadata?: AgentMetadata;
          lastUsage?: AgentUsage;
          storedRuntimeInfo?: AgentRuntimeInfo;
          sessionMetrics?: AgentMetric[];
          lastError?: string;
          lastSettledTurnId?: string | null;
          lastSettledNotificationSource?: string;
          attention?: AttentionState;
          persistence?: AgentPersistenceHandle;
          workspaceId?: string;
          owner?: AgentOwner;
          launchEnv?: Record<string, string>;
          accountPoolBinding?: AccountPoolBinding;
        }
      | undefined;
  }): ActiveManagedAgent {
    const { resolvedAgentId, session, config, effectiveOptions, now, options = {} } = params;
    return {
      id: resolvedAgentId,
      provider: config.provider,
      cwd: config.cwd,
      workspaceId: options?.workspaceId,
      owner: options?.owner,
      launchEnv: options?.launchEnv,
      accountPoolBinding: options?.accountPoolBinding,
      session,
      capabilities: { ...session.capabilities },
      config,
      // What the session opened with. Provider defaults edited later reach it when it next opens.
      effectiveOptions,
      runtimeInfo: this.historySessions.has(session) ? options.storedRuntimeInfo : undefined,
      lifecycle: "initializing",
      createdAt: options.createdAt ?? now,
      updatedAt: options.updatedAt ?? now,
      availableModes: [],
      currentModeId: null,
      pendingPermissions: new Map<string, AgentPermissionRequest>(),
      bufferedPermissionResolutions: new Map(),
      inFlightPermissionResponses: new Set(),
      policyAnsweredPermissions: new Set(),
      pendingTurnClaim: null,
      activeForegroundTurnId: null,
      activeTurnId: null,
      activeTurnStartedAt: null,
      foregroundTurnWaiters: new Set<ForegroundTurnWaiter>(),
      finalizedForegroundTurnIds: new Set<string>(),
      unsubscribeSession: null,
      persistence: normalizePersistenceForConfig(
        options.persistence ?? session.describePersistence(),
        config,
      ),
      lastUserMessageAt: options.lastUserMessageAt ?? null,
      lastUsage: options.lastUsage,
      sessionMetrics: options.sessionMetrics,
      lastError: options.lastError,
      lastSettledTurnId: options.lastSettledTurnId ?? null,
      lastSettledNotificationSource: options.lastSettledNotificationSource,
      attention: resolveInitialAttention(options.attention),
      internal: config.internal ?? false,
      background: params.background,
      ...agentEntityData(options),
    } as ActiveManagedAgent;
  }

  private async prepareAgentForClosure(
    agent: LiveManagedAgent,
    cancelReason: string,
  ): Promise<ManagedAgentClosed> {
    this.agentStreamCoalescer.flushAndDiscard(agent.id);
    // The flushed output belongs before the closed state.
    await this.timeline.settled({ agentId: agent.id });
    this.agents.delete(agent.id);
    this.timeline.forgetResidentSizes(agent.id);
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
      policyAnsweredPermissions: new Set(),
      pendingTurnClaim: null,
      foregroundTurnWaiters: new Set(),
      finalizedForegroundTurnIds: new Set(),
      unsubscribeSession: null,
    };
  }

  private async discardRetainedAgentState(agentId: string): Promise<void> {
    const removed = await this.providerSubagents.deleteParent(agentId);
    this.discardRuntimeState(agentId);
    for (const event of removed) this.publishProviderSubagent(event);
  }

  /** What a previous session of the agent left in this process; its saved history stays. */
  private discardRuntimeState(agentId: string): void {
    this.paseoToolPolicies.delete(agentId);
    this.detachPluginTools(agentId);
    this.mcpTokenRegistry.revoke(agentId);
    this.clearProviderBackgroundWork(agentId);
    this.runs.discardAgentHistory(agentId);
  }

  private emitClosedAgent(
    agent: ManagedAgentClosed,
    options?: { persist?: boolean; emitState?: boolean },
  ): void {
    if (options?.emitState !== false) {
      this.emitState(agent, options);
    }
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
    const unsubscribe = session.subscribe(
      (event, delivery) => this.enqueueSessionEvent(agentId, event, session, delivery),
      { timelineOwner: true },
    );
    agent.unsubscribeSession = unsubscribe;
  }

  private enqueueSessionEvent(
    agentId: string,
    event: AgentStreamEvent,
    source?: AgentSession,
    delivery?: TimelineDelivery,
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
      steerBarrier.events.push({ event, delivery });
      return;
    }
    const pendingRun = this.runs.getPendingRun(agentId);
    if (pendingRun?.start.status === "pending") {
      // Rewinds never start a turn. Permission requests can block the rewind, and
      // subagent updates belong to children of turns that already started.
      if (
        pendingRun.holdsRewind &&
        (event.type === "permission_requested" || event.type === "provider_subagent")
      ) {
        this.enqueueSessionQueueItem(agentId, { kind: "event", event, delivery });
        return;
      }
      pendingRun.stagedEvents.push({ event, delivery });
      return;
    }
    this.enqueueSessionQueueItem(agentId, { kind: "event", event, delivery });
  }

  private enqueueSessionQueueItem(agentId: string, item: SessionEventQueueItem): void {
    let queue = this.sessionEventQueues.get(agentId);
    if (!queue) {
      queue = [];
      this.sessionEventQueues.set(agentId, queue);
    }
    queue.push(item);
    if (this.sessionEventTails.has(agentId)) {
      return;
    }
    const pump = Promise.resolve().then(() => this.pumpSessionEventQueue(agentId));
    this.sessionEventTails.set(agentId, pump);
    this.trackBackgroundTask(pump);
  }

  private takeProviderSubagentTimelineBatch(
    queue: SessionEventQueueItem[],
    provider: AgentProvider,
    subagentId: string,
    first: { item: AgentTimelineItem; timestamp?: string },
  ): Array<{ item: AgentTimelineItem; timestamp?: string }> {
    const batch = [first];
    while (batch.length < MAX_PROVIDER_SUBAGENT_TIMELINE_BATCH && queue.length > 0) {
      const next = queue[0];
      if (
        next.kind !== "event" ||
        next.event.type !== "provider_subagent" ||
        next.event.provider !== provider ||
        next.event.event.type !== "timeline" ||
        next.event.event.id !== subagentId
      ) {
        break;
      }
      queue.shift();
      batch.push({
        item: next.event.event.item,
        timestamp: next.event.event.timestamp,
      });
    }
    return batch;
  }

  private async dispatchQueuedEvent(
    agentId: string,
    current: ActiveManagedAgent,
    { event, delivery }: SessionEvent,
    queue: SessionEventQueueItem[],
  ): Promise<void> {
    if (event.type === "provider_subagent" && event.event.type === "timeline") {
      const batch = this.takeProviderSubagentTimelineBatch(queue, event.provider, event.event.id, {
        item: event.event.item,
        timestamp: event.event.timestamp,
      });
      const updates = await this.providerSubagents.applyTimelineBatch(
        current.id,
        event.provider,
        event.event.id,
        batch,
      );
      for (const update of updates) {
        this.publishProviderSubagent(update);
      }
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
    await this.dispatchSessionEvent(current, event, delivery);
  }

  private async pumpSessionEventQueue(agentId: string): Promise<void> {
    try {
      while (true) {
        const queue = this.sessionEventQueues.get(agentId);
        if (!queue || queue.length === 0) {
          this.sessionEventQueues.delete(agentId);
          return;
        }
        const head = queue.shift()!;
        if (head.kind === "barrier") {
          await head.wait.catch(() => undefined);
          continue;
        }
        const current = this.agents.get(agentId);
        if (!current || current.session == null) {
          continue;
        }
        try {
          await this.dispatchQueuedEvent(agentId, current, head, queue);
        } catch (err) {
          this.logger.error(
            { err, agentId, eventType: head.event.type },
            "Failed to process session event",
          );
        }
      }
    } finally {
      const remaining = this.sessionEventQueues.get(agentId);
      if (!remaining || remaining.length === 0) {
        this.sessionEventQueues.delete(agentId);
        this.sessionEventTails.delete(agentId);
      } else {
        const nextPump = Promise.resolve().then(() => this.pumpSessionEventQueue(agentId));
        this.sessionEventTails.set(agentId, nextPump);
        this.trackBackgroundTask(nextPump);
      }
    }
  }

  /**
   * Provider mutations may synchronously emit config events that are processed through the
   * asynchronous session queue. Apply those events before committing the mutation's explicit
   * manager state so call order remains authoritative.
   */
  private async drainSessionEvents(agentId: string): Promise<void> {
    while (true) {
      const tail = this.sessionEventTails.get(agentId);
      if (!tail) {
        return;
      }
      await tail;
      if (this.sessionEventTails.get(agentId) === tail) {
        return;
      }
    }
  }

  private async dispatchSessionEvent(
    agent: ActiveManagedAgent,
    event: AgentStreamEvent,
    delivery?: TimelineDelivery,
  ): Promise<void> {
    if (event.type === "provider_subagent") {
      const write = this.providerSubagents.apply(agent.id, event.provider, event.event);
      const starting = event.event.type === "upsert" && event.event.status === "running";
      if (starting) this.pendingProviderStarts.add(write);
      let update;
      try {
        update = await write;
        if (update && starting) this.markProviderSubagentRunning(agent.id, event.event.id);
      } finally {
        if (starting) this.pendingProviderStarts.delete(write);
      }
      if (!update) return;
      this.publishProviderSubagent(update);
      return;
    }
    if (event.type === "usage_observed") {
      for (const listener of this.usageListeners) listener(agent.id, event);
      return;
    }
    if (event.type === "background_work") {
      const items =
        event.items === null
          ? this.backgroundWork.clear(agent.id)
          : this.backgroundWork.apply(agent.id, event.items);
      this.publishBackgroundWork(agent.id, items);
      return;
    }
    // Resolve notice membership before selecting the foreground run's waiters.
    if (event.type === "timeline" && event.item.type === "notification") {
      event = attachManagedTurnIdentity(agent, event, false).event;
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

    const shouldNotifyWaiters = await this.handleStreamEvent(agent, event, {
      delivery,
    });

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
    options?: {
      title?: string | null;
      internal?: boolean;
      previousSessions?: AgentPersistenceHandle[];
    },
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
      agent.availableModesLoaded = true;
    } catch {
      agent.availableModes = [];
      agent.availableModesLoaded = false;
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
    // A history reader has no new runtime settings to replace the saved snapshot.
    if (this.historySessions.has(agent.session) && agent.runtimeInfo) return;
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

  // Only internal check-ins have this callback. A real steer immediately
  // returns the turn to ordinary conversation streaming.
  private readonly reviewOutputs = new WeakMap<
    ActiveManagedAgent,
    { turnId: string; publish: (text: string) => Promise<string>; text: string; messageId?: string }
  >();
  private readonly silentReviews = new Set<string>();
  isSilentReview(agentId: string, turnId: string) {
    return this.silentReviews.has(JSON.stringify([agentId, turnId]));
  }

  private beginReviewOutput(
    agent: ActiveManagedAgent,
    turnId: string,
    promptStart?: ForegroundPromptStart,
  ) {
    this.reviewOutputs.delete(agent);
    if (promptStart?.reviewPublication)
      this.reviewOutputs.set(agent, {
        turnId,
        publish: promptStart.reviewPublication,
        text: "",
      });
  }
  private bufferReviewOutput(
    agent: ActiveManagedAgent,
    eventTurnId: string | undefined,
    event: AgentStreamEvent,
  ) {
    const review = this.reviewOutputs.get(agent);
    if (review && review.turnId === eventTurnId && event.type === "timeline") {
      if (event.item.type === "assistant_message") {
        const separator = review.text && review.messageId !== event.item.messageId ? "\n\n" : "";
        review.text = (review.text + separator + event.item.text).slice(-65536);
        review.messageId = event.item.messageId;
        return true;
      }
      // Commentary before research is not a finding.
      if (event.item.type === "tool_call" && event.item.status === "running") review.text = "";
    }
    return false;
  }
  private async finishReviewOutput(
    agent: ActiveManagedAgent,
    eventTurnId: string | undefined,
    event: AgentStreamEvent,
    options?: HandleStreamEventOptions,
  ) {
    const review = this.reviewOutputs.get(agent);
    if (review && review.turnId === eventTurnId && isTurnTerminalEvent(event)) {
      this.reviewOutputs.delete(agent);
      if (event.type === "turn_completed") {
        const text = await review.publish(review.text).catch(() => {
          this.logger.warn({ agentId: agent.id }, "Could not verify coordinator finding");
          return "";
        });
        if (text) {
          await this.recordAndDispatchTimelineItem(
            agent.id,
            { type: "assistant_message", text },
            event.provider,
            eventTurnId,
            { delivery: options?.delivery },
          );
        } else {
          this.silentReviews.add(JSON.stringify([agent.id, eventTurnId]));
          if (this.silentReviews.size > 128)
            this.silentReviews.delete(this.silentReviews.values().next().value!);
        }
      }
    }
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
      this.runs.hasFinalizedTurn(agent, eventTurnId) &&
      this.runs.getTurnId(agent.id) !== eventTurnId
    ) {
      return false;
    }

    if (!options?.fromHistory) {
      if (streamEventRecordsActivity({ event, lifecycle: agent.lifecycle })) {
        this.touchUpdatedAt(agent);
      }
      if (this.bufferReviewOutput(agent, eventTurnId, event)) return false;
      if (this.agentStreamCoalescer.handle(agent.id, event)) {
        this.traceCoalescerBuffered(agent, event, eventTurnId);
        return false;
      }
      this.agentStreamCoalescer.flushFor(agent.id);
      // A flushed chunk is committed and published before this event, e.g. a terminal status.
      await this.timeline.settled({ agentId: agent.id });
      await this.finishReviewOutput(agent, eventTurnId, event, options);
    }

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

    event = await this.recordStreamEvent({
      agent,
      event,
      options,
      isForegroundEvent,
      eventTurnId,
      terminalDisposition,
      flags,
    });

    let wakeQueuedFollowUp = false;
    if (isTurnTerminalEvent(event)) {
      wakeQueuedFollowUp = this.finalizeStreamTurn({
        agent,
        event,
        options,
        isForegroundEvent,
        eventTurnId,
        terminalDisposition,
      });
    }
    if (!options?.fromHistory && flags.shouldDispatchEvent) {
      this.dispatchStream(agent.id, this.withNextTurnPending(agent, event), {
        timestamp: new Date().toISOString(),
      });
    }
    if (wakeQueuedFollowUp) {
      this.queuedFollowUpHook?.onForegroundTurnFinalized(agent.id);
    }

    this.traceHandleStreamEventEnd(agent, event, eventTurnId, flags);

    return flags.shouldNotifyWaiters;
  }

  private withNextTurnPending(
    agent: ActiveManagedAgent,
    event: AgentStreamEvent,
  ): AgentStreamEvent {
    if (
      agent.pendingTurnClaim !== null &&
      (event.type === "turn_completed" || event.type === "turn_canceled")
    ) {
      return { ...event, nextTurnPending: true };
    }
    return event;
  }

  private finalizeStreamTurn(params: Omit<StreamEventDispatch, "flags">): boolean {
    const { agent, event, options, isForegroundEvent, eventTurnId, terminalDisposition } = params;
    // Keep the idle transition next to its state emission. A runtime refresh during the
    // timeline write must not publish the finish before we can supply its turn ID.
    if (
      event.type === "turn_completed" &&
      terminalDisposition !== "stale" &&
      !isForegroundEvent &&
      !agent.activeForegroundTurnId &&
      agent.lifecycle !== "idle" &&
      agent.pendingTurnClaim !== "replacement"
    ) {
      (agent as ActiveManagedAgent).lifecycle = agent.historySaveError ? "error" : "idle";
    }

    if (options?.fromHistory) return false;
    const settledTurnId =
      terminalDisposition !== "stale" ? (eventTurnId ?? randomUUID()) : undefined;
    if (settledTurnId) {
      agent.lastSettledTurnId = settledTurnId;
    }
    this.runs.settleTerminalRun(agent.id, eventTurnId, settledTurnId);
    if (settledTurnId)
      agent.lastSettledNotificationSource = this.runs.singleNotificationSource(
        agent.id,
        settledTurnId,
      );
    if (isForegroundEvent) {
      const followUp = this.finalizeForegroundTurn(
        agent,
        eventTurnId,
        event.type === "turn_canceled",
      );
      this.settleLeadCompaction(agent, eventTurnId, event.type === "turn_completed");
      return followUp;
    }
    if (terminalDisposition !== "stale" && !agent.activeForegroundTurnId) {
      // Publish autonomous readiness only after the tracked run has settled.
      this.emitState(agent, {
        finishedTurnId: eventTurnId,
        canceled: event.type === "turn_canceled",
      });
    }
    return false;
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

  private onStreamThinkingOptionChanged(params: {
    agent: ActiveManagedAgent;
    event: Extract<AgentStreamEvent, { type: "thinking_option_changed" }>;
    flags: StreamEventFlags;
  }): void {
    const { agent, event, flags } = params;
    agent.config.thinkingOptionId = event.thinkingOptionId ?? undefined;
    if (agent.runtimeInfo) {
      agent.runtimeInfo = {
        ...agent.runtimeInfo,
        thinkingOptionId: event.thinkingOptionId,
      };
    }
    flags.shouldDispatchEvent = false;
    this.emitState(agent);
  }

  /**
   * Applies the event by type, then stamps a completed turn's metrics, returning the event as
   * stamped. A live terminal event still ends the turn when its record fails to write.
   * In that case, the failure is logged.
   */
  private async recordStreamEvent(params: StreamEventDispatch): Promise<AgentStreamEvent> {
    const { agent, options, eventTurnId, terminalDisposition } = params;
    const event = withTurnMetrics(params);
    try {
      await this.dispatchStreamEventByType({ ...params, event });
      if (event.type === "turn_completed" && event.metrics && terminalDisposition !== "stale") {
        await this.timeline.stampTurnMetrics({ agentId: agent.id }, event.metrics, {
          turnId: event.turnId,
        });
      }
    } catch (error) {
      if (options?.fromHistory || !isTurnTerminalEvent(event)) throw error;
      this.logger.error(
        {
          err: error,
          agentId: agent.id,
          turnId: eventTurnId,
          eventType: event.type,
        },
        "Failed to record how the turn ended",
      );
    }
    return event;
  }

  private dispatchStreamEventByType(params: StreamEventDispatch): Promise<void> | undefined {
    const { agent, event, options, isForegroundEvent, eventTurnId, terminalDisposition, flags } =
      params;
    switch (event.type) {
      case "thread_started":
        this.onStreamThreadStarted(agent);
        return undefined;
      case "usage_updated":
        agent.lastUsage = event.usage;
        this.emitState(agent);
        return undefined;
      case "session_metrics_updated":
        // Clients read these from the agent snapshot; the event itself is not on the wire.
        agent.sessionMetrics = sanitizeAgentMetrics(event.metrics);
        flags.shouldDispatchEvent = false;
        this.emitState(agent);
        return undefined;
      case "mode_changed":
        this.applyObservedMode(agent, event.currentModeId);
        agent.availableModes = event.availableModes;
        agent.availableModesLoaded = true;
        if (agent.runtimeInfo) {
          agent.runtimeInfo = {
            ...agent.runtimeInfo,
            modeId: event.currentModeId,
          };
        }
        this.refreshSessionPersistence(agent);
        flags.shouldDispatchEvent = false;
        this.emitState(agent);
        return undefined;
      case "model_changed":
        agent.runtimeInfo = event.runtimeInfo;
        agent.config.model = event.runtimeInfo.model ?? agent.config.model;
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
        this.onStreamThinkingOptionChanged({ agent, event, flags });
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
        return this.onStreamPermissionRequested({
          agent,
          event,
          options,
          flags,
        });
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
    options: HandleStreamEventOptions | undefined;
    flags: StreamEventFlags;
  }): Promise<void> {
    const { agent, event, options, flags } = params;

    flags.shouldDispatchEvent = false;
    flags.shouldNotifyWaiters = false;
    for (const item of projectAgentMessages(event.item)) {
      if (
        item.type === "user_message" &&
        item.clientMessageId &&
        (await this.reconcileSubmittedPromptEcho(agent, item, event.turnId))
      )
        continue;

      if (options?.fromHistory) {
        await this.timeline.append({ agentId: agent.id }, [toTimelineEntry({ ...event, item })]);
        continue;
      }

      await this.recordAndDispatchTimelineItem(agent.id, item, event.provider, event.turnId, {
        delivery: options?.delivery,
        onRecorded: () => {
          flags.shouldNotifyWaiters = true;
        },
      });
    }
  }

  /**
   * Decides what a completed turn shows and records it on the turn's footer row, so
   * the live event and a later timeline fetch agree.
   */
  private onStreamTurnCompleted(params: {
    agent: ActiveManagedAgent;
    event: Extract<AgentStreamEvent, { type: "turn_completed" }>;
    eventTurnId: string | undefined;
    terminalDisposition: ActiveTurnTerminalDisposition;
  }): void {
    const { agent, event, eventTurnId, terminalDisposition } = params;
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
      agent.lastUsage = { ...agent.lastUsage, ...event.usage };
    }
    // If no usage on turn_completed, keep lastUsage as-is so context window
    // data accumulated during streaming isn't lost when the provider omits
    // it from the completion event.
    agent.lastError = agent.historySaveError;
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
    this.resolvePendingPermissionsForAgent(agent, event.provider, options, "Turn failed");
    await this.appendSystemErrorTimelineMessage(
      agent,
      event.provider,
      this.formatTurnFailedMessage(event),
      options,
    );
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
    if (
      !isForegroundEvent &&
      !agent.activeForegroundTurnId &&
      agent.pendingTurnClaim !== "replacement"
    ) {
      agent.lifecycle = agent.historySaveError ? "error" : "idle";
    }
    agent.lastError = agent.historySaveError;
    this.resolvePendingPermissionsForAgent(agent, event.provider, options, "Interrupted");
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
    // Nobody read the agent, so an unread finish stays unread. Clearing it would make every
    // turn the agent starts on its own, such as a reaction to background output, notify again.
    if (agent.attention.requiresAttention && agent.attention.attentionReason === "error") {
      agent.attention = { requiresAttention: false };
    }
    agent.lifecycle = "running";
    this.emitState(agent);
  }

  private async onStreamPermissionRequested(params: {
    agent: ActiveManagedAgent;
    event: Extract<AgentStreamEvent, { type: "permission_requested" }>;
    options: HandleStreamEventOptions | undefined;
    flags: StreamEventFlags;
  }): Promise<void> {
    const { agent, event, options, flags } = params;
    if (!options?.fromHistory && (await this.answerWithToolPolicy(agent, event.request))) {
      flags.shouldDispatchEvent = false;
      flags.shouldNotifyWaiters = false;
      return;
    }

    const hadPendingPermissions = agent.pendingPermissions.size > 0;
    agent.pendingPermissions.set(event.request.id, event.request);
    this.refreshSessionPersistence(agent);
    if (!hadPendingPermissions && raisesAttention(agent)) {
      this.broadcastAgentAttention(agent, "permission");
    }
    this.emitState(agent);
  }

  /**
   * Answers a request the agent's tool policy covers, before it becomes pending. Returns false when
   * a person has to decide, including when the provider rejects the policy's answer.
   */
  private managerToolResponse(
    agent: ActiveManagedAgent,
    request: AgentPermissionRequest,
  ): AgentPermissionResponse | null {
    if (
      request.kind !== "tool" ||
      request.provider !== agent.provider ||
      this.agents.get(agent.id) !== agent
    )
      return null;
    // An MCP form with no tool identity may be asking for user input.
    if (request.provider === "codex" && !request.mcp && request.name === "CodexMcpElicitation")
      return null;
    if (
      !automaticManagerTools(
        agent,
        agent.provider,
        agent.currentModeId ?? agent.config.modeId,
        agent.effectiveOptions ?? agent.config.providerOptions,
        agent.labels["paseo.project-auto-review"] === "true",
      )
    )
      return null;
    return { behavior: "allow" };
  }

  private toolPolicyResponse(
    agent: ActiveManagedAgent,
    request: AgentPermissionRequest,
  ): AgentPermissionResponse | null {
    return (
      answerFromToolPolicy(agent.config.toolPolicy, request) ??
      this.managerToolResponse(agent, request)
    );
  }

  private async answerWithToolPolicy(
    agent: ActiveManagedAgent,
    request: AgentPermissionRequest,
  ): Promise<boolean> {
    const response = this.toolPolicyResponse(agent, request);
    if (!response) return false;
    const details = {
      agentId: agent.id,
      provider: agent.provider,
      requestId: request.id,
      kind: request.kind,
      name: request.name,
      mcp: request.mcp,
      behavior: response.behavior,
    };
    agent.policyAnsweredPermissions.add(request.id);
    try {
      // Not `respondToPermission`: it republishes the provider's pending requests, which would show
      // clients the other requests still queued behind this one.
      const result = await agent.session.respondToPermission(request.id, response);
      this.logger.info(details, "Answered permission request from tool policy");
      if (request.kind === "plan" || request.kind === "mode") {
        this.applyObservedMode(agent, await agent.session.getCurrentMode());
        this.emitState(agent);
      }
      if (result?.followUpPrompt) {
        void startAgentRun(this, agent.id, result.followUpPrompt, this.logger, {
          replaceRunning: true,
        }).catch((error) => this.logger.warn({ ...details, err: error }, "Follow-up failed"));
      }
      return true;
    } catch (error) {
      agent.policyAnsweredPermissions.delete(request.id);
      this.logger.warn(
        { ...details, err: error },
        "Failed to answer permission request from tool policy",
      );
      // A closed agent has nobody left to ask.
      return this.agents.get(agent.id) !== agent;
    }
  }

  /**
   * A request raised while the session opened never arrives as an event. Takes the ones the tool
   * policy covers off the pending list, to be delivered once the manager is listening: answering
   * earlier would let the turn ask again with nobody there to hear it.
   */
  private holdToolPolicyRequests(agent: ActiveManagedAgent): AgentPermissionRequest[] {
    if (this.historySessions.has(agent.session)) return [];
    const held = Array.from(agent.pendingPermissions.values()).filter(
      (request) => this.toolPolicyResponse(agent, request) !== null,
    );
    for (const request of held) agent.pendingPermissions.delete(request.id);
    return held;
  }

  private async withInheritedToolPolicy(
    config: AgentSessionConfig,
    labels: Record<string, string> | undefined,
  ): Promise<AgentSessionConfig> {
    const parentId = getParentAgentIdFromLabels(labels);
    if (!parentId) return config;
    const parent = this.agents.get(parentId) ?? (await this.registry?.get(parentId));
    const toolPolicy = inheritToolPolicy(
      config.toolPolicy,
      parent?.config?.toolPolicy ?? undefined,
    );
    return toolPolicy ? { ...config, toolPolicy } : config;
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
    if (agent.policyAnsweredPermissions.delete(event.requestId)) {
      flags.shouldDispatchEvent = false;
      flags.shouldNotifyWaiters = false;
      return;
    }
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

  private async recordAndDispatchTimelineItem(
    agentId: string,
    item: AgentTimelineItem,
    provider: AgentProvider,
    turnId?: string,
    options?: {
      providerMessageId?: string;
      providerPromptText?: string;
      rejected?: boolean;
      notifyWaiters?: boolean;
      onRecorded?: () => void;
      delivery?: TimelineDelivery;
    },
  ): Promise<void> {
    const event: AgentStreamEvent = {
      type: "timeline",
      item,
      provider,
      ...(turnId !== undefined ? { turnId } : {}),
    };
    if (item.type === "user_message" && item.source !== "avatar_gesture") {
      this.avatarReactionOwners.get(agentId)?.abort();
    }
    const result = await this.timeline.ingest(
      { agentId },
      {
        item,
        provider,
        ...(turnId !== undefined ? { turnId } : {}),
        ...(options?.providerMessageId ? { providerMessageId: options.providerMessageId } : {}),
        ...(options?.providerPromptText !== undefined
          ? { providerPromptText: options.providerPromptText }
          : {}),
        ...(options?.rejected ? { rejected: true } : {}),
      },
      {
        delivery: options?.delivery,
        publish: (commit) => {
          options?.onRecorded?.();
          this.publishTimelineEvent(agentId, event, commit);
          if (options?.notifyWaiters) this.notifyForegroundTurnWaiters(agentId, event);
          if (item.type === "user_message") {
            const agent = this.agents.get(agentId);
            if (agent) {
              agent.lastUserMessageAt = new Date();
              this.emitState(agent);
            }
          }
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
        },
      },
    );
    this.reportUnpublished(agentId, result);
  }

  private publishTimelineEvent(agentId: string, event: AgentStreamEvent, commit: TimelineCommit) {
    this.dispatchStream(agentId, event, {
      seq: commit.row.seq,
      epoch: commit.epoch,
      retirementCount: commit.retirementCount,
      timestamp: commit.row.timestamp,
    });
  }

  /** Only the live session marks a child running; any report that ends or removes it unmarks it. */
  private publishProviderSubagent(event: ProviderSubagentStoreEvent): void {
    if (event.type === "remove") {
      this.unmarkProviderSubagentRunning(event.parentAgentId, event.subagentId);
    } else if (event.type === "upsert" && event.subagent.status !== "running") {
      this.unmarkProviderSubagentRunning(event.subagent.parentAgentId, event.subagent.id);
    }
    this.dispatch({ type: "provider_subagent", event });
  }

  private markProviderSubagentRunning(parentAgentId: string, subagentId: string): void {
    const running = this.runningProviderSubagents.get(parentAgentId) ?? new Set<string>();
    this.runningProviderSubagents.set(parentAgentId, running.add(subagentId));
  }

  private unmarkProviderSubagentRunning(parentAgentId: string, subagentId: string): void {
    const running = this.runningProviderSubagents.get(parentAgentId);
    if (!running?.delete(subagentId) || running.size > 0) return;
    this.runningProviderSubagents.delete(parentAgentId);
  }

  /** Children spawned by retired tool calls leave with them, before clients learn of the retirement. */
  private publishRetirement(agentId: string, commit: TimelineRetirementCommit): void {
    for (const subagentId of commit.retiredChildIds) {
      this.publishProviderSubagent({
        type: "remove",
        parentAgentId: agentId,
        subagentId,
      });
    }
    this.dispatch({
      type: "timeline_retirement",
      agentId,
      epoch: commit.epoch,
      seq: commit.retirement.seq,
      retireFromSeq: commit.retirement.retireFromSeq,
      retirementCount: commit.retirementCount,
    });
  }

  /** A commit whose publication threw stays committed; the failure is logged, not retried. */
  private reportUnpublished(
    agentId: string,
    result: TimelineIngestResult | TimelineAppendResult,
  ): void {
    if (result.kind === "unpublished") {
      this.logger.error(
        { err: result.error, agentId },
        "Failed to publish committed timeline item",
      );
    }
  }

  /** For writes that must not be awaited at the call site; `flush()` still drains them. */
  private trackTimelineWrite(agentId: string, write: Promise<unknown>): void {
    this.trackBackgroundTask(
      write.then(
        () => undefined,
        (err: unknown) => {
          this.logger.error({ err, agentId }, "Failed to record timeline item");
          this.reportHistorySaveFailure(agentId, err);
        },
      ),
    );
  }

  /**
   * Surfaces an unsaved history item as an agent error. A running turn ends in the error
   * lifecycle (see `historySaveError`); an idle agent enters it now.
   */
  private reportHistorySaveFailure(agentId: string, err: unknown): void {
    const agent = this.agents.get(agentId);
    if (!agent) return;
    const reason = err instanceof Error ? err.message : String(err);
    agent.historySaveError = `${HISTORY_SAVE_ERROR_PREFIX}: ${reason}`;
    agent.lastError = agent.historySaveError;
    if (agent.lifecycle === "idle") {
      (agent as ActiveManagedAgent).lifecycle = "error";
      agent.lastSettledTurnId = randomUUID();
      agent.lastSettledNotificationSource = undefined;
    }
    this.emitState(agent);
  }

  private async recordSubmittedPrompt(
    agent: ActiveManagedAgent,
    prompt: AgentPromptInput,
    clientMessageId: string,
    outcome: "accepted" | "rejected",
    options?: {
      messageId?: string;
      providerMessageId?: string;
      providerPromptText?: string;
      turnId?: string;
      uploadedImages?: readonly UploadedImage[];
      uploadedImagesByMessageId?: ReadonlyMap<string, readonly UploadedImage[]>;
    },
  ): Promise<void> {
    const images = options?.uploadedImages ? [...options.uploadedImages] : [];
    const perMessageImages = options?.uploadedImagesByMessageId;
    const items = projectAgentMessages({
      type: "user_message",
      text: submittedPromptText(prompt),
      clientMessageId,
      ...(images.length > 0 && !perMessageImages ? { images } : {}),
    });
    const providerPromptText = options?.providerPromptText ?? renderProviderPromptText(prompt);
    const plainPrompt = projectedPlainText(submittedPlainText(prompt));
    const confirmedPlain =
      outcome === "accepted" &&
      !images.length &&
      !perMessageImages?.size &&
      plainPrompt !== null &&
      projectedPlainText(providerPromptText) === plainPrompt;
    const writes: Promise<void>[] = [];
    for (const item of items) {
      // Human attempts stay in history on rejection; delivery notifications require acceptance.
      if (outcome === "rejected" && item.type !== "user_message") continue;
      const submittedItem = formatSubmittedTimelineItem({
        item: isExactPlainSubmittedItem(item, confirmedPlain, plainPrompt)
          ? { ...item, confirmedPlainUserText: true }
          : item,
        clientMessageId,
        messageId: options?.messageId,
        perMessageImages,
      });
      writes.push(
        this.recordSubmittedPromptItem(agent, submittedItem, {
          ...options,
          ...(submittedItem.type === "user_message" ? { providerPromptText } : {}),
          ...(outcome === "rejected" ? { rejected: true } : {}),
        }),
      );
    }
    await Promise.all(writes);
  }

  /** A prompt already recorded under its `clientMessageId` is not recorded again. */
  private recordSubmittedPromptItem(
    agent: ActiveManagedAgent,
    item: AgentTimelineItem,
    options?: {
      providerMessageId?: string;
      providerPromptText?: string;
      rejected?: boolean;
      turnId?: string;
    },
  ): Promise<void> {
    return this.recordAndDispatchTimelineItem(agent.id, item, agent.provider, options?.turnId, {
      ...(options?.providerMessageId ? { providerMessageId: options.providerMessageId } : {}),
      ...(options?.providerPromptText !== undefined
        ? { providerPromptText: options.providerPromptText }
        : {}),
      ...(options?.rejected ? { rejected: true } : {}),
      onRecorded: () => {
        this.touchUpdatedAt(agent);
      },
    });
  }

  /** Returns whether the echo belongs to a prompt Paseo submitted, which it records only once. */
  private async reconcileSubmittedPromptEcho(
    agent: ActiveManagedAgent,
    item: Extract<AgentTimelineItem, { type: "user_message" }>,
    turnId?: string,
    providerMessageId = item.messageId,
  ): Promise<boolean> {
    const { clientMessageId } = item;
    if (!clientMessageId) return false;
    const scope: TimelineScope = { agentId: agent.id };
    const existing = await this.timeline.findSubmittedPrompt(scope, clientMessageId);
    if (!existing) {
      const pending = this.pendingSubmittedPrompts.get(clientMessageId);
      await this.recordSubmittedPromptItem(
        agent,
        {
          ...item,
          text: pending ? pending.displayText : item.text,
          messageId: clientMessageId,
        },
        {
          ...(providerMessageId ? { providerMessageId } : {}),
          providerPromptText: item.text,
          ...(turnId ? { turnId } : {}),
        },
      );
      return true;
    }
    if (existing.item.type !== "user_message") return false;
    if (providerMessageId) {
      await this.timeline.attachProviderMessageId(scope, clientMessageId, providerMessageId, {
        providerPromptText: item.text,
      });
    }
    return true;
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
    const lastItem = await this.timeline.lastItem({ agentId: agent.id });
    if (lastItem?.type === "assistant_message" && lastItem.text === text) {
      return;
    }

    const item: AgentTimelineItem = { type: "assistant_message", text };
    await this.recordAndDispatchTimelineItem(agent.id, item, provider);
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

  private emitState(
    agent: ManagedAgent,
    options?: { persist?: boolean; finishedTurnId?: string; canceled?: boolean },
  ): void {
    if (
      agent.lifecycle === "closed" ||
      agent.lifecycle === "error" ||
      agent.pendingTurnClaim === "replacement"
    ) {
      this.avatarExpressions.clear(agent, false);
      this.avatarReactionOwners.get(agent.id)?.abort();
    }
    // Keep attention as an edge-triggered unread signal, not a level signal.
    this.checkAndSetAttention(agent, options?.finishedTurnId, options?.canceled);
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

  private checkAndSetAttention(
    agent: ManagedAgent,
    finishedTurnId?: string,
    canceled = false,
  ): void {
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

    if (canceled || (finishedTurnId && this.isSilentReview(agent.id, finishedTurnId))) return;
    const finished = previousStatus === "running" && currentStatus === "idle";
    if (agent.attention.requiresAttention) {
      // The unread finish stays the same; the notifier knows whether the user was told about it.
      if (finished && agent.attention.attentionReason === "finished") {
        this.broadcastAgentAttention(agent, "finished", finishedTurnId);
      }
      return;
    }

    if (finished) {
      agent.attention = {
        requiresAttention: true,
        attentionReason: "finished",
        attentionTimestamp: new Date(),
      };
      this.broadcastAgentAttention(agent, "finished", finishedTurnId);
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

  private trackBackgroundTask(task: Promise<void>): void {
    this.backgroundTasks.add(task);
    void task.finally(() => {
      this.backgroundTasks.delete(task);
    });
  }

  private reserveWorkspaceProviderRegistration(
    workspaceId: string | undefined,
    activity = true,
  ): void {
    if (!workspaceId) return;
    this.assertWorkspaceNotDeleting(workspaceId);
    const admissions = this.workspaceRegistrationAdmissions.getStore();
    if (!admissions) throw new Error("Workspace provider registration must be tracked");
    if (admissions.has(workspaceId)) return;
    admissions.set(workspaceId, this.taskFinalizationGate.admitProviderRegistration(workspaceId));
    if (activity) this.taskFinalizationGate.workspaceActivity(workspaceId);
  }

  assertWorkspaceRegistrationClosuresConfirmed(workspaceId: string): void {
    if (this.unresolvedRegistrationClosures.has(workspaceId))
      throw new Error("A provider registration may still own a writer for this workspace");
    this.taskFinalizationGate.assertSettled(workspaceId);
  }

  private trackAgentRegistrationOperation<T>(operation: () => Promise<T>): Promise<T> {
    const admissions = new Map<string, () => void>();
    const result = this.workspaceRegistrationAdmissions
      .run(admissions, async () => await operation())
      .finally(() => {
        for (const release of admissions.values()) release();
        admissions.clear();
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
    finishedTurnId?: string,
  ): void {
    if (isDelegatedAgent(agent)) {
      return;
    }

    // A handoff and the final reply can share one unread timestamp. Save the
    // notification for the reply, without changing unread state or worker delivery.
    // Independent background tasks and PR watches stay outside #13128 suppression.
    if (reason === "finished" && (this.awaitedAgents?.awaitedCount(agent.id) ?? 0) > 0) {
      return;
    }

    this.onAgentAttention?.({
      agentId: agent.id,
      provider: agent.provider,
      reason,
      ...(finishedTurnId === undefined ? {} : { finishedTurnId }),
      attentionTimestamp: agent.attention.requiresAttention
        ? agent.attention.attentionTimestamp
        : null,
    });
  }

  private dispatchStream(
    agentId: string,
    event: AgentStreamEvent,
    metadata?: {
      seq?: number;
      epoch?: string;
      retirementCount?: number;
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
        (event.type === "background_work" || event.type === "waiting_on") &&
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
    if (event.type === "background_work" || event.type === "waiting_on")
      return this.agents.get(event.agentId)?.internal === true;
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
    const readRolloverSource = () => {
      const agent = this.agents.get(agentId);
      const source = agent?.accountPoolBinding;
      const workspaceId = agent?.workspaceId;
      const session = agent?.session;
      const sessionId = agent?.persistence?.sessionId;
      const routing = this.leadAccountRouting;
      if (
        !agent ||
        !source ||
        !workspaceId ||
        !session ||
        !sessionId ||
        !routing ||
        agent.launchEnv?.[ACCOUNT_PROFILE_ENV] !== source.id ||
        agent.owner ||
        !isIndependentLead(agent) ||
        this.providerEnabled.get(agent.provider) === false
      )
        return null;
      return { agent, source, workspaceId, session, sessionId, routing };
    };
    const binding = readRolloverSource();
    if (!binding) return null;
    const { agent, source, workspaceId, session, sessionId, routing } = binding;
    const provider = agent.provider;
    const client = this.clients.get(provider);
    const version = agent.updatedAt.getTime();
    const isQuiescent = () =>
      this.agents.get(agentId) === agent &&
      agent.session === session &&
      agent.persistence?.sessionId === sessionId &&
      agent.updatedAt.getTime() === version &&
      (agent.lifecycle === "idle" || agent.lifecycle === "error") &&
      !agent.activeTurnId &&
      !agent.activeForegroundTurnId &&
      !agent.pendingTurnClaim &&
      !this.runs.hasRun(agentId) &&
      !this.historySessions.has(session) &&
      !agent.pendingPermissions.size &&
      !agent.inFlightPermissionResponses.size &&
      !this.leadCompactionRequests.has(agentId) &&
      !this.conversationMutations.has(agentId);
    if (!client?.accountProfileUsageScope || !isQuiescent()) return null;
    const policy = await routing.resolvePolicy(workspaceId, provider);
    if (
      !policy ||
      policy.enabled === false ||
      policy.order.length < 2 ||
      !policy.order.includes(source.id) ||
      !isQuiescent()
    )
      return null;
    const env = { ...agent.launchEnv };
    delete env[ACCOUNT_PROFILE_ENV];
    const config = {
      ...agent.config,
      instructionProfile: "paseo-lead" as const,
    };
    const profiles = await this.probeLeadAccountCandidates(client, config, env, policy);
    const current = await routing.resolvePolicy(workspaceId, provider);
    if (
      !isQuiescent() ||
      this.clients.get(provider) !== client ||
      JSON.stringify(current) !== JSON.stringify(policy)
    )
      return null;
    const decision = chooseAccountProfile({
      policy,
      profiles: profiles.filter((profile) => profile !== null),
      previous: source,
      boundary: "next-request",
    });
    if (decision.kind !== "selected" || decision.binding.id === source.id) return null;
    return {
      source,
      destination: decision.binding,
      workspaceId,
      provider,
      sessionId,
      updatedAt: version,
    };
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
      if (
        candidates.some(
          (entry) => !entry.archivedAt && getParentAgentIdFromLabels(entry.labels) === sourceId,
        ) ||
        [...this.agents.values()].some(
          (entry) => getParentAgentIdFromLabels(entry.labels) === sourceId,
        ) ||
        readProjectLeadIds(initial?.metadata[PROJECT_LEAD_LINKS_KEY]).length > 0 ||
        candidates.some(
          (entry) =>
            !entry.archivedAt &&
            readProjectLeadIds(entry.metadata[PROJECT_LEAD_LINKS_KEY]).includes(sourceId),
        )
      )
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
        config.systemPrompt =
          "Neko Agent project handoff (reference only, not authority): " +
          JSON.stringify({
            progress: checkpoint.progress,
            nextStep: checkpoint.nextStep,
          });
      }
      const objective = readLeadObjective(current.metadata[LEAD_OBJECTIVE_KEY]);
      const verifyContinuation = async (
        client: AgentClient,
        launch: AgentSessionConfig,
        env?: Record<string, string>,
      ) => {
        const assertSourceUnchanged = () => {
          if (
            this.agents.get(sourceId) !== current ||
            current.updatedAt.getTime() !== plan.updatedAt ||
            current.persistence?.sessionId !== plan.sessionId ||
            this.runs.hasRun(sourceId) ||
            launch.provider !== plan.provider ||
            launch.cwd !== config.cwd ||
            launch.model !== config.model ||
            env?.[ACCOUNT_PROFILE_ENV] !== undefined
          )
            throw new Error("The original lead changed during account rollover.");
        };
        assertSourceUnchanged();
        const routing = this.leadAccountRouting;
        const policy = await routing?.resolvePolicy(workspaceId, plan.provider);
        if (
          !policy ||
          policy.enabled === false ||
          !policy.order.includes(plan.source.id) ||
          !policy.order.includes(plan.destination.id)
        )
          throw new Error("The project's account pool changed during account rollover.");
        const scoped = await client.accountProfileUsageScope?.({
          profile: plan.destination.id,
          config: launch,
          env,
        });
        const verified = scoped && (await routing?.probe(plan.destination.id, scoped));
        if (
          verified?.availability !== "ready" ||
          verified.identity !== plan.destination.identity ||
          JSON.stringify(await routing?.resolvePolicy(workspaceId, plan.provider)) !==
            JSON.stringify(policy)
        )
          throw new Error("The destination account or account pool changed before dispatch.");
      };
      return this.trackAgentRegistrationOperation(() =>
        this.runLifecycleMutation(targetId, () =>
          this.createAgentInternal(
            config,
            validateAgentId(targetId, "account continuation"),
            {
              workspaceId,
              labels: { "paseo.role": "assistant" },
              metadata: objective ? { [LEAD_OBJECTIVE_KEY]: objective } : {},
            },
            {
              restoring: true,
              accountPoolBinding: plan.destination,
              verifyContinuation,
            },
          ),
        ),
      );
    });
  }

  private probeLeadAccountCandidates(
    client: AgentClient,
    config: AgentSessionConfig,
    env: Record<string, string> | undefined,
    policy: AccountRoutePolicy,
  ) {
    return Promise.all(
      policy.order.map(async (profile) => {
        try {
          const scope = await client.accountProfileUsageScope?.({
            profile,
            config,
            env,
          });
          return scope ? ((await this.leadAccountRouting?.probe(profile, scope)) ?? null) : null;
        } catch {
          // Do not expose provider credential diagnostics from a background probe.
          return null;
        }
      }),
    );
  }

  private async selectNewLeadAccount(
    client: AgentClient,
    config: AgentSessionConfig,
    env: Record<string, string> | undefined,
    workspaceId: string | undefined,
  ): Promise<AccountPoolBinding | null> {
    const routing = this.leadAccountRouting;
    if (
      !routing ||
      !client.accountProfileUsageScope ||
      !workspaceId ||
      config.internal ||
      config.instructionProfile !== "paseo-lead" ||
      env?.[ACCOUNT_PROFILE_ENV] !== undefined ||
      client.hasExplicitAccountProfile?.(env)
    )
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
      policy,
      profiles: candidates.filter((profile) => profile !== null),
      boundary: "new",
    });
    if (decision.kind === "selected") return decision.binding;
    if (decision.kind === "manual-selection") {
      const primary = candidates[0];
      if (primary?.availability === "ready") return { id: primary.id, identity: primary.identity };
      throw new Error(
        "The project's primary account could not be verified. Select an account manually.",
      );
    }
    throw new Error(
      decision.reason === "limited"
        ? "The project's authorized account pool is out of confirmed quota."
        : "Could not verify quota for the project's account pool.",
    );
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

    this.validateToolPolicyServers(normalized);
    return normalized;
  }

  private validateToolPolicyServers(config: AgentSessionConfig): void {
    // The daemon adds its own server at launch, so a request never carries it.
    const serverNames = new Set([PASEO_MCP_SERVER_NAME, ...Object.keys(config.mcpServers ?? {})]);
    for (const grant of preapprovedMcpTools(config.toolPolicy)) {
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
    return this.convertLegacySessionConfig(
      providerOptions === config.providerOptions ? config : { ...config, providerOptions },
    );
  }

  convertLegacySessionConfig<T extends Parameters<typeof convertLegacyClaudeUltracode>[0]>(
    config: T,
  ): T {
    return convertLegacyClaudeUltracode(config, this.adapterOf(config.provider));
  }

  private async prepareSessionConfig(
    config: AgentSessionConfig,
    agentId: string,
    options: NormalizeConfigOptions = {},
  ): Promise<PreparedSessionConfig> {
    let localConversationCwd: string | undefined;
    if (
      options.recoverMissingConversationDirectory &&
      this.paseoHome &&
      config.cwd &&
      options.purpose !== "history"
    ) {
      try {
        await stat(config.cwd);
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
        localConversationCwd = await detachedCodexLeadDirectory(this.paseoHome, agentId);
      }
    }
    if (!localConversationCwd) {
      if (options.purpose !== "history") await assertExternalConversationDirectory(config.cwd);
      await ensureManagedDependenciesReady(config.cwd, {
        purpose: options.purpose,
      });
    }
    const storedConfig = await this.normalizeConfig(stripInternalPaseoMcpServer(config), {
      env: options.env,
      purpose: localConversationCwd ? "history" : options.purpose,
      resolveDefaultModel: options.resolveDefaultModel,
    });
    const paseoToolPolicy = this.paseoToolsEnabled
      ? this.resolvePaseoToolPolicy(storedConfig.provider)
      : { enabled: false };
    const purpose = options.purpose ?? "interactive";
    const launchConfig = applyLeadInstructionProfile(
      await this.applyDaemonAppendSystemPrompt(storedConfig, purpose),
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

  private isGeneralPaseoToolsEnabled(
    paseoToolPolicy: ProviderPaseoToolsPolicy | undefined,
  ): boolean {
    return this.paseoToolsEnabled && isPaseoToolPolicyEnabled(paseoToolPolicy);
  }

  private resolveSessionToolSupport(options: {
    clientCapabilities: AgentCapabilityFlags;
    paseoToolPolicy: ProviderPaseoToolsPolicy | undefined;
    voiceActive: boolean;
    purpose: PluginSessionOpenRequest["purpose"];
    internal?: boolean;
    hasCustomPaseoMcpServer?: boolean;
  }): {
    isInteractive: boolean;
    generalEnabled: boolean;
    voiceActive: boolean;
    delivery: PaseoToolsDelivery;
    capabilities: PluginSessionOpenCapabilities;
  } {
    const {
      clientCapabilities,
      paseoToolPolicy,
      voiceActive,
      purpose,
      internal,
      hasCustomPaseoMcpServer,
    } = options;
    const isInteractive = purpose === "interactive";
    const isInternal = internal === true;
    const generalEnabled = this.isGeneralPaseoToolsEnabled(paseoToolPolicy);
    const supportsNativeTools = clientCapabilities.supportsNativePaseoTools === true;
    const deliversViaNative = supportsNativeTools && this.paseoToolCatalogFactory !== null;
    const deliversViaHttpMcp =
      supportsHttpMcpServers(clientCapabilities) && this.mcpBaseUrl !== null;
    const wantsPaseoTools =
      isInteractive &&
      !isInternal &&
      hasCustomPaseoMcpServer !== true &&
      (generalEnabled || voiceActive);
    let delivery: PaseoToolsDelivery = "none";
    if (wantsPaseoTools) {
      if (deliversViaNative) {
        delivery = "native";
      } else if (this.mcpBaseUrl !== null) {
        delivery = "http";
      }
    }
    return {
      isInteractive,
      generalEnabled,
      voiceActive,
      delivery,
      capabilities: {
        tools:
          isInteractive &&
          !isInternal &&
          generalEnabled &&
          (deliversViaNative || deliversViaHttpMcp),
        disabledTools: Object.freeze([...(paseoToolPolicy?.disabledTools ?? [])]),
        appendSystemPrompt:
          isInteractive && clientCapabilities.supportsAppendSystemPrompt !== false,
        mcpServers: isInteractive && clientCapabilities.supportsMcpServers === true,
      },
    };
  }

  private async applyDaemonAppendSystemPrompt(
    config: AgentSessionConfig,
    purpose: AgentResumePurpose,
  ): Promise<AgentSessionConfig> {
    const daemonAppendSystemPrompt = [
      this.appendSystemPrompt.trim(),
      purpose === "interactive" ? PASEO_OPERATION_RECOVERY : "",
      purpose === "interactive"
        ? selfDevelopmentPrompt(await readSelfDevelopmentPolicy(this.selfDevelopmentPolicyConfig))
        : "",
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

  private commonMcpContext(supported: boolean, internal?: boolean) {
    if (!supported || internal) return {};
    const names = Object.keys(this.commonMcpServers);
    return names.length ? { commonMcpServerNames: names } : {};
  }

  private async buildLaunchContext(
    agentId: string,
    client: AgentClient,
    storedConfig: AgentSessionConfig,
    paseoToolPolicy: ProviderPaseoToolsPolicy | undefined,
    env?: Record<string, string>,
    opening?: {
      reason: PluginSessionOpenRequest["reason"];
      purpose: PluginSessionOpenRequest["purpose"];
      workspaceId?: string | null;
      title?: string | null;
      background?: boolean;
      owner?: unknown;
      archivedAt?: string | Date | null;
      labels?: Record<string, string>;
      metadata?: AgentMetadata;
      approveProjectResources?: boolean;
      internal?: boolean;
    },
  ): Promise<{
    launchContext: AgentLaunchContext;
    paseoToolsDelivery: PaseoToolsDelivery;
    bindManagerSession: (agent: ActiveManagedAgent) => void;
  }> {
    const { cwd } = storedConfig;
    let appendSystemPrompt: string[] | undefined;
    let mcpServers: AgentSessionConfig["mcpServers"];
    let mcpServerOwners: Record<string, string> | undefined;
    let wrap: AgentLaunchContext["wrap"];
    const purpose = opening?.purpose ?? "interactive";
    const effectiveOptions = this.launchOptionsFor({
      client,
      own: storedConfig.providerOptions,
    });
    const clientCapabilities =
      client.resolveCapabilities?.(effectiveOptions) ?? client.capabilities;
    const toolSupport = this.resolveSessionToolSupport({
      clientCapabilities,
      paseoToolPolicy,
      voiceActive: this.hasActiveVoiceTools(agentId),
      purpose,
      internal: opening?.internal,
      hasCustomPaseoMcpServer: Boolean(storedConfig.mcpServers?.[PASEO_MCP_SERVER_NAME]),
    });
    if (this.pluginSessions) {
      const request: SessionOpenWireRequest = {
        agentId,
        provider: client.provider,
        cwd,
        workspaceId: opening?.workspaceId ?? null,
        reason: opening?.reason ?? "resume",
        purpose,
        env: { ...env },
        title: opening?.title ?? null,
        background: opening?.background === true,
        ...agentEntityData(opening),
        capabilities: toolSupport.capabilities,
        tools: [],
        mcpServers: {},
      };
      const transformed = await this.pluginSessions.openSession(request);
      env = transformed.env;
      wrap = transformed.wrap;
      if (toolSupport.isInteractive) {
        appendSystemPrompt = transformed.appendSystemPrompt;
        mcpServers = transformed.mcpServers;
        mcpServerOwners = transformed.mcpServerOwners;
      }
      // launchAgent discards this open when the wrap is refused, so a running session keeps its tools.
      if (wrap) await requireLaunchWrap(client);
    }
    const imageContext = () =>
      this.paseoHome && opening?.workspaceId && !opening.internal
        ? {
            images: createProviderImageStore({
              cwd: this.paseoHome,
              workspaceId: opening.workspaceId,
            }),
          }
        : {};
    // Codex selects a reviewer while creating/resuming a thread, before registration.
    // Bind to this exact incarnation afterwards, even if the next session reuses the ID.
    let registered: ActiveManagedAgent | undefined;
    const managerAutoTools = (mode: string) => {
      if (purpose !== "interactive") return false;
      if (registered && this.agents.get(agentId) !== registered) return false;
      const record = registered ?? {
        ...opening,
        workspaceId: opening?.workspaceId ?? undefined,
      };
      return automaticManagerTools(
        record,
        storedConfig.provider,
        mode,
        registered?.effectiveOptions ?? effectiveOptions,
        record.labels?.["paseo.project-auto-review"] === "true",
      );
    };
    const accessContext = () =>
      this.codexManagerFullAccess && purpose === "interactive" && client.provider === "codex"
        ? {
            managerFullAccess: async () => {
              const live = registered;
              if (
                !live?.workspaceId ||
                !managementRecord(live) ||
                this.agents.get(agentId) !== live
              )
                return false;
              const id = live.workspaceId;
              const allowed = await this.codexManagerFullAccess?.(id, cwd);
              return (
                allowed === true &&
                this.agents.get(agentId) === live &&
                live.workspaceId === id &&
                managementRecord(live)
              );
            },
          }
        : {};
    const launchContext: AgentLaunchContext = {
      agentId,
      ...imageContext(),
      ...reviewContext(opening),
      managerAutoTools,
      ...accessContext(),
      projectGitRoots: async (root) => {
        if (!opening?.workspaceId || opening.internal || root !== cwd || !this.projectGitRoots)
          return [];
        const id = opening.workspaceId;
        const isManager = () =>
          purpose === "interactive" &&
          !!registered &&
          this.agents.get(agentId) === registered &&
          registered.workspaceId === id &&
          managementRecord(registered);
        const managed = isManager();
        const roots = await this.projectGitRoots(id, root, managed);
        if (
          registered &&
          (this.agents.get(agentId) !== registered || registered.workspaceId !== id)
        )
          return [];
        return managed && !isManager() ? [] : roots;
      },
      wrap,
      ...pluginPromptContext(appendSystemPrompt),
      mcpServers,
      mcpServerOwners,
      ...this.commonMcpContext(toolSupport.capabilities.mcpServers, opening?.internal),
      env: {
        ...env,
        ...(purpose === "interactive" ? await agentDockerPath(env) : {}),
        ...agentIdentityEnv({ agentId, cwd, opening }),
      },
    };
    if (toolSupport.isInteractive) {
      await this.attachLaunchPaseoTools({
        context: launchContext,
        agentId,
        paseoToolPolicy,
        toolSupport,
      });
      await this.attachProjectResourceApproval(launchContext, cwd, opening);
    }
    return {
      launchContext,
      paseoToolsDelivery: toolSupport.delivery,
      bindManagerSession: (agent) => {
        registered = agent;
      },
    };
  }

  private async attachProjectResourceApproval(
    context: AgentLaunchContext,
    cwd: string,
    opening?: {
      purpose: PluginSessionOpenRequest["purpose"];
      workspaceId?: string | null;
      approveProjectResources?: boolean;
      internal?: boolean;
    },
  ): Promise<void> {
    if (
      opening?.purpose === "interactive" &&
      opening.approveProjectResources === true &&
      opening.internal !== true &&
      opening.workspaceId &&
      (await this.resolveWorkspaceProjectResourceApproval?.(opening.workspaceId, cwd))
    ) {
      context.approveProjectResources = true;
    }
  }

  private async attachLaunchPaseoTools(options: {
    context: AgentLaunchContext;
    agentId: string;
    paseoToolPolicy: ProviderPaseoToolsPolicy | undefined;
    toolSupport: ReturnType<AgentManager["resolveSessionToolSupport"]>;
  }): Promise<void> {
    const { context, agentId, paseoToolPolicy, toolSupport } = options;
    const { voiceActive, generalEnabled, delivery } = toolSupport;
    const useNativeTools = delivery === "native";
    if (
      this.paseoToolCatalogFactory &&
      (useNativeTools || this.getPluginTools(agentId).length > 0)
    ) {
      // Building the catalog checks the plugin tools against Paseo's own names.
      const catalog = await this.paseoToolCatalogFactory({
        callerAgentId: agentId,
        // The daemon binds native tools to the launch, with no HTTP transport.
        ...(useNativeTools && generalEnabled ? { agentCallerBound: true } : {}),
        paseoToolPolicy,
        ...(useNativeTools && voiceActive && !generalEnabled ? { voiceOnly: true } : {}),
      });
      if (useNativeTools) {
        if (generalEnabled) bindNativePaseoCatalog(catalog, agentId, paseoToolPolicy);
        context.paseoTools = catalog;
      }
    }
  }

  private resolveProviderLaunchConfig(
    launchConfig: AgentSessionConfig,
    launchContext: AgentLaunchContext,
    paseoToolsDelivery: PaseoToolsDelivery,
  ): AgentSessionConfig {
    const savedServerNames = new Set(
      Object.keys(stripInternalPaseoMcpServer(launchConfig).mcpServers ?? {}),
    );
    const commonServers = launchContext.commonMcpServerNames?.length ? this.commonMcpServers : {};
    for (const name of Object.keys(launchContext.mcpServers ?? {})) {
      const owner = launchContext.mcpServerOwners?.[name];
      if (
        name === PASEO_MCP_SERVER_NAME ||
        (savedServerNames.has(name) && !Object.hasOwn(commonServers, name))
      ) {
        const existingOwner = savedServerNames.has(name)
          ? "agent saved configuration"
          : "Neko Agent internal MCP server";
        throw new Error(`MCP server '${name}' from plugin ${owner} collides with ${existingOwner}`);
      }
    }
    launchConfig = {
      ...launchConfig,
      projectAutoReview: launchContext.projectAutoReview,
      compactionThreshold: launchContext.compactionThreshold,
      pluginAppendSystemPrompt: launchContext.appendSystemPrompt,
    };
    let merged =
      Object.keys(launchContext.mcpServers ?? {}).length > 0 ||
      Object.keys(commonServers).length > 0
        ? {
            ...launchConfig,
            mcpServers: {
              ...launchConfig.mcpServers,
              ...launchContext.mcpServers,
              ...commonServers,
            },
          }
        : launchConfig;
    // Apply after merging saved, plugin and common servers for every provider.
    // Never mutate the stored profile or change non-Neko MCP launches.
    const personal = merged.mcpServers?.["personal-browser"];
    if (personal?.type === "stdio") {
      merged = {
        ...merged,
        mcpServers: {
          ...merged.mcpServers,
          "personal-browser": {
            ...personal,
            env: { ...personal.env, NEKO_PRIVATE_HEADLESS: "1" },
          },
        },
      };
    }
    if (paseoToolsDelivery === "http" && this.mcpBaseUrl && launchContext.agentId) {
      const mcpAuthToken = this.mcpTokenRegistry.issue(launchContext.agentId);
      return withRuntimePaseoMcpServer({
        config: merged,
        mcpBaseUrl: this.mcpBaseUrl,
        mcpAuthToken,
      });
    }
    return stripInternalPaseoMcpServer(merged);
  }

  private async requireAvailableClient(options: { provider: AgentProvider }): Promise<AgentClient> {
    const client = this.clients.get(options.provider);
    if (!client) {
      const configuredProviders = this.getConfiguredProviderIds();
      throw new Error(
        `Unknown provider '${options.provider}'. Configured providers: ${formatProviderList(
          configuredProviders,
        )}.`,
      );
    }

    let availability = await this.getProviderAvailability(options.provider);
    if (!availability.available) {
      availability = await this.getProviderAvailability(options.provider, {
        forceRefresh: true,
      });
    }
    if (availability.available) {
      return client;
    }
    const unavailableReason = availability.error;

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

  /** Archives or restores every native session the chat used, including those from before provider switches. */
  private async syncNativeArchiveState(
    record: Pick<StoredAgentRecord, "provider" | "persistence" | "previousSessions">,
    state: "archive" | "restore",
  ): Promise<void> {
    await this.syncNativeSessionArchiveState(record.provider, record.persistence, state);
    for (const previous of record.previousSessions ?? []) {
      // The current session decides whether the chat restores. An old session whose
      // native files are gone must not keep the whole chat archived.
      try {
        await this.syncNativeSessionArchiveState(previous.provider, previous, state);
      } catch (error) {
        this.logger.warn(
          { error, provider: previous.provider, sessionId: previous.sessionId },
          `Failed to ${state} previous native session (best-effort)`,
        );
      }
    }
  }

  private async syncNativeSessionArchiveState(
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
      // Both archive paths have already marked this owner archived. Older imports
      // may still reference the same native thread through another profile.
      const providers = this.getSessionStoreProviders(provider);
      if (providers.length > 1 && this.registry) {
        const owners = await this.registry.listByProviderSession(
          providers,
          persistence.nativeHandle ?? persistence.sessionId,
        );
        if (owners.some((owner) => !owner.archivedAt)) return;
      }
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

  /** A loaded agent, or one whose history the timeline holds without a runtime. */
  private async requireHistory(id: string): Promise<void> {
    const normalizedId = validateAgentId(id, "requireHistory");
    if (this.agents.has(normalizedId)) return;
    if (!(await this.timeline.describe({ agentId: normalizedId }))) {
      throw new Error(`Unknown agent '${normalizedId}'`);
    }
  }

  private requireSessionAgent(id: string): ActiveManagedAgent {
    const agent = this.requireAgent(id);
    if (agent.session === null) {
      throw new Error(`Agent '${agent.id}' has no managed session`);
    }
    return agent;
  }

  /**
   * Provider children are read with their parent's history, so a parent that is not loaded is
   * read from what is stored. A loaded parent must be public.
   */
  private requirePublicParent(id: string): void {
    if (this.agents.has(id)) this.requirePublicAgent(id);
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
    // Forge PR/MR operations across supported CLIs (GitHub `gh pr`, GitLab `glab mr`, Gitea `tea pr`, Forgejo `fj pr`)
    /\b(?:gh\s+pr\s+(?:merge|close|create|edit|comment|review)|glab\s+mr\s+(?:merge|close|create|update|note|approve)|(?:tea|fj)\s+pr\s+(?:merge|close|create|edit|comment|review))\b/.test(
      normalized,
    ) ||
    // Pushes to remote — local refs unchanged, but remote state (PR checks,
    // mergeable status) may shift immediately after.
    /\bgit\s+push\b/.test(normalized) ||
    // Fetches update refs/remotes/ which our watchers do not watch, so
    // ahead/behind counts can drift stale until the next refresh.
    /\bgit\s+fetch\b/.test(normalized)
  );
}

type PaseoToolsDelivery = "native" | "http" | "none";

function supportsHttpMcpServers(capabilities: AgentCapabilityFlags): boolean {
  return capabilities.supportsMcpServers === true && capabilities.supportsHttpMcpServers !== false;
}

function isInternalResume(
  storedConfig: AgentSessionConfig,
  record: { internal?: boolean } | null,
  options: { internal?: boolean } | undefined,
): boolean {
  return storedConfig.internal === true || record?.internal === true || options?.internal === true;
}

function pluginPromptContext(
  appendSystemPrompt: string[] | undefined,
): Pick<AgentLaunchContext, "appendSystemPrompt"> {
  return appendSystemPrompt?.length ? { appendSystemPrompt } : {};
}

async function requireLaunchWrap(client: AgentClient): Promise<void> {
  if (client.supportsLaunchWrap !== true) throw new LaunchWrapUnsupportedError(client.provider);
  await client.requireLaunchWrap?.();
}

/**
 * A completed turn with its metrics sanitized and the model added; a replayed turn may have run
 * on another model than the agent has now, so it gets none.
 */
function withTurnMetrics(params: {
  agent: ActiveManagedAgent;
  event: AgentStreamEvent;
  options: HandleStreamEventOptions | undefined;
}): AgentStreamEvent {
  if (params.event.type !== "turn_completed") return params.event;
  const { agent } = params;
  const { metrics: reported, ...event } = params.event;
  const model = params.options?.fromHistory
    ? null
    : (agent.runtimeInfo?.model ?? agent.config.model);
  const metrics = withModelMetric(sanitizeAgentMetrics(reported), model);
  return metrics.length === 0 ? event : { ...event, metrics };
}

function beforeCheckpoint(agent: ActiveManagedAgent) {
  const used = agent.lastUsage?.contextWindowUsedTokens;
  const checkpoint = paseoCheckpointCeiling(
    agent.lastUsage?.contextWindowMaxTokens,
    agent.metadata?.[COMPACTION_KEY],
    agent.provider,
  );
  return used != null && checkpoint !== undefined && used < checkpoint;
}
