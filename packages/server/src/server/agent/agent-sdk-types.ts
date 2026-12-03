import type { LeadMessageReaction } from "@getpaseo/protocol/message-reaction";
import type { AvatarGestureAudit, AvatarActionAudit } from "@getpaseo/protocol/avatar-gesture";
import type { NativeVoiceConnection, NativeVoiceEvent } from "./native-voice.js";
import type { AvatarReactionRequest, AvatarReactionResult } from "./avatar-reaction.js";
import type {
  AgentOptionControl,
  AgentOptionSelectControl,
  AgentOptionToggleControl,
  AgentProviderNotice,
  AgentTaskItem,
  JsonValue,
  ProviderOptions,
  ToolPolicy,
} from "@getpaseo/protocol/agent-types";
import type { AgentMessage } from "@getpaseo/protocol/agent-message";
import type { AgentAttachment } from "@getpaseo/protocol/messages";
import type { PaseoToolCatalog } from "./tools/types.js";

export type {
  AgentOptionControl,
  AgentOptionSelectControl,
  AgentOptionToggleControl,
  AgentProviderNotice,
  AgentTaskItem,
};

export type AgentProvider = string;

export interface AgentMetadata {
  [key: string]: unknown;
}

/**
 * Stdio-based MCP server (spawns a subprocess).
 */
export interface McpStdioServerConfig {
  type: "stdio";
  command: string;
  args?: string[];
  env?: Record<string, string>;
  /**
   * When true, all tools from this server are always included in the prompt
   * and never deferred behind tool search. Honored by the Claude provider.
   */
  alwaysLoad?: boolean;
}

/**
 * HTTP-based MCP server.
 */
export interface McpHttpServerConfig {
  type: "http";
  url: string;
  headers?: Record<string, string>;
  /**
   * When true, all tools from this server are always included in the prompt
   * and never deferred behind tool search. Honored by the Claude provider.
   */
  alwaysLoad?: boolean;
}

/**
 * SSE-based MCP server (Server-Sent Events over HTTP).
 */
export interface McpSseServerConfig {
  type: "sse";
  url: string;
  headers?: Record<string, string>;
  /**
   * When true, all tools from this server are always included in the prompt
   * and never deferred behind tool search. Honored by the Claude provider.
   */
  alwaysLoad?: boolean;
}

/**
 * Canonical MCP server configuration.
 * Discriminated union by `type` field.
 * Each provider normalizes this to their expected format.
 */
export type McpServerConfig = McpStdioServerConfig | McpHttpServerConfig | McpSseServerConfig;

export interface AgentMode {
  id: string;
  label: string;
  description?: string;
  icon?: string;
  colorTier?: string;
  isUnattended?: boolean;
}

export type ProviderStatus = "ready" | "loading" | "error" | "unavailable";

export interface AgentModelDefinition {
  provider: AgentProvider;
  id: string;
  aliases?: string[];
  isSelectable?: boolean;
  label: string;
  description?: string;
  isDefault?: boolean;
  metadata?: AgentMetadata;
  contextWindowMaxTokens?: number;
  thinkingOptions?: AgentSelectOption[];
  defaultThinkingOptionId?: string;
}

export interface AgentSelectOption {
  id: string;
  label: string;
  description?: string;
  isDefault?: boolean;
  metadata?: AgentMetadata;
}

export function normalizeAgentModelDefinition(model: AgentModelDefinition): AgentModelDefinition {
  const defaultThinkingOptionId =
    model.defaultThinkingOptionId ?? model.thinkingOptions?.find((option) => option.isDefault)?.id;
  if (!defaultThinkingOptionId || defaultThinkingOptionId === model.defaultThinkingOptionId) {
    return model;
  }
  return { ...model, defaultThinkingOptionId };
}

export function filterSelectableAgentModels(
  models: AgentModelDefinition[] | undefined,
): AgentModelDefinition[] {
  return models?.filter((model) => model.isSelectable !== false) ?? [];
}

export interface ProviderSnapshotEntry {
  provider: AgentProvider;
  status: ProviderStatus;
  enabled: boolean;
  source?: "builtin" | "custom";
  error?: string;
  models?: AgentModelDefinition[];
  modes?: AgentMode[];
  fetchedAt?: string;
  label?: string;
  description?: string;
  iconSvg?: string;
  defaultModeId?: string | null;
}

export interface AgentCreateConfigParent {
  provider: AgentProvider;
  modeId: string | null;
  isUnattended: boolean;
}

export interface ResolveAgentCreateConfigInput {
  provider: AgentProvider;
  requestedMode: string | undefined;
  providerOptions: ProviderOptions | undefined;
  parent: AgentCreateConfigParent | null;
  unattended: boolean;
  availableModes: AgentMode[] | undefined;
}

export interface ResolveAgentCreateConfigResult {
  modeId: string | undefined;
  providerOptions: ProviderOptions | undefined;
}

export interface AgentCreateConfigUnattendedInput {
  modeId: string | null;
  config: AgentSessionConfig;
  controls?: AgentOptionControl[];
  availableModes: AgentMode[];
}

export interface AgentCapabilityFlags {
  [capability: string]: boolean | undefined;
  supportsStreaming: boolean;
  supportsNativeVoice?: boolean;
  supportsSessionPersistence: boolean;
  supportsSessionListing?: boolean;
  supportsDynamicModes: boolean;
  supportsMcpServers: boolean;
  supportsNativePaseoTools?: boolean;
  supportsReasoningStream: boolean;
  supportsToolInvocations: boolean;
  supportsRewindConversation?: boolean;
  /** Native rewind can remove the acknowledged latest prompt and its dependent answer. */
  supportsEditLatestUserMessage?: boolean;
  supportsOmitLatestAssistantResponse?: boolean;
  supportsSampleLatestAssistantAlternative?: boolean;
  supportsSampleLatestPostToolAnswer?: boolean;
  supportsAdoptNativeAssistantAlternative?: boolean;
  supportsRewindFiles?: boolean;
  supportsRewindBoth?: boolean;
}

export interface AgentPersistenceHandle {
  provider: AgentProvider;
  sessionId: string;
  /** Provider specific handle (Codex thread id, Claude resume token, etc). */
  nativeHandle?: string;
  metadata?: AgentMetadata;
}

export type AgentPromptContentBlock =
  | { type: "text"; text: string }
  | { type: "image"; data: string; mimeType: string }
  | AgentAttachment;

export type AgentPromptInput = string | AgentPromptContentBlock[];

export interface AgentRunOptions {
  outputSchema?: unknown;
  resumeFrom?: AgentPersistenceHandle;
  maxThinkingTokens?: number;
  clientMessageId?: string;
}

export interface AgentSteerOptions extends AgentRunOptions {
  /** Deny permissions that block this steer. An accepted steer must honor this contract. */
  clearPendingPermissions?: boolean;
}

// providerMessageId names the steered message in the provider's own history, when the provider
// mints one. Rewinding to the message needs it.
export type SteerResult =
  | { status: "accepted"; providerMessageId?: string }
  | { status: "unavailable" };

export interface SteerActiveTurnOptions extends AgentSteerOptions {
  expectedTurnId: string;
}

export interface AgentUsage {
  inputTokens?: number;
  cachedInputTokens?: number;
  outputTokens?: number;
  totalCostUsd?: number;
  contextWindowMaxTokens?: number;
  contextWindowUsedTokens?: number;
}

export const TOOL_CALL_ICON_NAMES = [
  "wrench",
  "square_terminal",
  "eye",
  "pencil",
  "search",
  "bot",
  "sparkles",
  "brain",
  "mic_vocal",
] as const;

export type ToolCallIconName = (typeof TOOL_CALL_ICON_NAMES)[number];

export type ToolCallDetail =
  | {
      type: "shell";
      command: string;
      cwd?: string;
      output?: string;
      exitCode?: number | null;
    }
  | {
      type: "read";
      filePath: string;
      content?: string;
      offset?: number;
      limit?: number;
    }
  | {
      type: "edit";
      filePath: string;
      oldString?: string;
      newString?: string;
      unifiedDiff?: string;
    }
  | {
      type: "write";
      filePath: string;
      content?: string;
    }
  | {
      type: "search";
      query: string;
      toolName?: "search" | "grep" | "glob" | "web_search";
      content?: string;
      filePaths?: string[];
      webResults?: Array<{
        title: string;
        url: string;
      }>;
      annotations?: string[];
      numFiles?: number;
      numMatches?: number;
      durationMs?: number;
      durationSeconds?: number;
      truncated?: boolean;
      mode?: "content" | "files_with_matches" | "count";
    }
  | {
      type: "fetch";
      url: string;
      prompt?: string;
      result?: string;
      code?: number;
      codeText?: string;
      bytes?: number;
      durationMs?: number;
    }
  | {
      type: "worktree_setup";
      worktreePath: string;
      branchName: string;
      log: string;
      commands: Array<{
        index: number;
        command: string;
        cwd: string;
        log: string;
        status: "running" | "completed" | "failed";
        exitCode: number | null;
        durationMs?: number;
      }>;
      truncated?: boolean;
    }
  | {
      type: "sub_agent";
      subAgentType?: string;
      description?: string;
      childSessionId?: string;
      // COMPAT(subagent-log): added in v0.14.1, remove after 2027-04-30. Apps before v0.14.1
      // require `log`; every producer sends it empty and carries the same tag. Optional here because
      // protocol timeline items, where `log` is optional, flow into this type.
      log?: string;
      actions?: Array<{
        index: number;
        toolName: string;
        summary?: string;
      }>;
    }
  | {
      type: "plain_text";
      label?: string;
      text?: string;
      icon?: ToolCallIconName;
    }
  | {
      type: "plan";
      text: string;
    }
  | {
      type: "unknown";
      input: unknown;
      output: unknown;
    };

interface ToolCallBase {
  [key: string]: unknown;
  type: "tool_call";
  callId: string;
  name: string;
  detail: ToolCallDetail;
  metadata?: Record<string, unknown>;
  /** Set when the row is a delivered agent message rather than a provider tool call. */
  agentMessage?: AgentMessage;
}

type ToolCallRunningTimelineItem = ToolCallBase & {
  status: "running";
  error: null;
};

type ToolCallCompletedTimelineItem = ToolCallBase & {
  status: "completed";
  error: null;
};

type ToolCallFailedTimelineItem = ToolCallBase & {
  status: "failed";
  error: unknown;
};

type ToolCallCanceledTimelineItem = ToolCallBase & {
  status: "canceled";
  error: null;
};

export type ToolCallTimelineItem =
  | ToolCallRunningTimelineItem
  | ToolCallCompletedTimelineItem
  | ToolCallFailedTimelineItem
  | ToolCallCanceledTimelineItem;

export interface CompactionTimelineItem {
  [key: string]: unknown;
  type: "compaction";
  status: "loading" | "completed";
  trigger?: "auto" | "manual";
  preTokens?: number;
  operationId?: string;
  outcome?: "succeeded" | "failed" | "canceled";
}

export interface PluginTimelineItem {
  type: "plugin";
  id: string;
  pluginId: string;
  kind: string;
  version: number;
  data: JsonValue;
}

export type AgentTimelineItem =
  | {
      type: "user_message";
      avatarGesture?: AvatarGestureAudit;
      avatarAction?: AvatarActionAudit;
      voiceCallId?: string;
      source?: string;
      confirmedPlainUserText?: true;
      leadReaction?: LeadMessageReaction;
      text: string;
      messageId?: string;
      clientMessageId?: string;
    }
  | {
      type: "assistant_message";
      voiceCallId?: string;
      source?: string;
      text: string;
      messageId?: string;
    }
  | { type: "reasoning"; text: string }
  | ToolCallTimelineItem
  | { type: "todo"; items: AgentTaskItem[] }
  | { type: "error"; message: string }
  | {
      type: "notification";
      voiceCallId?: string;
      level: "info" | "warning" | "error";
      message: string;
    }
  | CompactionTimelineItem
  | PluginTimelineItem;

export type AgentStreamEvent =
  | { type: "thread_started"; sessionId: string; provider: AgentProvider }
  | { type: "turn_started"; provider: AgentProvider; turnId?: string }
  | { type: "turn_completed"; provider: AgentProvider; usage?: AgentUsage; turnId?: string }
  | {
      type: "usage_updated";
      provider: AgentProvider;
      usage: AgentUsage;
      contextReset?: boolean;
      turnId?: string;
    }
  | {
      type: "mode_changed";
      provider: AgentProvider;
      currentModeId: string | null;
      availableModes: AgentMode[];
    }
  | { type: "model_changed"; provider: AgentProvider; runtimeInfo: AgentRuntimeInfo }
  | {
      type: "thinking_option_changed";
      provider: AgentProvider;
      thinkingOptionId: string | null;
    }
  /**
   * The provider changed options on its own: after `createSession`/`resumeSession` or
   * `applyOptions` it ended up different from what it was given, or later it changed a setting
   * itself. The daemon stores the patch and forwards it; it does not undo it. `null` removes the
   * agent's own value. Only for changes that happen on the provider's own initiative: the result
   * of opening goes in `openOptionsPatch` and the result of `applyOptions` is its return value.
   */
  | { type: "options_changed"; provider: AgentProvider; patch: Record<string, unknown> }
  | {
      type: "turn_failed";
      provider: AgentProvider;
      error: string;
      code?: string;
      diagnostic?: string;
      turnId?: string;
    }
  | { type: "turn_canceled"; provider: AgentProvider; reason: string; turnId?: string }
  | {
      type: "timeline";
      item: AgentTimelineItem;
      provider: AgentProvider;
      turnId?: string;
      timestamp?: string;
    }
  | {
      type: "permission_requested";
      provider: AgentProvider;
      request: AgentPermissionRequest;
      turnId?: string;
    }
  | {
      type: "permission_resolved";
      provider: AgentProvider;
      requestId: string;
      resolution: AgentPermissionResponse;
      turnId?: string;
    }
  | {
      type: "attention_required";
      provider: AgentProvider;
      reason: "finished" | "error" | "permission";
      timestamp: string;
    }
  | {
      type: "provider_subagent";
      provider: AgentProvider;
      event: import("./provider-subagents/store.js").ProviderSubagentInputEvent;
    }
  | {
      /** Full replacement of the agent's live background work (shells, monitors…). */
      type: "background_work";
      provider: AgentProvider;
      items: import("./background-work/index.js").AgentBackgroundWorkInput[] | null;
    };

export function getAgentStreamEventTurnId(event: AgentStreamEvent): string | undefined {
  return "turnId" in event ? event.turnId : undefined;
}

export type AgentPermissionRequestKind = "tool" | "plan" | "question" | "mode" | "other";

export type AgentPermissionUpdate = AgentMetadata;

export interface AgentPermissionAction {
  id: string;
  label: string;
  behavior: "allow" | "deny";
  variant?: "primary" | "secondary" | "danger";
  intent?: "implement" | "implement_resume" | "dismiss";
}

export interface AgentPermissionRequest {
  id: string;
  provider: AgentProvider;
  name: string;
  kind: AgentPermissionRequestKind;
  title?: string;
  description?: string;
  input?: AgentMetadata;
  detail?: ToolCallDetail;
  suggestions?: AgentPermissionUpdate[];
  actions?: AgentPermissionAction[];
  metadata?: AgentMetadata;
}

export type AgentPermissionResponse =
  | {
      behavior: "allow";
      selectedActionId?: string;
      updatedInput?: AgentMetadata;
      updatedPermissions?: AgentPermissionUpdate[];
    }
  | {
      behavior: "deny";
      selectedActionId?: string;
      message?: string;
      interrupt?: boolean;
    };

export interface AgentRunResult {
  sessionId: string;
  finalText: string;
  usage?: AgentUsage;
  timeline: AgentTimelineItem[];
  canceled?: boolean;
}

export interface AgentRuntimeInfo {
  provider: AgentProvider;
  sessionId: string | null;
  model?: string | null;
  thinkingOptionId?: string | null;
  modeId?: string | null;
  extra?: AgentMetadata;
}

export type AgentSlashCommandKind = "command" | "skill";

/**
 * Represents a slash command available in an agent session.
 * Commands are executed by sending them as prompts with / prefix.
 */
export interface AgentSlashCommand {
  name: string;
  description: string;
  argumentHint: string;
  kind?: AgentSlashCommandKind;
}

export interface ListImportableSessionsOptions {
  providerOptions?: ProviderOptions;
  limit?: number;
  /** Optional case-insensitive descriptor search text. */
  query?: string;
  /**
   * Maximum number of cheap persisted-session candidates to inspect before
   * applying the result limit. Providers must cap this at 500.
   */
  scanLimit?: number;
  /**
   * Optional cwd hint. Providers that can cheaply pre-filter importable
   * sessions by working directory should do so before doing expensive work.
   */
  cwd?: string;
}

export interface ImportableProviderSession {
  providerHandleId: string;
  cwd: string;
  title: string | null;
  firstPromptPreview: string | null;
  lastPromptPreview: string | null;
  lastActivityAt: Date;
}

export interface ImportProviderSessionInput {
  providerHandleId: string;
  cwd: string;
}

export interface ImportProviderSessionContext {
  config: AgentSessionConfig;
  storedConfig: AgentSessionConfig;
  launchContext?: AgentLaunchContext;
}

export interface ImportedTimelineEntry {
  item: AgentTimelineItem;
  timestamp?: string;
}

export interface ImportedProviderSession {
  session: AgentSession;
  config: AgentSessionConfig;
  persistence: AgentPersistenceHandle;
  timeline: ImportedTimelineEntry[];
  providerSubagentEvents?: Extract<AgentStreamEvent, { type: "provider_subagent" }>[];
}

export interface AgentSessionConfig {
  provider: AgentProvider;
  cwd: string;
  /**
   * Provider-agnostic system/developer instruction string.
   * Mapped by each provider to its native instruction field.
   */
  systemPrompt?: string;
  /**
   * Daemon-level instructions appended at runtime. This is deliberately not
   * persisted into agent config so daemon setting changes apply cleanly.
   */
  daemonAppendSystemPrompt?: string;
  /** Runtime-only host instruction profile; never persisted or accepted from the wire. */
  instructionProfile?: "paseo-lead";
  /** Host-only: the historical working path when a native conversation resumes in a safe local directory. */
  detachedLeadProjectCwd?: string;
  modeId?: string;
  model?: string;
  thinkingOptionId?: string;
  title?: string | null;
  providerOptions?: ProviderOptions;
  toolPolicy?: ToolPolicy;
  mcpServers?: Record<string, McpServerConfig>;
  /**
   * Internal agents are hidden from listings and don't trigger notifications.
   * They are used for ephemeral system tasks like commit/PR generation.
   */
  internal?: boolean;
}

/** Backend-owned room image copies; runtime-only, never accepted from the wire. */
export interface AgentImageStore {
  materialize(image: { data: string; mimeType: string | null }): Promise<{ path: string }>;
  resolvePath(source: string): Promise<string>;
}

export interface AgentLaunchContext {
  images?: AgentImageStore;
  /** Launch-only plugin MCP servers and their owners; never persisted. */
  mcpServers?: Record<string, McpServerConfig>;
  mcpServerOwners?: Record<string, string>;
  agentId?: string;
  env?: Record<string, string>;
  /**
   * Runtime-only internal Paseo tools. This must never be persisted into
   * AgentSessionConfig; providers may adapt it to their native tool surface.
   */
  paseoTools?: PaseoToolCatalog;
}

export interface AgentCreateSessionOptions {
  /**
   * Whether the provider should leave a durable native session behind.
   * Defaults to true. Providers that cannot honor false should no-op.
   */
  persistSession?: boolean;
  /**
   * Model ids added by provider configuration (`models` / `additionalModels`).
   * Providers that validate against runtime-advertised models must accept these.
   */
  configuredModelIds?: readonly string[];
}

/** What a resumed session is for: driving the agent, or reading what it already did. */
export type AgentResumePurpose = "interactive" | "history";

/** Runtime-only intent for a persisted-session resume. Never persist this option. */
export interface AgentResumeSessionOptions {
  /** Defaults to interactive. History loading may be read-only for archived native sessions. */
  purpose?: AgentResumePurpose;
  /** See AgentCreateSessionOptions.configuredModelIds. */
  configuredModelIds?: readonly string[];
}

/**
 * Returned by respondToPermission when the permission resolution requires
 * a follow-up turn (e.g. Codex plan approval → implementation).
 */
export interface AgentPermissionResult {
  followUpPrompt?: AgentPromptInput;
}

export interface AgentUsageSession {
  provider: string;
  model?: string;
  env: Record<string, string>;
  sessionKey: string;
}

export interface LatestPlainAssistantTarget {
  assistantMessageId: string;
  userProviderMessageId: string;
  userMessageId: string;
  userText: string;
}

export interface LatestPostToolAssistantTarget extends LatestPlainAssistantTarget {
  additionalUserInputs?: readonly { providerMessageId: string; text: string }[];
}

export interface LatestAssistantAlternativeInput extends LatestPostToolAssistantTarget {
  signal: AbortSignal;
  postTool?: true;
}

export interface LatestAssistantAlternative {
  text: string;
  model: string;
  sourceContextFingerprint?: string;
  /** Native providers that cannot insert selected text may offer a verified complete fork. */
  nativeCandidate?: {
    /** Re-prove exact provider authority, source head and owned branch before swapping the handle. */
    adopt(): Promise<void>;
    /** Idempotent; must never remove the original, an adopted branch, or any uncertain branch. */
    discard(): Promise<void>;
  };
}

export interface ProjectRetrospectiveRequest {
  evidence: readonly { id: string; kind: string; text: string }[];
  memory: readonly string[];
  signal: AbortSignal;
}

export interface ProjectRetrospectiveProposal {
  lesson: string;
  evidenceIds: string[];
}

export interface AgentSession {
  /** No-tool proposal lane; never starts or steers the provider conversation. */
  proposeProjectRetrospective?(
    request: ProjectRetrospectiveRequest,
  ): Promise<ProjectRetrospectiveProposal | null>;
  /** Purpose-owned response lane; never starts or steers this session's work turn. */
  reactToAvatar?(request: AvatarReactionRequest): Promise<AvatarReactionResult>;
  listNativeVoices?(): Promise<string[]>;
  startNativeVoice?(
    offerSdp: string,
    emit: (event: NativeVoiceEvent) => void,
    voice?: string,
  ): Promise<NativeVoiceConnection>;
  usageSession?(): AgentUsageSession | null;
  readonly provider: AgentProvider;
  readonly id: string | null;
  readonly capabilities: AgentCapabilityFlags;
  /** Composer controls over top-level option keys. Values come from the agent's effective options. */
  readonly controls?: AgentOptionControl[];
  /**
   * How the session ended up different from the options it was opened with, as a patch (`null`
   * removes a key). Set by the time `createSession`/`resumeSession` resolves; the daemon stores it
   * before the agent is published.
   */
  readonly openOptionsPatch?: Record<string, unknown>;
  /** New provider-owned rows to commit on registration. streamHistory must also
   * replay them at their original timestamps; restored sessions omit old rows. */
  readonly initialTimeline?: ImportedTimelineEntry[];
  run(prompt: AgentPromptInput, options?: AgentRunOptions): Promise<AgentRunResult>;
  /** Returns an ID unique across the agent lifetime, including resumed sessions and daemon restarts. */
  startTurn(prompt: AgentPromptInput, options?: AgentRunOptions): Promise<{ turnId: string }>;
  steerActiveTurn?(prompt: AgentPromptInput, options: SteerActiveTurnOptions): Promise<SteerResult>;
  subscribe(callback: (event: AgentStreamEvent) => void): () => void;
  streamHistory(): AsyncGenerator<AgentStreamEvent>;
  getRuntimeInfo(): Promise<AgentRuntimeInfo>;
  getAvailableModes(): Promise<AgentMode[]>;
  getCurrentMode(): Promise<string | null>;
  setMode(modeId: string): Promise<void | AgentProviderNotice>;
  getPendingPermissions(): AgentPermissionRequest[];
  respondToPermission(
    requestId: string,
    response: AgentPermissionResponse,
  ): Promise<AgentPermissionResult | void>;
  /** Null until a new provider process could resume this session; see docs/providers.md. */
  describePersistence(): AgentPersistenceHandle | null;
  /**
   * Resolve once every foreground turn that predates this call can no longer run or become active.
   * Calling while already idle is a successful no-op. Reject only when foreground ownership is
   * still uncertain.
   */
  interrupt(): Promise<void>;
  /** Recheck installed-update ownership immediately before the native interrupt. */
  interruptForInstalledUpdate?(assertCurrent: () => void): Promise<void>;
  /** Stop one currently owned background item and wait for provider confirmation. */
  stopBackgroundWork?(id: string): Promise<void>;
  /** True only when releasing this runtime loses no background work or pending replies.
   * An optional additional veto: missing methods use daemon baseline eligibility;
   * implemented checks that reject or return false keep the runtime resident. */
  canStopRuntime?(): Promise<boolean>;
  /** Verified installed update only, after ingress fences and foreground cancellation. */
  drainBackgroundForInstalledUpdate?(
    expected: AgentPersistenceHandle,
    assertCurrent: () => void,
  ): Promise<"ready" | "blocked">;
  /** Wait only for already-dispatched provider cleanup after the verified update interrupt. */
  waitForInstalledUpdateInterrupt?(): Promise<void>;
  /** Verified installed-update caller only. Discards just the identified
   * application-local proposal; not a permission response or provider request. */
  discardLeadPlanForInstalledUpdate?(requestId: string): boolean;
  peekLeadPlanForInstalledUpdate?(): string | null;
  /** Read-only proof these exact pending replies are recoverable from the incumbent snapshot. */
  getInstalledUpdateRestartablePermissionIds?(
    persisted: AgentPersistenceHandle | null,
  ): readonly string[];
  /** Typed native evidence for installed update feedback; no command text. */
  probeRuntimeStop?(
    persisted?: AgentPersistenceHandle | null,
  ): Promise<
    "ready" | "codex_background_command" | "runtime_settling" | "approval_pending" | "unknown"
  >;
  /** Release live runtime resources without archiving or deleting the durable native session. */
  close(): Promise<void>;
  listCommands?(): Promise<AgentSlashCommand[]>;
  /** A returned model is the effective selection committed by this mutation.
   * Returning void means the requested selection was accepted. No status read is required. */
  setModel?(modelId: string | null): Promise<void | { model: string | null }>;
  setThinkingOption?(thinkingOptionId: string | null): Promise<void | AgentProviderNotice>;
  /**
   * Apply an options patch. `options` holds only the keys the patch touches, resolved against
   * the `config.json` defaults; `null` means nothing is set for the key, so return it to the
   * session's own default if that can be done. Leave every other setting alone. Throw to reject a
   * value, or a key the running session cannot apply (one the provider reads only when it
   * opens): the daemon stores the patch only when this resolves, so a stored option always
   * describes what runs, and the call is all-or-nothing.
   * Emit nothing from here. Return the options the session ended up with when they differ from
   * the request (a patch, `null` removes a key), for example a value it kept because it could not
   * be reverted; the daemon stores it together with the patch. When a throw leaves the session's
   * state moved anyway, report the moved values once as `options_changed` after the call has
   * ended, so the stored options still match what runs.
   */
  applyOptions?(options: ProviderOptions): Promise<Record<string, unknown> | void>;
  editLatestPostToolAnswer?(
    input: LatestPostToolAssistantTarget & {
      replacement?: string;
      assertAuthorized?: () => void;
      commitBinding?: (handle: AgentPersistenceHandle) => Promise<void>;
      expectedContextFingerprint?: string;
    },
  ): Promise<void>;
  omitLatestAssistantResponse?(
    input: LatestPlainAssistantTarget & { replacement?: string },
  ): Promise<void>;
  /**
   * Provider-native, read-only alternative for an exact finished plain turn.
   * Uses this session's configured provider and account without a second credential.
   * Never runs a work turn, dispatches tools, or mutates the original conversation.
   * Report unsupported if those guarantees or target provenance cannot be established.
   */
  sampleLatestAssistantAlternative?(
    input: LatestAssistantAlternativeInput,
  ): Promise<LatestAssistantAlternative>;
  revertConversation?(input: { messageId: string }): Promise<void>;
  revertFiles?(input: { messageId: string }): Promise<void>;
  revertBoth?(input: { messageId: string }): Promise<void>;
  /**
   * Out-of-band prompt handler. When non-null, the manager runs the returned
   * handler instead of allocating a turn. The handler emits stream events
   * directly via the provided `emit` callback, which routes through the
   * manager's persistence + broadcast pipeline. The active foreground turn
   * (if any) is left untouched, so this is how mid-turn side-effect commands
   * (e.g. /goal pause) reach the provider without canceling the running turn.
   */
  /** Resolves only once native compaction has settled, not on request acknowledgement. */
  runManagedCompaction?(): Promise<void>;
  /** Confirms the native automatic compaction setting is enabled. */
  canRunAutomaticCompaction?(): Promise<boolean>;
  tryHandleOutOfBand?(prompt: AgentPromptInput): {
    run(ctx: { emit: (event: AgentStreamEvent) => void }): Promise<void>;
  } | null;
}

export type FetchCatalogOptions = { providerOptions?: ProviderOptions } & (
  | {
      scope: "global";
      force: boolean;
    }
  | {
      scope: "workspace";
      cwd: string;
      force: boolean;
    }
);

export interface ProviderRefreshContext {
  readonly signal: AbortSignal;
  /** Track an upstream operation so timeout errors identify the work still pending. */
  runActivity<T>(name: string, operation: () => Promise<T>): Promise<T>;
}

export interface ProviderCatalog {
  models: AgentModelDefinition[];
  modes: AgentMode[];
  defaultModeId?: string | null;
}

export interface ResolveAgentDefaultModeInput {
  config: AgentSessionConfig;
  env?: Record<string, string>;
  signal?: AbortSignal;
}

export interface AgentDraftControls {
  controls: AgentOptionControl[];
  options: ProviderOptions;
}

export interface AgentClient {
  readOriginalLeadHistory?(
    handle: AgentPersistenceHandle,
    options: { allowSourceRoot: boolean },
  ): Promise<import("./providers/codex/original-thread-history.js").OriginalCodexHistory>;
  readonly provider: AgentProvider;
  readonly capabilities: AgentCapabilityFlags;
  /** Optional read-only recovery of an exact native context measurement. Must never start a session. */
  readPersistedSessionContext?(options: {
    sessionId: string;
    cwd: string;
    model: string;
    env?: Record<string, string>;
  }): Promise<AgentUsage | undefined>;
  /** A named account explicitly fixed by this provider or its launch environment. */
  hasExplicitAccountProfile?(env?: Record<string, string>): boolean;
  /** Native capability to inspect an isolated profile for routing, without sending a turn. */
  accountProfileUsageScope?(input: {
    profile: string;
    config: AgentSessionConfig;
    env?: Record<string, string>;
  }): Promise<(Omit<AgentUsageSession, "sessionKey"> & { sourceId: string }) | null>;
  /** A configured subscription route that can be inspected without starting a session. */
  configuredUsageScope?(options: {
    model?: string;
    env?: Record<string, string>;
    metadata?: Record<string, unknown>;
  }): Omit<AgentUsageSession, "sessionKey"> | null;
  /**
   * Create the agent with `config.providerOptions` (defaults already merged in). Emit nothing
   * about options while creating. If the agent ended up different from the options, say so in the
   * session's `openOptionsPatch`.
   */
  createSession(
    config: AgentSessionConfig,
    launchContext?: AgentLaunchContext,
    options?: AgentCreateSessionOptions,
  ): Promise<AgentSession>;
  /** Same contract as `createSession`: open with the options, report any difference in `openOptionsPatch`. */
  resumeSession(
    handle: AgentPersistenceHandle,
    overrides?: Partial<AgentSessionConfig>,
    launchContext?: AgentLaunchContext,
    options?: AgentResumeSessionOptions,
  ): Promise<AgentSession>;
  /** Equal keys share availability and catalogue discovery within this configured client.
   * Include the execution environment and effective configuration; omit to use target identity.
   * force must not affect identity. Resolve before every cache lookup. */
  getCatalogCacheKey?(options: FetchCatalogOptions): Promise<string | undefined>;
  /**
   * Discover models and modes together. Implementations may use one upstream
   * process, separate upstream calls, static modes, or private helpers; callers
   * outside the provider do not get separate runtime model/mode probes.
   * The registry is responsible for merging configured model overrides.
   * ProviderSnapshotManager supplies a shared context. Providers must pass its
   * signal downstream and finish resource cleanup before rejecting on abort.
   */
  fetchCatalog(
    options: FetchCatalogOptions,
    context?: ProviderRefreshContext,
  ): Promise<ProviderCatalog>;
  /** Apply provider-owned defaults to a model supplied through provider configuration. */
  resolveConfiguredModel?(model: AgentModelDefinition): AgentModelDefinition;
  resolveDefaultModeId?(input: ResolveAgentDefaultModeInput): Promise<string | undefined>;
  resolveCreateConfig?(input: ResolveAgentCreateConfigInput): ResolveAgentCreateConfigResult;
  isCreateConfigUnattended?(input: AgentCreateConfigUnattendedInput): boolean;
  listCommands?(config: AgentSessionConfig): Promise<AgentSlashCommand[]>;
  /**
   * The controls of a draft, with the options a session opened from `config` would run with:
   * `config.providerOptions` (defaults already merged in) plus what the provider resolves
   * natively for the ones nobody set.
   */
  listControls?(config: AgentSessionConfig): Promise<AgentDraftControls>;
  /** Effective options: provider defaults from `config.json` deep-merged with the agent's own. */
  effectiveOptions?(own: ProviderOptions | undefined): ProviderOptions;
  listImportableSessions?(
    options?: ListImportableSessionsOptions,
  ): Promise<ImportableProviderSession[]>;
  importSession?(
    input: ImportProviderSessionInput,
    context: ImportProviderSessionContext,
  ): Promise<ImportedProviderSession>;
  /**
   * Check availability in the catalogue target when supplied (CLI binary is installed).
   * Returns true if available, false otherwise.
   */
  isAvailable(signal?: AbortSignal, options?: FetchCatalogOptions): Promise<boolean>;
  getDiagnostic?(): Promise<{ diagnostic: string }>;
  /**
   * Archive a durable native session (best-effort). Runtime release belongs to AgentSession.close().
   * Called when Paseo archives an agent so the provider's own UI reflects the same state.
   */
  archiveNativeSession?(handle: AgentPersistenceHandle): Promise<void>;
  /** Provider-specific exact descendants from persisted history, without resuming the conversation. */
  inspectNativeTaskDeletion?(
    handle: AgentPersistenceHandle,
    context: { cwd: string; env?: Record<string, string> },
  ): Promise<string[]>;
  /** Permanent provider deletion. Errors must propagate; never substitute archive. */
  deleteNativeSession?(
    handle: AgentPersistenceHandle,
    context?: {
      env?: Record<string, string>;
      cwd?: string;
      task?: { cwd: string; validateDescendants(ids: string[]): Promise<void> };
    },
  ): Promise<void>;
  /**
   * Unarchive a durable native session in the provider.
   * Called before Paseo clears its archived flag so provider resume can succeed.
   */
  unarchiveNativeSession?(handle: AgentPersistenceHandle): Promise<void>;
  /**
   * Release any provider-owned resources held by this client (background
   * processes, sockets, cached subprocesses, etc.). Called when the daemon
   * shuts down. Must be idempotent.
   */
  shutdown?(): Promise<void>;
}
