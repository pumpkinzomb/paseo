import { describe, expect, test } from "vitest";

import type { AgentSessionConfig } from "./agent-sdk-types.js";
import { isRuntimePaseoDiscoveryTool, withRuntimePaseoMcpServer } from "./runtime-mcp-config.js";

const BASE_CONFIG: AgentSessionConfig = {
  provider: "claude",
  cwd: "/tmp/agent",
};

describe("withRuntimePaseoMcpServer", () => {
  test("injects the paseo MCP server with a bearer header when a token is provided", () => {
    const result = withRuntimePaseoMcpServer({
      config: BASE_CONFIG,
      agentId: "agent-1",
      mcpBaseUrl: "http://127.0.0.1:6767/mcp/agents",
      mcpAuthToken: "cap-token",
    });

    expect(result.mcpServers?.paseo).toEqual({
      type: "http",
      url: "http://127.0.0.1:6767/mcp/agents?callerAgentId=agent-1",
      headers: { Authorization: "Bearer cap-token" },
    });
  });

  test("omits the header when no token is available", () => {
    const result = withRuntimePaseoMcpServer({
      config: BASE_CONFIG,
      agentId: "agent-1",
      mcpBaseUrl: "http://127.0.0.1:6767/mcp/agents",
      mcpAuthToken: null,
    });

    expect(result.mcpServers?.paseo).toEqual({
      type: "http",
      url: "http://127.0.0.1:6767/mcp/agents?callerAgentId=agent-1",
    });
  });

  test("does not inject when no MCP base URL is configured", () => {
    const result = withRuntimePaseoMcpServer({
      config: BASE_CONFIG,
      agentId: "agent-1",
      mcpBaseUrl: null,
      mcpAuthToken: "cap-token",
    });

    expect(result.mcpServers).toBeUndefined();
  });
});

test("only authenticated daemon-injected Paseo discovery tools get the built-in grant", () => {
  const config = withRuntimePaseoMcpServer({
    config: BASE_CONFIG,
    agentId: "test-cursor",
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
    "list_agents",
    "list_project_leads",
    "get_agent_status",
    "get_own_context_status",
  ])
    expect(isRuntimePaseoDiscoveryTool(config, "paseo", tool)).toBe(true);
  for (const tool of [
    "update_agent",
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
        agentId: "test-cursor",
        mcpBaseUrl: "http://127.0.0.1:6767/mcp/agents",
        mcpAuthToken: null,
      }),
      "paseo",
      "list_profiles",
    ),
  ).toBe(false);
});
