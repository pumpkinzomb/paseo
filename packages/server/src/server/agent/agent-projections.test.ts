import { AvatarPresenceRuntime, validateAvatarPresenceTarget } from "./avatar-presence.js";
import { AvatarGestureRuntime, type AvatarGestureRoute } from "./avatar-gestures.js";
import { afterEach, describe, expect, it, vi } from "vitest";
import { AvatarExpressionRuntime } from "./avatar-expression.js";

import { AGENT_LIFECYCLE_STATUSES } from "./agent-manager.js";
import {
  buildStoredAgentPayload,
  toAgentPayload,
  toAgentListItemPayload,
  toRecentProviderSessionDescriptorPayload,
  toStoredAgentRecord,
  type ManagedAgent,
} from "./agent-projections.js";
import type { AgentSession } from "./agent-sdk-types.js";
import type {
  AgentOptionControl,
  ImportableProviderSession,
  AgentPermissionRequest,
  AgentPersistenceHandle,
  AgentSessionConfig,
} from "./agent-sdk-types.js";

/** A provider with no defaults of its own: the effective options are the agent's own. */
const ownOptionsOnly = (_provider: string, own: Record<string, unknown> | undefined) => own ?? {};

describe("ephemeral avatar expressions", () => {
  afterEach(() => vi.useRealTimers());
  it("binds the live turn, expires without persistence, and isolates other agents", () => {
    vi.useFakeTimers();
    const changed = vi.fn(),
      runtime = new AvatarExpressionRuntime<ManagedAgent>(changed);
    const a = createManagedAgent({ lifecycle: "running" }),
      b = createManagedAgent({ id: "b", lifecycle: "running" });
    const cue = runtime.set(a, { expression: "smile", duration: 1 });
    expect(cue.turnId).toBe(a.activeTurnId);
    expect(toAgentPayload(a).avatarExpression).toEqual(cue);
    expect(toAgentPayload(b).avatarExpression).toBeNull();
    expect(runtime.set(b, { expression: "sad" }).generation).not.toBe(cue.generation);
    expect(toStoredAgentRecord(a)).not.toHaveProperty("avatarExpression");
    // Normal completion can keep the original short hold; it never restarts the expiry.
    a.activeTurnId = null;
    vi.advanceTimersByTime(900);
    expect(toAgentPayload(a).avatarExpression).toEqual(cue);
    vi.advanceTimersByTime(101);
    expect(toAgentPayload(a).avatarExpression).toBeNull();
    expect(changed).toHaveBeenCalledTimes(3);
  });
  it("does not revive cancelled turns, but ignores stale/history terminal signals", () => {
    vi.useFakeTimers();
    const runtime = new AvatarExpressionRuntime<ManagedAgent>(() => {});
    const a = createManagedAgent({ lifecycle: "running" });
    const cue = runtime.set(a, { expression: "smile" });
    runtime.terminal(a, "turn_canceled", "old-turn", false);
    runtime.terminal(a, "turn_failed", a.activeTurnId!, true);
    expect(a.avatarExpression).toEqual(cue);
    runtime.cancel(a);
    expect(() => runtime.set(a, { expression: "smile" })).toThrow(/live turn/);
    a.activeTurnId = "new-turn";
    runtime.set(a, { expression: "concerned" });
    runtime.terminal(a, "turn_failed", "new-turn", false);
    expect(a.avatarExpression).toBeNull();
  });
  it("rejects unavailable callers/bounds and replaces expiry safely", () => {
    vi.useFakeTimers();
    const runtime = new AvatarExpressionRuntime<ManagedAgent>(() => {});
    expect(() => runtime.set(createManagedAgent(), { expression: "smile" })).toThrow(/live turn/);
    const a = createManagedAgent({ lifecycle: "running" });
    expect(() => runtime.set(a, { expression: "smile", duration: 100 })).toThrow();
    const first = runtime.set(a, { expression: "smile", duration: 1 });
    vi.advanceTimersByTime(500);
    const next = runtime.set(a, { expression: "sad", duration: 2 });
    expect(next.sequence).toBeGreaterThan(first.sequence);
    vi.advanceTimersByTime(600);
    expect(a.avatarExpression).toEqual(next);
    runtime.clear(a);
    vi.advanceTimersByTime(3000);
    expect(a.avatarExpression).toBeNull();
  });
});

type ManagedAgentOverrides = Omit<Partial<ManagedAgent>, "config" | "pendingPermissions"> & {
  config?: Partial<AgentSessionConfig>;
  pendingPermissions?: Map<string, AgentPermissionRequest>;
};

function createManagedAgent(overrides: ManagedAgentOverrides = {}): ManagedAgent {
  const now = new Date("2025-01-01T00:00:00.000Z");
  const baseConfig: AgentSessionConfig = {
    provider: "claude",
    cwd: "/tmp/project",
    modeId: "plan",
    model: "claude-3.5-sonnet",
    providerOptions: { allowedTools: ["Read"] },
  };

  const basePersistence: AgentPersistenceHandle = {
    provider: "claude",
    sessionId: "persist-1",
    metadata: { branch: "feature/refactor" },
  };

  const configOverrides = overrides.config ?? {};
  const {
    config: _ignoredConfig,
    pendingPermissions: pendingPermissionsOverride,
    lifecycle = "idle",
    ...restOverrides
  } = overrides;

  const sessionValue =
    lifecycle === "closed" ? null : (restOverrides.session ?? ({} as AgentSession));
  const activeForegroundTurnIdValue =
    restOverrides.activeForegroundTurnId ?? (lifecycle === "running" ? "test-turn-id" : null);
  const lastErrorValue =
    restOverrides.lastError ?? (lifecycle === "error" ? "encountered error" : undefined);

  const agent: ManagedAgent = {
    id: "agent-123",
    provider: "claude",
    cwd: "/tmp/project",
    session: sessionValue,
    sessionId: "session-123",
    capabilities: {
      supportsStreaming: true,
      supportsSessionPersistence: true,
      supportsDynamicModes: true,
      supportsMcpServers: true,
      supportsReasoningStream: true,
      supportsToolInvocations: true,
    },
    config: { ...baseConfig, ...configOverrides },
    lifecycle,
    createdAt: now,
    updatedAt: now,
    availableModes: [
      { id: "plan", label: "Planning" },
      { id: "build", label: "Building", description: "Detailed" },
    ],
    currentModeId: "plan",
    pendingPermissions: pendingPermissionsOverride ?? new Map<string, AgentPermissionRequest>(),
    activeForegroundTurnId: activeForegroundTurnIdValue,
    activeTurnId: activeForegroundTurnIdValue,
    activeTurnStartedAt: lifecycle === "running" ? new Date("2025-01-01T00:00:01.000Z") : null,
    foregroundTurnWaiters: new Set(),
    unsubscribeSession: null,
    timeline: [],
    runtimeInfo: {
      provider: "claude",
      sessionId: "session-123",
      model: "claude-3.5-sonnet",
      modeId: "plan",
    },
    persistence: { ...basePersistence },
    lastUsage: undefined,
    lastError: lastErrorValue,
    historyPrimed: true,
    lastUserMessageAt: now,
    attention: { requiresAttention: false },
  };

  return {
    ...agent,
    ...restOverrides,
    lifecycle,
    config: agent.config,
    pendingPermissions: agent.pendingPermissions,
  };
}

it("projects the daemon-owned active turn identity", () => {
  expect(toAgentPayload(createManagedAgent({ lifecycle: "running" })).activeTurn).toEqual({
    turnId: "test-turn-id",
    startedAt: "2025-01-01T00:00:01.000Z",
  });
});

function createPermission(overrides: Partial<AgentPermissionRequest> = {}): AgentPermissionRequest {
  const base: AgentPermissionRequest = {
    id: "perm-1",
    provider: "claude",
    name: "execute_command",
    kind: "tool",
    title: "Run command",
    description: "Execute shell command",
    input: { command: "ls", args: undefined },
    suggestions: [{ behavior: "allow" }],
    metadata: { requestedAt: new Date("2025-02-01T12:00:00.000Z") },
  };
  return { ...base, ...overrides };
}

describe("toStoredAgentRecord", () => {
  it("retains only the same native session's measured context after the runtime closes", () => {
    const context = { contextWindowUsedTokens: 42_000, contextWindowMaxTokens: 200_000 };
    const record = toStoredAgentRecord(
      createManagedAgent({
        provider: "claude",
        config: { provider: "claude", model: "test-model" },
        lifecycle: "closed",
        persistence: { provider: "claude", sessionId: "known-conversation" },
        lastUsage: { ...context, inputTokens: 10, totalCostUsd: 0.1 },
      }),
    );
    expect(buildStoredAgentPayload(record, ["claude"], ownOptionsOnly).lastUsage).toEqual(context);
    expect(
      buildStoredAgentPayload(
        {
          ...record,
          persistence: { provider: "claude", sessionId: "other-conversation" },
        },
        ["claude"],
        ownOptionsOnly,
      ).lastUsage,
    ).toBeUndefined();
    expect(
      buildStoredAgentPayload(
        {
          ...record,
          config: { ...record.config, model: "another-model" },
        },
        ["claude"],
        ownOptionsOnly,
      ).lastUsage,
    ).toBeUndefined();
  });

  it("captures lifecycle metadata, config, and persistence", () => {
    const agent = createManagedAgent({
      currentModeId: "focus",
      persistence: {
        provider: "claude",
        sessionId: "persist-2",
        metadata: { resumedAt: new Date("2025-01-05T00:00:00.000Z"), note: "warm" },
      },
    });

    const record = toStoredAgentRecord(agent, { title: "Refactor Agent" });

    expect(record).toMatchObject({
      id: agent.id,
      provider: agent.provider,
      cwd: agent.cwd,
      title: "Refactor Agent",
      lastStatus: agent.lifecycle,
      lastModeId: "focus",
    });
    expect(record.createdAt).toBe(agent.createdAt.toISOString());
    expect(record.updatedAt).toBe(agent.updatedAt.toISOString());
    expect(record.lastActivityAt).toBe(agent.updatedAt.toISOString());
    expect(record.lastUserMessageAt).toBe(agent.lastUserMessageAt?.toISOString());
    expect(record.persistence).toEqual({
      provider: "claude",
      sessionId: "persist-2",
      metadata: {
        resumedAt: "2025-01-05T00:00:00.000Z",
        note: "warm",
      },
    });
    expect(record.runtimeInfo).toEqual({
      provider: "claude",
      sessionId: "session-123",
      model: "claude-3.5-sonnet",
      modeId: "plan",
    });
    expect(record.config).toEqual({
      modeId: agent.config.modeId,
      model: agent.config.model,
      providerOptions: { allowedTools: ["Read"] },
    });

    record.config!.providerOptions!.allowedTools = ["Bash"];
    expect(agent.config.providerOptions!.allowedTools).toEqual(["Read"]);
    record.persistence!.sessionId = "mutated";
    expect(agent.persistence!.sessionId).toBe("persist-2");
  });

  it("falls back to config mode when current mode is null and handles null title", () => {
    const agent = createManagedAgent({
      currentModeId: null,
      config: { modeId: "auto" },
      lastUserMessageAt: null,
    });

    const record = toStoredAgentRecord(agent);
    expect(record.title).toBeNull();
    expect(record.lastModeId).toBe("auto");
    expect(record.lastUserMessageAt).toBeNull();
  });

  it("omits config when no serializable fields exist", () => {
    const agent = createManagedAgent({
      config: {
        modeId: undefined,
        model: undefined,
        providerOptions: undefined,
        toolPolicy: undefined,
      },
    });

    const record = toStoredAgentRecord(agent);
    expect(record.config).toBeNull();
  });

  it("propagates lifecycle status for all states", () => {
    for (const status of AGENT_LIFECYCLE_STATUSES) {
      const agent = createManagedAgent({ lifecycle: status });
      const record = toStoredAgentRecord(agent);
      expect(record.lastStatus).toBe(status);
    }
  });
});

describe("toAgentPayload", () => {
  it("serializes dates, clones arrays, and hides session", () => {
    const permissionA = createPermission({ id: "perm-a" });
    const permissionB = createPermission({
      id: "perm-b",
      provider: "codex",
      metadata: { requestedAt: new Date("2025-02-02T00:00:00.000Z"), extra: { flag: true } },
    });
    const pending = new Map([
      [permissionA.id, permissionA],
      [permissionB.id, permissionB],
    ]);
    const agent = createManagedAgent({
      pendingPermissions: pending,
      lastUsage: { inputTokens: 10, outputTokens: 20 },
      lastError: "boom",
    });

    const payload = toAgentPayload(agent, { title: "UI Payload" });

    expect(payload.createdAt).toBe(agent.createdAt.toISOString());
    expect(payload.updatedAt).toBe(agent.updatedAt.toISOString());
    expect(payload.lastUserMessageAt).toBe(agent.lastUserMessageAt?.toISOString());
    expect(payload.title).toBe("UI Payload");
    expect(payload.model).toBe(agent.config.model);
    expect(payload.thinkingOptionId).toBeNull();
    expect(payload.pendingPermissions.map((item) => item.id)).toEqual(["perm-a", "perm-b"]);
    expect(payload.pendingPermissions[0]).not.toBe(permissionA);
    expect(payload.pendingPermissions[0].input).toEqual({ command: "ls" });
    expect(payload.pendingPermissions[1].metadata).toEqual({
      requestedAt: "2025-02-02T00:00:00.000Z",
      extra: { flag: true },
    });
    expect(payload.runtimeInfo).toEqual(agent.runtimeInfo);
    expect(payload.runtimeInfo).not.toBe(agent.runtimeInfo);
    expect(payload.availableModes).not.toBe(agent.availableModes);
    expect(payload.availableModes).toEqual(agent.availableModes);
    expect(payload.capabilities).not.toBe(agent.capabilities);
    expect(payload.capabilities).toEqual(agent.capabilities);
    expect(payload.lastUsage).toEqual(agent.lastUsage);
    expect(payload.lastUsage).not.toBe(agent.lastUsage);
    expect(payload.lastError).toBe("boom");
    expect((payload as unknown as { session?: unknown }).session).toBeUndefined();

    payload.availableModes[0].label = "Changed";
    expect(agent.availableModes[0].label).toBe("Planning");
    payload.capabilities.supportsStreaming = false;
    expect(agent.capabilities.supportsStreaming).toBe(true);
    payload.pendingPermissions[0].title = "Mutated title";
    expect(permissionA.title).toBe("Run command");
  });

  it("changes the usage scope key when the harness session or its model changes", () => {
    function usageScopeKey(usageSession: ReturnType<NonNullable<AgentSession["usageSession"]>>) {
      const session = { usageSession: () => usageSession } as unknown as AgentSession;
      return toAgentPayload(createManagedAgent({ session })).usageScopeKey;
    }
    const scope = { provider: "claude", model: "opus", env: {}, sessionKey: "session-a" };

    expect(usageScopeKey(scope)).toBe(usageScopeKey({ ...scope }));
    expect(usageScopeKey({ ...scope, sessionKey: "session-b" })).not.toBe(usageScopeKey(scope));
    expect(usageScopeKey({ ...scope, model: "sonnet" })).not.toBe(usageScopeKey(scope));
    expect(usageScopeKey(null)).toBeUndefined();
  });

  it("omits usage when any numeric usage field is NaN", () => {
    const fields = [
      "inputTokens",
      "cachedInputTokens",
      "outputTokens",
      "totalCostUsd",
      "contextWindowMaxTokens",
      "contextWindowUsedTokens",
    ] as const;

    for (const field of fields) {
      const agent = createManagedAgent({
        lastUsage: {
          inputTokens: 10,
          cachedInputTokens: 5,
          outputTokens: 20,
          totalCostUsd: 0.5,
          contextWindowMaxTokens: 200_000,
          contextWindowUsedTokens: 100_000,
          [field]: Number.NaN,
        },
      });

      const payload = toAgentPayload(agent);
      expect(payload.lastUsage).toBeUndefined();
    }
  });

  it("produces null title and current mode even without overrides", () => {
    const agent = createManagedAgent({ currentModeId: null, lastUserMessageAt: null });
    const payload = toAgentPayload(agent);
    expect(payload.title).toBeNull();
    expect(payload.currentModeId).toBeNull();
    expect(payload.lastUserMessageAt).toBeNull();
    expect(payload.pendingPermissions).toEqual([]);
  });

  it("propagates lifecycle status for all states", () => {
    for (const status of AGENT_LIFECYCLE_STATUSES) {
      const agent = createManagedAgent({ lifecycle: status });
      const payload = toAgentPayload(agent);
      expect(payload.status).toBe(status);
    }
  });

  it("keeps persistence handles sanitized and detached", () => {
    const agent = createManagedAgent({
      persistence: {
        provider: "codex",
        sessionId: "persist-99",
        nativeHandle: { id: "native" } as unknown,
        metadata: {
          restored: new Date("2025-03-01T00:00:00.000Z"),
          empty: {},
          mcpServers: {
            hub: {
              type: "http",
              headers: { Authorization: "Bearer projection-secret" },
            },
          },
        },
      },
    });
    const payload = toAgentPayload(agent);
    expect(payload.persistence).toEqual({
      provider: "codex",
      sessionId: "persist-99",
      nativeHandle: { id: "native" },
      metadata: { restored: "2025-03-01T00:00:00.000Z" },
    });
    (payload.persistence as AgentPersistenceHandle).sessionId = "mutated";
    expect(agent.persistence!.sessionId).toBe("persist-99");
  });

  it("removes empty persistence metadata after projecting MCP configuration", () => {
    const payload = toAgentPayload(
      createManagedAgent({
        provider: "codex",
        config: { provider: "codex" },
        persistence: {
          provider: "codex",
          sessionId: "persist-mcp-only",
          metadata: { mcpServers: { hub: { type: "http", url: "https://hub.test/mcp" } } },
        },
      }),
    );

    expect(payload.persistence).toEqual({
      provider: "codex",
      sessionId: "persist-mcp-only",
    });
  });

  it("strips MCP metadata from stored wire payloads while preserving private persistence", () => {
    const record = toStoredAgentRecord(
      createManagedAgent({
        provider: "codex",
        config: { provider: "codex" },
        persistence: {
          provider: "codex",
          sessionId: "persist-stored",
          metadata: {
            conversationId: "conversation-stored",
            mcpServers: {
              hub: {
                type: "http",
                headers: { Authorization: "Bearer stored-projection-secret" },
              },
            },
          },
        },
      }),
    );

    const payload = buildStoredAgentPayload(record, ["codex"], ownOptionsOnly);

    expect(record.persistence?.metadata).toEqual({
      conversationId: "conversation-stored",
      mcpServers: {
        hub: {
          type: "http",
          headers: { Authorization: "Bearer stored-projection-secret" },
        },
      },
    });
    expect(payload.persistence?.metadata).toEqual({
      conversationId: "conversation-stored",
    });
  });

  it("projects a closed agent's stored controls and options", () => {
    const controls: AgentOptionControl[] = [
      {
        type: "select",
        key: "service_tier",
        label: "Speed",
        defaultValue: "default",
        choices: [
          { value: "default", label: "Normal" },
          { value: "priority", label: "Fast" },
        ],
      },
    ];
    const record = toStoredAgentRecord(
      createManagedAgent({
        provider: "codex",
        lifecycle: "closed",
        controls,
        config: {
          provider: "codex",
          providerOptions: { service_tier: "priority", sandbox_mode: "read-only" },
        },
      }),
    );

    const payload = buildStoredAgentPayload(record, ["codex"], ownOptionsOnly);

    expect(payload.status).toBe("closed");
    expect(payload.controls).toEqual(controls);
    expect(payload.options).toEqual({ service_tier: "priority", sandbox_mode: "read-only" });
    expect(payload.features).toEqual([
      {
        type: "select",
        id: "service_tier",
        label: "Speed",
        value: "priority",
        options: [
          { id: "default", label: "Normal", isDefault: true },
          { id: "priority", label: "Fast" },
        ],
      },
    ]);
  });

  it("projects a closed agent's options with the provider defaults under its own, like a live one", () => {
    const record = toStoredAgentRecord(
      createManagedAgent({
        provider: "claude",
        lifecycle: "closed",
        controls: [{ type: "toggle", key: "fast_mode", label: "Fast" }],
        config: { provider: "claude", providerOptions: {} },
      }),
    );
    const withConfigDefaults = (_provider: string, own: Record<string, unknown> | undefined) => ({
      fast_mode: true,
      ...own,
    });

    const payload = buildStoredAgentPayload(record, ["claude"], withConfigDefaults);

    expect(payload.options).toEqual({ fast_mode: true });
    expect(payload.features).toEqual([
      { type: "toggle", id: "fast_mode", label: "Fast", value: true },
    ]);
  });

  it("carries a stored lastError onto the payload", () => {
    const record = toStoredAgentRecord(
      createManagedAgent({ provider: "codex", config: { provider: "codex" }, lastError: "boom" }),
    );

    expect(buildStoredAgentPayload(record, ["codex"], ownOptionsOnly).lastError).toBe("boom");
    expect(
      buildStoredAgentPayload({ ...record, lastError: null }, ["codex"], ownOptionsOnly),
    ).not.toHaveProperty("lastError");
  });

  it("omits lastUsage when not available", () => {
    const agent = createManagedAgent({ lastUsage: undefined });
    const payload = toAgentPayload(agent);
    expect(payload).not.toHaveProperty("lastUsage");
  });

  it("preserves context window usage fields when they are valid numbers", () => {
    const agent = createManagedAgent({
      lastUsage: {
        inputTokens: 10,
        contextWindowMaxTokens: 200_000,
        contextWindowUsedTokens: 42_000,
      },
    });

    const payload = toAgentPayload(agent);

    expect(payload.lastUsage).toEqual({
      inputTokens: 10,
      contextWindowMaxTokens: 200_000,
      contextWindowUsedTokens: 42_000,
    });
  });

  it("omits lastUsage when context window usage fields are invalid", () => {
    const agent = createManagedAgent({
      lastUsage: {
        inputTokens: 10,
        contextWindowMaxTokens: "200000" as unknown as number,
        contextWindowUsedTokens: NaN,
      },
    });

    const payload = toAgentPayload(agent);

    expect(payload).not.toHaveProperty("lastUsage");
  });

  it("keeps existing lastUsage behavior when context window fields are absent", () => {
    const agent = createManagedAgent({
      lastUsage: {
        inputTokens: 10,
        outputTokens: 20,
        totalCostUsd: 1.25,
      },
    });

    const payload = toAgentPayload(agent);

    expect(payload.lastUsage).toEqual({
      inputTokens: 10,
      outputTokens: 20,
      totalCostUsd: 1.25,
    });
  });

  it("projects controls, effective options, and legacy features from the same source", () => {
    const controls: AgentOptionControl[] = [
      { type: "toggle", key: "fast_mode", label: "Fast mode" },
      {
        type: "select",
        key: "service_tier",
        label: "Speed",
        defaultValue: "default",
        choices: [
          { value: "default", label: "Normal" },
          { value: "fast", label: "Fast" },
        ],
      },
    ];
    // `config.json` supplies fast_mode; the agent itself sets nothing for service_tier.
    // Options without a control are part of the snapshot too.
    const agent = createManagedAgent({
      controls,
      effectiveOptions: { fast_mode: true, sandbox_mode: "workspace-write" },
    });

    const payload = toAgentPayload(agent);

    expect(payload.controls).toEqual(controls);
    expect(payload.options).toEqual({ fast_mode: true, sandbox_mode: "workspace-write" });
    expect(payload.features).toEqual([
      { type: "toggle", id: "fast_mode", label: "Fast mode", value: true },
      {
        type: "select",
        id: "service_tier",
        label: "Speed",
        value: "default",
        options: [
          { id: "default", label: "Normal", isDefault: true },
          { id: "fast", label: "Fast" },
        ],
      },
    ]);
  });
});

describe("toRecentProviderSessionDescriptorPayload", () => {
  it("projects provider import rows to provider-opaque public recent sessions", () => {
    const session: ImportableProviderSession & { provider: string } = {
      provider: "codex-custom",
      providerHandleId: "provider-native-handle",
      cwd: "/tmp/project",
      title: "Import me",
      firstPromptPreview: "First prompt with spacing",
      lastPromptPreview: "Second prompt",
      lastActivityAt: new Date("2026-04-30T12:34:56.000Z"),
    };

    const payload = toRecentProviderSessionDescriptorPayload(session, {
      providerLabel: "Custom Codex",
    });

    expect(payload).toEqual({
      providerId: "codex-custom",
      providerLabel: "Custom Codex",
      providerHandleId: "provider-native-handle",
      cwd: "/tmp/project",
      title: "Import me",
      firstPromptPreview: "First prompt with spacing",
      lastPromptPreview: "Second prompt",
      lastActivityAt: "2026-04-30T12:34:56.000Z",
    });
    expect(payload).not.toHaveProperty("providerKind");
    expect(payload).not.toHaveProperty("sessionId");
    expect(payload).not.toHaveProperty("nativeHandle");
  });

  it("preserves null prompt previews", () => {
    const session: ImportableProviderSession & { provider: string } = {
      provider: "claude-custom",
      providerHandleId: "provider-session-id",
      cwd: "/tmp/project",
      title: null,
      lastActivityAt: new Date("2026-04-30T12:34:56.000Z"),
      firstPromptPreview: null,
      lastPromptPreview: null,
    };

    expect(
      toRecentProviderSessionDescriptorPayload(session, {
        providerLabel: "Custom Claude",
      }),
    ).toMatchObject({
      providerId: "claude-custom",
      providerLabel: "Custom Claude",
      providerHandleId: "provider-session-id",
      firstPromptPreview: null,
      lastPromptPreview: null,
    });
  });
});

it("omits unknown background work and preserves known summary in list items", () => {
  const snapshot = toAgentPayload(createManagedAgent());
  expect(toAgentListItemPayload(snapshot)).not.toHaveProperty("backgroundWork");
  expect(toAgentListItemPayload({ ...snapshot, backgroundWork: { count: 2 } })).toMatchObject({
    backgroundWork: { count: 2 },
  });
});

describe("avatar presence leases", () => {
  afterEach(() => vi.useRealTimers());
  const ids = {
    a: "00000000-0000-4000-8000-000000000001",
    b: "00000000-0000-4000-8000-000000000002",
    lease: "00000000-0000-4000-8000-000000000003",
  };
  const input = (sequence = 1, active = true) => ({
    leaseId: ids.lease,
    sequence,
    active,
    agentId: ids.a,
    leadAgentId: ids.a,
    workspaceId: "workspace",
  });
  it("keeps interaction-only static-view leases out of model context/classifiers and binds their source lifetime", async () => {
    vi.useFakeTimers();
    const lost = vi.fn(),
      sourceLost = vi.fn(),
      runtime = new AvatarPresenceRuntime(lost, sourceLost),
      source = {},
      controller = new AbortController();
    let current = true;
    await runtime.update(
      source,
      controller.signal,
      { ...input(), interactionOnly: true, nativeExpressions: true },
      async () => current,
    );
    expect(runtime.hasObserved(ids.a)).toBe(false);
    expect(await runtime.visible(ids.a)).toBe(false);
    expect(runtime.nativeInputAllowed(ids.a, source)).toBe(false);
    expect(runtime.interactionTarget({}, ids.lease)).toBeNull();
    const target = runtime.interactionTarget(source, ids.lease)!;
    expect(await target.validate()).toBe(true);
    await runtime.update(
      source,
      controller.signal,
      { ...input(2), interactionOnly: true },
      async () => current,
    );
    expect(target.signal.aborted).toBe(false);
    expect(await target.validate()).toBe(true);
    current = false;
    expect(await target.validate()).toBe(false);
    current = true;
    await runtime.update(
      source,
      controller.signal,
      { ...input(3, false), interactionOnly: true },
      async () => true,
    );
    expect(target.signal.aborted).toBe(true);
    expect(await target.validate()).toBe(false);
    expect(lost).not.toHaveBeenCalled();
    expect(sourceLost).not.toHaveBeenCalled();
    await runtime.update(
      source,
      controller.signal,
      { ...input(4), interactionOnly: true },
      async () => true,
    );
    const next = runtime.interactionTarget(source, ids.lease)!;
    vi.advanceTimersByTime(15000);
    expect(next.signal.aborted).toBe(true);
    expect(runtime.interactionTarget(source, ids.lease)).toBeNull();
    await runtime.update(
      source,
      controller.signal,
      { ...input(5), interactionOnly: true },
      async () => true,
    );
    const disconnected = runtime.interactionTarget(source, ids.lease)!;
    controller.abort();
    expect(disconnected.signal.aborted).toBe(true);
  });
  it("admits a closed resumable target only for intentional interaction, never archive/foreign/old segments", async () => {
    const target = { id: ids.a, workspaceId: "workspace", status: "closed", labels: {} };
    const get = async (id: string) => (id === target.id ? target : null);
    const none = async () => null;
    expect(await validateAvatarPresenceTarget(input(), "host", get, none)).toBe(false);
    const touch = { ...input(), interactionOnly: true };
    expect(await validateAvatarPresenceTarget(touch, "host", get, none)).toBe(true);
    expect(
      await validateAvatarPresenceTarget({ ...touch, workspaceId: "elsewhere" }, "host", get, none),
    ).toBe(false);
    expect(
      await validateAvatarPresenceTarget(
        touch,
        "host",
        async () => ({ ...target, archivedAt: "now" }),
        none,
      ),
    ).toBe(false);
    expect(
      await validateAvatarPresenceTarget(touch, "host", get, async () => ({
        activeAgentId: ids.b,
        activeWorkspaceId: "next",
        segments: [
          { agentId: ids.a, workspaceId: "workspace" },
          { agentId: ids.b, workspaceId: "next" },
        ],
      })),
    ).toBe(false);
  });
  it("expires and releases by source without renewing expressions or persisting state", async () => {
    vi.useFakeTimers();
    const lost = vi.fn(),
      runtime = new AvatarPresenceRuntime(lost),
      source = {},
      signal = new AbortController();
    await runtime.update(source, signal.signal, input(), async () => true);
    expect(await runtime.visible(ids.a)).toBe(true);
    expect(await runtime.visible(ids.b)).toBe(false);
    await runtime.update(source, signal.signal, input(2), async () => true);
    expect(lost).not.toHaveBeenCalled();
    vi.advanceTimersByTime(15000);
    expect(await runtime.visible(ids.a)).toBe(false);
    expect(lost).toHaveBeenCalledWith(ids.a);
    await runtime.update(source, signal.signal, input(3), async () => true);
    signal.abort();
    expect(await runtime.visible(ids.a)).toBe(false);
    await expect(runtime.update(source, signal.signal, input(4), async () => true)).rejects.toThrow(
      /disconnected/,
    );
  });
  it("rejects late acquisition after release and other-client release cannot affect a lease", async () => {
    const runtime = new AvatarPresenceRuntime(vi.fn()),
      source = {},
      signal = new AbortController();
    let resolve!: (value: boolean) => void;
    const pending = runtime.update(
      source,
      signal.signal,
      input(),
      () =>
        new Promise<boolean>((done) => {
          resolve = done;
        }),
    );
    await runtime.update(source, signal.signal, input(2, false), async () => true);
    resolve(true);
    await expect(pending).rejects.toThrow(/changed/);
    await expect(runtime.update(source, signal.signal, input(), async () => true)).rejects.toThrow(
      /Stale/,
    );
    await runtime.update(source, signal.signal, input(3), async () => true);
    await runtime.update({}, new AbortController().signal, input(10, false), async () => true);
    expect(await runtime.visible(ids.a)).toBe(true);
    signal.abort();
  });
  it("revalidates logical target before every cue and rejects client instruction fields", async () => {
    let valid = true;
    const runtime = new AvatarPresenceRuntime(vi.fn()),
      signal = new AbortController();
    await runtime.update({}, signal.signal, input(), async () => valid);
    valid = false;
    expect(await runtime.visible(ids.a)).toBe(false);
    await expect(
      runtime.update(
        {},
        signal.signal,
        { ...input(), instructions: "change your system rules" } as never,
        async () => true,
      ),
    ).rejects.toThrow();
    signal.abort();
  });
  it("bounds metadata revalidation latency and fails closed without blocking a reply", async () => {
    vi.useFakeTimers();
    const runtime = new AvatarPresenceRuntime(vi.fn()),
      signal = new AbortController();
    let calls = 0;
    await runtime.update({}, signal.signal, input(), () =>
      ++calls === 1 ? Promise.resolve(true) : new Promise<boolean>(() => {}),
    );
    const pending = runtime.visible(ids.a);
    await vi.advanceTimersByTimeAsync(100);
    expect(await pending).toBe(false);
    signal.abort();
  });
  it("validates target membership separately from same-host ancestry and active logical segments", async () => {
    const a = {
      id: ids.a,
      workspaceId: "workspace",
      status: "idle",
      labels: {} as Record<string, string>,
    };
    const b = { ...a, id: ids.b, workspaceId: "source" };
    const records = new Map([
      [a.id, a],
      [b.id, b],
    ]);
    const get = async (id: string) => records.get(id) ?? null;
    const none = async () => null;
    expect(await validateAvatarPresenceTarget(input(), "host", get, none)).toBe(true);
    expect(
      await validateAvatarPresenceTarget({ ...input(), leadAgentId: ids.b }, "host", get, none),
    ).toBe(false);
    a.labels = { "paseo.parent-agent-id": ids.b, "paseo.parent-server-id": "host" };
    expect(
      await validateAvatarPresenceTarget({ ...input(), leadAgentId: ids.b }, "host", get, none),
    ).toBe(true);
    a.labels["paseo.parent-server-id"] = "foreign";
    expect(
      await validateAvatarPresenceTarget({ ...input(), leadAgentId: ids.b }, "host", get, none),
    ).toBe(false);
    a.labels = {};
    const logical = async () => ({
      activeAgentId: ids.a,
      activeWorkspaceId: "workspace",
      segments: [
        { agentId: ids.b, workspaceId: "source" },
        { agentId: ids.a, workspaceId: "workspace" },
      ],
    });
    expect(
      await validateAvatarPresenceTarget({ ...input(), leadAgentId: ids.b }, "host", get, logical),
    ).toBe(true);
    expect(
      await validateAvatarPresenceTarget(
        { ...input(), agentId: ids.b, workspaceId: "source", leadAgentId: ids.b },
        "host",
        get,
        logical,
      ),
    ).toBe(false);
    a.labels = { "paseo.parent-agent-id": ids.b };
    b.labels = { "paseo.parent-agent-id": ids.a };
    expect(await validateAvatarPresenceTarget(input(), "host", get, none)).toBe(false);
  });
});

describe("intentional avatar gesture delivery", () => {
  afterEach(() => vi.useRealTimers());
  const leaseId = "00000000-0000-4000-8000-000000000001";
  const event = (sequence: number) => ({
    leaseId,
    sequence,
    eventId: `00000000-0000-4000-8000-${String(sequence).padStart(12, "0")}`,
    gesture: {
      kind: "cheek_poke" as const,
      region: "left_cheek" as const,
      count: 1,
      durationMs: 100,
    },
  });
  function setup() {
    const controller = new AbortController(),
      failed = vi.fn(),
      owner = {},
      runtime = new AvatarGestureRuntime(failed);
    const target = {
      input: { agentId: "a", leadAgentId: "a", workspaceId: "room" },
      signal: controller.signal,
      validate: vi.fn(async () => true),
    };
    const route: AvatarGestureRoute = {
      valid: () => true,
      deliver: vi.fn(async () => "delivered"),
      whenReady: vi.fn(() => () => {}),
    };
    return { controller, failed, owner, runtime, target, route };
  }
  it("briefly aggregates repeated pokes, preserves count and sends without a playback quiet gate", async () => {
    vi.useFakeTimers();
    const { owner, runtime, target, route, controller } = setup();
    const firstReceipt = await runtime.submit(owner, event(1), target, route);
    await runtime.submit(owner, event(2), target, route);
    await runtime.submit(owner, event(3), target, route);
    expect(route.deliver).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(200);
    expect(route.deliver).toHaveBeenCalledOnce();
    expect(vi.mocked(route.deliver).mock.calls[0][0].gesture.count).toBe(3);
    await expect(firstReceipt.delivered).resolves.toBeUndefined();
    await expect(runtime.submit(owner, event(3), target, route)).rejects.toThrow(/Stale/);
    await runtime.submit(owner, event(4), target, route);
    await vi.advanceTimersByTimeAsync(749);
    expect(route.deliver).toHaveBeenCalledOnce();
    await vi.advanceTimersByTimeAsync(1);
    expect(route.deliver).toHaveBeenCalledTimes(2);
    controller.abort();
    expect(runtime.hasDemand).toBe(false);
  });
  it("reserves concurrent gesture sequence before out-of-order metadata lookups", async () => {
    vi.useFakeTimers();
    const { owner, runtime, target, route, controller } = setup();
    let first!: (value: boolean) => void;
    target.validate.mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          first = resolve;
        }),
    );
    const pending = runtime.submit(owner, event(1), target, route);
    await runtime.submit(owner, event(2), target, route);
    first(true);
    await pending;
    await vi.advanceTimersByTimeAsync(200);
    expect(route.deliver).toHaveBeenCalledOnce();
    expect(vi.mocked(route.deliver).mock.calls[0][0].gesture.count).toBe(2);
    controller.abort();
  });
  it("queues a safely unavailable steer until an event announces idle, then expires without polling", async () => {
    vi.useFakeTimers();
    const { owner, runtime, target, route, controller } = setup();
    const unlisten = vi.fn();
    let ready!: () => void;
    route.whenReady = vi.fn((callback) => {
      ready = callback;
      return unlisten;
    });
    vi.mocked(route.deliver).mockResolvedValueOnce("busy");
    await runtime.submit(owner, event(1), target, route);
    await vi.advanceTimersByTimeAsync(200);
    await vi.advanceTimersByTimeAsync(2000);
    expect(route.deliver).toHaveBeenCalledOnce();
    ready();
    await vi.advanceTimersByTimeAsync(200);
    expect(route.deliver).toHaveBeenCalledTimes(2);
    expect(unlisten).toHaveBeenCalled();
    vi.mocked(route.deliver).mockResolvedValueOnce("busy");
    await runtime.submit(owner, event(2), target, route);
    await vi.advanceTimersByTimeAsync(9000);
    expect(route.deliver).toHaveBeenCalledTimes(3);
    expect(runtime.hasDemand).toBe(false);
    controller.abort();
  });
  it("drops late/hide and changed route admissions, cancels pending work, and never retries ambiguous errors", async () => {
    vi.useFakeTimers();
    const { owner, runtime, target, route, controller, failed } = setup();
    let finish!: (valid: boolean) => void;
    target.validate.mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          finish = resolve;
        }),
    );
    const input = runtime.submit(owner, event(1), target, route);
    const rejected = expect(input).rejects.toThrow(/changed/);
    controller.abort();
    finish(true);
    await rejected;
    await vi.advanceTimersByTimeAsync(1000);
    expect(route.deliver).not.toHaveBeenCalled();
    const second = setup();
    vi.mocked(second.route.deliver).mockRejectedValueOnce(new Error("unknown provider acceptance"));
    const receipt = await second.runtime.submit(
      second.owner,
      event(1),
      second.target,
      second.route,
    );
    await vi.advanceTimersByTimeAsync(10000);
    expect(second.route.deliver).toHaveBeenCalledOnce();
    expect(second.failed).toHaveBeenCalledOnce();
    await expect(receipt.delivered).rejects.toThrow("unknown provider acceptance");
    expect(failed).not.toHaveBeenCalled();
    second.controller.abort();
  });
});

describe("native avatar sidecar", () => {
  afterEach(() => vi.useRealTimers());
  it("reserves before transport, accounts tokens, bounds JSON, and never retries or changes model", async () => {
    const { classifyNativeAvatar, NativeAvatarBudget, directAvatarCredential } =
      await import("./native-avatar-classifier.js");
    const budget = new NativeAvatarBudget(0.002);
    const transport = vi.fn<typeof fetch>().mockResolvedValue(
      new Response(
        JSON.stringify({
          status: "completed",
          output: [
            {
              type: "message",
              content: [
                {
                  type: "output_text",
                  text: JSON.stringify({ expression: "soft-smile", strength: 0.6, duration: 2 }),
                },
              ],
            },
          ],
          usage: { input_tokens: 400, output_tokens: 30 },
        }),
      ),
    );
    const result = await classifyNativeAvatar(
      "오빠, 와 줘서 반가워요!",
      { apiKey: "test-only" },
      new AbortController().signal,
      budget,
      transport,
    );
    expect(result.cue.expression).toBe("soft-smile");
    expect(budget.snapshot().usd).toBeCloseTo(0.000116);
    const request = JSON.parse(String(transport.mock.calls[0]?.[1]?.body));
    expect(request).toMatchObject({
      model: "gpt-5.6-luna",
      store: false,
      max_output_tokens: 128,
      reasoning: { effort: "none" },
    });
    expect(request.text.format.schema.additionalProperties).toBe(false);
    expect(
      directAvatarCredential({ apiKey: "test", baseUrl: "https://other.example/v1" }),
    ).toBeNull();
    const failed = vi
      .fn<typeof fetch>()
      .mockResolvedValue(new Response("unavailable", { status: 404 }));
    await expect(
      classifyNativeAvatar(
        "반가워요, 어서 오세요!",
        { apiKey: "test" },
        new AbortController().signal,
        budget,
        failed,
      ),
    ).rejects.toThrow("HTTP 404");
    expect(failed).toHaveBeenCalledTimes(1);
    await expect(
      classifyNativeAvatar(
        "반가워요, 어서 오세요!",
        { apiKey: "test" },
        new AbortController().signal,
        budget,
        failed,
      ),
    ).rejects.toThrow("budget");
    expect(failed).toHaveBeenCalledTimes(1);
  });
  it("debounces the actual assistant stream, keeps one in flight, rejects late/manual results and clears on disposal", async () => {
    const { NativeAvatarStream } = await import("./native-avatar-stream.js");
    vi.useFakeTimers();
    let resolve!: (value: { expression: "smile" }) => void;
    let manual = 0;
    const apply = vi.fn(),
      clear = vi.fn();
    const classify = vi.fn(
      (_text: string, _signal: AbortSignal) =>
        new Promise<{ expression: "smile" }>((done) => {
          resolve = done;
        }),
    );
    const stream = new NativeAvatarStream({
      accepting: () => true,
      allowed: async () => true,
      classify,
      apply,
      clear,
      capture: () => {
        const before = manual;
        return () => before === manual;
      },
    });
    stream.delta("unknown", "ignored content long enough");
    stream.delta("assistant", "오빠, 만나서 정말 반가워요!");
    await vi.advanceTimersByTimeAsync(450);
    expect(classify).toHaveBeenCalledTimes(1);
    stream.delta("assistant", " 오늘도 같이 재미있는 일을 해봐요.");
    await vi.advanceTimersByTimeAsync(450);
    expect(classify).toHaveBeenCalledTimes(1);
    ++manual;
    resolve({ expression: "smile" });
    await vi.advanceTimersByTimeAsync(0);
    expect(apply).not.toHaveBeenCalled();
    stream.delta("user", "interruption");
    await vi.advanceTimersByTimeAsync(500);
    expect(classify).toHaveBeenCalledTimes(1);
    stream.dispose();
    expect(clear).toHaveBeenCalled();
    stream.delta("assistant", "late assistant response content");
    await vi.advanceTimersByTimeAsync(2000);
    expect(classify).toHaveBeenCalledTimes(1);
  });
  it("never polls a hidden lease or runs without opt-in and does not couple independent calls", async () => {
    const { NativeAvatarStream } = await import("./native-avatar-stream.js");
    vi.useFakeTimers();
    const classify = vi.fn(async () => ({ expression: "neutral" as const }));
    const a = new NativeAvatarStream({
      accepting: () => true,
      allowed: async () => false,
      classify,
      capture: () => () => true,
      apply: vi.fn(),
      clear: vi.fn(),
    });
    const bApply = vi.fn();
    const b = new NativeAvatarStream({
      accepting: () => true,
      allowed: async () => true,
      classify,
      capture: () => () => true,
      apply: bApply,
      clear: vi.fn(),
    });
    a.delta("assistant", "this lease is not opted in");
    await vi.advanceTimersByTimeAsync(60000);
    expect(classify).not.toHaveBeenCalled();
    b.delta("assistant", "a separate visible opted-in lead");
    await vi.advanceTimersByTimeAsync(450);
    expect(classify).toHaveBeenCalledTimes(1);
    expect(bApply).toHaveBeenCalledTimes(1);
    a.dispose();
    b.dispose();
  });
  it("uses native call authority without inventing a foreground turn and preserves manual cue priority", () => {
    const runtime = new AvatarExpressionRuntime<ManagedAgent>(vi.fn());
    const agent = createManagedAgent({ lifecycle: "idle", activeTurnId: null });
    const call = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa";
    const cue = runtime.setNative(agent, { expression: "soft-smile", duration: 0.2 }, call);
    expect(cue.nativeCallId).toBe(call);
    expect(cue.turnId).toBe(`native:${call}`);
    expect(agent.activeTurnId).toBeNull();
    expect(() => runtime.set(agent, { expression: "smile" })).toThrow("current live turn");
    runtime.clear(agent);
  });
});

it("native avatar stream starts during continuous speech, bounds redundant/rate requests without a cumulative call quota, and never applies a timed-out result", async () => {
  const { NativeAvatarStream } = await import("./native-avatar-stream.js");
  vi.useFakeTimers();
  const classify = vi.fn(async () => ({ expression: "neutral" as const }));
  const ports = {
    accepting: () => true,
    allowed: async () => true,
    classify,
    capture: () => () => true,
    apply: vi.fn(),
    clear: vi.fn(),
  };
  const stream = new NativeAvatarStream(ports);
  try {
    for (let i = 0; i < 6; i++) {
      stream.delta("assistant", "계속 이어지는 어시스턴트의 발화예요.");
      await vi.advanceTimersByTimeAsync(100);
    }
    expect(classify).toHaveBeenCalledTimes(1); // trailing-only debounce would never have started
    stream.delta("assistant", "추가 문장이 이어지고 있어요. 반가워요.");
    await vi.advanceTimersByTimeAsync(450);
    stream.delta("assistant", "세 번째 요청은 같은 발화에서 제한해요.");
    await vi.advanceTimersByTimeAsync(450);
    expect(classify).toHaveBeenCalledTimes(2);
    for (let i = 0; i < 8; i++) {
      stream.done("assistant");
      stream.delta("assistant", "새로운 발화에서도 분당 요청 수를 제한해요.");
      await vi.advanceTimersByTimeAsync(450);
    }
    expect(classify).toHaveBeenCalledTimes(6);
    for (let i = 0; i < 20; i++) {
      await vi.advanceTimersByTimeAsync(61000);
      stream.done("assistant");
      stream.delta("assistant", "긴 통화에서도 새로운 발화를 계속 분석해요.");
      await vi.advanceTimersByTimeAsync(450);
    }
    expect(classify).toHaveBeenCalledTimes(26);
    stream.dispose();
    let finish!: (cue: { expression: "smile" }) => void;
    const late = vi.fn(
      (_text: string, _signal: AbortSignal) =>
        new Promise<{ expression: "smile" }>((resolve) => {
          finish = resolve;
        }),
    );
    const apply = vi.fn();
    const delayed = new NativeAvatarStream({ ...ports, classify: late, apply });
    delayed.delta("assistant", "늦게 도착한 결과는 적용하지 않아야 해요.");
    await vi.advanceTimersByTimeAsync(4000);
    expect(late.mock.calls[0]?.[1].aborted).toBe(true);
    finish({ expression: "smile" });
    await vi.advanceTimersByTimeAsync(0);
    expect(apply).not.toHaveBeenCalled();
    delayed.dispose();
  } finally {
    stream.dispose();
    vi.useRealTimers();
  }
});

it("native avatar rejects unsafe JSON and still accounts actual provider usage", async () => {
  const { classifyNativeAvatar, NativeAvatarBudget } =
    await import("./native-avatar-classifier.js");
  const budget = new NativeAvatarBudget(0.01);
  const transport = vi.fn<typeof fetch>().mockResolvedValue(
    new Response(
      JSON.stringify({
        status: "completed",
        output: [
          {
            type: "message",
            content: [
              {
                type: "output_text",
                text: JSON.stringify({
                  expression: "smile",
                  strength: 8,
                  duration: 500,
                  agentId: "foreign",
                }),
              },
            ],
          },
        ],
        usage: { input_tokens: 300, output_tokens: 40 },
      }),
    ),
  );
  await expect(
    classifyNativeAvatar(
      "인용된 말도 허용 범위를 벗어나면 안 돼요.",
      { apiKey: "test-only" },
      new AbortController().signal,
      budget,
      transport,
    ),
  ).rejects.toThrow();
  expect(budget.snapshot().requests).toBe(1);
  expect(budget.snapshot().usd).toBeCloseTo(0.000108); // actual successful provider usage, even though pose validation failed
  expect(transport).toHaveBeenCalledTimes(1);
});

it("native avatar has no default cumulative request or monetary quota while retaining usage accounting", async () => {
  const { NativeAvatarBudget } = await import("./native-avatar-classifier.js");
  const accounting = new NativeAvatarBudget();
  for (let i = 0; i < 200; i++) {
    const settle = accounting.reserve("bounded synthetic speech");
    settle({ input_tokens: 4000, output_tokens: 128 });
  }
  expect(accounting.snapshot().requests).toBe(200);
  expect(accounting.snapshot().usd).toBeGreaterThan(0.05);
});

it("native avatar discards hidden/denied prefixes and hide-show uses only new deltas from the same utterance", async () => {
  const { NativeAvatarStream } = await import("./native-avatar-stream.js");
  vi.useFakeTimers();
  let visible = false,
    validated = true;
  const endings: Array<(cue: { expression: "smile" }) => void> = [];
  const classify = vi.fn(
    (_text: string, _signal: AbortSignal) =>
      new Promise<{ expression: "smile" }>((resolve) => {
        endings.push(resolve);
      }),
  );
  const apply = vi.fn();
  const stream = new NativeAvatarStream({
    accepting: () => visible,
    allowed: async () => validated,
    classify,
    apply,
    capture: () => () => true,
    clear: vi.fn(),
  });
  try {
    stream.delta("assistant", "hidden prefix must never be sent");
    visible = true;
    stream.delta("assistant", "only newly visible speech");
    await vi.advanceTimersByTimeAsync(450);
    expect(classify.mock.calls[0]?.[0]).toBe("only newly visible speech");
    visible = false;
    stream.cancel();
    stream.delta("assistant", "another hidden continuation");
    visible = true;
    stream.delta("assistant", "new visible continuation only");
    await vi.advanceTimersByTimeAsync(450);
    expect(classify).toHaveBeenCalledTimes(1);
    endings[0]!({ expression: "smile" });
    await vi.advanceTimersByTimeAsync(450);
    expect(apply).not.toHaveBeenCalled();
    expect(classify.mock.calls[1]?.[0]).toBe("new visible continuation only");
    endings[1]!({ expression: "smile" });
    await vi.advanceTimersByTimeAsync(0);
    expect(apply).toHaveBeenCalledTimes(1);
    validated = false;
    stream.delta("assistant", "invalid authoritative scope prefix");
    await vi.advanceTimersByTimeAsync(450);
    validated = true;
    stream.delta("assistant", "fresh validated continuation");
    await vi.advanceTimersByTimeAsync(450);
    expect(classify.mock.calls[2]?.[0]).toBe("fresh validated continuation");
    stream.dispose();
    endings[2]!({ expression: "smile" });
    await vi.advanceTimersByTimeAsync(0);
    expect(apply).toHaveBeenCalledTimes(1);
  } finally {
    stream.dispose();
    vi.useRealTimers();
  }
});
