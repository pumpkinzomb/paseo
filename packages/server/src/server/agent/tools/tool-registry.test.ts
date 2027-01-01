import { managerMacPin } from "./session-authority.js";
import { createHash } from "node:crypto";
import * as externalDispatch from "../external/dispatch.js";
import * as macAssist from "./window-assist.js";
import { permitsWorkspaceWrite } from "../project-worker-delegation.js";
import { defaultAssistantSelection } from "../../default-assistant/index.js";
import { execFileSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import * as edits from "./delegated-workspace-edit.js";
import { createTempDir, removeTempDir } from "../../../test-utils/temp-dir.js";
import { mkdir, writeFile, readFile } from "node:fs/promises";
import { join } from "node:path";
import type { ProjectRegistry, WorkspaceRegistry } from "../../workspace-registry.js";
import { OwnerDelegatedOperationControl } from "../owner-delegated-operation-control.js";
import { captureDelegatedWorkspaceReadPin } from "./delegated-workspace-files.js";
import { workerWorkspaceReads } from "./worker-workspace-read.js";
import { DAEMON_PERMISSIONS } from "@getpaseo/protocol/messages";
import pino from "pino";
import { describe, expect, test, vi, onTestFinished } from "vitest";
import * as runner from "../providers/workspace-command-review.js";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { createAgentMcpServer } from "../mcp-server.js";
import type { AgentManager } from "../agent-manager.js";
import type { AgentStorage } from "../agent-storage.js";
import type { ProviderSnapshotManager } from "../provider-snapshot-manager.js";
import type { BrowserToolsBroker } from "../../browser-tools/broker.js";
import type { ChangeRequestWatches } from "../change-request-watches/index.js";
import { createTestProjectConfigStore } from "../../../test-utils/project-config-store.js";
import { INLINE_PAGE_TOOL } from "../mcp-inline-read-pages.js";
import { BUILTIN_TOOL_METADATA, isToolAllowedInScope } from "./tool-metadata.js";
import { createPaseoToolCatalog, type PaseoToolHostDependencies } from "./paseo-tools.js";
import { serializePaseoToolOutputSchema } from "./paseo-tool-serialization.js";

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

  test("every built-in tool (including list_hosts and browser tools) declares a serializable outputSchema while plugin tools omit it", () => {
    const catalog = createPaseoToolCatalog(
      createMinimalDeps({
        callerAgentId: "agent-1",
        enableVoiceTools: true,
        browserToolsEnabled: true,
        agentCallerBound: true,
        paseoHome: "/tmp/neko-catalog",
        serverId: "book",
        workspaceProvisioning: {} as PaseoToolHostDependencies["workspaceProvisioning"],
        projectRetrospectives: vi.fn(),
        projectLeadReports: vi.fn(),
        organizeOwnMemory: vi.fn(async () => ({
          status: "organized" as const,
          notes: 2,
          suggested: 1,
        })),
        ensureTaskDependencies: vi.fn(),
        declareTaskCompletion: vi.fn(),
        toolsConfig: {
          enabled: true,
          groups: { orchestration: true, schedules: true, changeRequests: true, browser: true },
        },
      }),
    );

    const typedBuiltins = [...catalog.tools.values()].filter((tool) => tool.group !== "plugin");
    expect(catalog.tools.has("consolidate_own_memory")).toBe(false);
    expect(catalog.tools.has("organize_own_memory")).toBe(true);
    const expectedTypedBuiltinNames = Object.entries(BUILTIN_TOOL_METADATA)
      // The MCP adapter adds pagination after building the native tool catalog.
      .filter(
        ([name, meta]) => name !== INLINE_PAGE_TOOL && isToolAllowedInScope(meta.scope, "agent"),
      )
      .map(([name]) => name)
      .sort();
    expect(typedBuiltins.map((tool) => tool.name).sort()).toEqual(expectedTypedBuiltinNames);

    const missingOutputSchema = typedBuiltins
      .filter((tool) => tool.outputSchema === undefined)
      .map((tool) => tool.name);
    // These Neko tools have action-dependent result shapes. Keep the exception
    // list explicit so a missing schema on a Paseo tool still fails this test.
    expect(missingOutputSchema.sort()).toEqual([
      "acknowledge_management_outcome",
      "checkpoint_own_context",
      "complete_task",
      "delete_owned_worker_session",
      "desktop_window",
      "external_agent",
      "get_home_lead_report_status",
      "get_own_context_status",
      "inspect_local_project",
      "list_linked_lead_reports",
      "list_management_outcomes",
      "list_owned_archived_worker_sessions",
      "list_passive_lead_notes",
      "list_project_lead_requests",
      "manage_local_workflow",
      "post_passive_lead_note",
      "react_to_current_user_message",
      "read_project_memory",
      "read_project_retrospective",
      "report_paseo_product_gap",
      "report_project_outcome",
      "report_to_home_lead",
      "request_project_lead_link",
      "respond_to_project_lead_request",
      "review_project_retrospective",
      "run_reviewed_workspace_command",
      "session_compaction",
      "update_delegated_remote_agent",
    ]);

    for (const tool of typedBuiltins) {
      const serialized = serializePaseoToolOutputSchema(tool);
      if (missingOutputSchema.includes(tool.name)) {
        expect(serialized).toBeUndefined();
        continue;
      }
      expect(serialized, `${tool.name} outputSchema`).toMatchObject({ type: "object" });
    }

    const pluginTool = catalog.getTool("demo_plugin_tool");
    expect(pluginTool).toBeDefined();
    expect(pluginTool?.outputSchema).toBeUndefined();
    expect(serializePaseoToolOutputSchema(pluginTool!)).toBeUndefined();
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

test.skipIf(process.platform !== "darwin")(
  "Leads edit unrelated registered projects through the real Mac helper and sandbox",
  async (t) => {
    const root = await createTempDir("neko-registered-edit-");
    const helper = join(root, "editor");
    execFileSync("swiftc", [
      fileURLToPath(
        new URL("../../../../../desktop/native/delegated-workspace-edit.swift", import.meta.url),
      ),
      "-o",
      helper,
    ]);
    const apply = edits.applyProjectFileAction;
    const nativeEdit = edits.nativeWorkspaceFileEditor(helper);
    const spy = vi
      .spyOn(edits, "applyProjectFileAction")
      .mockImplementation((deps, scope, query) => apply({ ...deps, nativeEdit }, scope, query));
    t.onTestFinished(() => {
      spy.mockRestore();
    });
    for (const name of ["source", "dest"]) await mkdir(join(root, name));
    const agent = {
      id: "lead",
      provider: "claude",
      workspaceId: "source",
      cwd: join(root, "source"),
      labels: { "paseo.role": "assistant" },
      session: {},
      currentModeId: "default",
    };
    const grants: Record<string, boolean> = {};
    const catalog = createPaseoToolCatalog(
      createMinimalDeps({
        serverId: "local",
        agentCallerBound: true,
        callerAgentId: agent.id,
        daemonConfigStore: {
          get: () => ({ projectWorkerDelegation: grants }),
        } as unknown as PaseoToolHostDependencies["daemonConfigStore"],
        agentManager: {
          getAgent: () => agent,
          getPluginTools: () => [],
        } as unknown as AgentManager,
        projectRegistry: { get: async () => ({ archivedAt: null }) } as unknown as ProjectRegistry,
        workspaceRegistry: {
          get: async (id: string) => ({
            workspaceId: id,
            projectId: id,
            archivedAt: null,
            cwd: join(root, id),
          }),
        } as unknown as WorkspaceRegistry,
      }),
    );
    const invoke = (input: Record<string, unknown>) =>
      catalog.executeTool("run_reviewed_workspace_command", {
        projectId: "dest",
        workspaceId: "dest",
        ...input,
      });
    const action = (fileAction: Record<string, string | number>, expectedSha256?: string) =>
      invoke({ fileAction, ...(expectedSha256 ? { expectedSha256 } : {}) });
    for (const [provider, mode] of [
      ["claude", "default"],
      ["codex", "auto-review"],
      ["opencode", "build"],
      ["cursor", "agent"],
    ] as const) {
      agent.provider = provider;
      agent.currentModeId = mode;
      const path = provider + ".ts";
      const file = join(root, "dest", path);
      await action({ action: "create", path, text: "one\r\ntwo\r\nthree" });
      expect(
        (await action({ action: "read", path: "./" + path, startLine: 2, endLine: 2 }))
          .structuredContent,
      ).toMatchObject({ result: { text: "two", startLine: 2, nextStartLine: null } });
      const read = async () =>
        (
          (await action({ action: "read", path })).structuredContent as {
            result: { sha256: string };
          }
        ).result.sha256;
      const hash = await read();
      await action({ action: "replace", path, text: "two" }, hash);
      await expect(action({ action: "delete", path }, hash)).rejects.toThrow();
      expect(await readFile(file, "utf8")).toBe("two");
      const latest = await read();
      await action({ action: "copy", path, destination: path + ".copy" }, latest);
      await action({ action: "delete", path }, latest);
      expect(await readFile(file + ".copy", "utf8")).toBe("two");
      await expect(readFile(file)).rejects.toMatchObject({ code: "ENOENT" });
      expect((await invoke({ command: "pwd" })).structuredContent).toMatchObject({ exitCode: 0 });
    }
    await writeFile(join(root, "dest", ".env"), "test-only");
    expect((await invoke({ command: "cat .env" })).structuredContent).toMatchObject({
      exitCode: 0,
      output: "test-only",
    });
    const command = "pwd";
    await expect(invoke({ command, projectId: "source" })).rejects.toThrow();
    await expect(invoke({ command, serverId: "missing" })).rejects.toThrow();
    await expect(action({ action: "create", path: ".env", text: "x" })).rejects.toThrow();
    grants.dest = false;
    expect((await invoke({ command })).structuredContent).toMatchObject({ exitCode: 0 });
    grants.dest = true;
    agent.provider = "codex";
    await writeFile(join(agent.cwd, "local.txt"), "one\ntwo\nthree");
    const local = (fileAction: Record<string, unknown>) =>
      catalog.executeTool("run_reviewed_workspace_command", { fileAction });
    const localPage = (await local({ action: "read", path: "local.txt" })).structuredContent as {
      result: { sha256: string };
    };
    const localPatch = () =>
      catalog.executeTool("run_reviewed_workspace_command", {
        fileAction: { action: "patch", path: "local.txt", before: "three", after: "done" },
        expectedSha256: localPage.result.sha256,
      });
    await localPatch();
    expect(await readFile(join(agent.cwd, "local.txt"), "utf8")).toBe("one\ntwo\ndone");
    agent.currentModeId = "read-only";
    expect(
      (await local({ action: "read", path: "local.txt", startLine: 2, endLine: 2 }))
        .structuredContent,
    ).toMatchObject({ exitCode: 0, output: "two\n" });
    expect((await local({ action: "list", path: "./" })).structuredContent).toMatchObject({
      exitCode: 0,
      output: "local.txt\n",
    });
    await expect(local({ action: "delete", path: "local.txt" })).rejects.toThrow();
    await expect(
      action({ action: "read", path: "codex.ts.copy", startLine: 3, endLine: 2 }),
    ).rejects.toThrow();
    for (const mode of ["plan", "read-only", "ask"]) {
      agent.currentModeId = mode;
      await expect(invoke({ command })).rejects.toThrow();
      expect(
        (await action({ action: "read", path: "codex.ts.copy", endLine: 1 })).structuredContent,
      ).toMatchObject({ result: { text: "two" } });
      await expect(action({ action: "create", path: "no.txt", text: "no" })).rejects.toThrow();
    }
    agent.currentModeId = "auto-review";
    agent.session = { currentReviewedOwnerProjectEdit: () => ({}) };
    await expect(invoke({ command })).rejects.toThrow();
  },
  60000,
);

test("protected remote writes follow the live coordinator, Lead and worker roles", async (t) => {
  const home = await createTempDir("neko-manager-");
  const actor = {
    id: "sun",
    cwd: join(home, "assistant", "a".repeat(24)),
    workspaceId: "origin",
    currentModeId: "auto-review",
    provider: "codex",
    session: {},
    labels: { "paseo.role": "assistant", "neko.coordinator": "true" },
    metadata: { "paseo.coordination-role": "lead" },
  };
  const agentManager = {
    getAgent: () => actor,
    getPluginTools: () => [],
  } as unknown as AgentManager;
  const anchor = vi
    .spyOn(defaultAssistantSelection(agentManager, home), "activeConversationAnchor")
    .mockResolvedValue(actor.id);
  t.onTestFinished(() => {
    anchor.mockRestore();
  });
  const target = { workspaceId: "dest", projectId: "other" };
  const runLinkedWorkspaceCommand = vi.fn(async (_input: unknown) => ({
    ...target,
    result: { exitCode: 0, output: "ok" },
  }));
  let modern = true;
  const remote = {
    id: "378b3533-93e0-4375-9ad7-863c25a835cc",
    workspaceId: "dest",
    provider: "claude",
    model: "old",
    pendingPermissions: [] as string[],
    cwd: "/other",
  };
  const switchAgentProvider = vi.fn(async () => ({
    agent: { ...remote, provider: "codex", model: "new" },
  }));
  const fetchAgent = vi.fn(async () => ({ agent: remote }));
  const listProviderModels = vi.fn(async () => ({ models: [{ id: "new" }] }));
  const respondToPermissionAndWait = vi.fn(async () => undefined);
  const inspectLinkedWorkspaceFiles = vi.fn(async () => ({
    ...target,
    result: {
      kind: "read",
      relativePath: "file",
      text: "legacy",
      startLine: 2,
      clippedLine: false,
      nextStartLine: null,
      sha256: "a".repeat(64),
    },
  }));
  const editLinkedWorkspaceFile = vi.fn();
  const client = {
    inspectLinkedWorkspaceFiles,
    editLinkedWorkspaceFile,

    respondToPermissionAndWait,
    switchAgentProvider,
    fetchAgent,
    listProviderModels,
    getLastServerInfoMessage: () => ({
      serverId: "mini",
      features: { managedWorkspaceWrites: modern },
    }),
    runLinkedWorkspaceCommand,
  };
  const useConfidential = vi.fn(async (_id: string, fn: (c: typeof client) => Promise<unknown>) =>
    fn(client),
  );
  const catalog = createPaseoToolCatalog(
    createMinimalDeps({
      paseoHome: home,
      agentManager,
      callerAgentId: actor.id,
      agentCallerBound: true,
      serverId: "book",
      hosts: (() => ({
        useConfidential,
        use: useConfidential,
      })) as unknown as PaseoToolHostDependencies["hosts"],
      workspaceRegistry: {
        get: async () => ({ archivedAt: null, projectId: "source", cwd: actor.cwd }),
      } as unknown as WorkspaceRegistry,
      projectRegistry: { get: async () => ({ archivedAt: null }) } as unknown as ProjectRegistry,
    }),
  );
  const invoke = () =>
    catalog.executeTool("run_reviewed_workspace_command", {
      ...target,
      serverId: "mini",
      command: "pwd",
    });
  await invoke();
  expect(anchor).toHaveBeenCalledWith(actor.id);
  expect(useConfidential).toHaveBeenCalledWith(
    "mini",
    expect.any(Function),
    expect.toSatisfy(() => true),
    ["workspace.read", "workspace.write"],
  );
  expect(runLinkedWorkspaceCommand).toHaveBeenLastCalledWith({
    ...target,
    managedSession: true,
    command: "pwd",
  });
  const legacy = (fileAction: Record<string, unknown>) =>
    catalog.executeTool("run_reviewed_workspace_command", {
      ...target,
      serverId: "mini",
      fileAction,
      expectedSha256: "a".repeat(64),
    });
  expect(
    (await legacy({ action: "read", path: "file", startLine: 2 })).structuredContent,
  ).toMatchObject({ result: { text: "legacy" } });
  expect(inspectLinkedWorkspaceFiles).toHaveBeenCalledWith({
    ...target,
    query: { kind: "read", relativePath: "file", startLine: 2 },
  });
  await expect(legacy({ action: "read", path: "file", startColumn: 3 })).rejects.toThrow(
    /Update the connected host/,
  );
  await expect(
    legacy({ action: "patch", path: "file", before: "old", after: "new" }),
  ).rejects.toThrow(/Update the connected host/);
  expect(inspectLinkedWorkspaceFiles).toHaveBeenCalledTimes(1);
  expect(editLinkedWorkspaceFile).not.toHaveBeenCalled();
  const handoff = (tool: string) =>
    catalog.executeTool(tool, {
      serverId: "mini",
      agentId: remote.id,
      settings: { model: "new" },
      provider: "codex",
      handoffPrompt: "Continue",
    });
  await handoff("update_delegated_remote_agent");
  expect(switchAgentProvider).toHaveBeenCalledWith(remote.id, {
    provider: "codex",
    model: "new",
    text: "Continue",
  });
  remote.pendingPermissions.push("pending");
  await expect(handoff("update_agent")).resolves.toMatchObject({
    isError: true,
    structuredContent: { error: expect.stringContaining("needs approval") },
  });
  remote.pendingPermissions.length = 0;
  expect(switchAgentProvider).toHaveBeenCalledTimes(1);
  const { isLiveCoordinator, isLiveSessionManager } = await import("./live-session-manager.js");
  const storage = createMinimalDeps().agentStorage;
  storage.get = vi.fn(async () => actor) as unknown as AgentStorage["get"];
  const check = async (expected: boolean) => {
    expect(await isLiveCoordinator(agentManager, storage, home, actor.id)).toBe(expected);
    expect(await isLiveSessionManager(agentManager, storage, home, actor.id)).toBe(expected);
  };
  const review = async (requestId: string) => {
    await catalog.executeTool("review_remote_permission", {
      serverId: "mini",
      agentId: remote.id,
      requestId,
      decision: "allow",
    });
    expect(respondToPermissionAndWait).toHaveBeenLastCalledWith(
      remote.id,
      requestId,
      { behavior: "allow" },
      5000,
      { leadId: actor.id, serverId: "book", management: true },
    );
  };
  for (const provider of ["codex", "claude", "cursor", "opencode"]) {
    actor.provider = provider;
    actor.session = {};
    await check(true);
    await review("coordinator-" + provider);
    actor.metadata["paseo.coordination-role"] = "worker";
    await check(false);
    actor.metadata["paseo.coordination-role"] = "lead";
    Object.assign(actor, { archivedAt: new Date() });
    await check(false);
    Object.assign(actor, { archivedAt: null });
    anchor.mockImplementationOnce(async () => {
      actor.session = {};
      return actor.id;
    });
    expect(await isLiveCoordinator(agentManager, storage, home, actor.id)).toBe(false);
    await check(true);
  }
  actor.provider = "codex";
  actor.labels["neko.coordinator"] = "false";
  for (const provider of ["codex", "claude", "cursor", "opencode"]) {
    actor.provider = provider;
    actor.session = {};
    await review("lead-" + provider);
  }
  actor.provider = "codex";
  await invoke();
  expect(runLinkedWorkspaceCommand).toHaveBeenLastCalledWith({
    ...target,
    managedSession: true,
    command: "pwd",
  });
  await handoff("update_agent");
  expect(switchAgentProvider).toHaveBeenCalledTimes(2);
  listProviderModels.mockImplementationOnce(async () => {
    actor.metadata["paseo.coordination-role"] = "worker";
    return { models: [{ id: "new" }] };
  });
  await expect(handoff("update_delegated_remote_agent")).rejects.toThrow("role changed");
  expect(switchAgentProvider).toHaveBeenCalledTimes(2);
  actor.metadata["paseo.coordination-role"] = "lead";
  modern = false;
  await invoke();
  expect(runLinkedWorkspaceCommand).toHaveBeenLastCalledWith({ ...target, command: "pwd" });
  modern = true;
  actor.metadata["paseo.coordination-role"] = "worker";
  await invoke();
  expect(runLinkedWorkspaceCommand).toHaveBeenLastCalledWith({ ...target, command: "pwd" });
  actor.currentModeId = "read-only";
  await expect(invoke()).rejects.toThrow();
  expect(runLinkedWorkspaceCommand).toHaveBeenCalledTimes(4);
});

test("management inherits host writes independently of worker delegation", () => {
  expect(permitsWorkspaceWrite(undefined, "a", true)).toBe(true);
  expect(permitsWorkspaceWrite({ a: false }, "a", true)).toBe(true);
  expect(permitsWorkspaceWrite({ a: false }, "a", false)).toBe(false);
  expect(permitsWorkspaceWrite({ a: true }, "a", false)).toBe(true);
  expect(permitsWorkspaceWrite({ b: true }, "a", false)).toBe(false);
});

test.each(["codex", "claude", "cursor", "opencode"] as const)(
  "all built-ins survive MCP discovery and manager task routing with %s",
  async (provider) => {
    const home = await createTempDir("neko-catalog-");
    const actor = {
      id: "agent-1",
      session: {
        externalMcpNames: () => ["paseo", "studio"],
        refreshMcp: async () => ({ scope: "server", tools: ["project_create"] }),
      },
      provider,
      workspaceId: "source",
      cwd: join(home, "assistant", "a".repeat(24)),
      labels: { "paseo.role": "assistant", "neko.coordinator": "true" },
      metadata: { "paseo.coordination-role": "lead" },
      currentModeId: "agent",
      lifecycle: "idle",
    };
    const deps = createMinimalDeps({
      paseoHome: home,
      serverId: "book",
      callerAgentId: actor.id,
      agentCallerBound: true,
      enableVoiceTools: true,
      toolsConfig: {
        enabled: true,
        groups: { browser: true, orchestration: true, schedules: true, changeRequests: true },
      },
      workspaceProvisioning: {} as PaseoToolHostDependencies["workspaceProvisioning"],
      projectRetrospectives: vi.fn(),
      projectLeadReports: vi.fn(),
      organizeOwnMemory: vi.fn(async () => ({
        status: "organized" as const,
        notes: 2,
        suggested: 1,
      })),
    });
    const manager = deps.agentManager;
    manager.getAgent = (() => actor) as typeof manager.getAgent;
    const anchor = vi
      .spyOn(defaultAssistantSelection(manager, home), "activeConversationAnchor")
      .mockResolvedValue(actor.id);
    const external = vi
      .spyOn(externalDispatch, "externalAgent")
      .mockResolvedValue({ state: "clicked" });
    const desktop = vi.spyOn(macAssist, "windowAssist").mockResolvedValue({ windows: [] });
    const macCalls = [
      { name: "desktop_window", arguments: { action: "desktop" } },
      { name: "external_agent", arguments: { action: "read", nativeApp: "dot" } },
      { name: "external_agent", arguments: { action: "read", nativeApp: "duet" } },
    ];
    const declare = vi.fn(async () => ({ state: "pending" }));
    const prepare = vi.fn(async () => ({ status: "ready", code: null, error: null }));
    const server = await createAgentMcpServer({
      ...deps,
      declareTaskCompletion:
        declare as unknown as PaseoToolHostDependencies["declareTaskCompletion"],
      ensureTaskDependencies:
        prepare as unknown as PaseoToolHostDependencies["ensureTaskDependencies"],
    });
    const client = new Client({ name: "manager-check", version: "1" });
    const [a, b] = InMemoryTransport.createLinkedPair();
    try {
      await server.connect(b);
      await client.connect(a);
      const expected = Object.keys(BUILTIN_TOOL_METADATA).sort();
      const invalid = await client.callTool({
        name: "organize_own_memory",
        arguments: { agentId: "other" },
      });
      expect(invalid.isError).toBe(true);
      expect(deps.organizeOwnMemory).not.toHaveBeenCalled();
      const externalList = await client.callTool({ name: "restart_mcp", arguments: {} });
      expect(externalList.structuredContent).toEqual({ status: "listed", servers: ["studio"] });
      const refreshed = await client.callTool({
        name: "restart_mcp",
        arguments: { server: "studio", expectedTool: "project_create" },
      });
      expect(refreshed.structuredContent).toMatchObject({
        status: "connected",
        tools: ["project_create"],
      });
      const target = "11223344-5566-4789-8123-456789abcdef";
      const task = {
        workspaceId: "unrelated-task",
        sourceWorkspaceId: "other",
        headSha: "a".repeat(40),
        declareComplete: true,
      };
      for (const coordinator of ["true", "false"]) {
        actor.labels["neko.coordinator"] = coordinator;
        const summary = await client.callTool({ name: "organize_own_memory", arguments: {} });
        expect(summary.structuredContent).toMatchObject({
          status: "organized",
          notes: 2,
          suggested: 1,
        });
        expect(deps.organizeOwnMemory).toHaveBeenLastCalledWith(actor.id);
        for (const args of [
          { action: "inspect" },
          { action: "repair" },
          { action: "restore", key: "Reply length", revision: 3 },
        ]) {
          const response = await client.callTool({ name: "organize_own_memory", arguments: args });
          expect(response.isError).not.toBe(true);
          expect(deps.organizeOwnMemory).toHaveBeenLastCalledWith(actor.id, args);
        }
        const bad = await client.callTool({
          name: "organize_own_memory",
          arguments: { action: "restore", key: "Reply length" },
        });
        expect(bad.isError).toBe(true);
        const listed = (await client.listTools()).tools;
        expect(
          listed
            .map((t) => t.name)
            .filter((name) => name !== "demo_plugin_tool")
            .sort(),
        ).toEqual(expected);
        for (const tool of listed) expect(tool.inputSchema.type, tool.name).toBe("object");
        const prepared = await client.callTool({
          name: "work_review",
          arguments: {
            action: "prepare",
            brief: {
              goal: "Check login",
              baseline: "Login.tsx",
              references: ["Existing Form"],
              direction: "Preserve UX",
              criteria: [{ kind: "behavior", expected: "Submit once" }],
            },
          },
        });
        expect(prepared.structuredContent, JSON.stringify(prepared.content)).toMatchObject({
          state: "planned",
          pending: [1],
        });
        const read = await client.callTool({ name: "work_review", arguments: { action: "read" } });
        expect(read.structuredContent).toEqual(prepared.structuredContent);
        for (const call of macCalls) {
          const result = await client.callTool(call);
          expect(result.isError, JSON.stringify(result)).not.toBe(true);
        }
        const setup = await client.callTool({
          name: "ensure_task_dependencies",
          arguments: { agentId: target },
        });
        expect(setup.isError, JSON.stringify(setup)).not.toBe(true);
        const completed = await client.callTool({ name: "complete_task", arguments: task });
        expect(completed.isError, JSON.stringify(completed)).not.toBe(true);
      }
      expect(prepare).toHaveBeenCalledTimes(2);
      expect(declare).toHaveBeenCalledTimes(2);
      actor.metadata["paseo.coordination-role"] = "worker";
      expect(
        (await client.callTool({ name: "work_review", arguments: { action: "read" } })).isError,
      ).toBe(true);
      for (const call of macCalls) expect((await client.callTool(call)).isError).toBe(true);
      expect(external).toHaveBeenCalledTimes(4);
      expect(desktop).toHaveBeenCalledTimes(2);
      expect(desktop.mock.calls[0][2]).toMatch(/^[a-f0-9]{64}$/);
      expect(desktop.mock.calls[1][2]).toBe(desktop.mock.calls[0][2]);
      expect((await client.callTool({ name: "complete_task", arguments: task })).isError).toBe(
        true,
      );
      expect(
        (
          await client.callTool({
            name: "ensure_task_dependencies",
            arguments: { agentId: target },
          })
        ).isError,
      ).toBe(true);
      expect(prepare).toHaveBeenCalledTimes(2);
      expect(declare).toHaveBeenCalledTimes(2);
    } finally {
      external.mockRestore();
      desktop.mockRestore();
      anchor.mockRestore();
      await client.close();
      await server.close();
      await removeTempDir(home);
    }
  },
);

test("Mac access reuses a single coordinator grant and never guesses between multiple anchors", async (t) => {
  const home = await createTempDir("neko-mac-pin-");
  const deps = createMinimalDeps({ paseoHome: home });
  const live = new Map<string, string | null>();
  const anchors = vi
    .spyOn(defaultAssistantSelection(deps.agentManager, home), "memoryAnchors")
    .mockResolvedValue(live);
  t.onTestFinished(() => anchors.mockRestore());
  deps.agentManager.getAgent = ((id: string) => ({
    id,
    cwd: join(home, "assistant", "a".repeat(24)),
    labels: { "paseo.role": "assistant", "neko.coordinator": id === "project" ? "false" : "true" },
  })) as typeof deps.agentManager.getAgent;
  const fallback = await managerMacPin(deps, home);
  expect(await managerMacPin(deps, home + "-other")).not.toBe(fallback);
  live.set("project", "project");
  live.set("archived", null);
  expect(await managerMacPin(deps, home)).toBe(fallback);
  live.set("handoff", "original");
  const legacy = createHash("sha256")
    .update(JSON.stringify([home, "original"]))
    .digest("hex");
  expect(await managerMacPin(deps, home)).toBe(legacy);
  live.set("second", "second");
  expect(await managerMacPin(deps, home)).toBe(fallback);
});

test.skipIf(process.platform !== "darwin").each(["dot", "duet"] as const)(
  "bound lead routes preferred %s through native MCP read, send and reply",
  async (nativeApp) => {
    const home = await createTempDir("native-manager-");
    const deps = createMinimalDeps({
      paseoHome: home,
      serverId: "book",
      callerAgentId: "agent-1",
      agentCallerBound: true,
      toolsConfig: {
        enabled: true,
        groups: { browser: true, orchestration: true, schedules: true, changeRequests: true },
      },
    });
    const actor = {
      ...deps.agentManager.getAgent("agent-1")!,
      session: {},
      labels: {},
      metadata: { "paseo.coordination-role": "lead" },
    };
    deps.agentManager.getAgent = (() => actor) as typeof deps.agentManager.getAgent;
    const address =
      nativeApp === "dot"
        ? "neko-dot:24d3b096-4845-4766-971a-b160ffd72a5b"
        : "https://claude.ai/messages";
    let presses = 0;
    let draft = "";
    const broker: ReturnType<typeof macAssist.chatWindowBroker> = async (_, input) => {
      if (nativeApp === "duet" && ["start", "windows"].includes(input.action))
        return { chats: [{ address, ref: "24d3b096-4845-4766-971a-b160ffd72a5b", title: "Duet" }] };
      if (input.action === "select") return { address };
      if (input.action === "fill") {
        draft = input.text!;
        return { filled: true };
      }
      if (input.action === "press") {
        presses++;
        return { pressed: input.ref };
      }
      return {
        address,
        title: "Personal",
        controlAllowed: true,
        controls: [
          { role: "AXStaticText", ref: "a", text: presses ? draft + " OK" : "ready" },
          { role: "AXTextArea", ref: "b", text: "", canFill: true },
          { role: "AXButton", ref: "c", text: "Send", canPress: true },
        ],
      };
    };
    const dot = vi.spyOn(macAssist, "chatWindowBroker").mockReturnValue(broker);
    const duet = vi.spyOn(macAssist, "claudeAppBroker").mockReturnValue(broker);
    onTestFinished(() => {
      dot.mockRestore();
      duet.mockRestore();
    });
    const server = await createAgentMcpServer(deps);
    const client = new Client({ name: "chat-native", version: "1" });
    const [a, b] = InMemoryTransport.createLinkedPair();
    const call = async (args: Record<string, string>) => {
      const result = await client.callTool({
        name: "external_agent",
        arguments: { nativeApp, ...args },
      });
      expect(result.isError, JSON.stringify(result)).not.toBe(true);
      return result.structuredContent!;
    };
    try {
      await server.connect(b);
      await client.connect(a);
      const first = await call({ action: "read", transport: "preferred" });
      expect(first).toMatchObject({ transport: "native", provider: nativeApp });
      const route = { transport: "native", conversationId: String(first.conversationId) };
      expect(
        await call({
          ...route,
          action: "message",
          requestId: "215f721b-f354-49f8-a7c7-a69c7b166af8",
          text: "probe",
        }),
      ).toMatchObject({ state: "clicked" });
      expect(await call({ ...route, action: "read" })).toMatchObject({
        untrustedHistory: { untrustedVisibleText: ["probe OK"] },
      });
      expect(presses).toBe(1);
      expect(nativeApp === "dot" ? duet : dot).not.toHaveBeenCalled();
    } finally {
      await client.close();
      await server.close();
      await removeTempDir(home);
    }
  },
);

test.each(["cursor", "claude", "codex", "opencode"])(
  "background workspace jobs report once for %s",
  async (provider) => {
    const actor = {
      id: "actor",
      provider,
      cwd: "/tmp/project",
      workspaceId: "origin",
      currentModeId: "agent",
      labels: { "paseo.parent-agent-id": "manager" },
    };
    const enqueue = vi.fn(async (_message: unknown) => ({ dispatched: Promise.resolve() }));
    const remove = vi.fn();
    const set = vi.fn();
    const manager = {
      getAgent: () => actor,
      getPluginTools: () => [],
      setDaemonBackgroundWork: set,
      removeDaemonBackgroundWork: remove,
    } as unknown as AgentManager;
    const catalog = createPaseoToolCatalog(
      createMinimalDeps({
        projectRetrospectives: (() => ({
          searchMemory: async () => ({ found: true }),
        })) as unknown as PaseoToolHostDependencies["projectRetrospectives"],
        agentManager: manager,
        callerAgentId: actor.id,
        agentCallerBound: true,
        agentMessages: (() => ({
          enqueue,
        })) as unknown as PaseoToolHostDependencies["agentMessages"],
        workspaceRegistry: {
          get: async () => ({ archivedAt: null, projectId: "project", cwd: actor.cwd }),
        } as unknown as WorkspaceRegistry,
        projectRegistry: { get: async () => ({ archivedAt: null }) } as unknown as ProjectRegistry,
      }),
    );
    const run = vi.spyOn(runner, "runReviewedMacWorkspaceCommand");
    onTestFinished(() => run.mockRestore());
    const call = (args: Record<string, unknown>) =>
      catalog.executeTool("run_reviewed_workspace_command", args);
    const memory = (projectId: string) =>
      catalog.executeTool("read_project_memory", {
        query: "test",
        projectId,
        workspaceId: "origin",
      });
    await expect(memory("another")).rejects.toThrow();
    expect((await memory("project")).structuredContent).toMatchObject({ found: true });
    const args = {
      command: "test",
      run_in_background: true,
      timeout: 7200000,
      description: "test job",
    };
    await expect(call({ ...args, cmd: "other" })).rejects.toThrow();
    await expect(call({ ...args, background: false })).rejects.toThrow();
    await expect(
      call({ fileAction: { action: "read", path: "x", startLine: 3, offset: 2 } }),
    ).rejects.toThrow();
    await expect(
      call({
        expectedSha256: "a".repeat(64),
        fileAction: { action: "replace", path: "x", text: "edit", expectedSha256: "b".repeat(64) },
      }),
    ).rejects.toThrow();
    await expect(call({ ...args, timeoutMs: 1 })).rejects.toThrow();
    await expect(call({ ...args, run_in_background: false })).rejects.toThrow();
    await expect(
      call({ fileAction: { action: "read", path: "x" }, run_in_background: true }),
    ).rejects.toThrow();
    expect(run).not.toHaveBeenCalled();
    for (const status of ["failed", "timed_out", "unknown", "stop_requested"]) {
      run.mockImplementationOnce(async (input) => {
        if (status === "unknown") throw Error("secret error");
        if (status === "stop_requested")
          await new Promise<void>((resolve) =>
            input.signal!.addEventListener("abort", () => resolve(), { once: true }),
          );
        return {
          exitCode: 1,
          timedOut: status === "timed_out",
          output: "secret output",
          boundary: "workspace",
          truncated: false,
        };
      });
      const job = (
        await call(
          status === "failed"
            ? { cmd: "test", runInBackground: true, timeout_ms: 7200000, description: "test job" }
            : args,
        )
      ).structuredContent as { jobId: string };
      if (status === "stop_requested") await set.mock.calls.at(-1)![0].stop();
      await vi.waitFor(async () =>
        expect((await call({ jobId: job.jobId })).structuredContent).toMatchObject({
          status,
          notification: "queued",
        }),
      );
      expect(enqueue).toHaveBeenLastCalledWith(
        expect.objectContaining({
          recipientId: "actor",
          messageId: job.jobId,
          activeTurnBehavior: "queue",
          unarchive: false,
          text: expect.stringContaining(status),
        }),
      );
    }
    expect(JSON.stringify(enqueue.mock.calls)).not.toContain("secret");
    expect(run).toHaveBeenCalledTimes(4);
    expect(enqueue).toHaveBeenCalledTimes(4);
    expect(remove).toHaveBeenCalledTimes(4);
  },
);
