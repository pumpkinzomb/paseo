import { addModelVisibleStructuredContent } from "../tools/paseo-tool-serialization.js";
import { DaemonClient, DaemonConnectionError } from "@getpaseo/client/internal/daemon-client";
import { afterEach, expect, test, vi } from "vitest";

import {
  createHostObservationResolver,
  createHostResolver,
  boundedDiscoveryPage,
  createToolHosts,
  HostObservationError,
  type HostOperations,
} from "./index.js";

type Handler = ((event?: unknown) => void) | null;

/** A connected host from before background agents: background workspaces, no background agents. */
class OlderHostSocket {
  readyState = 1;
  readonly requests: Array<Record<string, unknown>> = [];
  onopen: Handler = null;
  onmessage: Handler = null;
  onclose: Handler = null;
  onerror: Handler = null;
  private readonly createSent = Promise.withResolvers<Record<string, unknown>>();
  private readonly workspaceCreateSent = Promise.withResolvers<Record<string, unknown>>();

  constructor() {
    queueMicrotask(() => this.onopen?.());
  }

  createRequest(): Promise<Record<string, unknown>> {
    return this.createSent.promise;
  }

  workspaceCreateRequest(): Promise<Record<string, unknown>> {
    return this.workspaceCreateSent.promise;
  }

  send(data: string): void {
    const frame = JSON.parse(data);
    if (frame.type === "hello") {
      this.reply({
        type: "status",
        payload: {
          status: "server_info",
          serverId: "srv_older",
          hostname: null,
          version: null,
          features: {
            providerUsageList: true,
            providersSnapshotCwd: true,
            ownedSubscriptions: true,
            backgroundWorkspaces: true,
          },
        },
      });
      return;
    }
    if (frame.type !== "session") return;
    const message = frame.message;
    this.requests.push(message);
    if (message.type === "fetch_workspaces_request") {
      this.reply({
        type: "fetch_workspaces_response",
        payload: {
          requestId: message.requestId,
          entries: [workspace],
          pageInfo: emptyPage,
        },
      });
    }
    if (message.type === "create_agent_request") this.createSent.resolve(message);
    if (message.type === "workspace.create.request") this.workspaceCreateSent.resolve(message);
  }

  close(): void {
    this.readyState = 3;
    this.onclose?.({ code: 1000, reason: "closed" });
  }

  private reply(message: object): void {
    this.onmessage?.({ data: JSON.stringify({ type: "session", message }) });
  }
}

const emptyPage = { nextCursor: null, prevCursor: null, hasMore: false };

const workspace = {
  id: "workspace_older",
  projectId: "project_older",
  projectDisplayName: "Older",
  projectRootPath: "/repo/older",
  workspaceDirectory: "/repo/older",
  projectKind: "git",
  workspaceKind: "directory",
  name: "older",
  archivingAt: null,
  status: "done",
  statusEnteredAt: null,
  activityAt: "2026-05-16T00:00:00.000Z",
  scripts: [],
  gitRuntime: null,
  githubRuntime: null,
};

const clients: DaemonClient[] = [];
afterEach(async () => {
  await Promise.all(clients.splice(0).map((client) => client.close()));
});

async function olderHost() {
  const socket = new OlderHostSocket();
  const client = new DaemonClient({
    url: "ws://older.test",
    clientId: "older-host-test",
    webSocketFactory: () => socket,
    reconnect: { enabled: false },
  });
  clients.push(client);
  await client.connect();
  return { client, socket };
}

function makeCompatAgentRecord(
  overrides: Partial<{
    id: string;
    cwd: string;
    workspaceId: string;
    title: string;
  }> = {},
) {
  return {
    id: overrides.id ?? "ag_compat_1",
    provider: "claude",
    cwd: overrides.cwd ?? "/repo/older",
    workspaceId: overrides.workspaceId ?? "workspace_older",
    model: "claude-sonnet-4-6",
    thinkingOptionId: null,
    effectiveThinkingOptionId: null,
    createdAt: "2026-05-01T00:00:00.000Z",
    updatedAt: "2026-05-01T00:00:00.000Z",
    lastUserMessageAt: null,
    status: "idle",
    activeTurn: null,
    capabilities: {
      supportsStreaming: true,
      supportsSessionPersistence: false,
      supportsSessionListing: false,
      supportsDynamicModes: false,
      supportsMcpServers: false,
      supportsReasoningStream: false,
      supportsToolInvocations: false,
      supportsNewProviderCapability: false,
    },
    currentModeId: "default",
    availableModes: [],
    controls: [],
    pendingPermissions: [],
    persistence: null,
    title: overrides.title ?? "Compat Agent",
    archivedAt: null,
    requiresAttention: false,
    attentionReason: null,
    attentionTimestamp: null,
    background: false,
  };
}

function serverInfo(serverId: string, features: Record<string, boolean>) {
  return {
    type: "status",
    payload: {
      status: "server_info",
      serverId,
      hostname: null,
      version: null,
      features,
    },
  };
}
function agentsResponse(requestId: unknown, entries: unknown[], subscriptionId?: string) {
  return {
    type: "fetch_agents_response",
    payload: { requestId, entries, pageInfo: emptyPage, subscriptionId },
  };
}
async function connectCompatDiscoveryHost(options: {
  serverId?: string;
  features?: Record<string, boolean>;
  workspaces?: Array<Record<string, unknown>>;
  agents?: Array<ReturnType<typeof makeCompatAgentRecord>>;
}) {
  const socket = new OlderHostSocket();
  const baseSend = socket.send.bind(socket);
  const serverId = options.serverId ?? "srv_older";
  const features = options.features ?? {
    providerUsageList: true,
    providersSnapshotCwd: true,
    ownedSubscriptions: true,
    backgroundWorkspaces: true,
  };
  socket.send = (data: string) => {
    const frame = JSON.parse(data);
    if (frame.type === "hello") {
      socket.onmessage?.({
        data: JSON.stringify({
          type: "session",
          message: serverInfo(serverId, features),
        }),
      });
      return;
    }
    if (frame.type === "session" && frame.message.type === "fetch_workspaces_request") {
      socket.requests.push(frame.message);
      socket.onmessage?.({
        data: JSON.stringify({
          type: "session",
          message: {
            type: "fetch_workspaces_response",
            payload: {
              requestId: frame.message.requestId,
              entries: options.workspaces ?? [workspace],
              pageInfo: emptyPage,
            },
          },
        }),
      });
      return;
    }
    if (frame.type === "session" && frame.message.type === "fetch_agents_request") {
      socket.requests.push(frame.message);
      socket.onmessage?.({
        data: JSON.stringify({
          type: "session",
          message: agentsResponse(
            frame.message.requestId,
            (options.agents ?? []).map((agent) => ({
              agent,
              project: {
                projectKey: "proj_compat",
                projectName: "Compat",
                workspaceName: "compat-ws",
                checkout: {
                  cwd: agent.cwd,
                  isGit: false,
                  currentBranch: null,
                  remoteUrl: null,
                  worktreeRoot: null,
                  isPaseoOwnedWorktree: false,
                  mainRepoRoot: null,
                },
              },
            })),
          ),
        }),
      });
      return;
    }
    baseSend(data);
  };
  const client = new DaemonClient({
    url: `ws://${serverId}.test`,
    clientId: `${serverId}-client`,
    webSocketFactory: () => socket,
    reconnect: { enabled: false },
  });
  clients.push(client);
  await client.connect();
  return { client, socket };
}

interface Caller {
  background: boolean;
  provider: string;
  currentModeId: string | null;
}

function resolverFor(client: DaemonClient, caller: Caller | null, active = false) {
  return createHostResolver({
    serverId: "origin",
    callerAgentId: caller ? "caller" : undefined,
    caller: () => caller,
    hasActiveProjectCaller: async () => active,
    callerPolicy: {
      assertMutableLabels() {},
      async assertLineage() {},
      async assertWithinCeiling() {},
    },
    local: {} as HostOperations,
    hosts: () => ({
      directory: async () => ({
        self: { serverId: "origin", label: "Origin" },
        hosts: [],
      }),
      use: (_serverId, action) => action(client),
    }),
  });
}

const visibleCodexCaller: Caller = {
  background: false,
  provider: "codex",
  currentModeId: "full-access",
};

const createArgs = {
  workspaceId: workspace.id,
  provider: "codex/gpt-5.4",
  title: "Helper",
  initialPrompt: "Summarize",
};

test("remote worker archive forwards the bound session instead of checking the Lead role", async () => {
  const { client } = await olderHost();
  const archive = vi.spyOn(client, "archiveAgent").mockResolvedValue({
    archivedAt: "2026-12-15T00:00:00.000Z",
  });
  const role = vi.fn(async () => false);
  let participant = true;
  const resolver = createHostResolver({
    serverId: "origin",
    callerAgentId: "caller",
    caller: () => visibleCodexCaller,
    canManageSessions: role,
    hasActiveProjectCaller: async () => participant,
    callerPolicy: {
      assertMutableLabels() {},
      async assertLineage() {},
      async assertWithinCeiling() {},
    },
    local: {} as HostOperations,
    hosts: () => ({
      directory: async () => ({
        self: { serverId: "origin", label: "Origin" },
        hosts: [],
      }),
      use: (_serverId, action) => action(client),
    }),
  });
  const agentId = "abc123ab-1234-4234-8234-abc123abc123";
  const invoke = () =>
    resolver.use("srv_older", (host) => host.archiveAgent!({ agentId }, {} as never));
  await expect(invoke()).resolves.toMatchObject({
    structuredContent: { success: true },
  });
  expect(archive).toHaveBeenCalledWith(agentId, {
    leadId: "caller",
    serverId: "origin",
  });
  participant = false;
  await expect(invoke()).rejects.toThrow("active project session");
  expect(archive).toHaveBeenCalledTimes(1);
  role.mockResolvedValue(true);
  await invoke();
  expect(archive).toHaveBeenLastCalledWith(agentId, {
    leadId: "caller",
    serverId: "origin",
    management: true,
  });
});

test.each(["  Child instructions  ", "   ", undefined])(
  "remote bounded worker receives review intent and explicit instructions %s",
  async (systemPrompt) => {
    const { client } = await olderHost();
    const create = vi.spyOn(client, "createAgent").mockResolvedValue({
      id: "child",
      provider: "codex",
      status: "idle",
    } as Awaited<ReturnType<DaemonClient["createAgent"]>>);
    vi.spyOn(client, "getDaemonConfig").mockResolvedValue({
      config: { projectWorkerDelegation: { [workspace.projectId]: true } },
    } as Awaited<ReturnType<DaemonClient["getDaemonConfig"]>>);
    await resolverFor(
      client,
      { provider: "claude", currentModeId: "auto", background: false },
      true,
    ).use("srv_older", (host) =>
      host.createAgent({ ...createArgs, settings: { systemPrompt } }, {} as never),
    );
    expect(create.mock.calls[0]?.[0]).toMatchObject({
      config: { modeId: "project-write", systemPrompt: systemPrompt?.trim() || undefined },
      labels: { "paseo.project-auto-review": "true" },
    });
  },
);

test("a visible caller still creates agents on a host without background agents", async () => {
  const { client, socket } = await olderHost();
  const creating = resolverFor(client, visibleCodexCaller).use("srv_older", (host) =>
    host.createAgent(createArgs, {} as never),
  );
  creating.catch(() => {});

  const request = await socket.createRequest();
  expect(request).toMatchObject({ workspaceId: workspace.id });
  expect(request).not.toHaveProperty("background");
});

test("a background caller's remote child asks the host to update instead of turning visible", async () => {
  const { client, socket } = await olderHost();

  await expect(
    resolverFor(client, { ...visibleCodexCaller, background: true }).use("srv_older", (host) =>
      host.createAgent(createArgs, {} as never),
    ),
  ).rejects.toThrow("Update the host to use background agents.");
  expect(socket.requests.map((request) => request.type)).not.toContain("create_agent_request");
});

async function forwardedMode(caller: Caller | null, args: Record<string, unknown> = createArgs) {
  const { client, socket } = await olderHost();
  const creating = resolverFor(client, caller).use("srv_older", (host) =>
    host.createAgent(args, {} as never),
  );
  creating.catch(() => {});
  const request = (await socket.createRequest()) as {
    config: { modeId?: string };
  };
  return request.config.modeId;
}

test("does not send local pipeline aliases to an older host as provider IDs", async () => {
  const { client, socket } = await olderHost();
  await expect(
    resolverFor(client, visibleCodexCaller).use("srv_older", (host) =>
      host.createAgent({ ...createArgs, provider: "pipeline/advisor" }, {} as never),
    ),
  ).rejects.toThrow("destination agent");
  expect(socket.requests.map((request) => request.type)).not.toContain("create_agent_request");
});

test("a remote child of the same provider starts in its caller's mode", async () => {
  expect(await forwardedMode(visibleCodexCaller)).toBe("full-access");
});

test("an explicit mode wins over the caller's mode on a remote host", async () => {
  expect(
    await forwardedMode(visibleCodexCaller, {
      ...createArgs,
      settings: { modeId: "auto" },
    }),
  ).toBe("auto");
});

test("a remote child of another provider leaves its mode to the host", async () => {
  expect(await forwardedMode({ ...visibleCodexCaller, provider: "claude" })).toBeUndefined();
});

test("a remote create without a caller agent leaves its mode to the host", async () => {
  expect(await forwardedMode(null)).toBeUndefined();
});

async function forwardedWorktreeSource(args: Record<string, unknown>) {
  const { client, socket } = await olderHost();
  const creating = resolverFor(client, null).use("srv_older", (host) =>
    host.createWorkspace({ isolation: "worktree", path: "/repo/older", ...args }, {} as never),
  );
  creating.catch(() => {});
  const request = (await socket.workspaceCreateRequest()) as {
    source: Record<string, unknown>;
  };
  return request.source;
}

test("a remote worktree for a pull request without a mode checks the pull request out", async () => {
  expect(await forwardedWorktreeSource({ prNumber: 42 })).toMatchObject({
    action: "checkout",
    githubPrNumber: 42,
  });
});

test("a remote worktree without a mode or pull request branches off", async () => {
  expect(await forwardedWorktreeSource({ baseBranch: "main" })).toMatchObject({
    preferLocalBase: true,
    baseBranch: "main",
    action: "branch-off",
  });
});

test("a remote worktree that branches off a pull request is refused, as on the local host", async () => {
  const { client, socket } = await olderHost();

  await expect(
    resolverFor(client, null).use("srv_older", (host) =>
      host.createWorkspace(
        {
          isolation: "worktree",
          path: "/repo/older",
          mode: "branch-off",
          prNumber: 42,
        },
        {} as never,
      ),
    ),
  ).rejects.toThrow("branch, prNumber, and forge require a checkout mode");
  expect(socket.requests.map((request) => request.type)).not.toContain("workspace.create.request");
});

test("remote updateWorkspace requires an explicit workspaceId and forwards metadata and title", async () => {
  const socket = new OlderHostSocket();
  const baseSend = socket.send.bind(socket);
  let storedTitle: string | null = null;
  let storedMetadata: Record<string, unknown> = { keep: true, drop: 1 };
  socket.send = (data: string) => {
    const frame = JSON.parse(data);
    if (frame.type === "hello") {
      socket.onmessage?.({
        data: JSON.stringify({
          type: "session",
          message: {
            type: "status",
            payload: {
              status: "server_info",
              serverId: "srv_modern",
              hostname: null,
              version: null,
              features: {
                providerUsageList: true,
                providersSnapshotCwd: true,
                ownedSubscriptions: true,
                backgroundWorkspaces: true,
                creationLifecycle: true,
                entityMetadata: true,
              },
            },
          },
        }),
      });
      return;
    }
    if (frame.type === "session" && frame.message.type === "workspace.metadata.update.request") {
      socket.requests.push(frame.message);
      const next = { ...storedMetadata };
      for (const [k, v] of Object.entries(frame.message.patch as Record<string, unknown>)) {
        if (v === null) delete next[k];
        else next[k] = v;
      }
      storedMetadata = next;
      socket.onmessage?.({
        data: JSON.stringify({
          type: "session",
          message: {
            type: "workspace.metadata.update.response",
            payload: {
              requestId: frame.message.requestId,
              workspaceId: frame.message.workspaceId,
              accepted: true,
              metadata: storedMetadata,
              error: null,
            },
          },
        }),
      });
      return;
    }
    if (frame.type === "session" && frame.message.type === "workspace.title.set.request") {
      socket.requests.push(frame.message);
      storedTitle = frame.message.title;
      socket.onmessage?.({
        data: JSON.stringify({
          type: "session",
          message: {
            type: "workspace.title.set.response",
            payload: {
              requestId: frame.message.requestId,
              workspaceId: frame.message.workspaceId,
              accepted: true,
              title: storedTitle,
              error: null,
            },
          },
        }),
      });
      return;
    }
    if (frame.type === "session" && frame.message.type === "fetch_workspaces_request") {
      socket.requests.push(frame.message);
      socket.onmessage?.({
        data: JSON.stringify({
          type: "session",
          message: {
            type: "fetch_workspaces_response",
            payload: {
              requestId: frame.message.requestId,
              entries: [{ ...workspace, title: storedTitle, metadata: storedMetadata }],
              pageInfo: emptyPage,
            },
          },
        }),
      });
      return;
    }
    baseSend(data);
  };
  const client = new DaemonClient({
    url: "ws://modern.test",
    clientId: "modern-host-test",
    webSocketFactory: () => socket,
    reconnect: { enabled: false },
  });
  clients.push(client);
  await client.connect();

  await expect(
    resolverFor(client, visibleCodexCaller).use("srv_modern", (host) =>
      host.updateWorkspace({ metadata: { issues: ["#1"] } }, {} as never),
    ),
  ).rejects.toThrow("workspaceId is required when targeting a remote host");

  const updated = await resolverFor(client, visibleCodexCaller).use("srv_modern", (host) =>
    host.updateWorkspace(
      {
        workspaceId: workspace.id,
        title: "Remote title",
        metadata: { issues: ["#1", "#2"], drop: null },
      },
      {} as never,
    ),
  );
  expect(updated.structuredContent).toMatchObject({
    workspaceId: workspace.id,
    title: "Remote title",
    metadata: { keep: true, issues: ["#1", "#2"] },
  });
});

test("remote createWorkspace strips null metadata keys before forwarding", async () => {
  const socket = new OlderHostSocket();
  const baseSend = socket.send.bind(socket);
  socket.send = (data: string) => {
    const frame = JSON.parse(data);
    if (frame.type === "hello") {
      socket.onmessage?.({
        data: JSON.stringify({
          type: "session",
          message: {
            type: "status",
            payload: {
              status: "server_info",
              serverId: "srv_modern",
              hostname: null,
              version: null,
              features: {
                providerUsageList: true,
                providersSnapshotCwd: true,
                ownedSubscriptions: true,
                backgroundWorkspaces: true,
                creationLifecycle: true,
                entityMetadata: true,
              },
            },
          },
        }),
      });
      return;
    }
    baseSend(data);
  };
  const client = new DaemonClient({
    url: "ws://modern-create.test",
    clientId: "modern-create-test",
    webSocketFactory: () => socket,
    reconnect: { enabled: false },
  });
  clients.push(client);
  await client.connect();

  const creating = resolverFor(client, null).use("srv_modern", (host) =>
    host.createWorkspace(
      {
        isolation: "local",
        path: "/repo/modern",
        metadata: { issues: ["#1"], body: null },
      },
      {} as never,
    ),
  );
  creating.catch(() => {});

  const request = (await socket.workspaceCreateRequest()) as {
    metadata?: Record<string, unknown>;
  };
  expect(request.metadata).toEqual({ issues: ["#1"] });
});

test("remote terminal metadata is bound to the exact destination workspace and omits contents", async () => {
  const { client, socket } = await olderHost();
  const original = socket.send.bind(socket);
  socket.send = (data: string) => {
    original(data);
    const request = JSON.parse(data).message;
    if (request?.type !== "list_terminals_request") return;
    socket.onmessage?.({
      data: JSON.stringify({
        type: "session",
        message: {
          type: "list_terminals_response",
          payload: {
            requestId: request.requestId,
            terminals: [
              {
                id: "exact",
                name: "dev",
                cwd: "/repo/older/subdir",
                workspaceId: workspace.id,
                title: "private output",
              },
              {
                id: "sibling",
                name: "sibling",
                cwd: "/repo/older/subdir",
                workspaceId: "other",
              },
              { id: "old", name: "legacy", cwd: "/repo/older" },
            ],
          },
        },
      }),
    });
  };
  const result = await resolverFor(client, null).use(
    "srv_older",
    (host) => host.listTerminals({ workspaceId: workspace.id }, {}),
    { workspaceMetadataOnly: true },
  );
  expect(socket.requests.at(-1)).toMatchObject({
    type: "list_terminals_request",
    workspaceId: workspace.id,
    cwd: workspace.workspaceDirectory,
  });
  expect(result.structuredContent).toEqual({
    terminals: [{ id: "exact", name: "dev", cwd: "/repo/older/subdir" }],
  });
});

test("legacy unscoped terminal metadata is not returned as workspace metadata", async () => {
  const backend = {
    findWorkspace: async () => workspace,
    listTerminals: async () => ({
      terminals: [{ id: "legacy", name: "older", cwd: "/repo/older" }],
    }),
  } as unknown as DaemonClient;
  await expect(
    resolverFor(backend, null).use(
      "srv_older",
      (host) => host.listTerminals({ workspaceId: workspace.id }, {}),
      { workspaceMetadataOnly: true },
    ),
  ).rejects.toThrow("Update this host");
});

test("remote script metadata returns status but does not return proxy credentials or tunnel routes", async () => {
  const script = {
    scriptName: "dev",
    type: "service",
    hostname: "localhost",
    port: 3000,
    lifecycle: "running",
    health: "healthy",
    terminalId: "terminal",
    publicProxyUrl: "https://proxy.invalid/sensitive",
    proxyUrl: "https://proxy.invalid/sensitive",
    localProxyUrl: "http://localhost/sensitive",
    tunnel: { url: "https://proxy.invalid/sensitive" },
  };
  const backend = {
    findWorkspace: async () => workspace,
    listWorkspaceScripts: async () => ({
      workspaceId: workspace.id,
      scripts: [script],
      error: null,
    }),
  } as unknown as DaemonClient;
  const result = await resolverFor(backend, visibleCodexCaller).use(
    "srv_older",
    (host) => host.listWorkspaceScripts({ workspaceId: workspace.id }, {}),
    { workspaceMetadataOnly: true },
  );
  expect(result.structuredContent).toEqual({
    scripts: [
      {
        scriptName: "dev",
        type: "service",
        hostname: "localhost",
        port: 3000,
        lifecycle: "running",
        health: "healthy",
        terminalId: "terminal",
        proxyUrl: null,
      },
    ],
  });
});

test("metadata route uses the same workspace.read permission for workers and Leads", async () => {
  const use = vi.fn(async (_serverId, action) =>
    action({
      findWorkspace: async () => workspace,
      listTerminals: async () => {
        throw new Error("Workspace read permission denied");
      },
    }),
  );
  const resolver = (mode: string, lockedCwd?: string) =>
    createHostResolver({
      serverId: "origin",
      callerAgentId: "not-a-lead",
      caller: () => ({
        provider: "claude",
        background: false,
        currentModeId: mode,
      }),
      callerPolicy: {
        assertMutableLabels() {},
        async assertLineage() {},
        async assertWithinCeiling() {},
      },
      local: {} as HostOperations,
      hosts: () => ({
        directory: async () => ({
          self: { serverId: "origin", label: "Origin" },
          hosts: [],
        }),
        use,
      }),
      lockedCwd,
    });
  const list = (host: HostOperations) => host.listTerminals({ workspaceId: workspace.id }, {});
  await expect(
    resolver("project-write").use("srv_older", list, {
      workspaceMetadataOnly: true,
    }),
  ).rejects.toThrow("Workspace read permission denied");
  expect(use).toHaveBeenCalledExactlyOnceWith("srv_older", expect.any(Function), undefined, [
    "workspace.read",
  ]);
  use.mockClear();
  await expect(
    resolver("auto", "/repo/this").use("srv_older", list, {
      workspaceMetadataOnly: true,
    }),
  ).rejects.toThrow("local working directory");
  expect(use).not.toHaveBeenCalled();
  await expect(
    resolver("auto").use("srv_older", list, { workspaceMetadataOnly: true }),
  ).rejects.toThrow("Workspace read permission denied");
  expect(use).toHaveBeenCalledExactlyOnceWith("srv_older", expect.any(Function), undefined, [
    "workspace.read",
  ]);
});

test("broad remote requests and unverifiable registry IDs never call the metadata RPC", async () => {
  const findWorkspace = vi.fn().mockResolvedValue({ ...workspace, id: "sibling" });
  const listTerminals = vi.fn();
  const listWorkspaceScripts = vi.fn();
  const backend = {
    findWorkspace,
    listTerminals,
    listWorkspaceScripts,
  } as unknown as DaemonClient;
  const resolver = resolverFor(backend, visibleCodexCaller);
  for (const params of [{ all: true }, { cwd: "/other" }, {}]) {
    await expect(
      resolver.use("srv_older", (host) => host.listTerminals(params, {}), {
        workspaceMetadataOnly: true,
      }),
    ).rejects.toThrow();
  }
  expect(findWorkspace).not.toHaveBeenCalled();
  await expect(
    resolver.use(
      "srv_older",
      (host) => host.listWorkspaceScripts({ workspaceId: workspace.id }, {}),
      { workspaceMetadataOnly: true },
    ),
  ).rejects.toThrow("exact active destination workspace");
  expect(listTerminals).not.toHaveBeenCalled();
  expect(listWorkspaceScripts).not.toHaveBeenCalled();
});

test("capable remote host routes listWorkspaces, inspectWorkspace, and listAgents with server-side filters and parity", async () => {
  const socket = new OlderHostSocket();
  const baseSend = socket.send.bind(socket);
  const remoteAgent = {
    id: "ag_remote_1",
    provider: "codex",
    cwd: "/repo/modern/sub",
    workspaceId: "wks_remote_1",
    model: "gpt-5.4",
    thinkingOptionId: null,
    effectiveThinkingOptionId: null,
    createdAt: "2026-05-16T00:00:00.000Z",
    updatedAt: "2026-05-16T01:00:00.000Z",
    lastUserMessageAt: null,
    status: "running",
    activeTurn: null,
    capabilities: {
      supportsStreaming: false,
      supportsSessionPersistence: false,
      supportsSessionListing: false,
      supportsDynamicModes: false,
      supportsMcpServers: false,
      supportsReasoningStream: false,
      supportsToolInvocations: false,
      supportsNewProviderCapability: false,
    },
    currentModeId: null,
    availableModes: [],
    controls: [],
    pendingPermissions: [],
    persistence: null,
    title: "Relay Lead",
    labels: {
      role: "lead",
      "paseo.open-agent-tab.client-1": "true",
    },
    archivedAt: null,
    requiresAttention: true,
    attentionReason: "permission",
    attentionTimestamp: "2026-05-16T01:00:00.000Z",
  };
  const remoteWorkspace = {
    ...workspace,
    id: "wks_remote_1",
    name: "feat/remote",
    title: "Remote Feature",
    branch: "feat/remote",
    baseBranch: "origin/main",
    workspaceKind: "worktree",
    workspaceDirectory: "/repo/modern/sub",
    updatedAt: "2026-05-16T02:00:00.000Z",
    metadata: { issues: ["#99"] },
    labels: ["priority"],
  };
  const projectPlacement = {
    projectKey: "project_older",
    projectName: "Older",
    workspaceName: "feat/remote",
    checkout: {
      cwd: "/repo/modern/sub",
      isGit: true,
      currentBranch: "feat/remote",
      remoteUrl: null,
      worktreeRoot: "/repo/modern/sub",
      isPaseoOwnedWorktree: true,
      mainRepoRoot: "/repo/modern",
    },
  };
  socket.send = (data: string) => {
    const frame = JSON.parse(data);
    if (frame.type === "hello") {
      socket.onmessage?.({
        data: JSON.stringify({
          type: "session",
          message: {
            type: "status",
            payload: {
              status: "server_info",
              serverId: "srv_modern",
              hostname: null,
              version: null,
              features: {
                providerUsageList: true,
                providersSnapshotCwd: true,
                ownedSubscriptions: true,
                backgroundWorkspaces: true,
                backgroundAgents: true,
                entityMetadata: true,
                discoveryQuery: true,
              },
            },
          },
        }),
      });
      return;
    }
    if (frame.type === "session" && frame.message.type === "fetch_workspaces_request") {
      socket.requests.push(frame.message);
      socket.onmessage?.({
        data: JSON.stringify({
          type: "session",
          message: {
            type: "fetch_workspaces_response",
            payload: {
              requestId: frame.message.requestId,
              entries: [remoteWorkspace],
              pageInfo: {
                nextCursor: null,
                prevCursor: null,
                hasMore: true,
                totalCount: 25,
              },
            },
          },
        }),
      });
      return;
    }
    if (frame.type === "session" && frame.message.type === "fetch_workspace_request") {
      socket.requests.push(frame.message);
      socket.onmessage?.({
        data: JSON.stringify({
          type: "session",
          message: {
            type: "fetch_workspace_response",
            payload: {
              requestId: frame.message.requestId,
              workspace: frame.message.workspaceId === "wks_remote_1" ? remoteWorkspace : null,
              error: null,
            },
          },
        }),
      });
      return;
    }
    if (frame.type === "session" && frame.message.type === "fetch_agents_request") {
      socket.requests.push(frame.message);
      socket.onmessage?.({
        data: JSON.stringify({
          type: "session",
          message: {
            type: "fetch_agents_response",
            payload: {
              requestId: frame.message.requestId,
              entries: [{ agent: remoteAgent, project: projectPlacement }],
              pageInfo: {
                nextCursor: null,
                prevCursor: null,
                hasMore: true,
                totalCount: 42,
              },
            },
          },
        }),
      });
      return;
    }
    baseSend(data);
  };
  const client = new DaemonClient({
    url: "ws://modern-discovery.test",
    clientId: "modern-discovery-test",
    webSocketFactory: () => socket,
    reconnect: { enabled: false },
  });
  clients.push(client);
  await client.connect();

  const listedWorkspaces = await resolverFor(client, null).use("srv_modern", (host) =>
    host.listWorkspaces({ query: "remote", cwd: "~/repo", limit: 10 }, {} as never),
  );
  expect(socket.requests.find((r) => r.type === "fetch_workspaces_request")).toMatchObject({
    filter: { query: "remote", cwd: "~/repo" },
    page: { limit: 10 },
  });
  expect(listedWorkspaces.structuredContent).toEqual({
    workspaces: [
      {
        workspaceId: "wks_remote_1",
        projectId: "project_older",
        project: "Older",
        name: "feat/remote",
        branch: "feat/remote",
        cwd: "/repo/modern/sub",
        isolation: "worktree",
        updatedAt: "2026-05-16T02:00:00.000Z",
        hasMetadata: true,
      },
    ],
    totalCount: 25,
    hasMore: true,
    nextOffset: 1,
  });

  const inspected = await resolverFor(client, null).use("srv_modern", (host) =>
    host.inspectWorkspace({ workspaceId: "wks_remote_1" }, {} as never),
  );
  expect(socket.requests.find((r) => r.type === "fetch_workspace_request")).toMatchObject({
    workspaceId: "wks_remote_1",
  });
  expect(inspected.structuredContent).toMatchObject({
    workspaceId: "wks_remote_1",
    baseBranch: "origin/main",
    metadata: { issues: ["#99"] },
    labels: ["priority"],
  });

  const listedAgents = await resolverFor(client, null).use("srv_modern", (host) =>
    host.listAgents(
      {
        query: "Relay",
        workspaceId: "wks_remote_1",
        cwd: "~/repo",
        limit: 5,
      },
      {} as never,
    ),
  );
  expect(socket.requests.find((r) => r.type === "fetch_agents_request")).toMatchObject({
    order: "attention",
    filter: {
      query: "Relay",
      workspaceId: "wks_remote_1",
      cwd: "~/repo",
      includeArchived: false,
    },
    page: { limit: 5 },
  });
  expect(listedAgents.structuredContent).toEqual({
    agents: [
      {
        agentId: "ag_remote_1",
        title: "Relay Lead",
        status: "running",
        provider: "codex/gpt-5.4",
        workspaceId: "wks_remote_1",
        cwd: "/repo/modern/sub",
        updatedAt: "2026-05-16T01:00:00.000Z",
        requiresAttention: true,
        attentionReason: "permission",
        labels: { role: "lead" },
      },
    ],
    totalCount: 42,
    hasMore: true,
    nextOffset: 1,
  });
});

test("older remote daemon fallback pages past 200 items and applies local filtering and sorting", async () => {
  const socket = new OlderHostSocket();
  const baseSend = socket.send.bind(socket);
  const allWorkspaces = Array.from({ length: 220 }, (_, i) => ({
    ...workspace,
    id: `wks_${String(i).padStart(3, "0")}`,
    name: i === 215 ? "target-needle" : `ws-${i}`,
    workspaceDirectory: i === 215 ? "/repo/needle" : "/repo/other",
    updatedAt: new Date(Date.UTC(2026, 4, 1, 0, i)).toISOString(),
  }));
  const allAgents = Array.from({ length: 220 }, (_, i) => ({
    id: `ag_${String(i).padStart(3, "0")}`,
    provider: "claude",
    cwd: i === 215 ? "/repo/needle" : "/repo/other",
    workspaceId: i === 215 ? "wks_215" : "wks_000",
    model: "claude-sonnet-4-6",
    thinkingOptionId: null,
    effectiveThinkingOptionId: null,
    createdAt: "2026-05-01T00:00:00.000Z",
    updatedAt: new Date(Date.UTC(2026, 4, 1, 0, i)).toISOString(),
    lastUserMessageAt: null,
    status: i === 215 ? "running" : "idle",
    activeTurn: null,
    capabilities: {
      supportsStreaming: false,
      supportsSessionPersistence: false,
      supportsSessionListing: false,
      supportsDynamicModes: false,
      supportsMcpServers: false,
      supportsReasoningStream: false,
      supportsToolInvocations: false,
      supportsNewProviderCapability: false,
    },
    currentModeId: null,
    availableModes: [],
    controls: [],
    pendingPermissions: [],
    persistence: null,
    title: i === 215 ? "Needle Agent" : `Agent ${i}`,
    labels: i === 215 ? { "paseo.open-agent-tab.c1": "true", env: "prod" } : {},
    archivedAt: null,
    requiresAttention: false,
    attentionReason: null,
    attentionTimestamp: null,
  }));
  socket.send = (data: string) => {
    const frame = JSON.parse(data);
    if (frame.type === "session" && frame.message.type === "fetch_workspaces_request") {
      socket.requests.push(frame.message);
      const cursor = frame.message.page?.cursor;
      const start = cursor ? Number(cursor) : 0;
      const slice = allWorkspaces.slice(start, start + 200);
      const nextCursor = start + 200 < allWorkspaces.length ? String(start + 200) : null;
      socket.onmessage?.({
        data: JSON.stringify({
          type: "session",
          message: {
            type: "fetch_workspaces_response",
            payload: {
              requestId: frame.message.requestId,
              entries: slice,
              pageInfo: {
                nextCursor,
                prevCursor: null,
                hasMore: nextCursor !== null,
              },
            },
          },
        }),
      });
      return;
    }
    if (frame.type === "session" && frame.message.type === "fetch_agents_request") {
      socket.requests.push(frame.message);
      const cursor = frame.message.page?.cursor;
      const start = cursor ? Number(cursor) : 0;
      const slice = allAgents.slice(start, start + 200).map((agent) => ({
        agent,
        project: {
          projectKey: "project_older",
          projectName: "Older",
          workspaceName: "target-needle",
          checkout: {
            cwd: agent.cwd,
            isGit: false,
            currentBranch: null,
            remoteUrl: null,
            worktreeRoot: null,
            isPaseoOwnedWorktree: false,
            mainRepoRoot: null,
          },
        },
      }));
      const nextCursor = start + 200 < allAgents.length ? String(start + 200) : null;
      socket.onmessage?.({
        data: JSON.stringify({
          type: "session",
          message: {
            type: "fetch_agents_response",
            payload: {
              requestId: frame.message.requestId,
              entries: slice,
              pageInfo: {
                nextCursor,
                prevCursor: null,
                hasMore: nextCursor !== null,
              },
            },
          },
        }),
      });
      return;
    }
    baseSend(data);
  };
  const client = new DaemonClient({
    url: "ws://older-paged.test",
    clientId: "older-paged-test",
    webSocketFactory: () => socket,
    reconnect: { enabled: false },
  });
  clients.push(client);
  await client.connect();

  const wsResult = await resolverFor(client, null).use("srv_older", (host) =>
    host.listWorkspaces({ cwd: "/repo/needle", query: "needle", limit: 10 }, {} as never),
  );
  expect(wsResult.structuredContent).toMatchObject({
    totalCount: 1,
    hasMore: false,
    workspaces: [expect.objectContaining({ workspaceId: "wks_215" })],
  });

  const inspected = await resolverFor(client, null).use("srv_older", (host) =>
    host.inspectWorkspace({ workspaceId: "wks_215" }, {} as never),
  );
  expect(inspected.structuredContent).toMatchObject({
    workspaceId: "wks_215",
    name: "target-needle",
  });

  const agResult = await resolverFor(client, null).use("srv_older", (host) =>
    host.listAgents({ workspaceId: "wks_215", query: "Needle", limit: 10 }, {} as never),
  );
  expect(agResult.structuredContent).toEqual({
    totalCount: 1,
    hasMore: false,
    agents: [
      expect.objectContaining({
        agentId: "ag_215",
        workspaceId: "wks_215",
        provider: "claude/claude-sonnet-4-6",
        labels: { env: "prod" },
      }),
    ],
  });

  await expect(
    resolverFor(client, null).use("srv_older", (host) =>
      host.listWorkspaces({ cwd: "~/dev" }, {} as never),
    ),
  ).rejects.toThrow(/absolute path|discoveryQuery/i);

  await expect(
    resolverFor(client, null).use("srv_older", (host) =>
      host.listAgents({ cwd: "~/dev" }, {} as never),
    ),
  ).rejects.toThrow(/absolute path|discoveryQuery/i);
});

test("older remote daemon fallback finds background workspace on exact ID query without leaking other background rows", async () => {
  const socket = new OlderHostSocket();
  const baseSend = socket.send.bind(socket);
  const allWorkspaces = [
    ...Array.from({ length: 205 }, (_, i) => ({
      ...workspace,
      id: `wks_vis_${i}`,
      name: `visible-${i}`,
      background: false,
      updatedAt: new Date(Date.UTC(2026, 4, 1, 0, i)).toISOString(),
    })),
    {
      ...workspace,
      id: "wks_bg_target",
      name: "secret-bg-needle",
      background: true,
      updatedAt: "2026-05-02T00:00:00.000Z",
    },
    {
      ...workspace,
      id: "wks_bg_other",
      name: "other-bg-row",
      background: true,
      updatedAt: "2026-05-02T00:01:00.000Z",
    },
  ];
  socket.send = (data: string) => {
    const frame = JSON.parse(data);
    if (frame.type === "session" && frame.message.type === "fetch_workspaces_request") {
      socket.requests.push(frame.message);
      const includeBackground =
        frame.message.includeBackground === true ||
        frame.message.filter?.includeBackground === true;
      const visible = includeBackground
        ? allWorkspaces
        : allWorkspaces.filter((entry) => entry.background !== true);
      const start = frame.message.page?.cursor ? Number(frame.message.page.cursor) : 0;
      const slice = visible.slice(start, start + 200);
      const nextCursor = start + 200 < visible.length ? String(start + 200) : null;
      socket.onmessage?.({
        data: JSON.stringify({
          type: "session",
          message: {
            type: "fetch_workspaces_response",
            payload: {
              requestId: frame.message.requestId,
              entries: slice,
              pageInfo: {
                nextCursor,
                prevCursor: null,
                hasMore: nextCursor !== null,
              },
            },
          },
        }),
      });
      return;
    }
    baseSend(data);
  };
  const client = new DaemonClient({
    url: "ws://older-bg-id.test",
    clientId: "older-bg-id-test",
    webSocketFactory: () => socket,
    reconnect: { enabled: false },
  });
  clients.push(client);
  await client.connect();

  const exactMatch = await resolverFor(client, null).use("srv_older", (host) =>
    host.listWorkspaces({ query: "wks_bg_target" }, {} as never),
  );
  expect(exactMatch.structuredContent).toEqual({
    totalCount: 1,
    hasMore: false,
    workspaces: [
      expect.objectContaining({
        workspaceId: "wks_bg_target",
        background: true,
      }),
    ],
  });

  const nonExactMatch = await resolverFor(client, null).use("srv_older", (host) =>
    host.listWorkspaces({ query: "secret-bg-needle" }, {} as never),
  );
  expect(nonExactMatch.structuredContent).toEqual({
    totalCount: 0,
    hasMore: false,
    workspaces: [],
  });
});

test("older remote host without backgroundWorkspaces succeeds on query searches without includeBackground", async () => {
  const { client, socket } = await connectCompatDiscoveryHost({
    serverId: "srv_very_old",
    features: {
      providerUsageList: true,
      providersSnapshotCwd: true,
      ownedSubscriptions: true,
    },
  });

  const result = await resolverFor(client, null).use("srv_very_old", (host) =>
    host.listWorkspaces({ query: "older" }, {} as never),
  );
  expect(result.structuredContent).toEqual({
    totalCount: 1,
    hasMore: false,
    workspaces: [expect.objectContaining({ workspaceId: "workspace_older" })],
  });
  expect(socket.requests[0]).not.toHaveProperty("includeBackground", true);

  await expect(
    resolverFor(client, null).use("srv_very_old", (host) =>
      host.listWorkspaces({ query: "older", includeBackground: true }, {} as never),
    ),
  ).rejects.toThrow(/background workspaces/i);
});

test("older remote Windows daemon matches drive and UNC paths regardless of caller platform", async () => {
  const { client } = await connectCompatDiscoveryHost({
    workspaces: [
      {
        ...workspace,
        id: "wks_win_1",
        projectId: "proj_win",
        projectRootPath: "c:\\dev\\repo",
        workspaceDirectory: "c:\\dev\\repo",
        name: "win-repo",
      },
      {
        ...workspace,
        id: "wks_unc_1",
        projectId: "proj_unc",
        projectRootPath: "\\\\server\\share\\repo",
        workspaceDirectory: "\\\\server\\share\\repo",
        name: "unc-repo",
      },
    ],
    agents: [
      makeCompatAgentRecord({
        id: "ag_win_1",
        cwd: "c:\\dev\\repo",
        workspaceId: "wks_win_1",
        title: "Windows Agent",
      }),
      makeCompatAgentRecord({
        id: "ag_unc_1",
        cwd: "\\\\server\\share\\repo",
        workspaceId: "wks_unc_1",
        title: "UNC Agent",
      }),
    ],
  });

  const wsResult = await resolverFor(client, null).use("srv_older", (host) =>
    host.listWorkspaces({ cwd: "C:\\Dev" }, {} as never),
  );
  expect(wsResult.structuredContent).toEqual({
    totalCount: 1,
    hasMore: false,
    workspaces: [expect.objectContaining({ workspaceId: "wks_win_1" })],
  });

  const uncWsResult = await resolverFor(client, null).use("srv_older", (host) =>
    host.listWorkspaces({ cwd: "//server/share" }, {} as never),
  );
  expect(uncWsResult.structuredContent).toEqual({
    totalCount: 1,
    hasMore: false,
    workspaces: [expect.objectContaining({ workspaceId: "wks_unc_1" })],
  });

  const agResult = await resolverFor(client, null).use("srv_older", (host) =>
    host.listAgents({ cwd: "C:\\Dev" }, {} as never),
  );
  expect(agResult.structuredContent).toEqual({
    totalCount: 1,
    hasMore: false,
    agents: [expect.objectContaining({ agentId: "ag_win_1" })],
  });

  const uncAgResult = await resolverFor(client, null).use("srv_older", (host) =>
    host.listAgents({ cwd: "//server/share" }, {} as never),
  );
  expect(uncAgResult.structuredContent).toEqual({
    totalCount: 1,
    hasMore: false,
    agents: [expect.objectContaining({ agentId: "ag_unc_1" })],
  });
});

test("older remote POSIX daemon preserves case and backslashes regardless of caller platform", async () => {
  const { client } = await connectCompatDiscoveryHost({
    workspaces: [
      {
        ...workspace,
        id: "wks_lower",
        projectId: "proj_posix",
        projectRootPath: "/home/alice/repo",
        workspaceDirectory: "/home/alice/repo",
        name: "alice-repo",
      },
      {
        ...workspace,
        id: "wks_slash",
        projectId: "proj_posix",
        projectRootPath: "/projects/repo\\archive",
        workspaceDirectory: "/projects/repo\\archive",
        name: "backslash-repo",
      },
    ],
    agents: [
      makeCompatAgentRecord({
        id: "ag_lower",
        cwd: "/home/alice/repo",
        workspaceId: "wks_lower",
        title: "POSIX Agent",
      }),
    ],
  });

  const wrongCaseWs = await resolverFor(client, null).use("srv_older", (host) =>
    host.listWorkspaces({ cwd: "/home/Alice/repo" }, {} as never),
  );
  expect(wrongCaseWs.structuredContent).toEqual({
    totalCount: 0,
    hasMore: false,
    workspaces: [],
  });

  const backslashSiblingWs = await resolverFor(client, null).use("srv_older", (host) =>
    host.listWorkspaces({ cwd: "/projects/repo" }, {} as never),
  );
  expect(backslashSiblingWs.structuredContent).toEqual({
    totalCount: 0,
    hasMore: false,
    workspaces: [],
  });

  const wrongCaseAg = await resolverFor(client, null).use("srv_older", (host) =>
    host.listAgents({ cwd: "/home/Alice/repo" }, {} as never),
  );
  expect(wrongCaseAg.structuredContent).toEqual({
    totalCount: 0,
    hasMore: false,
    agents: [],
  });

  const exactAg = await resolverFor(client, null).use("srv_older", (host) =>
    host.listAgents({ cwd: "/home/alice/repo" }, {} as never),
  );
  expect(exactAg.structuredContent).toEqual({
    totalCount: 1,
    hasMore: false,
    agents: [expect.objectContaining({ agentId: "ag_lower" })],
  });
});

test("bounded discovery exposes stable exact IDs and a continuation before a page exceeds 6 KiB", () => {
  const rows = Array.from({ length: 30 }, (_, index) => ({
    agentId: `ag_${index}`,
    title: "x".repeat(300),
    cwd: "/remote/actual",
    status: "idle" as const,
    provider: "claude",
    updatedAt: "2026-12-12T00:00:00.000Z",
    labels: { payload: "y".repeat(250) },
  }));
  const first = boundedDiscoveryPage("agents", rows, 0, 30, false);
  expect(first.nextOffset).toBe(first.agents.length);
  expect(first.hasMore).toBe(true);
  expect(Buffer.byteLength(JSON.stringify(first))).toBeLessThanOrEqual(6 * 1024);
  const offset = first.nextOffset!;
  const second = boundedDiscoveryPage("agents", rows.slice(offset), offset, 30, false);
  expect(second.agents[0]).toMatchObject({
    agentId: `ag_${offset}`,
    cwd: "/remote/actual",
  });
  const compact = boundedDiscoveryPage(
    "agents",
    [{ ...rows[0]!, labels: { huge: "x".repeat(7000) } }],
    0,
    1,
    false,
  );
  expect(compact.detailsOmitted).toBe(true);
  expect(compact.agents[0]).toMatchObject({
    agentId: "ag_0",
    cwd: "/remote/actual",
  });
});

test("remote workspace inspection rejects wrong destination identity and scopes the host request to read", async () => {
  const { client } = await olderHost();
  const findWorkspace = vi.spyOn(client, "findWorkspace").mockResolvedValue({
    ...workspace,
    id: "another_workspace",
  } as Awaited<ReturnType<typeof client.findWorkspace>>);
  const use = vi.fn((_id, run) => run(client));
  const resolver = createHostResolver({
    serverId: "origin",
    callerAgentId: "caller",
    caller: () => visibleCodexCaller,
    callerPolicy: {
      assertMutableLabels() {},
      async assertLineage() {},
      async assertWithinCeiling() {},
    },
    local: {} as HostOperations,
    hosts: () => ({
      directory: async () => ({
        self: { serverId: "origin", label: "Origin" },
        hosts: [],
      }),
      use,
    }),
  });
  await expect(
    resolver.use("srv_older", (host) => host.inspectWorkspace({ workspaceId: workspace.id }, {}), {
      workspaceMetadataOnly: true,
    }),
  ).rejects.toThrow("exact active destination workspace");
  expect(findWorkspace).toHaveBeenCalledWith(workspace.id);
  expect(use).toHaveBeenCalledWith("srv_older", expect.any(Function), undefined, [
    "workspace.read",
  ]);
});

function remoteRoute(
  features: Record<string, boolean>,
  receive: (
    msg: Record<string, unknown>,
    reply: (message: object) => void,
    disconnect: () => void,
  ) => void,
  onClose?: () => void,
): Parameters<typeof createToolHosts>[0]["openRoute"] {
  return async ({ frame, ended }) => {
    let closed = false;
    const reply = (message: object) => {
      if (!closed) void frame(JSON.stringify({ type: "session", message }));
    };
    const disconnect = () => {
      if (closed) return;
      closed = true;
      ended("host_offline", "Host srv_remote disconnected");
    };
    return {
      send(data: string | Uint8Array) {
        if (closed) return;
        const envelope = JSON.parse(
          typeof data === "string" ? data : new TextDecoder().decode(data),
        ) as { type: string; message?: Record<string, unknown> };
        if (envelope.type === "hello") {
          reply(serverInfo("srv_remote", features));
          return;
        }
        const msg = envelope.message;
        if (!msg) return;
        receive(msg, reply, disconnect);
      },
      close() {
        closed = true;
        onClose?.();
      },
    };
  };
}

function remoteObservationHarness(holdTimelineSubscription = false) {
  let directoryReads = 0;
  const unexpectedLocal = () => {
    throw new Error("Unexpected local observation");
  };
  let hostStatus: "online" | "offline" | "connecting" | "removed" = "online";
  let dropRoute: () => void = () => {};
  const timelineRequested = Promise.withResolvers<void>();
  const agent = makeCompatAgentRecord({
    id: "ag_remote_1",
    title: "Remote Worker",
  });

  const toolHosts = createToolHosts(
    {
      list: async () => {
        directoryReads++;
        return {
          self: { serverId: "origin", label: "Origin" },
          hosts:
            hostStatus === "removed"
              ? []
              : [
                  {
                    registrationId: "remote",
                    serverId: "srv_remote",
                    status: hostStatus,
                    label: null,
                    source: { id: "manual", key: "remote" },
                    metadata: {},
                    enabled: true,
                    targetDescription: "Remote",
                    lastOnlineAt: null,
                    nextRetryAt: null,
                    error: null,
                  },
                ],
        };
      },
      openRoute: remoteRoute(
        { ownedSubscriptions: true, backgroundWorkspaces: true },
        (msg, reply, disconnect) => {
          dropRoute = disconnect;
          if (msg.type === "agent.timeline.set_subscription.request") {
            timelineRequested.resolve();
            if (!holdTimelineSubscription) {
              reply({
                type: "agent.timeline.set_subscription.response",
                payload: {
                  requestId: msg.requestId,
                  subscriptionId: "sub_timeline_1",
                  agentIds: msg.agentIds,
                },
              });
            }
          } else if (msg.type === "fetch_agents_request") {
            reply(agentsResponse(msg.requestId, [], "sub_agents_1"));
          } else if (msg.type === "fetch_agent_request") {
            reply({
              type: "fetch_agent_response",
              payload: { requestId: msg.requestId, agent, project: null, error: null },
            });
          } else if (msg.type === "wait_for_finish_request") {
            reply({
              type: "wait_for_finish_response",
              payload: {
                requestId: msg.requestId,
                status: "idle",
                final: agent,
                error: null,
                lastMessage: "Initial idle",
              },
            });
          } else if (msg.type === "subscription.release.request") {
            reply({
              type: "subscription.release.response",
              payload: { requestId: msg.requestId, subscriptionId: msg.subscriptionId },
            });
          }
        },
      ),
    },
    [],
  );

  return {
    resolver: createHostObservationResolver({
      serverId: "origin",
      local: { wait: unexpectedLocal, observe: unexpectedLocal },
      hosts: () => toolHosts,
    }),
    directoryReads: () => directoryReads,
    timelineRequested: timelineRequested.promise,
    setHostStatus: (next: typeof hostStatus) => {
      hostStatus = next;
    },
    dropRoute: () => dropRoute(),
  };
}

test.each([
  { status: "offline", reason: "unreachable" },
  { status: "connecting", reason: "connecting" },
  { status: "removed", reason: "removed" },
] as const)(
  "remote observation reports HostObservationError ($reason) when the routed connection drops after setup",
  async ({ status, reason }) => {
    const h = remoteObservationHarness();
    const lifetime = new AbortController();
    const errors: unknown[] = [];
    const firstError = Promise.withResolvers<unknown>();

    const error = await h.resolver.use(
      "srv_remote",
      async (host) => {
        const release = await host.observe(
          "ag_remote_1",
          () => {},
          lifetime.signal,
          (observed) => {
            errors.push(observed);
            firstError.resolve(observed);
          },
        );
        expect((await host.wait("ag_remote_1", lifetime.signal)).status).toBe("idle");
        h.setHostStatus(status);
        h.dropRoute();
        const result = await firstError.promise;
        await release();
        return result;
      },
      lifetime.signal,
    );

    expect(error).toBeInstanceOf(HostObservationError);
    expect(error).toMatchObject({ reason });
    expect(errors).toHaveLength(1);
  },
);

test("remote observation rejects when the routed connection drops during subscription bootstrap", async () => {
  const h = remoteObservationHarness(true);
  const lifetime = new AbortController();

  const outcome = await h.resolver.use(
    "srv_remote",
    async (host) => {
      const observing = host.observe(
        "ag_remote_1",
        () => {},
        lifetime.signal,
        () => {},
      );
      await h.timelineRequested;
      h.setHostStatus("offline");
      h.dropRoute();
      return observing.catch((error: unknown) => error);
    },
    lifetime.signal,
  );

  expect(outcome).toBeInstanceOf(HostObservationError);
  expect(outcome).toMatchObject({ reason: "unreachable" });
});

test("remote observation does not report an error when aborted cleanly", async () => {
  const h = remoteObservationHarness();
  const lifetime = new AbortController();
  const errors: unknown[] = [];

  let readsBeforeAbort = 0;
  await h.resolver.use(
    "srv_remote",
    async (host) => {
      const release = await host.observe(
        "ag_remote_1",
        () => {},
        lifetime.signal,
        (error) => errors.push(error),
      );
      readsBeforeAbort = h.directoryReads();
      lifetime.abort();
      h.dropRoute();
      await release();
    },
    lifetime.signal,
  );

  expect(h.directoryReads()).toBe(readsBeforeAbort);
  expect(errors).toEqual([]);
});

for (const kind of ["agent", "workspace"] as const) {
  test.each(["during send", "after send", "on a closed route"])(
    `rejects remote ${kind} creation on disconnect %s without retry`,
    async (when) => {
      const reason = "Host srv_remote disconnected";
      const requests: string[] = [];
      let clientClosed = false;
      const hosts = createToolHosts(
        {
          list: async () => ({ self: { serverId: "origin", label: "Origin" }, hosts: [] }),
          openRoute: remoteRoute(
            { creationLifecycle: true, ownedSubscriptions: true, projectlessWorkspaces: true },
            (msg, _reply, disconnect) => {
              if (msg.type !== kind + ".create.request") return;
              requests.push(String(msg.type));
              if (when === "on a closed route")
                throw Object.assign(new Error(reason), { code: "host_offline" });
              if (when === "during send")
                throw new DaemonConnectionError(reason, "DAEMON_CONNECTION_LOST");
              queueMicrotask(disconnect);
            },
            () => {
              clientClosed = true;
            },
          ),
        },
        [],
      );
      await expect(
        hosts.use("srv_remote", async (client) => {
          if (kind === "agent") return client.createAgent({ provider: "claude", cwd: "/project" });
          return client.createWorkspace({ source: { kind: "directory", path: "/project" } });
        }),
      ).rejects.toMatchObject({ code: "DAEMON_CONNECTION_LOST", message: reason });
      expect(requests).toEqual([kind + ".create.request"]);
      expect(clientClosed).toBe(true);
    },
  );
}

test("an empty filtered page cannot certify cleanup of closed sessions", () => {
  expect(
    boundedDiscoveryPage("agents", [], 0, 0, false, ["idle", "running"]).cleanupWarning,
  ).toContain("Closed sessions excluded");
  expect(
    boundedDiscoveryPage("agents", [], 0, 0, false, ["closed"]).cleanupWarning,
  ).toBeUndefined();
  expect(boundedDiscoveryPage("agents", [], 0, 0, false).cleanupWarning).toBeUndefined();
});

test("bounded discovery keeps quoted titles on a single pagination protocol", () => {
  const rows = Array.from({ length: 30 }, (_, i) => ({
    agentId: "ag_" + i,
    title: '"'.repeat(135),
    cwd: "/repo",
    status: "idle" as const,
    provider: "claude",
    updatedAt: "2026-12-12T00:00:00.000Z",
  }));
  const received: string[] = [];
  while (received.length < rows.length) {
    const page = boundedDiscoveryPage(
      "agents",
      rows.slice(received.length),
      received.length,
      rows.length,
      false,
    );
    const wire = addModelVisibleStructuredContent({ content: [], structuredContent: page });
    expect(Buffer.byteLength(JSON.stringify(wire))).toBeLessThanOrEqual(12288);
    expect(page.agents.length).toBeGreaterThan(0);
    received.push(...page.agents.map((row) => row.agentId));
    expect(page.nextOffset).toBe(received.length === rows.length ? undefined : received.length);
  }
  expect(received).toEqual(rows.map((row) => row.agentId));
});
