import type { AgentPermissionResponse, AgentStreamEvent } from "../agent-sdk-types.js";
import type { JsonValue } from "@getpaseo/protocol/agent-types";
import { parentAddressLabels } from "@getpaseo/protocol/agent-labels";
import type { AgentActiveTurnBehavior, AgentSnapshotPayload } from "@getpaseo/protocol/messages";
import { createHash, randomUUID } from "node:crypto";
import { posix, win32 } from "node:path";
import { z } from "zod";
import {
  DaemonClient,
  DaemonConnectionError,
  type FetchAgentsEntry,
  type FetchWorkspacesEntry,
  type WaitForFinishResult,
} from "@getpaseo/client/internal/daemon-client";
import type { DaemonTransportFactory } from "@getpaseo/client/internal/daemon-client-transport-types";
import type { HostDirectory } from "@getpaseo/protocol/hosts";
import { OWNER_PERMISSIONS, type DaemonPermission } from "../../authorization/index.js";
import type { ConnectedHosts } from "../../connected-hosts/index.js";
import { fitsInlineRead } from "../mcp-inline-read-pages.js";
import { addModelVisibleStructuredContent } from "../tools/paseo-tool-serialization.js";
import { resolveRequiredProviderModel } from "../mcp-shared.js";
import { resolveAgentListActivityTime } from "../agent-projections.js";
import {
  selectCompatAgentMcpList,
  selectCompatWorkspaceMcpList,
  toAgentMcpListItem,
  toWorkspaceMcpInspectPayload,
  toWorkspaceMcpListItem,
  type AgentDiscoveryItem,
  type WorkspaceDiscoveryItem,
} from "../discovery-projections.js";
import { summarizeAgentActivity } from "../activity-curator.js";
import {
  inheritAgentBackground,
  inheritWorkspaceBackground,
  type BackgroundCaller,
} from "../create-agent/intent.js";
import { applyRecordPatch } from "../../record-patch.js";
import {
  PaseoToolInputError,
  type PaseoToolExecutionContext,
  type PaseoToolResult,
} from "../tools/types.js";
import type { AgentCallerPolicy } from "../agent-caller-policy.js";
import {
  allowsProjectWorker,
  requestsProjectWorkerMode,
  projectReviewLabels,
  PROJECT_WORKER_MODE,
} from "../project-worker-delegation.js";
import { TOP_LEVEL_QUEUED_PROMPT_GUIDANCE } from "../agent-messages/guidance.js";

export class HostOperationRejectedError extends Error {
  readonly code: unknown;
  constructor(error: unknown) {
    super(error instanceof Error ? error.message : String(error), {
      cause: error,
    });
    this.name = "HostOperationRejectedError";
    this.code = error instanceof Error && "code" in error ? error.code : undefined;
  }
}
function isAmbiguousPromptFailure(error: unknown): boolean {
  if (error instanceof DaemonConnectionError) return true;
  return error instanceof Error && error.message.startsWith("Timeout waiting for message");
}
export interface HostOperationContext extends PaseoToolExecutionContext {
  beforeRemotePromptSend?: (resolvedAgentId: string) => Promise<void>;
  requireOwnerProjectWorker?: boolean;
}
export type HostOperation = (
  input: Record<string, unknown>,
  context: HostOperationContext,
) => Promise<PaseoToolResult>;
export interface HostOperations {
  createAgent: HostOperation;
  createProjectLead: HostOperation;
  createWorkspace: HostOperation;
  listWorkspaces: HostOperation;
  listTerminals: HostOperation;
  listWorkspaceScripts: HostOperation;
  inspectWorkspace: HostOperation;
  updateWorkspace: HostOperation;
  sendPrompt: HostOperation;
  getStatus: HostOperation;
  getActivity: HostOperation;
  listAgents: HostOperation;
  updateAgent: HostOperation;
  reviewPermission?: HostOperation;
  archiveAgent?: HostOperation;
}
/** Connection authority at the host boundary, independent of child lifecycle. */
export class HostObservationError extends Error {
  constructor(
    readonly reason: "connecting" | "unreachable" | "removed",
    cause?: unknown,
  ) {
    super(`Host observation ${reason}`, { cause });
    this.name = "HostObservationError";
  }
}
export interface HostObservation {
  wait(agentId: string, signal: AbortSignal): Promise<WaitForFinishResult>;
  observe(
    agentId: string,
    handler: (
      snapshot: AgentSnapshotPayload | null,
      event?: AgentStreamEvent,
      lastMessage?: string | null,
    ) => void,
    signal: AbortSignal,
    onError: (error: unknown) => void,
  ): Promise<() => Promise<void>>;
}
export interface ToolHosts {
  directory(): Promise<HostDirectory>;
  useConfidential?<T>(
    serverId: string,
    action: (client: DaemonClient) => Promise<T>,
    signal?: AbortSignal,
    permissions?: readonly DaemonPermission[],
  ): Promise<T>;
  use<T>(
    serverId: string,
    action: (client: DaemonClient) => Promise<T>,
    signal?: AbortSignal,
    permissions?: readonly DaemonPermission[],
  ): Promise<T>;
}

/** Daemon MCP has the daemon's authority, bounded by the destination's admission of its link. */
export async function updateRemoteAgentModel(
  client: DaemonClient,
  parsed: { agentId: string; workspaceId: string; settings: { model: string } },
  assertManager?: () => Promise<void>,
) {
  const before = (await client.fetchAgent(parsed.agentId))?.agent;
  if (!before || before.id !== parsed.agentId || before.workspaceId !== parsed.workspaceId) {
    throw new Error("The agent could not be verified in the destination workspace.");
  }
  const { models = [], error } = await client.listProviderModels(before.provider, {
    cwd: before.cwd,
  });
  if (error) throw new Error(error);
  const model =
    models.find((entry) => entry.isSelectable !== false && entry.id === parsed.settings.model) ??
    models.find(
      (entry) => entry.isSelectable !== false && entry.aliases?.includes(parsed.settings.model),
    );
  if (!model) {
    throw new Error(
      `Model '${parsed.settings.model}' is not selectable for '${before.provider}' on this host.`,
    );
  }
  // The existing destination RPC applies the change to the same provider session.
  // It neither sends a prompt nor starts a replacement agent.
  await assertManager?.();
  if (before.model !== model.id)
    await client.setAgentModel(before.id, model.id, {
      expectedProvider: before.provider,
    });
  const after = (await client.fetchAgent(before.id))?.agent;
  if (
    !after ||
    after.provider !== before.provider ||
    after.workspaceId !== before.workspaceId ||
    (before.persistence && after.persistence?.sessionId !== before.persistence.sessionId) ||
    after.model !== model.id
  ) {
    throw new Error(
      "Model change could not be verified in the same session. Check its current model before retrying.",
    );
  }
  return {
    success: true,
    agentId: after.id,
    provider: after.provider,
    model: after.model,
  };
}

function assertIdleSwitchTarget(before: AgentSnapshotPayload, current?: AgentSnapshotPayload) {
  if (
    !current ||
    current.id !== before.id ||
    current.workspaceId !== before.workspaceId ||
    current.provider !== before.provider ||
    current.archivedAt ||
    current.internal ||
    current.background ||
    current.activeTurn ||
    current.nextTurnPending ||
    current.status === "running" ||
    current.pendingPermissions.length
  )
    throw Error(
      "Remote session changed, is busy or needs approval. Check its state before switching.",
    );
}

/** Same authenticated host RPC as a desktop handoff. Do not queue or retry a handoff. */
export async function switchManagedRemoteProvider(
  client: DaemonClient,
  before: AgentSnapshotPayload,
  provider: AgentSnapshotPayload["provider"],
  model: string,
  text: string,
  assertManager: () => Promise<void>,
) {
  const catalog = await client.listProviderModels(provider, {
    cwd: before.cwd,
  });
  if (catalog.error) throw Error(catalog.error);
  const selected = catalog.models?.find(
    (entry) =>
      entry.isSelectable !== false && (entry.id === model || entry.aliases?.includes(model)),
  );
  if (!selected) throw Error("The requested model is not selectable on the destination provider.");
  assertIdleSwitchTarget(before, (await client.fetchAgent(before.id))?.agent);
  await assertManager();
  const result = await client.switchAgentProvider(before.id, {
    provider,
    model: selected.id,
    text,
  });
  const after = result.agent ?? (await client.fetchAgent(before.id))?.agent;
  if (
    result.deliveryStatus === "queued" ||
    after?.id !== before.id ||
    after.workspaceId !== before.workspaceId ||
    after.provider !== provider ||
    after.model !== selected.id
  )
    throw Error("Handoff submitted but not confirmed. Inspect the target session before retrying.");
  return { agentId: after.id, provider, model: selected.id };
}

// A creation normally survives a disconnect until the client reconnects.
// MCP routes are single-use and replaying a creation could duplicate it.
class RoutedToolClient extends DaemonClient {
  private resolveLoss!: (error: DaemonConnectionError) => void;
  private readonly loss = new Promise<DaemonConnectionError>((resolve) => {
    this.resolveLoss = resolve;
  });

  disconnectRoute(message: string) {
    this.resolveLoss(new DaemonConnectionError(message, "DAEMON_CONNECTION_LOST"));
  }

  private async untilDisconnected<T>(creation: Promise<T>): Promise<T> {
    const result = await Promise.race([creation, this.loss]);
    if (result instanceof DaemonConnectionError) throw result;
    return result;
  }

  override createAgent(...args: Parameters<DaemonClient["createAgent"]>) {
    return this.untilDisconnected(super.createAgent(...args));
  }

  override createWorkspace(...args: Parameters<DaemonClient["createWorkspace"]>) {
    return this.untilDisconnected(super.createWorkspace(...args));
  }
}

/**
 * Routes MCP tool calls to connected hosts with the caller's authority. The destination then
 * bounds it further by its admission of the link. Agent MCP holds every permission; MCP Server
 * passes the permissions of the caller's credential (or default permissions when auth is off).
 */
export function createToolHosts(
  hosts: Pick<ConnectedHosts, "list" | "openRoute">,
  granted: readonly DaemonPermission[] = OWNER_PERMISSIONS,
): ToolHosts {
  async function use<T>(
    serverId: string,
    action: (client: DaemonClient) => Promise<T>,
    signal: AbortSignal | undefined,
    requireConfidential: boolean,
    permissions: readonly DaemonPermission[] = granted,
  ): Promise<T> {
    const lifetime = new AbortController();
    let routeFailure: unknown;
    const transportFactory: DaemonTransportFactory = () => {
      const opens = new Set<() => void>();
      const closes = new Set<(event?: unknown) => void>();
      const errors = new Set<(event: unknown) => void>();
      const messages = new Set<(data: unknown, binary: boolean) => void>();
      let closed = false;
      let route: Awaited<ReturnType<ConnectedHosts["openRoute"]>> | undefined;
      void hosts
        .openRoute({
          serverId,
          scopeId: randomUUID(),
          requireConfidential,
          sourceId: "mcp",
          originSessionId: "mcp",
          permissions: permissions.filter((permission) => granted.includes(permission)),
          signal: signal ? AbortSignal.any([lifetime.signal, signal]) : lifetime.signal,
          frame: (data) => {
            for (const listener of messages) listener(data, typeof data !== "string");
          },
          ended: (code, message) => {
            client.disconnectRoute(message);
            for (const listener of errors)
              listener(Object.assign(new Error(message), { code, serverId }));
            for (const listener of closes) listener();
          },
        })
        .then((opened) => {
          route = opened;
          if (closed) opened.close();
          else for (const listener of opens) listener();
          return undefined;
        })
        .catch((error) => {
          routeFailure = error;
          for (const listener of errors) listener(error);
          for (const listener of closes) listener(error);
        });
      return {
        send: (data) => {
          if (!route) throw new Error("Host route is not open");
          try {
            route.send(data instanceof ArrayBuffer ? new Uint8Array(data) : data);
          } catch (error) {
            if (
              error instanceof Error &&
              "code" in error &&
              (error.code === "DAEMON_CONNECTION_LOST" || error.code === "host_offline")
            ) {
              client.disconnectRoute(error.message);
            }
            throw error;
          }
        },
        close: () => {
          closed = true;
          route?.close();
        },
        onOpen: (listener) => {
          opens.add(listener);
          return () => opens.delete(listener);
        },
        onClose: (listener) => {
          closes.add(listener);
          return () => closes.delete(listener);
        },
        onError: (listener) => {
          errors.add(listener);
          return () => errors.delete(listener);
        },
        onMessage: (listener) => {
          messages.add(listener);
          return () => messages.delete(listener);
        },
      };
    };
    const client = new RoutedToolClient({
      url: "ws://host-route/ws",
      clientId: randomUUID(),
      transportFactory,
      reconnect: { enabled: false },
    });
    const stop = () => void client.close();
    signal?.addEventListener("abort", stop, { once: true });
    try {
      signal?.throwIfAborted();
      await client.connect().catch((error) => {
        // The action has not run; no application request could have been transmitted.
        throw new HostOperationRejectedError(routeFailure ?? error);
      });
      return await action(client);
    } finally {
      signal?.removeEventListener("abort", stop);
      lifetime.abort();
      await client.close();
    }
  }
  return {
    directory: () => hosts.list(),
    use: (serverId, action, signal, permissions) =>
      use(serverId, action, signal, false, permissions),
    useConfidential: (serverId, action, signal, permissions) =>
      use(serverId, action, signal, true, permissions),
  };
}

const remoteCreate = z
  .object({
    provider: z.string().min(1),
    title: z.string().trim().min(1).max(60),
    initialPrompt: z.string().min(1),
    workspaceId: z.string().min(1),
    labels: z.record(z.string(), z.string()).optional(),
    detached: z.boolean().optional(),
    subscribe: z.boolean().optional(),
    notifyOnFinish: z.boolean().optional(),
    background: z.boolean().optional(),
    idempotencyKey: z.string().optional(),
    settings: z
      .object({
        modeId: z.string().optional(),
        thinkingOptionId: z.string().optional(),
        features: z.record(z.string(), z.unknown()).optional(),
      })
      .optional(),
  })
  .strict();
const result = (structuredContent: unknown): PaseoToolResult => ({
  content: [],
  structuredContent,
});

// The daemon protocol defaults to 200 rows. Drain its cursor before applying
// the tool's own filtering/order, or later rows silently disappear remotely.
async function collectRemoteDirectory<T>(
  fetch: (cursor: string | undefined) => Promise<{
    entries: T[];
    pageInfo: { nextCursor: string | null; hasMore: boolean };
  }>,
): Promise<T[]> {
  const entries: T[] = [];
  const visited = new Set<string>();
  let cursor: string | undefined;
  do {
    const page = await fetch(cursor);
    entries.push(...page.entries);
    if (!page.pageInfo.hasMore) break;
    cursor = page.pageInfo.nextCursor ?? undefined;
    if (!cursor || visited.has(cursor))
      throw new Error("Remote directory did not advance its page cursor");
    visited.add(cursor);
  } while (cursor);
  return entries;
}

const remoteMetadataWorkspaceId = z.string().trim().min(1).max(256);

export async function requireRemoteMetadataWorkspace(
  client: DaemonClient,
  workspaceId: string,
  useDiscoveryQuery = false,
) {
  const target = useDiscoveryQuery
    ? await client.fetchWorkspace(workspaceId)
    : await client.findWorkspace(workspaceId);
  if (!target || target.id !== workspaceId || target.internal || target.archivingAt) {
    throw new PaseoToolInputError("The exact active destination workspace could not be verified.");
  }
  return target;
}

interface ParsedListAgentsArgs {
  query?: string;
  workspaceId?: string;
  cwd?: string;
  statuses?: AgentSnapshotPayload["status"][];
  labels?: Record<string, string>;
  hasLabels: boolean;
  includeArchived: boolean;
  includeBackground: boolean;
  limit: number;
  offset: number;
  sinceHours?: number;
}

interface ParsedListWorkspacesArgs {
  query?: string;
  projectId?: string;
  cwd?: string;
  includeBackground: boolean;
  limit: number;
  offset: number;
}

export function boundedDiscoveryPage(
  key: "agents",
  rows: readonly AgentDiscoveryItem[],
  offset: number,
  totalCount: number,
  hasMore: boolean,
  statuses?: readonly string[],
): {
  agents: AgentDiscoveryItem[];
  cleanupWarning?: string;
  totalCount: number;
  hasMore: boolean;
  nextOffset?: number;
  detailsOmitted?: true;
};
export function boundedDiscoveryPage(
  key: "workspaces",
  rows: readonly WorkspaceDiscoveryItem[],
  offset: number,
  totalCount: number,
  hasMore: boolean,
  statuses?: readonly string[],
): {
  workspaces: WorkspaceDiscoveryItem[];
  totalCount: number;
  hasMore: boolean;
  nextOffset?: number;
  detailsOmitted?: true;
};
export function boundedDiscoveryPage(
  key: "agents" | "workspaces",
  rows: readonly (AgentDiscoveryItem | WorkspaceDiscoveryItem)[],
  offset: number,
  totalCount: number,
  hasMore: boolean,
  statuses?: readonly string[],
) {
  const selected: Array<AgentDiscoveryItem | WorkspaceDiscoveryItem> = [];
  let detailsOmitted: true | undefined;
  const page = (items: typeof selected, more: boolean, omit?: true) => ({
    [key]: items,
    ...(key === "agents" && statuses?.length && !statuses.includes("closed")
      ? {
          cleanupWarning:
            "Closed sessions excluded. Omit statuses and include background sessions before concluding cleanup is complete.",
        }
      : {}),
    totalCount,
    hasMore: more,
    ...(more && items.length ? { nextOffset: offset + items.length } : {}),
    ...(omit ? { detailsOmitted: true } : {}),
  });
  // Measure both representations, including escaping and the model-facing summary.
  // Keep discovery on nextOffset so callers never need nested pagination.
  const fits = (items: typeof selected) =>
    fitsInlineRead(
      addModelVisibleStructuredContent({ content: [], structuredContent: page(items, true, true) }),
    );
  for (const row of rows) {
    if (fits([...selected, row])) selected.push(row);
    else if (selected.length) break;
    else {
      const compact =
        "agentId" in row
          ? { ...row, title: row.title.slice(0, 96), labels: undefined }
          : {
              ...row,
              name: row.name.slice(0, 96),
              project: row.project?.slice(0, 96) ?? null,
            };
      if (!fits([compact]))
        throw new PaseoToolInputError(
          "A discovery record is too large to list inline. Narrow the filters or inspect by exact ID.",
        );
      selected.push(compact);
      detailsOmitted = true;
    }
  }
  return page(selected, hasMore || selected.length < rows.length, detailsOmitted);
}

// Offset is an MCP presentation token, not a synthetic daemon cursor. Skip on
// the same target-side query and reject nonadvancing/contradictory pages.
async function fetchRemoteDiscoveryWindow<T>(
  offset: number,
  limit: number,
  fetch: (page: { limit: number; cursor?: string }) => Promise<{
    entries: T[];
    pageInfo: {
      hasMore: boolean;
      nextCursor: string | null;
      totalCount?: number;
    };
  }>,
) {
  let remaining = offset;
  let cursor: string | undefined;
  const visited = new Set<string>();
  while (remaining > 0) {
    const response = await fetch({
      limit: Math.min(remaining, 100),
      ...(cursor ? { cursor } : {}),
    });
    remaining -= response.entries.length;
    cursor = response.pageInfo.nextCursor ?? undefined;
    if (!response.pageInfo.hasMore) return { entries: [] as T[], pageInfo: response.pageInfo };
    if (!response.entries.length || !cursor || visited.has(cursor))
      throw new PaseoToolInputError("Remote discovery did not advance its page cursor.");
    visited.add(cursor);
  }
  return fetch({ limit, ...(cursor ? { cursor } : {}) });
}

function normalizeOptionalString(value: unknown): string | undefined {
  if (typeof value !== "string") return undefined;
  const trimmed = value.trim();
  return trimmed.length > 0 ? trimmed : undefined;
}

function parseListAgentsArgs(args: Record<string, unknown>): ParsedListAgentsArgs {
  const labels = args.labels as Record<string, string> | undefined;
  return {
    query: normalizeOptionalString(args.query),
    workspaceId: normalizeOptionalString(args.workspaceId),
    cwd: normalizeOptionalString(args.cwd),
    statuses: args.statuses as AgentSnapshotPayload["status"][] | undefined,
    labels,
    hasLabels: Boolean(labels && Object.keys(labels).length > 0),
    includeArchived: args.includeArchived === true,
    includeBackground: args.includeBackground === true,
    limit: typeof args.limit === "number" ? Math.min(args.limit, 100) : 20,
    offset: typeof args.offset === "number" ? args.offset : 0,
    sinceHours: typeof args.sinceHours === "number" ? args.sinceHours : undefined,
  };
}

function parseListWorkspacesArgs(args: Record<string, unknown>): ParsedListWorkspacesArgs {
  return {
    query: normalizeOptionalString(args.query),
    projectId: normalizeOptionalString(args.projectId),
    cwd: normalizeOptionalString(args.cwd),
    includeBackground: args.includeBackground === true,
    limit: typeof args.limit === "number" ? Math.min(args.limit, 100) : 20,
    offset: typeof args.offset === "number" ? args.offset : 0,
  };
}

async function fetchRemoteAgentsDirect(client: DaemonClient, parsed: ParsedListAgentsArgs) {
  const filter: Record<string, unknown> = {
    includeArchived: parsed.includeArchived,
  };
  if (parsed.query) filter.query = parsed.query;
  if (parsed.workspaceId) filter.workspaceId = parsed.workspaceId;
  if (parsed.cwd) filter.cwd = parsed.cwd;
  if (parsed.statuses?.length) filter.statuses = parsed.statuses;
  if (parsed.hasLabels && parsed.labels) filter.labels = parsed.labels;
  if (parsed.includeBackground) filter.includeBackground = true;

  const response = await fetchRemoteDiscoveryWindow(parsed.offset, parsed.limit, (page) =>
    client.fetchAgents({
      ...(parsed.includeBackground ? { includeBackground: true } : {}),
      order: "attention",
      filter,
      page,
    }),
  );
  return boundedDiscoveryPage(
    "agents",
    response.entries.map((entry) => toAgentMcpListItem(entry.agent)),
    parsed.offset,
    response.pageInfo.totalCount ?? parsed.offset + response.entries.length,
    response.pageInfo.hasMore,
    parsed.statuses,
  );
}

function assertCompatRemoteCwdFilter(cwd: string | undefined): void {
  if (!cwd) return;
  if (!posix.isAbsolute(cwd) && !win32.isAbsolute(cwd)) {
    throw new PaseoToolInputError(
      "Home-relative or relative cwd filters require a destination daemon with discoveryQuery support; pass an absolute path on the target host.",
    );
  }
}

async function fetchAllCompatAgents(
  client: DaemonClient,
  parsed: ParsedListAgentsArgs,
): Promise<FetchAgentsEntry[]> {
  assertCompatRemoteCwdFilter(parsed.cwd);
  const filter: Record<string, unknown> = {
    includeArchived: parsed.includeArchived,
  };
  if (parsed.statuses?.length) filter.statuses = parsed.statuses;
  if (parsed.hasLabels && parsed.labels) filter.labels = parsed.labels;
  if (parsed.includeBackground) filter.includeBackground = true;

  return collectRemoteDirectory((cursor) =>
    client.fetchAgents({
      ...(parsed.includeBackground ? { includeBackground: true } : {}),
      filter,
      page: { limit: 200, ...(cursor ? { cursor } : {}) },
    }),
  );
}

async function fetchRemoteWorkspacesDirect(client: DaemonClient, parsed: ParsedListWorkspacesArgs) {
  const filter: Record<string, unknown> = {};
  if (parsed.query) filter.query = parsed.query;
  if (parsed.projectId) filter.projectId = parsed.projectId;
  if (parsed.cwd) filter.cwd = parsed.cwd;
  if (parsed.includeBackground) filter.includeBackground = true;

  const response = await fetchRemoteDiscoveryWindow(parsed.offset, parsed.limit, (page) =>
    client.fetchWorkspaces({
      ...(parsed.includeBackground ? { includeBackground: true } : {}),
      filter,
      page,
    }),
  );
  return boundedDiscoveryPage(
    "workspaces",
    response.entries.map(toWorkspaceMcpListItem),
    parsed.offset,
    response.pageInfo.totalCount ?? parsed.offset + response.entries.length,
    response.pageInfo.hasMore,
  );
}

async function fetchAllCompatWorkspaces(
  client: DaemonClient,
  parsed: ParsedListWorkspacesArgs,
): Promise<FetchWorkspacesEntry[]> {
  assertCompatRemoteCwdFilter(parsed.cwd);
  // Request background workspaces when searching by query on hosts that support them so exact ID
  // lookups can match background rows before client-side visibility filtering runs.
  const requestBackground =
    parsed.includeBackground || (Boolean(parsed.query) && client.supportsBackgroundWorkspaces());
  const filter: Record<string, unknown> = {};
  if (parsed.projectId) filter.projectId = parsed.projectId;
  if (requestBackground) filter.includeBackground = true;

  return collectRemoteDirectory((cursor) =>
    client.fetchWorkspaces({
      ...(requestBackground ? { includeBackground: true } : {}),
      filter,
      page: { limit: 200, ...(cursor ? { cursor } : {}) },
    }),
  );
}

export function createHostResolver(input: {
  serverId: string;
  local: HostOperations;
  hosts: () => ToolHosts;
  callerAgentId?: string;
  hasActiveProjectCaller?: () => Promise<boolean>;
  canManageSessions?: () => Promise<boolean>;
  /** The destination can't see the caller, so its background and mode defaults resolve before routing. */
  caller: () => (BackgroundCaller & { provider: string; currentModeId: string | null }) | null;
  callerPolicy: Pick<
    AgentCallerPolicy,
    "assertMutableLabels" | "assertLineage" | "assertWithinCeiling"
  > &
    Partial<Pick<AgentCallerPolicy, "resolveWorkerMode">>;
  lockedCwd?: string;
}) {
  async function resolveRemoteWorkerAdmission(
    client: DaemonClient,
    projectId: string | null,
    provider: string,
    settings: z.infer<typeof remoteCreate>["settings"],
  ): Promise<{ workerMode?: string; delegationProjectId?: string }> {
    const request = {
      provider,
      modeId: settings?.modeId,
      providerOptions: settings?.features,
      inheritFromSameProvider: true,
      isRemote: true,
    };
    if (
      projectId &&
      requestsProjectWorkerMode(request) &&
      (await input.hasActiveProjectCaller?.()) === true
    ) {
      const authority = await client.getDaemonConfig().catch(() => undefined);
      if (allowsProjectWorker(authority?.config.projectWorkerDelegation, projectId)) {
        return {
          workerMode: PROJECT_WORKER_MODE,
          delegationProjectId: projectId,
        };
      }
    }
    const workerMode = (await input.callerPolicy.resolveWorkerMode?.(request)) ?? request.modeId;
    if (workerMode === PROJECT_WORKER_MODE && input.callerAgentId) {
      throw new PaseoToolInputError("Enable project worker write access on the destination first.");
    }
    await input.callerPolicy.assertWithinCeiling({
      ...request,
      modeId: workerMode,
    });
    return { workerMode };
  }

  return {
    directory: () => input.hosts().directory(),
    async use<T>(
      serverId: string | undefined,
      action: (host: HostOperations) => Promise<T>,
      options?: { workspaceMetadataOnly?: boolean; signal?: AbortSignal },
    ): Promise<T> {
      const destination = serverId ?? input.serverId;
      if (destination === input.serverId) return action(input.local);
      if (input.lockedCwd)
        throw new Error("This caller is restricted to its local working directory");
      const use = (remote: (client: DaemonClient) => Promise<T>) =>
        input
          .hosts()
          .use(
            destination,
            remote,
            options?.signal,
            options?.workspaceMetadataOnly ? ["workspace.read"] : undefined,
          );
      return use(async (client) =>
        action({
          async archiveAgent(args) {
            const management = await input.canManageSessions?.();
            if (
              !input.callerAgentId ||
              (!management && !(await input.hasActiveProjectCaller?.()))
            ) {
              throw new PaseoToolInputError("Remote archiving requires an active project session.");
            }
            const agentId = z.string().uuid().parse(args.agentId);
            await client.archiveAgent(agentId, {
              leadId: input.callerAgentId,
              serverId: input.serverId,
              ...(management ? { management: true as const } : {}),
            });
            return result({ success: true });
          },
          async reviewPermission(args) {
            const management = await input.canManageSessions?.();
            if (
              !input.callerAgentId ||
              (!management && !(await input.hasActiveProjectCaller?.()))
            ) {
              throw new PaseoToolInputError(
                "This approval belongs to another host; an active project session is required.",
              );
            }
            const response = args.response as AgentPermissionResponse;
            if (Object.keys(response).some((key) => key !== "behavior")) {
              throw new PaseoToolInputError(
                "Remote Lead review accepts only allow or deny; it cannot edit the request.",
              );
            }
            const agentId = args.agentId as string;
            await client.respondToPermissionAndWait(
              agentId,
              args.requestId as string,
              response,
              5000,
              {
                leadId: input.callerAgentId,
                serverId: input.serverId,
                ...(management ? { management: true as const } : {}),
              },
            );
            return result({ success: true });
          },
          async createProjectLead(args) {
            const parsed = z
              .object({
                workspaceId: z.string().min(1),
                title: z.string().min(1).max(60),
                provider: z.string().min(1),
                thinkingOptionId: z.string().optional(),
                modeId: z.string().trim().min(1).optional(),
              })
              .strict()
              .parse(args);
            const { provider, model } = resolveRequiredProviderModel(parsed.provider);
            const workspace = await client.findWorkspace(parsed.workspaceId);
            if (!workspace?.projectId)
              throw new Error(`Project workspace ${parsed.workspaceId} not found`);
            const fingerprint = createHash("sha256")
              .update(
                JSON.stringify([
                  input.serverId,
                  input.callerAgentId,
                  parsed.workspaceId,
                  provider,
                  model,
                  parsed.title,
                  parsed.thinkingOptionId,
                  ...(parsed.modeId === undefined ? [] : [parsed.modeId]),
                ]),
              )
              .digest("hex");
            const snapshot = await client.createAgent({
              independentProjectLead: true,
              idempotencyKey: `project-lead:${fingerprint}`,
              config: {
                provider,
                model,
                cwd: workspace.workspaceDirectory,
                title: parsed.title,
                thinkingOptionId: parsed.thinkingOptionId,
                ...(parsed.modeId === undefined ? {} : { modeId: parsed.modeId }),
              },
              workspaceId: parsed.workspaceId,
              labels: { "paseo.role": "assistant" },
            });
            return result({
              agentId: snapshot.id,
              workspaceId: parsed.workspaceId,
              title: snapshot.title ?? parsed.title,
              modeId: snapshot.currentModeId,
            });
          },
          async createAgent(args, context) {
            const parsed = remoteCreate.parse(args);
            if (parsed.provider.trim().startsWith("pipeline/")) {
              throw new PaseoToolInputError(
                "Pipeline roles belong to the calling host. Ask the destination agent to delegate there or specify an explicit provider/model for remote creation.",
              );
            }
            const { provider, model } = resolveRequiredProviderModel(parsed.provider);
            input.callerPolicy.assertMutableLabels(parsed.labels);
            const workspace = await client.findWorkspace(parsed.workspaceId);
            if (!workspace) throw new Error(`Project workspace ${parsed.workspaceId} not found`);
            const { workerMode, delegationProjectId } = await resolveRemoteWorkerAdmission(
              client,
              workspace.projectId,
              provider,
              parsed.settings,
            );
            if (
              context.requireOwnerProjectWorker &&
              (!delegationProjectId || workerMode !== PROJECT_WORKER_MODE)
            ) {
              throw new PaseoToolInputError(
                "The owner has not enabled bounded worker delegation for this destination project.",
              );
            }
            const caller = input.caller();
            // Same-provider children inherit the caller's mode, as they would on the same host.
            const modeId =
              workerMode ??
              (caller?.provider === provider ? (caller.currentModeId ?? undefined) : undefined);
            const labels = {
              ...parsed.labels,
              ...projectReviewLabels(
                delegationProjectId ? caller : null,
                workerMode,
                parsed.settings?.modeId,
              ),
              ...(input.callerAgentId && !parsed.detached
                ? parentAddressLabels({
                    agentId: input.callerAgentId,
                    serverId: input.serverId,
                  })
                : {}),
            };
            const snapshot = await client.createAgent({
              config: {
                provider,
                model,
                cwd: workspace.workspaceDirectory,
                title: parsed.title,
                modeId,
                thinkingOptionId: parsed.settings?.thinkingOptionId,
                featureValues: parsed.settings?.features,
              },
              workspaceId: parsed.workspaceId,
              delegationProjectId,
              // Older hosts reject any background with a workspaceId, so a visible create omits it.
              ...(inheritAgentBackground(parsed.background, caller) ? { background: true } : {}),
              labels,
              initialPrompt: parsed.initialPrompt,
              idempotencyKey: parsed.idempotencyKey,
            });
            return result({
              agentId: snapshot.id,
              type: snapshot.provider,
              status: snapshot.status,
              cwd: snapshot.cwd,
              workspaceId: snapshot.workspaceId,
              currentModeId: snapshot.currentModeId,
              availableModes: snapshot.availableModes,
            });
          },
          async sendPrompt(args, context) {
            const requestedId = args.agentId as string;
            const agent = (
              await client.fetchAgent(requestedId).catch((error) => {
                // Snapshot preflight precedes sendMessage, so failure is definitely unsent.
                throw new HostOperationRejectedError(error);
              })
            )?.agent;
            if (!agent)
              throw new HostOperationRejectedError(new Error(`Agent ${requestedId} not found`));
            const requestedMode = args.sessionMode as string | undefined;
            const sessionMode =
              input.callerAgentId && requestedMode === agent.currentModeId
                ? undefined
                : requestedMode;
            if (input.callerAgentId && sessionMode !== undefined) {
              if (
                agent.currentModeId === PROJECT_WORKER_MODE ||
                sessionMode === PROJECT_WORKER_MODE
              ) {
                throw new PaseoToolInputError(
                  "The project worker mode can only be changed by the owner.",
                );
              }
              await input.callerPolicy.assertWithinCeiling({
                provider: agent.provider,
                cwd: agent.cwd,
                modeId: sessionMode,
                availableModes: agent.availableModes,
                isRemote: true,
              });
            }
            const agentId = agent.id;
            // Human sends retain the established mode RPC on older connected hosts.
            // Agent sends apply their requested mode when the recipient dispatches the batch.
            if (!input.callerAgentId && args.sessionMode !== undefined) {
              await client.setAgentMode(agentId, args.sessionMode as string);
            }
            await context.beforeRemotePromptSend?.(agentId).catch((error) => {
              throw new HostOperationRejectedError(error);
            });
            const receipt = await client
              .sendMessage(agentId, args.prompt as string, {
                sessionMode: input.callerAgentId ? sessionMode : undefined,
                sourceAgentId: input.callerAgentId,
                sourceAgentServerId: input.callerAgentId ? input.serverId : undefined,
                activeTurnBehavior: args.activeTurnBehavior as AgentActiveTurnBehavior | undefined,
              })
              .catch((error) => {
                if (isAmbiguousPromptFailure(error)) throw error;
                throw new HostOperationRejectedError(error);
              });
            // COMPAT(agentActiveTurnBehaviors): added in v0.17.2, remove after
            // 2027-05-22 once connected-host floor >= v0.17.2. Older hosts return no guidance.
            const queuedGuidance = input.callerAgentId
              ? `${receipt.guidance ?? "Queued for delivery after the current turn ends."} You will get notified when the prompted agent finishes, errors, or needs permission unless notifyOnFinish is false.`
              : TOP_LEVEL_QUEUED_PROMPT_GUIDANCE;
            return result({
              success: true,
              ...receipt,
              status: agent.status,
              guidance:
                receipt.deliveryStatus === "queued"
                  ? queuedGuidance
                  : "Dispatch acknowledged. Observe completion using get_agent_status/get_agent_activity or SDK/RPC subscriptions and wait APIs.",
            });
          },
          async updateAgent(args) {
            const parsed = z
              .object({
                agentId: z.string().min(1),
                workspaceId: z.string().min(1),
                settings: z.object({ model: z.string().trim().min(1) }).strict(),
              })
              .strict()
              .parse(args);
            return result(await updateRemoteAgentModel(client, parsed));
          },
          async getStatus(args) {
            const agent = (await client.fetchAgent(args.agentId as string))?.agent;
            if (!agent) throw new Error(`Agent ${args.agentId} not found`);
            return result({ status: agent.status, snapshot: agent });
          },
          async getActivity(args) {
            const requestedId = args.agentId as string;
            const limit = args.limit as number | undefined;
            const agent = (await client.fetchAgent(requestedId))?.agent;
            if (!agent) throw new Error(`Agent ${requestedId} not found`);
            const timeline = await client.fetchAgentTimeline(agent.id, {
              direction: "tail",
              limit: limit ?? 0,
            });
            return result({
              agentId: agent.id,
              ...summarizeAgentActivity(
                timeline.entries.map((entry) => entry.item),
                limit,
              ),
              currentModeId: agent.currentModeId,
            });
          },
          async listAgents(args) {
            const parsed = parseListAgentsArgs(args);

            if (
              client.getLastServerInfoMessage()?.features?.discoveryQuery === true &&
              (!parsed.includeArchived || parsed.sinceHours === undefined)
            ) {
              return result(await fetchRemoteAgentsDirect(client, parsed));
            }

            // COMPAT(discoveryQuery): added in v0.20.x, remove fallback after 2027-06-06.
            const collected = await fetchAllCompatAgents(client, parsed);
            const since =
              parsed.sinceHours === undefined
                ? null
                : Date.now() - parsed.sinceHours * 60 * 60 * 1000;
            const visible =
              since === null
                ? collected
                : collected.filter(
                    ({ agent }) =>
                      !agent.archivedAt || resolveAgentListActivityTime(agent) >= since,
                  );
            const page = selectCompatAgentMcpList(visible, {
              ...parsed,
              limit: parsed.offset + parsed.limit,
            });
            return result(
              boundedDiscoveryPage(
                "agents",
                page.agents.slice(parsed.offset),
                parsed.offset,
                page.totalCount,
                page.hasMore,
                parsed.statuses,
              ),
            );
          },
          async listTerminals(args) {
            if (args.cwd !== undefined || args.all === true)
              throw new PaseoToolInputError(
                "For a connected host, specify workspaceId without cwd or all.",
              );
            const workspaceId = remoteMetadataWorkspaceId.parse(args.workspaceId);
            const target = await requireRemoteMetadataWorkspace(client, workspaceId);
            const response = await client.listTerminals(target.workspaceDirectory, undefined, {
              workspaceId,
            });
            // Older hosts may ignore workspaceId and list neighboring or unscoped terminals.
            // Never infer ownership from path, title, or the list response itself.
            if (
              response.terminals.length > 0 &&
              response.terminals.every((item) => !item.workspaceId)
            )
              throw new PaseoToolInputError(
                "Update this host to list workspace-scoped terminal metadata.",
              );
            return result({
              terminals: response.terminals.flatMap(({ id, name, cwd, workspaceId: stampedId }) =>
                stampedId === workspaceId && typeof cwd === "string" ? [{ id, name, cwd }] : [],
              ),
            });
          },
          async listWorkspaceScripts(args) {
            const workspaceId = remoteMetadataWorkspaceId.parse(args.workspaceId);
            await requireRemoteMetadataWorkspace(client, workspaceId);
            const response = await client.listWorkspaceScripts(workspaceId);
            if (response.error) throw new PaseoToolInputError(response.error);
            if (response.workspaceId !== workspaceId)
              throw new PaseoToolInputError(
                "Workspace script metadata did not match the destination.",
              );
            return result({
              scripts: (response.scripts ?? []).map(
                ({
                  scriptName,
                  type,
                  hostname,
                  port,
                  lifecycle,
                  health,
                  exitCode,
                  terminalId,
                }) => ({
                  scriptName,
                  type,
                  hostname,
                  port,
                  lifecycle,
                  health,
                  exitCode,
                  terminalId,
                  proxyUrl: null,
                }),
              ),
            });
          },
          async listWorkspaces(args) {
            const parsed = parseListWorkspacesArgs(args);

            if (client.getLastServerInfoMessage()?.features?.discoveryQuery === true) {
              return result(await fetchRemoteWorkspacesDirect(client, parsed));
            }

            // COMPAT(discoveryQuery): added in v0.20.x, remove fallback after 2027-06-06.
            const collected = await fetchAllCompatWorkspaces(client, parsed);
            const page = selectCompatWorkspaceMcpList(collected, {
              ...parsed,
              limit: parsed.offset + parsed.limit,
            });
            return result(
              boundedDiscoveryPage(
                "workspaces",
                page.workspaces.slice(parsed.offset),
                parsed.offset,
                page.totalCount,
                page.hasMore,
              ),
            );
          },
          async inspectWorkspace(args) {
            const workspaceId = remoteMetadataWorkspaceId.parse(args.workspaceId);
            const workspace = await requireRemoteMetadataWorkspace(
              client,
              workspaceId,
              client.getLastServerInfoMessage()?.features?.discoveryQuery === true,
            );
            return result(toWorkspaceMcpInspectPayload(workspace));
          },
          async createWorkspace(args) {
            const response = await client.createWorkspace({
              source: buildRemoteWorkspaceSource(args),
              title: args.title as string | undefined,
              ...(args.metadata !== undefined
                ? {
                    metadata: applyRecordPatch<JsonValue>(
                      {},
                      args.metadata as Record<string, JsonValue>,
                    ),
                  }
                : {}),
              background: inheritWorkspaceBackground(
                args.background as boolean | undefined,
                input.caller(),
              ),
            });
            if (response.error || !response.workspace)
              throw new Error(response.error ?? "Workspace creation failed");
            return result(workspaceSummary(response.workspace));
          },
          async updateWorkspace(args) {
            const workspaceId = typeof args.workspaceId === "string" ? args.workspaceId.trim() : "";
            if (!workspaceId) {
              throw new PaseoToolInputError("workspaceId is required when targeting a remote host");
            }
            const title = args.title as string | null | undefined;
            const metadata = args.metadata as Record<string, JsonValue> | undefined;
            if (title === undefined && metadata === undefined) {
              throw new PaseoToolInputError(
                "Specify at least one field to update: title or metadata",
              );
            }
            // Apply metadata first so a host without entityMetadata fails before touching title.
            if (metadata !== undefined) {
              await client.setWorkspaceMetadata(workspaceId, metadata);
            }
            if (title !== undefined) {
              await client.setWorkspaceTitle(workspaceId, title);
            }
            const updated = await client.findWorkspace(workspaceId);
            if (!updated) throw new PaseoToolInputError(`Workspace ${workspaceId} not found`);
            return result(workspaceSummary(updated));
          },
        }),
      );
    },
  };
}
function workspaceSummary(workspace: FetchWorkspacesEntry) {
  return {
    workspaceId: workspace.id,
    projectId: workspace.projectId,
    cwd: workspace.workspaceDirectory,
    isolation: workspace.workspaceKind === "worktree" ? "worktree" : "local",
    kind: workspace.workspaceKind === "checkout" ? "local_checkout" : workspace.workspaceKind,
    title: workspace.title,
    background: workspace.background,
    metadata: workspace.metadata ?? {},
  };
}

function remoteObservation(client: DaemonClient): HostObservation {
  return {
    async observe(agentId, handler, signal, onError) {
      let ready = false;
      let disconnectError: DaemonConnectionError | null = null;
      let rejectBootstrap!: (error: DaemonConnectionError) => void;
      const disconnected = new Promise<never>((_resolve, reject) => {
        rejectBootstrap = reject;
      });
      void disconnected.catch(() => undefined);
      // Routed clients disable reconnect, so OwnedSubscriptions.disconnected() clears
      // remote IDs without calling observer.error() or rejecting pending ready promises.
      const unsubscribeConnectionStatus = client.subscribeConnectionStatus((state) => {
        if (signal.aborted || disconnectError) return;
        if (state.status !== "disconnected" && state.status !== "disposed") return;
        const reason =
          state.status === "disconnected"
            ? (state.reason ?? "Remote host observation connection closed")
            : "Remote host observation client disposed";
        disconnectError = new DaemonConnectionError(reason, "DAEMON_CONNECTION_LOST");
        rejectBootstrap(disconnectError);
        if (ready) onError(disconnectError);
      });
      const observation = client.observeTimeline([agentId], { signal });
      const refresh = async (event?: AgentStreamEvent) => {
        let snapshot = (await client.fetchAgent(agentId))?.agent ?? null;
        let lastMessage: string | null = null;
        if (
          snapshot &&
          (snapshot.status === "idle" ||
            snapshot.status === "closed" ||
            snapshot.status === "error" ||
            snapshot.pendingPermissions.length > 0)
        ) {
          // A new turn may start between the snapshot and the current-response read.
          // Bound that wait and refresh state instead of attributing the old event to it.
          const current = await client.waitForFinish(agentId, 100);
          if (current.status === "timeout") {
            // Queued delivery can leave a closed/error snapshot visible before the new turn.
            // A timed-out wait has not established an outcome for that queued work.
            if (event?.type === "permission_resolved") handler(snapshot, event);
            return;
          }
          if (!current.final && current.error && current.error !== `Agent not found: ${agentId}`)
            throw new Error(current.error);
          snapshot = current.final;
          lastMessage = current.lastMessage;
        }
        handler(snapshot, event, lastMessage);
      };
      let updates = Promise.resolve();
      const unsubscribe = observation.subscribe({
        snapshot: () => {},
        update: (message) => {
          if (message.type !== "agent_stream" || message.payload.agentId !== agentId) return;
          const event = message.payload.event;
          if (
            event.type === "timeline" &&
            event.item.type === "tool_call" &&
            !event.item.agentMessage
          ) {
            handler(null, event);
            return;
          }
          if (event.type === "turn_started") {
            updates = updates.then(() => handler(null, event)).catch(onError);
            return;
          }
          if (
            event.type === "permission_requested" ||
            event.type === "permission_resolved" ||
            event.type === "turn_completed" ||
            event.type === "turn_canceled" ||
            event.type === "turn_failed"
          )
            updates = updates.then(() => refresh(event)).catch(onError);
        },
        error: onError,
      });
      const release = async () => {
        unsubscribeConnectionStatus();
        unsubscribe();
        await observation.release();
      };
      try {
        await Promise.race([observation.ready, disconnected]);
        if (!disconnectError) await Promise.race([refresh(), disconnected]);
        if (disconnectError) throw disconnectError;
        ready = true;
        return release;
      } catch (error) {
        await release();
        throw error;
      }
    },
    wait: (agentId, signal) => {
      const close = () => void client.close();
      signal.addEventListener("abort", close, { once: true });
      return client
        .waitForFinish(agentId, 0)
        .then((outcome) => {
          if (!outcome.final && outcome.error && outcome.error !== `Agent not found: ${agentId}`)
            throw new Error(outcome.error);
          return outcome;
        })
        .finally(() => signal.removeEventListener("abort", close));
    },
  };
}

/** Shares routed status observation with daemon services independently of MCP execution. */
export function createHostObservationResolver(input: {
  serverId: string;
  local: HostObservation;
  hosts(): ToolHosts;
}) {
  return {
    async use<T>(
      serverId: string | undefined,
      action: (host: HostObservation) => Promise<T>,
      signal?: AbortSignal,
    ): Promise<T> {
      if (!serverId || serverId === input.serverId) return action(input.local);
      const hosts = input.hosts();
      async function classify(error: unknown): Promise<HostObservationError> {
        // This is the origin's authoritative registration directory, not a destination RPC error.
        const row = (await hosts.directory()).hosts.find((host) => host.serverId === serverId);
        if (!row) return new HostObservationError("removed", error);
        if (row.status === "connecting") return new HostObservationError("connecting", error);
        return new HostObservationError("unreachable", error);
      }
      async function fail(error: unknown): Promise<never> {
        throw await classify(error);
      }
      try {
        return await hosts.use(
          serverId,
          (client) => {
            const remote = remoteObservation(client);
            return action({
              wait: (agentId, lifetime) => remote.wait(agentId, lifetime).catch(fail),
              observe(agentId, handler, lifetime, onError) {
                async function report(error: unknown): Promise<void> {
                  try {
                    onError(await classify(error));
                  } catch (failure) {
                    onError(failure);
                  }
                }
                return remote.observe(agentId, handler, lifetime, report).catch(fail);
              },
            });
          },
          signal,
        );
      } catch (error) {
        if (error instanceof HostObservationError) throw error;
        return fail(error);
      }
    },
  };
}

function buildRemoteWorkspaceSource(args: Record<string, unknown>) {
  const isolation = z.enum(["local", "worktree", "managed"]).parse(args.isolation);
  if (isolation === "managed") {
    if (args.path !== undefined) {
      throw new PaseoToolInputError("path cannot be set when isolation is managed");
    }
    if (args.projectId !== undefined) {
      throw new PaseoToolInputError("projectId cannot be set when isolation is managed");
    }
    if (
      args.mode !== undefined ||
      args.worktreeSlug !== undefined ||
      args.branchName !== undefined ||
      args.baseBranch !== undefined ||
      args.branch !== undefined ||
      args.prNumber !== undefined ||
      args.forge !== undefined
    ) {
      throw new PaseoToolInputError("Worktree options require isolation worktree");
    }
    return { kind: "managed_directory" as const };
  }
  const path = z.string().min(1).parse(args.path);
  if (isolation === "local") {
    return {
      kind: "directory" as const,
      path,
      projectId: args.projectId as string | undefined,
    };
  }
  if (args.mode === "branch-off" && args.prNumber !== undefined) {
    // As on the local host: branching off a pull request is the app's, not this tool's.
    throw new Error("branch, prNumber, and forge require a checkout mode");
  }
  return {
    kind: "worktree" as const,
    cwd: path,
    projectId: args.projectId as string | undefined,
    // A pull request with no mode is checked out, as it was before a pull request could be branched off.
    action:
      args.mode === "branch-off" || (args.mode === undefined && args.prNumber === undefined)
        ? ("branch-off" as const)
        : ("checkout" as const),
    preferLocalBase: true,
    baseBranch: args.baseBranch as string | undefined,
    branchName: args.branchName as string | undefined,
    refName: args.branch as string | undefined,
    githubPrNumber: args.prNumber as number | undefined,
    worktreeSlug: args.worktreeSlug as string | undefined,
  };
}
