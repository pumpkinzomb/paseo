import { randomUUID } from "node:crypto";
import { depositPassiveLeadNote } from "./passive-lead-notes.js";
import { mkdir, mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { PARENT_AGENT_ID_LABEL, PARENT_SERVER_ID_LABEL } from "@getpaseo/protocol/agent-labels";
import type { AgentMode, ProviderOptions } from "@getpaseo/protocol/agent-types";
import type { StoredSchedule } from "@getpaseo/protocol/schedule/types";
import { createTestLogger } from "../../test-utils/test-logger.js";
import type { ScheduleService } from "../schedule/service.js";
import { createProviderSnapshotManagerStub } from "../test-utils/session-stubs.js";
import { createAgentCallerPolicy } from "./agent-caller-policy.js";
import { AgentManager } from "./agent-manager.js";
import type {
  AgentCapabilityFlags,
  AgentClient,
  AgentPermissionRequest,
  AgentPermissionResponse,
  AgentSession,
  AgentSessionConfig,
  AgentStreamEvent,
} from "./agent-sdk-types.js";
import { resolveAgentMcpCaller } from "../auth.js";
import { AgentMcpTokenRegistry } from "./mcp-token-registry.js";
import {
  markLinkedLeadToolReview,
  markRuntimePaseoDelegablePermission,
} from "./runtime-mcp-config.js";
import { AgentStorage } from "./agent-storage.js";
import { createHostResolver } from "./host-operations/index.js";
import { ProviderSnapshotManager } from "./provider-snapshot-manager.js";
import { OpenCodeAgentClient } from "./providers/opencode-agent.js";
import { createPaseoToolCatalog } from "./tools/paseo-tools.js";
import { PaseoToolInputError } from "./tools/types.js";

const CAPS: AgentCapabilityFlags = {
  supportsStreaming: false,
  supportsSessionPersistence: false,
  supportsSessionListing: false,
  supportsDynamicModes: true,
  supportsMcpServers: false,
  supportsReasoning: false,
  supportsModelSelection: false,
  supportsThinkingSelection: false,
};

class StubSession implements AgentSession {
  readonly provider: string;
  currentModeId: string | null;
  readonly pending = new Map<string, AgentPermissionRequest>();
  readonly responded: Array<{ requestId: string; response: AgentPermissionResponse }> = [];
  private readonly listeners = new Set<(event: AgentStreamEvent) => void>();

  constructor(
    readonly id: string,
    readonly config: AgentSessionConfig,
    private readonly modes: AgentMode[],
    readonly capabilities = CAPS,
  ) {
    this.provider = config.provider;
    this.currentModeId = config.modeId ?? null;
  }

  async run() {}
  async startTurn() {
    const turnId = `${this.id}-turn`;
    this.emit({ type: "turn_started", provider: this.provider, turnId });
    this.emit({ type: "turn_completed", provider: this.provider, turnId });
    return { turnId };
  }
  async *stream(): AsyncGenerator<AgentStreamEvent> {
    yield { type: "turn_started", provider: this.provider };
    yield { type: "turn_completed", provider: this.provider };
  }
  async interrupt() {}
  async close() {}
  subscribe(listener: (event: AgentStreamEvent) => void) {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }
  requestPermission(requestId: string, prepare?: (request: AgentPermissionRequest) => void) {
    const request: AgentPermissionRequest = {
      id: requestId,
      provider: this.provider,
      name: "Bash",
      kind: "tool",
      title: "Approve Bash",
      input: { command: "echo hi" },
    };
    prepare?.(request);
    this.pending.set(requestId, request);
    this.emit({ type: "permission_requested", provider: this.provider, request });
  }
  getPendingPermissions() {
    return Array.from(this.pending.values());
  }
  async respondToPermission(requestId: string, response: AgentPermissionResponse) {
    this.pending.delete(requestId);
    this.responded.push({ requestId, response });
    this.emit({
      type: "permission_resolved",
      provider: this.provider,
      requestId,
      resolution: response,
    });
  }
  getRuntimeInfo() {
    return {
      provider: this.provider,
      sessionId: this.id,
      model: this.config.model ?? null,
      modeId: this.currentModeId,
    };
  }
  async getAvailableModes() {
    return this.modes;
  }
  async getCurrentMode() {
    return this.currentModeId;
  }
  async setMode(modeId: string) {
    this.currentModeId = modeId;
  }
  async applyOptions(patch: Record<string, unknown>) {
    this.config.providerOptions = { ...this.config.providerOptions, ...patch };
  }
  describePersistence() {
    return null;
  }
  private emit(event: AgentStreamEvent) {
    for (const listener of this.listeners) listener(event);
  }
}

class StubClient implements AgentClient {
  readonly capabilities: AgentCapabilityFlags;
  readonly sessions: StubSession[] = [];
  readonly resolveCreateConfig?: AgentClient["resolveCreateConfig"];
  readonly isCreateConfigUnattended?: AgentClient["isCreateConfigUnattended"];

  constructor(
    readonly provider: string,
    private readonly modes: AgentMode[],
    private readonly options: {
      defaultOptions?: ProviderOptions;
      supportsMcpServers?: boolean;
      resolveCreateConfig?: AgentClient["resolveCreateConfig"];
      isCreateConfigUnattended?: AgentClient["isCreateConfigUnattended"];
    } = {},
  ) {
    this.capabilities = { ...CAPS, supportsMcpServers: options.supportsMcpServers ?? false };
    this.resolveCreateConfig = options.resolveCreateConfig;
    this.isCreateConfigUnattended = options.isCreateConfigUnattended;
  }

  async isAvailable() {
    return { available: true };
  }
  effectiveOptions(own: ProviderOptions | undefined): ProviderOptions {
    return { ...this.options.defaultOptions, ...own };
  }
  async createSession(config: AgentSessionConfig) {
    const session = new StubSession(
      `${this.provider}-${this.sessions.length + 1}`,
      { ...config },
      this.modes,
      this.capabilities,
    );
    this.sessions.push(session);
    return session;
  }
  async resumeSession(): Promise<AgentSession> {
    throw new Error("not implemented");
  }
  async fetchCatalog() {
    return { models: [], modes: this.modes };
  }
}

const cleanups: Array<() => Promise<void>> = [];
afterEach(async () => {
  while (cleanups.length > 0) await cleanups.pop()!();
});

async function createHarness(
  options: {
    openCodeDefaults?: ProviderOptions;
    openCodeModes?: AgentMode[];
    customAcpModes?: AgentMode[];
    enableMcp?: boolean;
  } = {},
) {
  const logger = createTestLogger();
  const workdir = await mkdtemp(join(tmpdir(), "agent-caller-policy-test-"));
  const agentStorage = new AgentStorage(join(workdir, "agents"), logger);
  const mcpTokens = new AgentMcpTokenRegistry();
  const realOpenCode = new OpenCodeAgentClient(logger);
  const clients = {
    // Built-in runtime modes omit static metadata to exercise ProviderSnapshotManager enrichment.
    claude: new StubClient(
      "claude",
      [
        { id: "plan", label: "Plan" },
        { id: "default", label: "Default" },
        { id: "acceptEdits", label: "Accept Edits" },
        { id: "auto", label: "Auto" },
        { id: "bypassPermissions", label: "Bypass" },
      ],
      { supportsMcpServers: options.enableMcp === true },
    ),
    codex: new StubClient("codex", [
      { id: "auto", label: "Auto" },
      { id: "auto-review", label: "Auto-review" },
      { id: "full-access", label: "Full Access" },
    ]),
    opencode: new StubClient(
      "opencode",
      options.openCodeModes ?? [
        { id: "plan", label: "Plan" },
        { id: "build", label: "Build" },
        { id: "paseo-custom", label: "Custom", colorTier: "#ff6b6b" },
      ],
      {
        defaultOptions: options.openCodeDefaults,
        resolveCreateConfig: realOpenCode.resolveCreateConfig.bind(realOpenCode),
        isCreateConfigUnattended: realOpenCode.isCreateConfigUnattended.bind(realOpenCode),
      },
    ),
    "custom-acp": new StubClient(
      "custom-acp",
      options.customAcpModes ?? [
        { id: "review", label: "Review" },
        { id: "yolo", label: "Yolo", isUnattended: true },
      ],
    ),
    pi: new StubClient("pi", []),
  };
  const agentManager = new AgentManager({
    clients,
    registry: agentStorage,
    logger,
    ...(options.enableMcp
      ? {
          mcpBaseUrl: "http://127.0.0.1:6767/mcp/agents",
          mcpTokenRegistry: mcpTokens,
        }
      : {}),
  });
  const realSnapshots = new ProviderSnapshotManager({
    logger,
    extraClients: {
      claude: clients.claude,
      codex: clients.codex,
      opencode: clients.opencode,
      pi: clients.pi,
    },
  });
  const providerStub = createProviderSnapshotManagerStub();
  const customModes: Record<string, AgentMode[]> = {
    "custom-acp": options.customAcpModes ?? [
      { id: "review", label: "Review" },
      { id: "yolo", label: "Yolo", isUnattended: true },
    ],
  };

  providerStub.listRegisteredProviderIds.mockReturnValue(Object.keys(clients));
  providerStub.hasProvider.mockImplementation((provider) => provider in clients);
  providerStub.classifyMode.mockImplementation((input) =>
    realSnapshots.hasProvider(input.provider)
      ? realSnapshots.classifyMode(input)
      : realSnapshots.classifyMode({
          ...input,
          availableModes: input.availableModes ?? customModes[input.provider],
        }),
  );
  providerStub.resolveCreateConfig.mockImplementation((input) =>
    realSnapshots.hasProvider(input.provider)
      ? realSnapshots.resolveCreateConfig(input)
      : Promise.resolve({ modeId: input.requestedMode, providerOptions: input.providerOptions }),
  );

  cleanups.push(async () => {
    realSnapshots.destroy();
    await agentManager.flush();
    await agentStorage.flush();
    await rm(workdir, { recursive: true, force: true });
  });

  const spawn = (
    provider: keyof typeof clients,
    opts: {
      modeId?: string;
      parentId?: string;
      background?: boolean;
      workspaceId?: string;
      labels?: Record<string, string>;
      providerOptions?: ProviderOptions;
    } = {},
  ) =>
    agentManager.createAgent(
      {
        provider,
        cwd: workdir,
        ...(opts.modeId ? { modeId: opts.modeId } : {}),
        ...(opts.providerOptions ? { providerOptions: opts.providerOptions } : {}),
      },
      undefined,
      {
        background: opts.background,
        workspaceId: opts.workspaceId ?? "wks_1",
        labels: {
          ...(opts.parentId ? { [PARENT_AGENT_ID_LABEL]: opts.parentId } : {}),
          ...opts.labels,
        },
      },
    );

  // Records queued agent messages; dispatch is the delivery module's job, not the policy's.
  const enqueued: Array<{ recipientId: string; sessionMode?: string }> = [];
  const agentMessages = {
    enqueue: async (message: { recipientId: string; messageId: string; sessionMode?: string }) => {
      enqueued.push({ recipientId: message.recipientId, sessionMode: message.sessionMode });
      return {
        status: "queued",
        messageId: message.messageId,
        activeTurnBehavior: "steer",
        guidance: "Queued.",
        dispatched: new Promise(() => {}),
      };
    },
  };

  const catalogFor = (
    callerAgentId?: string,
    extra?: Partial<Parameters<typeof createPaseoToolCatalog>[0]>,
  ) =>
    createPaseoToolCatalog({
      agentManager,
      agentStorage,
      providerSnapshotManager: providerStub.manager,
      callerAgentId,
      ...extra,
      serverId: extra?.serverId,
      scheduleService: extra?.scheduleService,
      finishSubscriptions: () =>
        ({
          register: async () => ({
            accept: () => {},
            reject: async () => {},
            followDispatch: () => {},
          }),
        }) as never,
      agentMessages: () => agentMessages as never,
      ensureWorkspaceForCreate: async () => "wks_created",
      logger,
    });

  return {
    workdir,
    clients,
    agentManager,
    agentStorage,
    realSnapshots,
    providerSnapshotManager: providerStub.manager,
    mcpTokens,
    spawn,
    catalogFor,
    enqueued,
  };
}

type Harness = Awaited<ReturnType<typeof createHarness>>;

function remoteResolverFor(
  h: Harness,
  callerId: string,
  remoteAgents: Map<string, Record<string, unknown>> = new Map(),
) {
  const createAgent = vi.fn(async (input: { config: Record<string, unknown> }) => ({
    id: "remote-child",
    provider: input.config.provider,
    status: "running",
    cwd: "/remote",
    workspaceId: "wks_r",
    currentModeId: input.config.modeId ?? null,
    availableModes: [],
  }));
  const sendMessage = vi.fn(async () => ({
    deliveryStatus: "queued",
    messageId: "m1",
    activeTurnBehavior: "queue",
    guidance: "Queued.",
  }));
  const resolver = createHostResolver({
    serverId: "srv_local",
    callerAgentId: callerId,
    caller: () => h.agentManager.getAgent(callerId),
    callerPolicy: createAgentCallerPolicy({
      callerAgentId: callerId,
      serverId: "srv_local",
      agentManager: h.agentManager,
      agentStorage: h.agentStorage,
      providerSnapshotManager: h.providerSnapshotManager,
    }),
    local: {} as never,
    hosts: () => ({
      directory: async () => ({ hosts: [] }) as never,
      use: async (_hostId, action) =>
        action({
          findWorkspace: async () => ({ workspaceDirectory: "/remote" }),
          createAgent,
          fetchAgent: async (id: string) =>
            remoteAgents.has(id) ? { agent: remoteAgents.get(id)! } : null,
          sendMessage,
        } as never),
    }),
  });
  return { resolver, createAgent, sendMessage };
}

const createArgs = (provider: string, settings?: Record<string, unknown>) => ({
  provider,
  title: "Child",
  initialPrompt: "Hi",
  ...(settings ? { settings } : {}),
});

describe("agent MCP caller authorization policy", () => {
  it("adds a second managed Lead without unlinking the first", async () => {
    const h = await createHarness();
    const labels = { "paseo.role": "assistant" };
    const a = await h.spawn("claude", { labels });
    const b = await h.spawn("claude", { labels });
    const c = await h.spawn("claude", { labels });
    for (const target of [b, c]) {
      await h.agentManager.changeProjectLeadLink(
        a.id,
        { projectLeadId: target.id, linked: true },
        () => true,
        "native_owner",
      );
    }
    expect(await h.agentManager.listLinkedProjectLeads(a.id)).toHaveLength(2);
    await h.agentManager.changeProjectLeadLink(
      a.id,
      { projectLeadId: c.id, linked: false },
      () => true,
      "native_owner",
    );
    expect(await h.agentManager.listLinkedProjectLeads(a.id)).toHaveLength(1);
    expect(await h.agentManager.listLinkedProjectLeads(a.id)).toEqual(
      expect.arrayContaining([expect.objectContaining({ agentId: b.id })]),
    );
  });

  it("retains an explicitly owner-linked former Lead as a co-manager after ordinary handoff", async () => {
    const h = await createHarness({ enableMcp: true });
    const labels = { "paseo.role": "assistant" };
    const former = await h.spawn("claude", { labels });
    const next = await h.spawn("claude", { labels });
    const worker = await h.spawn("claude", { parentId: former.id });
    const session = h.clients.claude.sessions[2]!;
    await h.agentManager.changeProjectLeadLink(
      former.id,
      { projectLeadId: next.id, linked: true },
      () => true,
      "native_owner",
    );
    await h.agentManager.handoffLocalWorker({
      workerId: worker.id,
      previousLeadId: former.id,
      nextLeadId: next.id,
      serverId: "srv_local",
      authorize: () => true,
      sameActiveProject: async () => true,
    });
    type Options = Parameters<typeof createPaseoToolCatalog>[0];
    const catalog = (agentId: string) =>
      h.catalogFor(agentId, {
        agentCallerBound: true,
        serverId: "srv_local",
        workspaceRegistry: {
          get: async (workspaceId: string) => ({
            workspaceId,
            projectId: "docs",
            archivedAt: null,
          }),
        } as unknown as NonNullable<Options["workspaceRegistry"]>,
        projectRegistry: { get: async () => ({ archivedAt: null }) } as unknown as NonNullable<
          Options["projectRegistry"]
        >,
        daemonConfigStore: {
          get: () => ({ projectWorkerDelegation: { docs: true } }),
        } as NonNullable<Options["daemonConfigStore"]>,
      });
    for (const [manager, requestId] of [
      [former, "linked-read"],
      [next, "direct-read"],
    ] as const) {
      session.requestPermission(requestId, (permission) => {
        markRuntimePaseoDelegablePermission(permission, session.config, "paseo", "list_workspaces");
      });
      await expect(
        catalog(manager.id).executeTool("review_remote_permission", {
          agentId: worker.id,
          requestId,
          decision: "allow",
        }),
      ).resolves.toMatchObject({ structuredContent: { success: true } });
    }
    session.requestPermission("shared-read", (permission) => {
      markRuntimePaseoDelegablePermission(permission, session.config, "paseo", "list_workspaces");
    });
    const results = await Promise.allSettled(
      [former, next].map((manager) =>
        catalog(manager.id).executeTool("review_remote_permission", {
          agentId: worker.id,
          requestId: "shared-read",
          decision: "allow",
        }),
      ),
    );
    expect(results.filter(({ status }) => status === "fulfilled")).toHaveLength(1);
    expect(session.responded.map(({ requestId }) => requestId)).toEqual([
      "linked-read",
      "direct-read",
      "shared-read",
    ]);
  });

  it("lets only the offered Lead accept an exact owner worker handoff once", async () => {
    const h = await createHarness();
    const from = await h.spawn("claude", { labels: { "paseo.role": "assistant" } });
    const to = await h.spawn("claude", { labels: { "paseo.role": "assistant" } });
    const unrelated = await h.spawn("claude", { labels: { "paseo.role": "assistant" } });
    const worker = await h.spawn("claude", { parentId: from.id });
    const request = {
      serverId: "srv_local",
      workerId: worker.id,
      previousLeadId: from.id,
      nextLeadId: to.id,
      authorize: () => true,
      sameActiveProject: async () => true,
    };
    type Options = Parameters<typeof createPaseoToolCatalog>[0];
    const catalog = (agentId: string, bound = true) =>
      h.catalogFor(agentId, {
        agentCallerBound: bound,
        serverId: request.serverId,
        workspaceRegistry: {
          get: async (workspaceId: string) => ({
            workspaceId,
            projectId: "docs",
            archivedAt: null,
          }),
        } as unknown as NonNullable<Options["workspaceRegistry"]>,
        projectRegistry: { get: async () => ({ archivedAt: null }) } as unknown as NonNullable<
          Options["projectRegistry"]
        >,
      });
    const accept = (leadId: string, workerId = worker.id, bound = true) =>
      catalog(leadId, bound).executeTool("accept_worker_handoff", { workerId });
    await expect(accept(to.id)).rejects.toThrow(/no owner handoff offer/i);
    await expect(h.agentManager.offerLocalWorkerHandoff(request)).resolves.toHaveProperty(
      "expiresAt",
    );
    await expect(catalog(to.id).executeTool("get_worker_handoff_offer", {})).resolves.toMatchObject(
      {
        structuredContent: { offer: { workerId: worker.id } },
      },
    );
    await expect(
      catalog(unrelated.id).executeTool("get_worker_handoff_offer", {}),
    ).resolves.toMatchObject({
      structuredContent: { offer: null },
    });
    await expect(accept(unrelated.id)).rejects.toThrow();
    await expect(accept(to.id, randomUUID())).rejects.toThrow();
    await expect(accept(to.id, worker.id, false)).rejects.toThrow();
    expect(h.agentManager.getAgent(worker.id)?.labels[PARENT_AGENT_ID_LABEL]).toBe(from.id);
    await expect(accept(to.id)).resolves.toMatchObject({ structuredContent: { changed: true } });
    expect(h.agentManager.getAgent(worker.id)?.labels[PARENT_AGENT_ID_LABEL]).toBe(to.id);
    await expect(accept(to.id)).rejects.toThrow(/no owner handoff offer/i);
    expect(h.enqueued).toEqual([]);
  });

  it("moves ordinary worker lineage under owner handoff without copying mode or pending approval", async () => {
    const h = await createHarness({ enableMcp: true });
    const from = await h.spawn("claude", { labels: { "paseo.role": "assistant" } });
    const to = await h.spawn("claude");
    await h.agentManager.setSessionCoordinationRole(to.id, "lead", () => true);
    const worker = await h.spawn("claude", { parentId: from.id, modeId: "default" });
    const session = h.clients.claude.sessions[2]!;
    const request = {
      serverId: "srv_local",
      workerId: worker.id,
      previousLeadId: from.id,
      nextLeadId: to.id,
      authorize: () => true,
      sameActiveProject: async () => true,
    };
    const policy = (callerAgentId: string) =>
      createAgentCallerPolicy({
        callerAgentId,
        serverId: request.serverId,
        agentManager: h.agentManager,
        agentStorage: h.agentStorage,
        providerSnapshotManager: h.providerSnapshotManager,
      });
    const target = { agentId: worker.id };
    expect(await policy(from.id).isDescendant(target)).toBe(true);
    expect(await policy(to.id).isDescendant(target)).toBe(false);
    const routes: (string | undefined)[] = [];
    h.agentManager.setAgentParentChangedCallback((id, parent) => {
      if (id === worker.id) routes.push(parent);
    });
    session.requestPermission("fixture-pending");
    await expect(h.agentManager.handoffLocalWorker(request)).rejects.toThrow(/pending approval/);
    expect(await policy(from.id).isDescendant(target)).toBe(true);
    await session.respondToPermission("fixture-pending", { behavior: "deny" });
    await expect(h.agentManager.handoffLocalWorker(request)).resolves.toMatchObject({
      changed: true,
    });
    expect(routes).toEqual([to.id]);
    expect(await policy(from.id).isDescendant(target)).toBe(false);
    expect(await policy(to.id).isDescendant(target)).toBe(true);
    expect(h.agentManager.getAgent(worker.id)).toMatchObject({ session, currentModeId: "default" });
    expect(h.agentManager.hasPendingPermissions(worker.id)).toBe(false);
    expect(session.responded).toEqual([
      { requestId: "fixture-pending", response: { behavior: "deny" } },
    ]);
    type Options = Parameters<typeof createPaseoToolCatalog>[0];
    const catalog = (agentId: string, authorizedProject = true) =>
      h.catalogFor(agentId, {
        agentCallerBound: true,
        serverId: request.serverId,
        workspaceRegistry: {
          get: async (workspaceId: string) => ({
            workspaceId,
            projectId: "docs",
            archivedAt: null,
          }),
        } as unknown as NonNullable<Options["workspaceRegistry"]>,
        projectRegistry: { get: async () => ({ archivedAt: null }) } as unknown as NonNullable<
          Options["projectRegistry"]
        >,
        daemonConfigStore: {
          get: () => ({ projectWorkerDelegation: { docs: authorizedProject } }),
        } as NonNullable<Options["daemonConfigStore"]>,
      });
    session.requestPermission("new-read", (permission) => {
      markRuntimePaseoDelegablePermission(permission, session.config, "paseo", "list_workspaces");
    });
    session.requestPermission("native-shell");
    const review = (id: string, requestId: string, authorizedProject = true) =>
      catalog(id, authorizedProject).executeTool("review_remote_permission", {
        agentId: worker.id,
        requestId,
        decision: "allow",
      });
    // Handoff changes lineage. Both Leads retain management of proven requests.
    await expect(review(from.id, "native-shell", false)).rejects.toThrow();
    await expect(review(to.id, "native-shell")).rejects.toThrow();
    await expect(review(to.id, "new-read", false)).resolves.toMatchObject({
      structuredContent: { success: true },
    });
    await expect(review(to.id, "new-read")).rejects.toThrow(/not available/i);
    expect(session.responded.map(({ requestId }) => requestId)).toEqual([
      "fixture-pending",
      "new-read",
    ]);
  });

  it("archives a nested background reviewer through a stored archived parent without a workspace", async () => {
    const h = await createHarness();
    const caller = await h.spawn("claude");
    const parent = await h.spawn("codex", { parentId: caller.id });
    const child = await h.spawn("claude", { parentId: parent.id, background: true });
    const stranger = await h.spawn("claude", { background: true });
    await h.agentManager.setSessionCoordinationRole(caller.id, "worker", () => true);
    const catalog = h.catalogFor(caller.id, { agentCallerBound: true, serverId: "srv_local" });
    const archive = (agentId: string) => catalog.executeTool("archive_agent", { agentId });
    await h.agentManager.flush();
    await archive(parent.id);
    expect((await h.agentStorage.get(parent.id))?.archivedAt).toBeTruthy();
    expect((await h.agentStorage.get(child.id))?.archivedAt).toBeFalsy();
    await expect(archive(stranger.id)).rejects.toThrow();
    await expect(archive(child.id)).resolves.toMatchObject({
      structuredContent: { success: true },
    });
    expect((await h.agentStorage.get(child.id))?.archivedAt).toBeTruthy();
  });

  it("archives inactive descendants without depending on the caller's coordination role", async () => {
    const h = await createHarness();
    const caller = await h.spawn("claude");
    const first = await h.spawn("claude", { parentId: caller.id });
    const second = await h.spawn("claude", { parentId: caller.id });
    const unrelated = await h.spawn("claude", { labels: { "paseo.role": "assistant" } });
    await h.agentManager.setSessionCoordinationRole(caller.id, "lead", () => true);
    const catalog = h.catalogFor(caller.id, {
      agentCallerBound: true,
      workspaceRegistry: {
        get: async () => ({ archivedAt: null, projectId: "docs", untrustedSource: false }),
      } as unknown as NonNullable<
        Parameters<typeof createPaseoToolCatalog>[0]["workspaceRegistry"]
      >,
      projectRegistry: { get: async () => ({ archivedAt: null }) } as unknown as NonNullable<
        Parameters<typeof createPaseoToolCatalog>[0]["projectRegistry"]
      >,
    });
    const archive = (agentId: string) => catalog.executeTool("archive_agent", { agentId });
    const another = await h.spawn("claude", { labels: { "paseo.role": "assistant" } });
    await expect(archive(another.id)).resolves.toMatchObject({
      structuredContent: { success: true },
    });
    expect((await h.agentStorage.get(another.id))?.archivedAt).toBeTruthy();
    await expect(archive(first.id)).resolves.toMatchObject({
      structuredContent: { success: true },
    });
    await h.agentManager.setSessionCoordinationRole(caller.id, "worker", () => true);
    await expect(archive(unrelated.id)).rejects.toThrow();
    await expect(archive(second.id)).resolves.toMatchObject({
      structuredContent: { success: true },
    });
    expect((await h.agentStorage.get(first.id))?.archivedAt).toBeTruthy();
    expect((await h.agentStorage.get(second.id))?.archivedAt).toBeTruthy();
    expect((await h.agentStorage.get(unrelated.id))?.archivedAt).toBeFalsy();
  });

  it("lets a promoted fork read its own context and notes without inheriting another Lead's records or tools", async () => {
    const h = await createHarness();
    const original = await h.spawn("claude", { labels: { "paseo.role": "assistant" } });
    const promoted = await h.spawn("claude");
    await h.agentManager.setSessionCoordinationRole(promoted.id, "lead", () => true);
    const note = (text: string) => ({
      noteId: randomUUID(),
      sourceServerId: "srv_local",
      sourceAgentId: original.id,
      text,
    });
    await depositPassiveLeadNote({
      home: h.workdir,
      recipientId: original.id,
      note: note("Only the original Lead"),
      assertAllowed: () => {},
    });
    await depositPassiveLeadNote({
      home: h.workdir,
      recipientId: promoted.id,
      note: note("Only this fork"),
      assertAllowed: () => {},
    });
    const accountUsage = vi.fn(async () => []);
    const workspace = { archivedAt: null, projectId: "doc-project", untrustedSource: false };
    const options = {
      agentCallerBound: true,
      paseoHome: h.workdir,
      listLeadUsageReports: accountUsage,
      workspaceRegistry: { get: async () => workspace } as unknown as NonNullable<
        Parameters<typeof createPaseoToolCatalog>[0]["workspaceRegistry"]
      >,
      projectRegistry: { get: async () => ({ archivedAt: null }) } as unknown as NonNullable<
        Parameters<typeof createPaseoToolCatalog>[0]["projectRegistry"]
      >,
    };
    const catalog = h.catalogFor(promoted.id, options);
    const invoke = (name: string, args: Record<string, unknown> = {}) =>
      catalog.executeTool(name, args);
    const context = await invoke("get_own_context_status");
    expect(context.structuredContent).toMatchObject({
      provider: "claude",
      canRequestCompaction: false,
      account: null,
    });
    expect(accountUsage).not.toHaveBeenCalled();
    const notes = await invoke("list_passive_lead_notes");
    expect(notes.structuredContent).toMatchObject({ notes: [{ text: "Only this fork" }] });
    expect(JSON.stringify(notes)).not.toContain("Only the original Lead");
    await expect(
      invoke("run_reviewed_workspace_command", { command: "printf harmless" }),
    ).rejects.toThrow();
    await expect(invoke("archive_agent", { agentId: original.id })).resolves.toMatchObject({
      structuredContent: { success: true },
    });
    const review = { agentId: original.id, requestId: "old-request", decision: "allow" };
    const mismatch = /not available for delegated review/;
    await expect(invoke("review_remote_permission", review)).rejects.toThrow(mismatch);
    await expect(
      invoke("review_remote_permission", { ...review, agentId: randomUUID() }),
    ).rejects.toThrow(mismatch);
    await expect(
      h
        .catalogFor(promoted.id, { ...options, agentCallerBound: false })
        .executeTool("review_remote_permission", review),
    ).rejects.toThrow(mismatch);

    await expect(
      h
        .catalogFor(promoted.id, { ...options, agentCallerBound: false })
        .executeTool("list_passive_lead_notes", {}),
    ).rejects.toThrow();
    workspace.untrustedSource = true;
    await expect(invoke("list_passive_lead_notes")).rejects.toThrow();
    workspace.untrustedSource = false;
    await h.agentManager.setSessionCoordinationRole(promoted.id, "worker", () => true);
    await expect(invoke("get_own_context_status")).resolves.toMatchObject({
      structuredContent: { provider: "claude" },
    });
    await expect(invoke("list_passive_lead_notes")).resolves.toMatchObject({
      structuredContent: { notes: [{ text: "Only this fork" }] },
    });
  });

  it("switches project roles in place and clears obsolete parent routing", async () => {
    const h = await createHarness();
    const first = await h.spawn("claude", { labels: { "paseo.role": "assistant" } });
    const next = await h.spawn("claude", {
      parentId: first.id,
      labels: { "paseo.parent-server-id": "old-host" },
    });
    const session = h.agentManager.getAgent(next.id)?.session;
    await h.agentManager.changeWorkRole(next.id, { kind: "lead" });
    const promoted = h.agentManager.getAgent(next.id);
    expect(promoted?.session).toBe(session);
    expect(promoted?.labels["paseo.role"]).toBe("assistant");
    expect(promoted?.labels[PARENT_AGENT_ID_LABEL]).toBeUndefined();
    expect(promoted?.labels["paseo.parent-server-id"]).toBeUndefined();
    await h.agentManager.changeWorkRole(first.id, { kind: "worker", parentAgentId: next.id });
    expect(h.agentManager.getAgent(first.id)?.labels[PARENT_AGENT_ID_LABEL]).toBe(next.id);
    await h.agentManager.setSessionCoordinationRole(first.id, "lead", () => true);
    await expect(
      h.agentManager.changeWorkRole(next.id, { kind: "worker", parentAgentId: first.id }),
    ).rejects.toThrow(/cycle/);
    expect(h.agentManager.getAgent(next.id)?.labels[PARENT_AGENT_ID_LABEL]).toBeUndefined();
    await expect(
      h.agentManager.changeWorkRole(next.id, {
        kind: "worker",
        parentAgentId: next.id,
      }),
    ).rejects.toThrow();
  });

  it("surfaces and resolves only a proven one-time terminal request across independent Leads", async () => {
    const h = await createHarness({ enableMcp: true });
    const asLead = { labels: { "paseo.role": "assistant" } };
    const manager = await h.spawn("claude", asLead);
    const target = await h.spawn("claude", asLead);
    const unrelated = await h.spawn("claude", asLead);
    const [, targetSession] = h.clients.claude.sessions;
    const link = (linked: boolean, origin?: "native_owner") =>
      h.agentManager.changeProjectLeadLink(
        manager.id,
        { projectLeadId: target.id, linked },
        () => true,
        origin,
      );
    await link(true);
    const catalog = (callerAgentId: string, bound = true) =>
      h.catalogFor(callerAgentId, {
        agentCallerBound: bound,
        serverId: "srv_local",
        workspaceRegistry: {
          get: async () => ({
            workspaceId: "wks_1",
            projectId: "project_1",
            archivedAt: null,
          }),
        } as unknown as NonNullable<
          Parameters<typeof createPaseoToolCatalog>[0]["workspaceRegistry"]
        >,
        projectRegistry: { get: async () => ({ archivedAt: null }) } as unknown as NonNullable<
          Parameters<typeof createPaseoToolCatalog>[0]["projectRegistry"]
        >,
      });
    const config = targetSession!.config;
    const paseo = config.mcpServers?.paseo;
    if (paseo?.type !== "http" || !paseo.headers?.Authorization) {
      throw new Error("Expected a daemon-issued MCP token for the target Lead");
    }
    const authorizationHeader = paseo.headers.Authorization;
    const resolveCaller = (queryCallerAgentId?: string) =>
      resolveAgentMcpCaller({
        authorizationHeader,
        queryCallerAgentId,
        resolveAgentToken: (token) => h.mcpTokens.resolve(token),
        localCredential: null,
        passwordHash: undefined,
      });
    expect(await resolveCaller()).toEqual({ kind: "agent", agentId: target.id });
    expect(await resolveCaller(manager.id)).toMatchObject({ kind: "forbidden" });
    const requestId = "verified-terminals";
    targetSession!.requestPermission(requestId, (request) => {
      request.name = "paseo-list_terminals";
      markLinkedLeadToolReview(request, config, "paseo", "list_terminals", { allow: "once" });
    });
    targetSession!.requestPermission("same-title-without-proof", (request) => {
      request.name = "paseo-list_terminals";
    });
    await h.agentManager.flush();
    const list = async (id: string, bound = true) =>
      (await catalog(id, bound).executeTool("list_pending_permissions", {})).structuredContent;
    const resolve = (id: string, nextId = requestId, bound = true) =>
      catalog(id, bound).executeTool("review_remote_permission", {
        agentId: target.id,
        requestId: nextId,
        decision: "allow",
      });

    const hiddenInput = {
      agentId: target.id,
      reviewScope: "owner_only",
      request: { id: "same-title-without-proof" },
    };
    const visible = {
      permissions: [{ agentId: target.id, request: { id: requestId } }, hiddenInput],
    };
    expect(await list(manager.id)).toMatchObject(visible);
    await link(true, "native_owner");
    expect(await list(unrelated.id)).toMatchObject(visible);
    expect(await list(manager.id, false)).toEqual({ permissions: [] });
    await expect(resolve(unrelated.id, "same-title-without-proof")).rejects.toThrow();
    await expect(resolve(manager.id, requestId, false)).rejects.toThrow();
    await expect(resolve(manager.id, "same-title-without-proof")).rejects.toThrow();

    expect(await list(manager.id)).toMatchObject({
      permissions: [{ agentId: target.id, request: { id: requestId } }, hiddenInput],
    });
    await link(false, "native_owner");
    expect(await list(manager.id)).toMatchObject(visible);
    expect((await resolve(manager.id)).structuredContent).toEqual({ success: true });
    expect(targetSession!.responded).toEqual([
      { requestId, response: { behavior: "allow", selectedActionId: "once" } },
    ]);
    expect(await list(manager.id)).toMatchObject({ permissions: [hiddenInput] });
    await expect(resolve(manager.id)).rejects.toThrow();
    h.mcpTokens.revoke(target.id);
    expect(await resolveCaller()).toEqual({ kind: "unauthorized" });
  });

  it("reviews proven worker requests across projects without exposing owner-only inputs", async () => {
    const h = await createHarness({ enableMcp: true });
    const asLead = { labels: { "paseo.role": "assistant" } };
    const manager = await h.spawn("claude", { ...asLead, workspaceId: "manager" });
    const lead = await h.spawn("claude", { ...asLead, workspaceId: "lead" });
    const worker = await h.spawn("claude", { parentId: lead.id, workspaceId: "worker" });
    const nested = await h.spawn("claude", { parentId: worker.id, workspaceId: "worker" });
    const other = await h.spawn("claude", { parentId: lead.id, workspaceId: "other" });
    const outsider = await h.spawn("claude", { ...asLead, workspaceId: "other" });
    const [, , workerSession, nestedSession, otherSession] = h.clients.claude.sessions;
    const mark = (session: NonNullable<typeof workerSession>, id: string) =>
      session.requestPermission(id, (req) =>
        markRuntimePaseoDelegablePermission(req, session.config, "paseo", "list_workspaces"),
      );
    workerSession!.requestPermission("worker", (req) =>
      markLinkedLeadToolReview(req, workerSession!.config, "paseo", "list_terminals", {
        allow: "once",
      }),
    );
    mark(nestedSession!, "nested");
    mark(otherSession!, "different-project");
    workerSession!.requestPermission("unproven");
    await h.agentManager.flush();
    let grants: Record<string, boolean> = { delegated: true, other: true };
    type Opt = Parameters<typeof createPaseoToolCatalog>[0];
    const catalog = (id = manager.id, bound = true) =>
      h.catalogFor(id, {
        agentCallerBound: bound,
        serverId: "srv_local",
        daemonConfigStore: {
          get: () => ({
            projectWorkerDelegation: grants,
          }),
        } as NonNullable<Opt["daemonConfigStore"]>,
        workspaceRegistry: {
          get: async (workspaceId: string) => ({
            workspaceId,
            projectId:
              workspaceId === "lead" || workspaceId === "worker" ? "delegated" : workspaceId,
            archivedAt: null,
          }),
        } as unknown as NonNullable<Opt["workspaceRegistry"]>,
        projectRegistry: { get: async () => ({ archivedAt: null }) } as unknown as NonNullable<
          Opt["projectRegistry"]
        >,
      });
    const list = async (id = manager.id, bound = true) =>
      (await catalog(id, bound).executeTool("list_pending_permissions", {})).structuredContent;
    const review = (agentId: string, requestId: string) =>
      catalog().executeTool("review_remote_permission", { agentId, requestId, decision: "allow" });
    const generic = (agentId: string, requestId: string) =>
      catalog().executeTool("respond_to_permission", {
        agentId,
        requestId,
        response: { behavior: "allow" },
      });
    const link = (linked: boolean) =>
      h.agentManager.changeProjectLeadLink(
        manager.id,
        { projectLeadId: lead.id, linked },
        () => true,
        "native_owner",
      );

    const expectedIds = [worker.id, worker.id, nested.id, other.id].sort();
    const listedIds = async (id: string) =>
      ((await list(id)) as { permissions: { agentId: string }[] }).permissions
        .map((row) => row.agentId)
        .sort();
    expect(await listedIds(manager.id)).toEqual(expectedIds);
    await link(true);
    expect(await listedIds(outsider.id)).toEqual(expectedIds);
    expect(await list(manager.id, false)).toEqual({ permissions: [] });
    expect(await list()).toEqual({
      permissions: expect.arrayContaining([
        expect.objectContaining({
          agentId: worker.id,
          request: expect.objectContaining({ id: "worker" }),
        }),
        expect.objectContaining({
          agentId: nested.id,
          request: expect.objectContaining({ id: "nested" }),
        }),
      ]),
    });
    expect(await listedIds(manager.id)).toEqual(expectedIds);
    await expect(generic(worker.id, "unproven")).rejects.toThrow();
    await expect(
      catalog(manager.id, false).executeTool("review_remote_permission", {
        agentId: worker.id,
        requestId: "worker",
        decision: "allow",
      }),
    ).rejects.toThrow();
    await expect(
      catalog().executeTool("respond_to_permission", {
        agentId: worker.id,
        requestId: "worker",
        response: { behavior: "allow", selectedActionId: "unproven-action" },
      }),
    ).rejects.toThrow();
    expect((await review(other.id, "different-project")).structuredContent).toEqual({
      success: true,
    });
    grants = { other: true };
    expect(await listedIds(manager.id)).toEqual([worker.id, worker.id, nested.id].sort());
    grants = { delegated: true, other: true };
    await link(false);
    await expect(generic(worker.id, "unproven")).rejects.toThrow();
    expect(
      (
        await catalog().executeTool("respond_to_permission", {
          agentId: worker.id,
          requestId: "worker",
          response: { behavior: "allow", updatedPermissions: [{ type: "addRules" }] },
        })
      ).structuredContent,
    ).toEqual({ success: true, persistentPermissionsApplied: false });
    await expect(generic(worker.id, "worker")).rejects.toThrow(/No matching pending request/);
    expect((await review(nested.id, "nested")).structuredContent).toEqual({ success: true });
    expect(workerSession!.responded).toEqual([
      { requestId: "worker", response: { behavior: "allow", selectedActionId: "once" } },
    ]);
    expect(nestedSession!.responded).toEqual([
      { requestId: "nested", response: { behavior: "allow" } },
    ]);
    const pending = {
      agentId: worker.id,
      reviewScope: "owner_only",
      request: { id: "unproven", provider: "claude" },
    };
    const remaining = await list();
    expect(remaining).toMatchObject({ permissions: [pending] });
    expect(JSON.stringify(remaining)).not.toContain("echo hi");
    await expect(review(nested.id, "nested")).rejects.toThrow();
    await expect(
      catalog(lead.id).executeTool("review_remote_permission", {
        agentId: nested.id,
        requestId: "nested",
        decision: "allow",
      }),
    ).rejects.toThrow(/not available for delegated review/i);
    expect(nestedSession!.responded).toHaveLength(1);
    const codex = await h.spawn("codex", { parentId: lead.id, workspaceId: "worker" });
    h.clients.codex.sessions.at(-1)!.requestPermission("capture", (req) => {
      req.name = "CodexBash";
      req.input = { command: "private-argument" };
    });
    await h.agentManager.flush();
    for (const reviewer of [lead.id, manager.id]) {
      const visible = await list(reviewer);
      expect(visible).toMatchObject({
        permissions: [
          pending,
          {
            agentId: codex.id,
            reviewScope: "owner_only",
            request: { id: "capture", name: "CodexBash" },
          },
        ],
      });
      expect(JSON.stringify(visible)).not.toContain("private-argument");
    }
    await expect(review(codex.id, "capture")).rejects.toThrow();
    grants = {};
    expect(await list()).toMatchObject({
      permissions: [pending, { agentId: codex.id, reviewScope: "owner_only" }],
    });
    await expect(review(codex.id, "capture")).rejects.toThrow();
  });

  it("preserves mode-less provider support for unattended callers without widening attended mode ceilings", async () => {
    const h = await createHarness();
    const attended = await h.spawn("claude", { modeId: "plan" });
    const unattended = await h.spawn("claude", { modeId: "bypassPermissions" });
    await expect(
      h.catalogFor(attended.id).executeTool("create_agent", createArgs("pi/default")),
    ).rejects.toThrow(/mode|ceiling/i);

    const created = await h
      .catalogFor(unattended.id)
      .executeTool("create_agent", createArgs("pi/default"));
    expect(created.structuredContent).toMatchObject({ type: "pi" });
    const childId = (created.structuredContent as { agentId: string }).agentId;
    expect(h.agentManager.getAgent(childId)?.labels).toMatchObject({
      [PARENT_AGENT_ID_LABEL]: unattended.id,
    });
  });

  it("denies explicit escalation when a planning Lead creates a managed worker", async () => {
    const h = await createHarness({ openCodeDefaults: { auto_accept: true } });
    const planCaller = await h.spawn("claude", { modeId: "plan" });
    const catalog = h.catalogFor(planCaller.id);
    for (const [provider, settings] of [
      ["codex/gpt-5.4", { modeId: "full-access" }],
      ["claude/sonnet", { modeId: "bypassPermissions" }],
      ["custom-acp/default", { modeId: "yolo" }],
      ["opencode/model", { modeId: "plan", features: { auto_accept: true } }],
    ] as const) {
      await expect(
        catalog.executeTool("create_agent", createArgs(provider, settings)),
      ).rejects.toThrow(/unattended|permissive|unclassified/i);
    }
    await expect(
      catalog.executeTool("create_agent", createArgs("claude/sonnet", { modeId: "plan" })),
    ).resolves.toMatchObject({ structuredContent: { currentModeId: "plan" } });
  });

  it("keeps ordinary collaboration independent of a worker mode change", async () => {
    const h = await createHarness();
    const planCaller = await h.spawn("claude", { modeId: "plan" });
    const child = await h.spawn("claude", { modeId: "plan", parentId: planCaller.id });
    const catalog = h.catalogFor(planCaller.id);

    await expect(
      catalog.executeTool("send_agent_prompt", { agentId: child.id, prompt: "go" }),
    ).resolves.toMatchObject({ structuredContent: { success: true } });
    expect(h.enqueued).toEqual([{ recipientId: child.id, sessionMode: undefined }]);
    expect(h.agentManager.getAgent(child.id)?.currentModeId).toBe("plan");

    const remote = remoteResolverFor(
      h,
      planCaller.id,
      new Map([
        [
          "remote-unrelated",
          { id: "remote-unrelated", provider: "claude", cwd: "/r", status: "idle", labels: {} },
        ],
      ]),
    );
    await expect(
      remote.resolver.use("srv_remote", (host) =>
        host.sendPrompt({ agentId: "remote-unrelated", prompt: "go" }, {}),
      ),
    ).resolves.toMatchObject({ structuredContent: { success: true } });
    expect(remote.sendMessage).toHaveBeenCalledTimes(1);
  });

  it("leaves schedules a constrained caller creates or updates to its harness", async () => {
    const h = await createHarness();
    const planCaller = await h.spawn("claude", { modeId: "plan" });
    const baseSchedule: StoredSchedule = {
      id: "sched-plan",
      name: "Plan",
      prompt: "Review",
      cadence: { type: "cron", expression: "0 9 * * *" },
      target: { type: "new-agent", config: { provider: "claude", cwd: h.workdir, modeId: "plan" } },
      status: "active",
      createdAt: "2026-01-01T00:00:00.000Z",
      updatedAt: "2026-01-01T00:00:00.000Z",
      nextRunAt: "2026-01-02T09:00:00.000Z",
      lastRunAt: null,
      pausedAt: null,
      expiresAt: null,
      maxRuns: null,
      runs: [],
    };
    const scheduleService = {
      createOrReplace: vi.fn(async (input) => ({
        ...baseSchedule,
        id: "sched-new",
        target: input.target,
      })),
      update: vi.fn(async (input) => ({ ...baseSchedule, id: input.id })),
      inspect: vi.fn(async () => baseSchedule),
    } as unknown as ScheduleService;
    const planCatalog = h.catalogFor(planCaller.id, { scheduleService });

    await expect(
      planCatalog.executeTool("create_schedule", {
        prompt: "Run",
        cron: "0 9 * * *",
        provider: "codex/gpt-5.4",
      }),
    ).resolves.toMatchObject({ structuredContent: expect.objectContaining({ id: "sched-new" }) });
    await expect(
      planCatalog.executeTool("create_schedule", {
        prompt: "Run",
        cron: "0 9 * * *",
        provider: "pi/default",
      }),
    ).resolves.toMatchObject({ structuredContent: expect.objectContaining({ id: "sched-new" }) });
    for (const mode of ["bypassPermissions", null]) {
      await expect(
        planCatalog.executeTool("update_schedule", { id: baseSchedule.id, mode }),
      ).resolves.toMatchObject({
        structuredContent: expect.objectContaining({ id: baseSchedule.id }),
      });
    }
  });

  it("stops a constrained caller from raising its own mode or enabling unattended options on itself", async () => {
    const h = await createHarness({ openCodeDefaults: { auto_accept: true } });
    const planCaller = await h.spawn("claude", { modeId: "plan" });
    const defaultCaller = await h.spawn("claude", { modeId: "default" });
    const autoCaller = await h.spawn("claude", { modeId: "auto" });
    const autoCodex = await h.spawn("codex", { modeId: "auto" });
    const reviewAcp = await h.spawn("custom-acp", { modeId: "review" });
    const openCodeCaller = await h.spawn("opencode", {
      modeId: "build",
      providerOptions: { auto_accept: false },
    });

    const planCatalog = h.catalogFor(planCaller.id);
    const defaultCatalog = h.catalogFor(defaultCaller.id);
    const autoCatalog = h.catalogFor(autoCaller.id);
    const codexCatalog = h.catalogFor(autoCodex.id);
    const acpCatalog = h.catalogFor(reviewAcp.id);
    const openCodeCatalog = h.catalogFor(openCodeCaller.id);

    for (const [catalog, tool, args] of [
      [planCatalog, "set_agent_mode", { agentId: planCaller.id, modeId: "acceptEdits" }],
      [planCatalog, "update_agent", { agentId: planCaller.id, settings: { modeId: "default" } }],
      [
        planCatalog,
        "send_agent_prompt",
        { agentId: planCaller.id, prompt: "go", sessionMode: "bypassPermissions" },
      ],
      [defaultCatalog, "set_agent_mode", { agentId: defaultCaller.id, modeId: "auto" }],
      [
        defaultCatalog,
        "set_agent_mode",
        { agentId: defaultCaller.id, modeId: "unknown-untrusted-mode" },
      ],
      [autoCatalog, "set_agent_mode", { agentId: autoCaller.id, modeId: "bypassPermissions" }],
      [codexCatalog, "set_agent_mode", { agentId: autoCodex.id, modeId: "full-access" }],
      [
        codexCatalog,
        "update_agent",
        { agentId: autoCodex.id, settings: { features: { approval_policy: "never" } } },
      ],
      [acpCatalog, "set_agent_mode", { agentId: reviewAcp.id, modeId: "yolo" }],
      [acpCatalog, "set_agent_mode", { agentId: reviewAcp.id, modeId: "other-unclassified" }],
      // Resetting auto_accept to null falls back to OpenCode's unattended provider default.
      [
        openCodeCatalog,
        "update_agent",
        { agentId: openCodeCaller.id, settings: { features: { auto_accept: null } } },
      ],
    ] as const) {
      await expect(catalog.executeTool(tool, args)).rejects.toThrow(PaseoToolInputError);
    }
    expect(h.agentManager.getAgent(planCaller.id)?.currentModeId).toBe("plan");
    expect(h.agentManager.getAgent(autoCaller.id)?.currentModeId).toBe("auto");

    // Downgrading, keeping the same (even unclassified) mode, and plain renames stay allowed.
    await expect(
      defaultCatalog.executeTool("set_agent_mode", { agentId: defaultCaller.id, modeId: "plan" }),
    ).resolves.toMatchObject({ structuredContent: { success: true, newMode: "plan" } });
    await expect(
      autoCatalog.executeTool("send_agent_prompt", {
        agentId: autoCaller.id,
        prompt: "go",
        sessionMode: "acceptEdits",
      }),
    ).resolves.toMatchObject({ structuredContent: expect.objectContaining({ success: true }) });
    expect(h.enqueued).toEqual([{ recipientId: autoCaller.id, sessionMode: "acceptEdits" }]);
    await expect(
      acpCatalog.executeTool("set_agent_mode", { agentId: reviewAcp.id, modeId: "review" }),
    ).resolves.toMatchObject({ structuredContent: { success: true, newMode: "review" } });
    await expect(
      planCatalog.executeTool("update_agent", {
        agentId: planCaller.id,
        name: "Renamed",
        labels: { role: "planner" },
        settings: { modeId: "plan" },
      }),
    ).resolves.toMatchObject({ structuredContent: { success: true } });
  });

  it("ranks self mode changes by explicit permissionTier and OpenCode built-in tiers", async () => {
    const h = await createHarness({
      openCodeModes: [
        { id: "plan", label: "Plan", colorTier: "#ff6b6b" },
        { id: "build", label: "Build", colorTier: "#4ecdc4" },
      ],
      customAcpModes: [
        {
          id: "auto",
          label: "Auto",
          colorTier: "moderate",
          permissionTier: "dangerous",
          isUnattended: false,
        },
        { id: "safe-colored", label: "Safe Colored", colorTier: "#38bdf8", permissionTier: "safe" },
        { id: "legacy-safe", label: "Legacy Safe", colorTier: "safe" },
      ],
    });
    const openCodePlan = await h.spawn("opencode", { modeId: "plan" });
    const acpCaller = await h.spawn("custom-acp", { modeId: "safe-colored" });
    const setOwnMode = (callerId: string, modeId: string) =>
      h.catalogFor(callerId).executeTool("set_agent_mode", { agentId: callerId, modeId });

    await expect(setOwnMode(openCodePlan.id, "build")).rejects.toThrow(
      "cannot set more permissive mode 'build'",
    );
    await expect(setOwnMode(acpCaller.id, "auto")).rejects.toThrow(
      "cannot set more permissive mode 'auto'",
    );
    await expect(setOwnMode(acpCaller.id, "legacy-safe")).resolves.toMatchObject({
      structuredContent: { success: true, newMode: "legacy-safe" },
    });
  });

  it.each([
    [undefined, "auto"],
    ["default", "default"],
    ["plan", "plan"],
  ] as const)(
    "maps Codex auto-review to supervised Claude unless explicitly set to %s",
    async (modeId, expected) => {
      const h = await createHarness();
      const parent = await h.spawn("codex", { modeId: "auto-review" });
      await expect(
        h.catalogFor(parent.id).executeTool("create_agent", {
          provider: "claude/sonnet",
          title: "Cross-provider worker",
          initialPrompt: "Inspect the project.",
          taskKind: "read-only",
          ...(modeId ? { settings: { modeId } } : {}),
        }),
      ).resolves.toMatchObject({ structuredContent: { currentModeId: expected } });
    },
  );

  it("preflights the selected Claude review mode before creating a development checkout", async () => {
    const h = await createHarness();
    const parent = await h.spawn("codex", { modeId: "auto-review" });
    await mkdir(join(h.workdir, ".git"));
    vi.mocked(h.providerSnapshotManager.listModels).mockResolvedValue([
      { provider: "claude", id: "sonnet", label: "Sonnet" },
    ]);
    const resolve = vi.mocked(h.providerSnapshotManager.resolveCreateConfig);
    resolve.mockRejectedValueOnce(new Error("stop before checkout"));
    await expect(
      h.catalogFor(parent.id).executeTool("create_agent", {
        provider: "claude/sonnet",
        title: "Development",
        initialPrompt: "Inspect the project.",
        taskKind: "development",
      }),
    ).rejects.toThrow("stop before checkout");
    expect(resolve).toHaveBeenCalledWith(
      expect.objectContaining({ provider: "claude", requestedMode: "auto" }),
    );
  });

  it("selects a compatible local worker without making the caller name the destination mode", async () => {
    const h = await createHarness();
    const codex = await h.spawn("codex", { modeId: "auto" });
    const plan = await h.spawn("claude", { modeId: "plan" });
    await expect(
      h.catalogFor(codex.id).executeTool("create_agent", {
        provider: "claude/sonnet",
        title: "Cross-provider worker",
        initialPrompt: "Inspect the project.",
      }),
    ).resolves.toMatchObject({ structuredContent: { currentModeId: "default" } });
    await expect(
      h.catalogFor(plan.id).executeTool("create_agent", {
        provider: "codex/gpt-5.4",
        title: "Outside planning ceiling",
        initialPrompt: "Inspect the project.",
      }),
    ).rejects.toThrow("Pass an explicit mode");
  });

  it("allows a same-mode child without loading the provider catalog", async () => {
    const h = await createHarness();
    const parent = await h.spawn("custom-acp", { modeId: "review" });
    const stub = createProviderSnapshotManagerStub();
    stub.classifyMode.mockImplementation((input) => h.providerSnapshotManager.classifyMode(input));
    stub.listModes.mockRejectedValue(new Error("catalog unavailable"));
    const policy = createAgentCallerPolicy({
      callerAgentId: parent.id,
      agentManager: h.agentManager,
      agentStorage: h.agentStorage,
      providerSnapshotManager: stub.manager,
    });
    await expect(
      policy.assertWithinCeiling({ provider: "custom-acp", cwd: h.workdir, modeId: "review" }),
    ).resolves.toBeUndefined();
    expect(stub.listModes).not.toHaveBeenCalled();
  });

  it("blocks self-approval and scopes permission listing and responses to descendants", async () => {
    const h = await createHarness();
    const parent = await h.spawn("claude", { modeId: "bypassPermissions" });
    const child = await h.spawn("claude", { modeId: "default", parentId: parent.id });
    const grandchild = await h.spawn("claude", { modeId: "default", parentId: child.id });
    const sibling = await h.spawn("claude", { modeId: "bypassPermissions", parentId: parent.id });
    const unrelated = await h.spawn("claude", { modeId: "default" });
    const foreignParentChild = await h.spawn("claude", {
      modeId: "default",
      labels: { [PARENT_AGENT_ID_LABEL]: parent.id, [PARENT_SERVER_ID_LABEL]: "srv_other" },
    });
    // Cycle outside any caller tree
    const cycleA = await h.spawn("claude", { modeId: "default" });
    const cycleB = await h.spawn("claude", { modeId: "default", parentId: cycleA.id });
    await h.agentManager.setLabels(cycleA.id, { [PARENT_AGENT_ID_LABEL]: cycleB.id });

    const [
      parentSession,
      childSession,
      grandchildSession,
      ,
      unrelatedSession,
      foreignSession,
      cycleASession,
    ] = h.clients.claude.sessions;
    parentSession!.requestPermission("perm-parent");
    childSession!.requestPermission("perm-child");
    grandchildSession!.requestPermission("perm-grandchild");
    unrelatedSession!.requestPermission("perm-unrelated");
    foreignSession!.requestPermission("perm-foreign");
    cycleASession!.requestPermission("perm-cycle");
    await h.agentManager.flush();

    const parentCatalog = h.catalogFor(parent.id, { serverId: "srv_local" });
    const siblingCatalog = h.catalogFor(sibling.id);
    const childCatalog = h.catalogFor(child.id);
    const visibleTo = async (catalog: ReturnType<Harness["catalogFor"]>) =>
      (
        (await catalog.executeTool("list_pending_permissions", {})).structuredContent as {
          permissions: Array<{ agentId: string }>;
        }
      ).permissions
        .map((entry) => entry.agentId)
        .sort();

    expect(await visibleTo(parentCatalog)).toEqual([child.id, grandchild.id].sort());
    expect(await visibleTo(childCatalog)).toEqual([grandchild.id]);
    expect(await visibleTo(siblingCatalog)).toEqual([]);

    const respond = (agentId: string, requestId: string) => ({
      agentId,
      requestId,
      response: { behavior: "allow" },
    });
    for (const [catalog, args] of [
      [parentCatalog, respond(parent.id, "perm-parent")],
      [parentCatalog, respond(unrelated.id, "perm-unrelated")],
      [parentCatalog, respond(foreignParentChild.id, "perm-foreign")],
      [childCatalog, respond(parent.id, "perm-parent")],
      [siblingCatalog, respond(child.id, "perm-child")],
      [siblingCatalog, respond(cycleA.id, "perm-cycle")],
    ] as const) {
      await expect(catalog.executeTool("respond_to_permission", args)).rejects.toThrow(
        PaseoToolInputError,
      );
    }

    await expect(
      parentCatalog.executeTool("respond_to_permission", respond(child.id, "perm-child")),
    ).resolves.toMatchObject({ structuredContent: { success: true } });
    await expect(
      parentCatalog.executeTool("respond_to_permission", respond(grandchild.id, "perm-grandchild")),
    ).resolves.toMatchObject({ structuredContent: { success: true } });
    expect(parentSession!.responded).toHaveLength(0);
    expect(childSession!.responded).toHaveLength(1);
    expect(grandchildSession!.responded).toHaveLength(1);
    expect(unrelatedSession!.responded).toHaveLength(0);
  });

  it("blocks reserved paseo.* labels on create_agent and update_agent while allowing custom labels", async () => {
    const h = await createHarness();
    const parent = await h.spawn("claude", { modeId: "plan" });
    const child = await h.spawn("claude", { modeId: "default", parentId: parent.id });
    const parentCatalog = h.catalogFor(parent.id);

    for (const key of [
      PARENT_AGENT_ID_LABEL,
      PARENT_SERVER_ID_LABEL,
      "paseo.open-agent-tab.client-1",
      "paseo.schedule-id",
      "PASEO.parent-agent-id",
    ]) {
      await expect(
        parentCatalog.executeTool("create_agent", {
          ...createArgs("claude/sonnet"),
          labels: { [key]: "spoof" },
        }),
      ).rejects.toThrow(PaseoToolInputError);
      await expect(
        parentCatalog.executeTool("update_agent", {
          agentId: child.id,
          labels: { [key]: "spoof" },
        }),
      ).rejects.toThrow(PaseoToolInputError);
    }

    const remote = remoteResolverFor(h, parent.id);
    await expect(
      remote.resolver.use("srv_remote", (host) =>
        host.createAgent(
          {
            ...createArgs("codex/gpt-5.4"),
            workspaceId: "wks_r",
            labels: { [PARENT_AGENT_ID_LABEL]: "spoof" },
          },
          {},
        ),
      ),
    ).rejects.toThrow(PaseoToolInputError);
    expect(remote.createAgent).not.toHaveBeenCalled();

    await expect(
      parentCatalog.executeTool("update_agent", { agentId: child.id, labels: { role: "worker" } }),
    ).resolves.toMatchObject({ structuredContent: { success: true } });
    expect(h.agentManager.getAgent(child.id)?.labels).toMatchObject({
      [PARENT_AGENT_ID_LABEL]: parent.id,
      role: "worker",
    });
  });

  it("keeps top-level owner calls and unattended callers unrestricted", async () => {
    const h = await createHarness();
    const codexParent = await h.spawn("codex", { modeId: "full-access" });
    const ownerCatalog = h.catalogFor(undefined);
    const codexCatalog = h.catalogFor(codexParent.id);

    await expect(
      codexCatalog.executeTool("update_agent", {
        agentId: codexParent.id,
        settings: { features: { approval_policy: "never" } },
      }),
    ).resolves.toMatchObject({ structuredContent: { success: true } });

    const unrelated = await h.spawn("claude", { modeId: "plan" });
    h.clients.claude.sessions[0]!.requestPermission("perm-owner");
    await h.agentManager.flush();
    await expect(
      ownerCatalog.executeTool("respond_to_permission", {
        agentId: unrelated.id,
        requestId: "perm-owner",
        response: { behavior: "allow" },
      }),
    ).resolves.toMatchObject({ structuredContent: { success: true } });
    await expect(
      ownerCatalog.executeTool("update_agent", {
        agentId: unrelated.id,
        labels: { "paseo.owner-tag": "ok" },
        settings: { modeId: "bypassPermissions" },
      }),
    ).resolves.toMatchObject({ structuredContent: { success: true } });
    expect(h.agentManager.getAgent(unrelated.id)?.currentModeId).toBe("bypassPermissions");
  });
});
