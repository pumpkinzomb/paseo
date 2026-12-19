import { createTempDir, removeTempDir } from "../../../test-utils/temp-dir.js";
import { mkdir, writeFile } from "node:fs/promises";
import { join } from "node:path";
import type { ProjectRegistry, WorkspaceRegistry } from "../../workspace-registry.js";
import { OwnerDelegatedOperationControl } from "../owner-delegated-operation-control.js";
import { captureDelegatedWorkspaceReadPin } from "./delegated-workspace-files.js";
import { workerWorkspaceReads } from "./worker-workspace-read.js";
import { DAEMON_PERMISSIONS } from "@getpaseo/protocol/messages";
import pino from "pino";
import { describe, expect, test, vi } from "vitest";
import * as runner from "../providers/workspace-command-review.js";
import { createAgentMcpServer } from "../mcp-server.js";
import type { AgentManager } from "../agent-manager.js";
import type { AgentStorage } from "../agent-storage.js";
import type { ProviderSnapshotManager } from "../provider-snapshot-manager.js";
import type { BrowserToolsBroker } from "../../browser-tools/broker.js";
import type { ChangeRequestWatches } from "../change-request-watches/index.js";
import { createTestProjectConfigStore } from "../../../test-utils/project-config-store.js";
import { createPaseoToolCatalog, type PaseoToolHostDependencies } from "./paseo-tools.js";

function createMinimalDeps(
  overrides: Partial<PaseoToolHostDependencies> = {},
): PaseoToolHostDependencies {
  const pluginTools = [
    {
      pluginId: "demo-plugin",
      pluginInstanceId: "inst-1",
      name: "demo_plugin_tool",
      title: "Demo plugin tool",
      description: "Contributed by plugin",
      inputSchema: { type: "object", properties: {} },
    },
  ];
  const agentManager = {
    getAgent: () => ({
      id: "agent-1",
      provider: "codex",
      cwd: "/tmp/repo",
      workspaceId: "ws-1",
      lifecycle: "idle",
      currentModeId: "default",
      availableModes: [],
      config: { title: "Test Agent" },
    }),
    getPluginTools: (agentId: string) => (agentId === "agent-1" ? pluginTools : []),
    executePluginTool: async () => ({ text: "ok" }),
  } as unknown as AgentManager;
  const agentStorage = {
    get: async () => null,
    getAgent: async () => null,
    listAgents: async () => [],
  } as unknown as AgentStorage;
  const providerSnapshotManager = {
    getSnapshot: () => [],
  } as unknown as ProviderSnapshotManager;
  const browserToolsBroker = {
    listBrowserHosts: () => [],
    execute: async () => ({
      requestId: "req-1",
      ok: true,
      result: { command: "list_tabs", tabs: [] },
    }),
  } as unknown as BrowserToolsBroker;
  const changeRequestWatches = {
    subscribe: async () => ({}),
    unsubscribe: async () => ({ url: "", removed: true }),
  } as unknown as ChangeRequestWatches;

  return {
    agentManager,
    agentStorage,
    providerSnapshotManager,
    projectConfigStore: createTestProjectConfigStore(),
    browserToolsBroker,
    changeRequestWatches,
    logger: pino({ level: "silent" }),
    ...overrides,
  };
}

describe("Paseo Tool Registry grouping, scope, and permission metadata", () => {
  test("every registered tool declares a valid group, scope, and semantic permission", () => {
    const validPermissions = new Set<string>(DAEMON_PERMISSIONS);
    const catalog = createPaseoToolCatalog(
      createMinimalDeps({
        callerAgentId: "agent-1",
        enableVoiceTools: true,
        toolsConfig: {
          enabled: true,
          groups: {
            orchestration: true,
            schedules: true,
            changeRequests: true,
            browser: true,
          },
        },
      }),
    );

    expect(catalog.tools.size).toBeGreaterThan(45);
    for (const tool of catalog.tools.values()) {
      expect([
        "orchestration",
        "schedules",
        "changeRequests",
        "browser",
        "voice",
        "plugin",
      ]).toContain(tool.group);
      expect(["agent", "top-level", "both"]).toContain(tool.scope);
      expect(validPermissions.has(tool.permission)).toBe(true);
    }

    expect(catalog.getTool("create_agent")).toMatchObject({
      group: "orchestration",
      scope: "both",
      permission: "workspace.write",
    });
    expect(catalog.getTool("list_agents")).toMatchObject({
      group: "orchestration",
      scope: "both",
      permission: "workspace.read",
    });
    expect(catalog.getTool("inspect_workspace")).toMatchObject({
      group: "orchestration",
      scope: "both",
      permission: "workspace.read",
    });
    expect(catalog.getTool("list_hosts")).toMatchObject({
      group: "orchestration",
      scope: "both",
      permission: "daemon.read",
    });
    expect(catalog.getTool("create_schedule")).toMatchObject({
      group: "schedules",
      scope: "both",
      permission: "automation.manage",
    });
    expect(catalog.getTool("create_heartbeat")).toMatchObject({
      group: "schedules",
      scope: "agent",
      permission: "automation.manage",
    });
    expect(catalog.getTool("subscribe_change_request")).toMatchObject({
      group: "changeRequests",
      scope: "agent",
      permission: "workspace.read",
    });
    expect(catalog.getTool("browser_list_tabs")).toMatchObject({
      group: "browser",
      scope: "agent",
      permission: "workspace.read",
    });
    expect(catalog.getTool("browser_click")).toMatchObject({
      group: "browser",
      scope: "agent",
      permission: "workspace.write",
    });
    expect(catalog.getTool("speak")).toMatchObject({
      group: "voice",
      scope: "agent",
      permission: "workspace.write",
    });
    expect(catalog.getTool("demo_plugin_tool")).toMatchObject({
      group: "plugin",
      scope: "agent",
      permission: "workspace.write",
    });
  });

  test("filters built-in groups consistently in both native catalog and MCP server adapter", async () => {
    const deps = createMinimalDeps({
      callerAgentId: "agent-1",
      toolsConfig: {
        enabled: true,
        groups: {
          orchestration: false,
          schedules: true,
          changeRequests: false,
          browser: false,
        },
      },
    });
    const catalog = createPaseoToolCatalog(deps);
    const mcpServer = await createAgentMcpServer(deps);
    const mcpRegisteredNames = Object.keys(
      (mcpServer as unknown as { _registeredTools: Record<string, unknown> })._registeredTools,
    ).sort();

    expect([...catalog.tools.keys()].sort()).toEqual(mcpRegisteredNames);
    expect(catalog.getTool("list_agents")).toBeUndefined();
    expect(catalog.getTool("subscribe_change_request")).toBeUndefined();
    expect(catalog.getTool("browser_list_tabs")).toBeUndefined();
    expect(catalog.getTool("create_schedule")).toBeDefined();
    expect(catalog.getTool("create_heartbeat")).toBeDefined();
    expect(catalog.getTool("demo_plugin_tool")).toBeDefined();
  });

  test("keeps voice speak tool and plugin tools available when all built-in groups are disabled", () => {
    const catalog = createPaseoToolCatalog(
      createMinimalDeps({
        callerAgentId: "agent-1",
        enableVoiceTools: true,
        toolsConfig: {
          enabled: true,
          groups: {
            orchestration: false,
            schedules: false,
            changeRequests: false,
            browser: false,
          },
        },
      }),
    );

    expect([...catalog.tools.keys()].sort()).toEqual(["demo_plugin_tool", "speak"]);
  });

  test("keeps only speak for an active voice session when master tools.enabled is false", () => {
    const catalog = createPaseoToolCatalog(
      createMinimalDeps({
        callerAgentId: "agent-1",
        enableVoiceTools: true,
        toolsConfig: {
          enabled: false,
          groups: {
            orchestration: true,
            schedules: true,
            changeRequests: true,
            browser: true,
          },
        },
      }),
    );

    expect([...catalog.tools.keys()]).toEqual(["speak"]);
  });

  test("top-level catalog excludes agent-only tools and supports permission filtering for external MCP", () => {
    const fullTopLevel = createPaseoToolCatalog(
      createMinimalDeps({
        enableVoiceTools: true,
        toolsConfig: {
          enabled: true,
          groups: {
            orchestration: true,
            schedules: true,
            changeRequests: true,
            browser: true,
          },
        },
      }),
    );

    expect(fullTopLevel.getTool("list_agents")).toBeDefined();
    expect(fullTopLevel.getTool("create_schedule")).toBeDefined();
    expect(fullTopLevel.getTool("create_heartbeat")).toBeUndefined();
    expect(fullTopLevel.getTool("delete_heartbeat")).toBeUndefined();
    expect(fullTopLevel.getTool("subscribe_change_request")).toBeUndefined();
    expect(fullTopLevel.getTool("unsubscribe_change_request")).toBeUndefined();
    expect(fullTopLevel.getTool("browser_list_tabs")).toBeUndefined();
    expect(fullTopLevel.getTool("speak")).toBeUndefined();
    expect(fullTopLevel.getTool("demo_plugin_tool")).toBeUndefined();

    const readOnlyTopLevel = createPaseoToolCatalog(
      createMinimalDeps({
        toolsConfig: {
          enabled: true,
          groups: {
            orchestration: true,
            schedules: true,
            changeRequests: true,
            browser: true,
          },
        },
        allowedPermissions: new Set(["daemon.read", "workspace.read"]),
      }),
    );

    expect(readOnlyTopLevel.getTool("list_hosts")).toBeDefined();
    expect(readOnlyTopLevel.getTool("list_agents")).toBeDefined();
    expect(readOnlyTopLevel.getTool("create_agent")).toBeUndefined();
    expect(readOnlyTopLevel.getTool("create_workspace")).toBeUndefined();
    expect(readOnlyTopLevel.getTool("create_schedule")).toBeUndefined();
    for (const tool of readOnlyTopLevel.tools.values()) {
      expect(["daemon.read", "workspace.read"]).toContain(tool.permission);
    }
  });
});

test("assigned scratch worker reads fresh original files through the authenticated local MCP tool", async (t) => {
  const folder = await createTempDir("paseo-worker-original-read-");
  t.onTestFinished(async () => {
    await removeTempDir(folder);
  });
  const original = join(folder, "original");
  const snapshot = join(folder, "snapshot");
  await mkdir(original);
  await mkdir(snapshot);
  await writeFile(join(original, "model.ts"), "export const model = 'fresh-original';\n");
  await writeFile(join(snapshot, "model.ts"), "export const model = 'stale-snapshot';\n");
  const serverId = "this-host";
  const workerId = "research-worker";
  const leadId = "owner-linked-lead";
  const sourceTarget = { projectId: "gauntlet", workspaceId: "original-workspace" };
  const records = new Map<
    string,
    { id: string; workspaceId: string; cwd: string; labels: Record<string, string> }
  >([
    [
      leadId,
      { id: leadId, workspaceId: "lead-space", cwd: folder, labels: { "paseo.role": "assistant" } },
    ],
    [
      workerId,
      {
        id: workerId,
        workspaceId: "scratch-space",
        cwd: snapshot,
        labels: { "paseo.parent-agent-id": leadId },
      },
    ],
  ]);
  const agentManager = {
    getAgent: (id: string) => records.get(id),
    getPluginTools: () => [],
  } as unknown as AgentManager;
  const projectRegistry = { get: async () => ({ archivedAt: null }) } as unknown as ProjectRegistry;
  const workspaceRegistry = {
    get: async (id: string) =>
      id === sourceTarget.workspaceId
        ? { cwd: original, projectId: "gauntlet", archivedAt: null }
        : { cwd: folder, projectId: "assistant", archivedAt: null },
  } as unknown as WorkspaceRegistry;
  const owner = () => true;
  const control = new OwnerDelegatedOperationControl<() => boolean, string>({
    serverId,
    verifiedOwner: (value) => value === owner,
    boundAgentId: (id) => (id === leadId ? id : null),
    registeredLead: async (id) => id === leadId,
    registeredTarget: async (target) =>
      target.projectId === sourceTarget.projectId &&
      target.workspaceId === sourceTarget.workspaceId,
    captureWorkspaceTarget: async (scope) =>
      captureDelegatedWorkspaceReadPin({ projectRegistry, workspaceRegistry }, scope.target),
  });
  const accepted = await control.issue(
    owner,
    {
      action: "workspace.files.read",
      subject: { originServerId: serverId, originAgentId: leadId },
      target: { destinationServerId: serverId, ...sourceTarget },
    },
    30000,
  );
  await control.adopt(owner, accepted.grant, accepted.credential);
  const catalog = createPaseoToolCatalog(
    createMinimalDeps({
      agentManager,
      workspaceRegistry,
      projectRegistry,
      callerAgentId: workerId,
      agentCallerBound: true,
      serverId,
      delegatedOperationControl: control,
    }),
  );
  const read = () =>
    catalog.executeTool("inspect_workspace_files", {
      ...sourceTarget,
      query: { kind: "read", relativePath: "model.ts", startLine: 1 },
    });
  await expect(read()).rejects.toThrow();
  workerWorkspaceReads(agentManager).bind({
    workerId,
    leadId,
    workerWorkspaceId: "scratch-space",
    leadWorkspaceId: "lead-space",
    ...sourceTarget,
  });
  const opened = await read();
  expect(JSON.stringify(opened.structuredContent)).toContain("fresh-original");
  expect(JSON.stringify(opened.structuredContent)).not.toContain("stale-snapshot");
  await expect(
    catalog.executeTool("inspect_workspace_files", {
      ...sourceTarget,
      workspaceId: "scratch-space",
      query: { kind: "read", relativePath: "model.ts", startLine: 1 },
    }),
  ).rejects.toThrow();
  records.get(workerId)!.labels["paseo.parent-agent-id"] = "different-parent";
  await expect(read()).rejects.toThrow("No current read scope");
  records.get(workerId)!.labels["paseo.parent-agent-id"] = leadId;
  expect(control.revoke(owner, accepted.grant.grantId)).toBe(true);
  await expect(read()).rejects.toThrow();
});

test("a bound Cursor worker can invoke the same confined workspace command as a Lead", async (t) => {
  const worker = {
    id: "worker",
    provider: "cursor",
    cwd: "/tmp/project",
    workspaceId: "workspace",
    currentModeId: "agent",
    labels: { "paseo.parent-agent-id": "manager" },
  };
  const run = vi
    .spyOn(runner, "runReviewedMacWorkspaceCommand")
    .mockImplementation(async (input) => {
      expect(input.ownerAuthorizedWorkspace()).toBe(true);
      throw new Error("reached confined runner");
    });
  t.onTestFinished(() => {
    run.mockRestore();
  });
  const execute = (agentCallerBound: boolean) =>
    createPaseoToolCatalog(
      createMinimalDeps({
        callerAgentId: worker.id,
        agentCallerBound,
        agentManager: {
          getAgent: () => worker,
          getPluginTools: () => [],
        } as unknown as AgentManager,
        workspaceRegistry: {
          get: async () => ({
            archivedAt: null,
            projectId: "project",
            cwd: worker.cwd,
          }),
        } as unknown as WorkspaceRegistry,
        projectRegistry: { get: async () => ({ archivedAt: null }) } as unknown as ProjectRegistry,
      }),
    ).executeTool("run_reviewed_workspace_command", { command: "pwd" });
  await expect(execute(true)).rejects.toThrow("reached confined runner");
  await expect(execute(false)).rejects.toThrow();
  worker.currentModeId = "plan";
  await expect(execute(true)).rejects.toThrow();
  expect(run).toHaveBeenCalledTimes(1);
});
