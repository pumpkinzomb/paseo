import { describe, expect, test, vi } from "vitest";
import { AgentMcpTokenRegistry } from "./mcp-token-registry.js";
import { approveOwnerLinkedTool, hasRegisteredRuntimeMcpGrant, withBoundAgentRuntimeMcp } from "./runtime-mcp-config.js";
import type { AgentSessionConfig } from "./agent-sdk-types.js";

function fixture() {
  const tokens = new AgentMcpTokenRegistry();
  const config: AgentSessionConfig = { provider: "claude", cwd: "/fixture" };
  const input = {
    config, agentId: "lead-a", purpose: "interactive" as const,
    mcpBaseUrl: "http://127.0.0.1:6767/mcp/agents",
    generalEnabled: true, voiceActive: false, tokens,
  };
  return { tokens, input, config };
}

describe("bound runtime MCP launch", () => {
  test("only exact MCP grants for registered servers satisfy MCP approval", () => {
    const { config } = fixture();
    const withPolicy: AgentSessionConfig = { ...config, toolPolicy: { preapproved: [
      { kind: "tool", name: "native-only" },
      { kind: "mcp", server: "notes", tool: "find" },
    ] }};
    expect(hasRegisteredRuntimeMcpGrant(withPolicy, ["notes"], "notes", "find")).toBe(true);
    expect(hasRegisteredRuntimeMcpGrant(withPolicy, ["notes"], "notes", "native-only")).toBe(false);
    expect(hasRegisteredRuntimeMcpGrant(withPolicy, ["other"], "notes", "find")).toBe(false);
    expect(hasRegisteredRuntimeMcpGrant(withPolicy, ["notes"], "notes", "*")).toBe(false);
  });

  test("issues distinct credentials to distinct agents with no caller identity in the URL", () => {
    const { input, tokens } = fixture();
    const first = withBoundAgentRuntimeMcp(input);
    const second = withBoundAgentRuntimeMcp({ ...input, agentId: "lead-b" });
    expect(first.mcpServers?.paseo).toMatchObject({
      type: "http", url: input.mcpBaseUrl,
      headers: { Authorization: `Bearer ${tokens.get("lead-a")}` },
    });
    expect(second.mcpServers?.paseo).not.toEqual(first.mcpServers?.paseo);
    expect(tokens.resolve(tokens.get("lead-a")!)).toBe("lead-a");
    expect(tokens.resolve(tokens.get("lead-b")!)).toBe("lead-b");
  });
  test("does not emit a new credential for history, disabled tools, or an authored server", () => {
    const { input, tokens, config } = fixture();
    const authored: AgentSessionConfig = {
      ...config, mcpServers: { paseo: { type: "stdio", command: "owner-tool" } },
    };
    expect(withBoundAgentRuntimeMcp({ ...input, purpose: "history" })).toBe(config);
    expect(withBoundAgentRuntimeMcp({ ...input, generalEnabled: false })).toBe(config);
    expect(withBoundAgentRuntimeMcp({ ...input, config: authored })).toBe(authored);
    expect(tokens.get("lead-a")).toBeNull();
  });
  test("voice-only does not acquire management approval and revoked launches cannot authorize", async () => {
    const { input, tokens } = fixture();
    const approval = vi.fn(async (upToDate: () => boolean) => upToDate());
    const voice = withBoundAgentRuntimeMcp({
      ...input, generalEnabled: false, voiceActive: true, ownerLinkedToolApproval: approval,
    });
    await expect(approveOwnerLinkedTool(voice, () => true)).resolves.toBe(false);
    expect(approval).not.toHaveBeenCalled();
    const live = withBoundAgentRuntimeMcp({ ...input, ownerLinkedToolApproval: approval });
    await expect(approveOwnerLinkedTool(live, () => true)).resolves.toBe(true);
    tokens.revoke("lead-a");
    tokens.issue("lead-a");
    await expect(approveOwnerLinkedTool(live, () => true)).resolves.toBe(false);
    expect(approval).toHaveBeenCalledTimes(1);
  });
});
