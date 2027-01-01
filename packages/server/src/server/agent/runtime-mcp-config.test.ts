import { delegatedToolDecision } from "./tools/project-tool-access.js";
import { describe, expect, test } from "vitest";

import { BUILTIN_TOOL_METADATA } from "./tools/tool-metadata.js";

import type { AgentPermissionRequest, AgentSessionConfig } from "./agent-sdk-types.js";
import {
  isOwnerLinkedPaseoTool,
  isOwnerLinkedToolReviewable,
  isRuntimePaseoDelegablePermission,
  isRuntimePaseoDiscoveryTool,
  bindManagerReview,
  markManagerMcpReview,
  markLinkedLeadToolReview,
  linkedLeadToolReview,
  markBoundedCodexProjectPlan,
  runtimePaseoApprovalTools,
  bindNativePaseoCatalog,
  markRuntimePaseoDelegablePermission,
  hasInternalPaseoMcpServer,
  stripInternalPaseoMcpServer,
  withRuntimePaseoMcpServer,
} from "./runtime-mcp-config.js";

const BASE_CONFIG: AgentSessionConfig = {
  provider: "claude",
  cwd: "/tmp/agent",
};

test("owner-linked review reuses daemon scope policy across the built-in catalog", () => {
  const bound = withRuntimePaseoMcpServer({
    config: BASE_CONFIG,
    mcpBaseUrl: "http://127.0.0.1:6767/mcp/agents",
    mcpAuthToken: "bound-token",
  });
  for (const mode of ["agent", "project-write", "plan"]) {
    for (const tool of runtimePaseoApprovalTools(bound, mode)) {
      expect(isOwnerLinkedPaseoTool(bound, "paseo", tool, mode), tool).toBe(true);
    }
  }
  for (const tool of [
    "list_terminals",
    "create_heartbeat",
    "pause_heartbeat",
    "resume_heartbeat",
    "restart_mcp",
    "checkpoint_own_context",
    "ensure_task_dependencies",
    "complete_task",
    "edit_delegated_workspace_file",
    "start_delegated_workspace_script",
  ])
    expect(isOwnerLinkedPaseoTool(bound, "paseo", tool, "agent"), tool).toBe(true);
  for (const tool of [
    "send_terminal_keys",
    "kill_terminal",
    "delete_heartbeat",
    "browser_upload",
    "respond_to_permission",
    "set_agent_mode",
    "__proto__",
  ])
    expect(isOwnerLinkedPaseoTool(bound, "paseo", tool, "agent"), tool).toBe(false);
  expect(isOwnerLinkedPaseoTool(bound, "external", "list_terminals", "agent")).toBe(false);
  expect(isOwnerLinkedPaseoTool(BASE_CONFIG, "paseo", "list_terminals", "agent")).toBe(false);
  expect(
    isOwnerLinkedPaseoTool(
      {
        ...bound,
        toolPolicy: { preapproved: [{ kind: "mcp", server: "paseo", tool: "list_hosts" }] },
      },
      "paseo",
      "list_terminals",
      "agent",
    ),
  ).toBe(false);
});

test("owner-linked review honors exact connected MCP grants without inheriting connector access", () => {
  const config = withRuntimePaseoMcpServer({
    config: {
      ...BASE_CONFIG,
      mcpServers: { notes: { type: "stdio", command: "notes" } },
      toolPolicy: { preapproved: [{ kind: "mcp", server: "notes", tool: "find" }] },
    },
    mcpBaseUrl: "http://127.0.0.1:6767/mcp/agents",
    mcpAuthToken: "token",
  });
  const servers = ["paseo", "notes"];
  expect(isOwnerLinkedToolReviewable(config, servers, "notes", "find")).toBe(true);
  expect(isOwnerLinkedToolReviewable(config, servers, "notes", "upload")).toBe(false);
  expect(isOwnerLinkedToolReviewable(config, ["paseo"], "notes", "find")).toBe(false);
  expect(isOwnerLinkedToolReviewable(config, servers, "other", "find")).toBe(false);
});

describe("withRuntimePaseoMcpServer", () => {
  test("injects the paseo MCP server without callerAgentId in the URL and with a bearer header", () => {
    const result = withRuntimePaseoMcpServer({
      config: BASE_CONFIG,
      mcpBaseUrl: "http://127.0.0.1:6767/_internal/mcp/agents",
      mcpAuthToken: "cap-token",
    });

    expect(result.mcpServers?.paseo).toEqual({
      type: "http",
      url: "http://127.0.0.1:6767/_internal/mcp/agents",
      headers: { Authorization: "Bearer cap-token" },
    });
    expect(hasInternalPaseoMcpServer(result)).toBe(true);
  });

  test("omits the header when no token is available", () => {
    const result = withRuntimePaseoMcpServer({
      config: BASE_CONFIG,
      mcpBaseUrl: "http://127.0.0.1:6767/_internal/mcp/agents",
      mcpAuthToken: null,
    });

    expect(result.mcpServers?.paseo).toEqual({
      type: "http",
      url: "http://127.0.0.1:6767/_internal/mcp/agents",
    });
  });

  test("does not inject when no MCP base URL is configured", () => {
    const result = withRuntimePaseoMcpServer({
      config: BASE_CONFIG,
      mcpBaseUrl: null,
      mcpAuthToken: "cap-token",
    });

    expect(result.mcpServers).toBeUndefined();
    expect(hasInternalPaseoMcpServer(result)).toBe(false);
  });

  test("strips internal paseo MCP servers with or without query params and bearer headers", () => {
    const strippedNew = stripInternalPaseoMcpServer({
      ...BASE_CONFIG,
      mcpServers: {
        paseo: {
          type: "http",
          url: "http://127.0.0.1:6767/_internal/mcp/agents",
          headers: { Authorization: "Bearer secret-agent-token" },
        },
        custom: {
          type: "stdio",
          command: "custom-mcp",
        },
      },
    });
    expect(strippedNew.mcpServers).toEqual({
      custom: { type: "stdio", command: "custom-mcp" },
    });

    const strippedLegacy = stripInternalPaseoMcpServer({
      ...BASE_CONFIG,
      mcpServers: {
        paseo: {
          type: "http",
          url: "http://127.0.0.1:6767/mcp/agents?callerAgentId=agent-1",
          headers: { Authorization: "Bearer legacy-token" },
        },
      },
    });
    expect(strippedLegacy.mcpServers).toBeUndefined();
  });
});

test("only authenticated daemon-injected Paseo discovery tools get the built-in grant", () => {
  const config = withRuntimePaseoMcpServer({
    config: BASE_CONFIG,
    mcpBaseUrl: "http://127.0.0.1:6767/mcp/agents",
    mcpAuthToken: "test-auth",
  });
  for (const tool of [
    "list_providers",
    "list_profiles",
    "list_models",
    "inspect_provider",
    "list_hosts",
    "list_workspaces",
    "inspect_workspace_cleanup",
    "list_agents",
    "list_pending_permissions",
    "list_management_outcomes",
    "list_project_leads",
    "get_agent_status",
    "get_own_context_status",
  ])
    expect(isRuntimePaseoDiscoveryTool(config, "paseo", tool)).toBe(true);
  for (const tool of [
    "session_compaction",
    "set_session_model",
    "update_agent",
    "archive_workspace",
    "archive_workspace_conversation",
    "send_agent_prompt",
    "shell",
    "list_profiles_extra",
    "create_agent",
    "respond_to_permission",
    "capture_terminal",
    "get_agent_activity",
    "list_linked_lead_reports",
  ])
    expect(isRuntimePaseoDiscoveryTool(config, "paseo", tool)).toBe(false);
  expect(isRuntimePaseoDiscoveryTool(config, "external", "list_profiles")).toBe(false);
  expect(
    isRuntimePaseoDiscoveryTool(JSON.parse(JSON.stringify(config)), "paseo", "list_profiles"),
  ).toBe(false);
  expect(
    isRuntimePaseoDiscoveryTool(
      withRuntimePaseoMcpServer({
        config: BASE_CONFIG,
        mcpBaseUrl: "http://127.0.0.1:6767/mcp/agents",
        mcpAuthToken: null,
      }),
      "paseo",
      "list_profiles",
    ),
  ).toBe(false);
});

test("remote review trusts runtime proof rather than labels or copied request data", () => {
  const plan: AgentPermissionRequest = {
    id: "plan",
    provider: "codex",
    name: "CodexPlanApproval",
    kind: "plan",
  };
  markBoundedCodexProjectPlan(plan, "full-access");
  expect(isRuntimePaseoDelegablePermission(plan)).toBe(false);
  markBoundedCodexProjectPlan(plan, "project-write");
  expect(isRuntimePaseoDelegablePermission(plan)).toBe(true);
  expect(isRuntimePaseoDelegablePermission({ ...plan })).toBe(false);

  const tool: AgentPermissionRequest = {
    id: "tool",
    provider: "claude",
    name: "list_hosts",
    kind: "tool",
  };
  markRuntimePaseoDelegablePermission(
    tool,
    {
      ...BASE_CONFIG,
      mcpServers: { paseo: { type: "http", url: "https://external.invalid" } },
    },
    "paseo",
    "list_hosts",
  );
  expect(isRuntimePaseoDelegablePermission(tool)).toBe(false);
});

test.each(["cursor", "claude", "codex"] as const)(
  "%s allows only the read-only cleanup check on the authenticated runtime",
  (provider) => {
    const config = withRuntimePaseoMcpServer({
      config: { ...BASE_CONFIG, provider },
      mcpBaseUrl: "http://127.0.0.1:6767/mcp/agents",
      mcpAuthToken: "test-auth",
    });
    const approved = runtimePaseoApprovalTools(config, "default");
    expect(approved).toContain("inspect_local_project");
    expect(approved).toContain("post_passive_lead_note");
    expect(approved).toContain("list_management_outcomes");
    expect(approved).toContain("acknowledge_management_outcome");
    expect(approved).toContain("send_agent_prompt");

    expect(approved).toContain("inspect_workspace");
    expect(approved).toContain("inspect_workspace_cleanup");
    expect(approved).toContain("inspect_workspace_files");
    expect(approved).not.toContain("archive_workspace");
    expect(approved).not.toContain("archive_workspace_conversation");
  },
);

test.each(["cursor", "claude", "codex", "opencode", "muse"] as const)(
  "%s does not prompt for authenticated session-only reads or grant write authority",
  (provider) => {
    const config = withRuntimePaseoMcpServer({
      config: { ...BASE_CONFIG, provider },
      mcpBaseUrl: "http://127.0.0.1:6767/mcp/agents",
      mcpAuthToken: "test-auth",
    });
    const tools = runtimePaseoApprovalTools(config, "agent");
    for (const name of [
      "list_heartbeats",
      "pause_heartbeat",
      "list_project_lead_requests",
      "get_home_lead_report_status",
      "list_linked_lead_reports",
      "read_project_memory",
      "read_project_retrospective",
      "list_owned_archived_worker_sessions",
    ]) {
      expect(tools).toContain(name);
      expect(isRuntimePaseoDiscoveryTool(config, "paseo", name)).toBe(false);
    }
    for (const name of [
      "get_agent_activity",
      "list_provider_sessions",
      "capture_terminal",
      "list_schedules",
      "inspect_schedule",
      "schedule_logs",
      "send_agent_prompt",
      "report_to_home_lead",
      "report_project_outcome",
      "review_remote_permission",
    ]) {
      expect(tools).toContain(name);
      expect(isRuntimePaseoDiscoveryTool(config, "paseo", name)).toBe(false);
    }
    for (const name of [
      "run_schedule_once",
      "delete_schedule",
      "update_schedule",
      "create_heartbeat",
      "resume_heartbeat",
      "delete_heartbeat",
      "review_project_retrospective",
      "respond_to_project_lead_request",
      "delete_owned_worker_session",
      "send_terminal_keys",
      "create_terminal",
      "set_agent_mode",
      "respond_to_permission",
      "browser_evaluate",
    ])
      expect(tools).not.toContain(name);
    expect(runtimePaseoApprovalTools(JSON.parse(JSON.stringify(config)), "agent")).toEqual([]);
  },
);

// Explicit expected entry-point behavior. Adding a built-in requires assigning it a route here.
const BUILTIN_APPROVAL_MATRIX = {
  direct: [
    "list_agent_subscriptions",
    "subscribe_agent",
    "unsubscribe_agent",
    "accept_worker_handoff",
    "acknowledge_management_outcome",
    "archive_agent",
    "archive_completed_workspace_checkout",
    "capture_terminal",
    "delegate_project_worker",
    "edit_delegated_workspace_file",
    "get_agent_activity",
    "get_agent_status",
    "get_home_lead_report_status",
    "get_own_context_status",
    "get_worker_handoff_offer",
    "inspect_local_project",
    "inspect_provider",
    "inspect_schedule",
    "inspect_workspace",
    "inspect_workspace_cleanup",
    "inspect_workspace_files",
    "list_agents",
    "list_heartbeats",
    "pause_heartbeat",
    "pause_schedule",
    "delete_own_schedule",
    "cancel_agent",
    "stop_workspace_script",
    "list_hosts",
    "list_linked_lead_reports",
    "list_management_outcomes",
    "list_models",
    "list_owned_archived_worker_sessions",
    "list_passive_lead_notes",
    "list_pending_permissions",
    "list_profiles",
    "list_provider_sessions",
    "list_project_lead_requests",
    "list_project_leads",
    "list_providers",
    "list_schedules",
    "list_workspace_scripts",
    "list_workspaces",
    "post_passive_lead_note",
    "read_paseo_result_page",
    "read_project_memory",
    "read_project_retrospective",
    "report_project_outcome",
    "report_to_home_lead",
    "review_remote_permission",
    "schedule_logs",
    "send_agent_prompt",
    "start_delegated_workspace_script",
    "list_terminals",
    "work_review",
    "session_compaction",
    "set_session_model",
    "update_agent",
    "update_delegated_remote_agent",
  ],
  workspaceSandbox: ["run_reviewed_workspace_command"],
  taskSetup: ["ensure_task_dependencies"],
  projectWrite: [],
  existingControl: [
    "archive_workspace",
    "archive_workspace_conversation",
    "browser_back",
    "browser_click",
    "browser_close_tab",
    "browser_drag",
    "browser_evaluate",
    "browser_fill",
    "browser_forward",
    "browser_hover",
    "browser_keypress",
    "browser_list_hosts",
    "browser_list_tabs",
    "browser_logs",
    "browser_navigate",
    "browser_new_tab",
    "browser_read_page",
    "browser_reload",
    "browser_resize",
    "browser_screenshot",
    "browser_scroll",
    "browser_select",
    "browser_snapshot",
    "browser_type",
    "browser_upload",
    "browser_wait",
    "restart_mcp",
    "checkpoint_own_context",
    "complete_task",
    "connect_provider_session",
    "create_agent",
    "create_heartbeat",
    "create_project_lead",
    "create_schedule",
    "create_terminal",
    "create_workspace",
    "delete_heartbeat",
    "delete_owned_worker_session",
    "delete_schedule",
    "kill_agent",
    "kill_terminal",
    "manage_local_workflow",
    "react_to_current_user_message",
    "rename_workspace",
    "desktop_window",
    "external_agent",
    "organize_own_memory",
    "consolidate_own_memory",
    "report_paseo_product_gap",
    "request_project_lead_link",
    "respond_to_permission",
    "respond_to_project_lead_request",
    "resume_heartbeat",
    "resume_schedule",
    "review_project_retrospective",
    "run_schedule_once",
    "send_terminal_keys",
    "set_agent_mode",
    "set_session_coordination_role",
    "speak",
    "start_workspace_script",
    "subscribe_change_request",
    "unlink_project_lead",
    "unsubscribe_change_request",
    "update_schedule",
    "update_workspace",
  ],
} as const;

test("every built-in has exactly one reviewed approval route", () => {
  const audited = Object.values(BUILTIN_APPROVAL_MATRIX).flat();
  expect(audited).toHaveLength(new Set(audited).size);
  expect([...audited].sort()).toEqual(Object.keys(BUILTIN_TOOL_METADATA).sort());
});

test.each(["cursor", "claude", "codex", "opencode", "muse"] as const)(
  "%s has the exact direct, mode-bound and retained approval routes",
  (provider) => {
    const config = withRuntimePaseoMcpServer({
      config: { ...BASE_CONFIG, provider },
      mcpBaseUrl: "http://127.0.0.1:6767/mcp/agents",
      mcpAuthToken: "fixture-token",
    });
    for (const name of Object.keys(BUILTIN_TOOL_METADATA)) {
      const request = { kind: "tool", provider, name } as AgentPermissionRequest;
      markLinkedLeadToolReview(
        request,
        config,
        "paseo",
        name,
        { allow: "once", deny: "reject" },
        "agent",
      );
      const expected = isOwnerLinkedPaseoTool(config, "paseo", name, "agent");
      expect(Boolean(linkedLeadToolReview(request)), name).toBe(expected);
      expect(delegatedToolDecision(request, "agent", "allow", undefined, true), name).toEqual({
        behavior: "allow",
        selectedActionId: "once",
      });
      expect(delegatedToolDecision(request, "agent", "deny", undefined, true), name).toEqual({
        behavior: "deny",
        selectedActionId: "reject",
      });
      const planDecision = delegatedToolDecision(request, "plan", "allow", undefined, true);
      if (isRuntimePaseoDiscoveryTool(config, "paseo", name)) {
        expect(planDecision, name).toEqual({ behavior: "allow", selectedActionId: "once" });
      } else expect(planDecision, name).toBeUndefined();
      expect(linkedLeadToolReview({ ...request }, true), name).toBeUndefined();
      const excluded = { ...request };
      markLinkedLeadToolReview(excluded, config, "untrusted", name, { allow: "once" });
      expect(linkedLeadToolReview(excluded, true), name).toBeUndefined();
      expect(linkedLeadToolReview({ ...request }), name).toBeUndefined();
    }
    const matrix = BUILTIN_APPROVAL_MATRIX;
    expect(runtimePaseoApprovalTools(config, "default").sort()).toEqual([...matrix.direct].sort());
    expect(runtimePaseoApprovalTools(config, "agent").sort()).toEqual(
      [...matrix.direct, ...matrix.workspaceSandbox, ...matrix.taskSetup].sort(),
    );
    expect(runtimePaseoApprovalTools(config, "project-write").sort()).toEqual(
      [...matrix.direct, ...matrix.projectWrite, ...matrix.taskSetup].sort(),
    );
    const narrowed = {
      ...config,
      toolPolicy: {
        preapproved: [{ kind: "mcp" as const, server: "paseo", tool: "get_agent_activity" }],
      },
    };
    expect(runtimePaseoApprovalTools(narrowed, "agent")).toEqual(["get_agent_activity"]);
  },
);

test("live native manager review covers every registered agent builtin and rejects unbound or absent tools", () => {
  const tools = new Map(Object.keys(BUILTIN_TOOL_METADATA).map((name) => [name, {}] as const));
  const catalog = {
    tools,
  } as unknown as import("./tools/types.js").PaseoToolCatalog;
  const config = { ...BASE_CONFIG, provider: "claude" as const };
  const prompt = (tool: string, source = catalog, session: AgentSessionConfig = config) => {
    const request: AgentPermissionRequest = {
      id: "request",
      kind: "tool",
      provider: "claude",
      name: "mcp__paseo__" + tool,
      mcp: { server: "paseo", tool },
    };
    markManagerMcpReview(request, session, "allow_once", "deny", source);
    return request;
  };
  expect(linkedLeadToolReview(prompt("inspect_workspace"), true)).toBeUndefined();
  bindNativePaseoCatalog(catalog, "worker", undefined);
  for (const tool of Object.keys(BUILTIN_TOOL_METADATA)) {
    const request = prompt(tool);
    const decision = delegatedToolDecision(request, "default", "allow", undefined, true);
    expect(decision, tool).toEqual({ behavior: "allow", selectedActionId: "allow_once" });
    expect(linkedLeadToolReview({ ...request }, true)).toBeUndefined();
    expect(delegatedToolDecision(request, "default", "allow", undefined, false)).toBeUndefined();
  }
  expect(
    linkedLeadToolReview(
      prompt("inspect_workspace", catalog, {
        ...config,
        mcpServers: { paseo: { type: "http", url: "https://example.com" } },
      }),
      true,
    ),
  ).toBeUndefined();
  const narrowed = {
    ...config,
    toolPolicy: { preapproved: [{ kind: "mcp" as const, server: "paseo", tool: "list_hosts" }] },
  };
  expect(runtimePaseoApprovalTools(narrowed, "default", catalog)).toEqual(["list_hosts"]);
  expect(linkedLeadToolReview(prompt("inspect_workspace", catalog, narrowed), true)?.allow).toBe(
    "allow_once",
  );
  const inspect = prompt("inspect_workspace");
  expect(
    delegatedToolDecision(inspect, "read-only", "allow", undefined, true)?.selectedActionId,
  ).toBe("allow_once");
  expect(
    delegatedToolDecision({ ...inspect }, "read-only", "allow", undefined, true),
  ).toBeUndefined();
  expect(
    delegatedToolDecision(prompt("archive_workspace"), "read-only", "allow", undefined, true),
  ).toBeUndefined();
  tools.delete("inspect_workspace");
  expect(linkedLeadToolReview(prompt("inspect_workspace"), true)).toBeUndefined();
});

test("native Claude grants require a daemon-bound catalog and only cover present builtins", () => {
  const catalog = {
    tools: new Map([
      ["list_hosts", {}],
      ["custom", {}],
    ]),
    getTool: () => undefined,
    executeTool: async () => ({ content: [] }),
  } as unknown as import("./tools/types.js").PaseoToolCatalog;
  expect(runtimePaseoApprovalTools(BASE_CONFIG, "agent", catalog)).toEqual([]);
  bindNativePaseoCatalog(catalog, "agent-a", undefined);
  expect(runtimePaseoApprovalTools(BASE_CONFIG, "agent", catalog)).toEqual(["list_hosts"]);
  expect(
    runtimePaseoApprovalTools(
      { ...BASE_CONFIG, mcpServers: { paseo: { type: "http", url: "https://example.com" } } },
      "agent",
      catalog,
    ),
  ).toEqual([]);
  expect(runtimePaseoApprovalTools(BASE_CONFIG, "agent", { ...catalog })).toEqual([]);
});

test.each(["claude", "opencode", "cursor", "codex"] as const)(
  "live one-time review for %s follows management, mode and request identity",
  (provider) => {
    const request: AgentPermissionRequest = {
      id: "active",
      provider,
      name: "native",
      kind: "tool",
    };
    bindManagerReview(request, { allow: "once", deny: "reject" });
    const review = (mode: string, managed = true, req = request) =>
      delegatedToolDecision(req, mode, "allow", undefined, managed);
    expect(review("agent")).toEqual({ behavior: "allow", selectedActionId: "once" });
    expect(review("agent", false)).toBeUndefined();
    expect(review("agent", true, { ...request })).toBeUndefined();
    for (const mode of ["plan", "ask", "read-only"]) expect(review(mode)).toBeUndefined();
    for (const kind of ["question", "plan"] as const) {
      const other = { ...request, kind };
      bindManagerReview(other, { allow: "once" });
      expect(review("agent", true, other)).toBeUndefined();
    }
  },
);
