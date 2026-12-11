import { expect, test } from "vitest";
import { exactMuseMcpApproval } from "../server/session.js";
import { approvalSchema } from "../server/wire.js";

const config = {
  mcpServers: { paseo: { type: "stdio" as const, command: "paseo" } },
  toolPolicy: { preapproved: [{ kind: "mcp" as const, server: "paseo", tool: "list_agents" }] },
};

const approval = {
  approvalId: "approval-1",
  currentRequirementId: { approvalId: "approval-1" },
  sessionId: "native-1",
  turnId: "turn-1",
  judgeEscalated: false,
  protectedWrite: false,
  toolName: "mcp__paseo__list_agents",
  subject: { kind: "tool", toolName: "mcp__paseo__list_agents" },
  availableChoices: [
    { choiceId: "persist", decision: "approved", label: "Always", scope: "localPersistent" },
    { choiceId: "once", decision: "approved", label: "Once", scope: "once" },
  ],
};

test("reuses an exact verified Muse grant without persisting a new approval", () => {
  expect(exactMuseMcpApproval(config, approvalSchema.parse(approval), "native-1")).toBe("once");
});

test.each([
  { toolName: "mcp__paseo__update_agent" },
  { toolName: "mcp__other__list_agents" },
  { toolName: "list_agents" },
  { subject: { kind: "shell", origin: { kind: "mcp" } } },
  { subject: { kind: "network", origin: { kind: "mcp" } } },
  { subject: { kind: "tool" } },
  { subject: { ...approval.subject, toolName: "mcp__paseo__other" } },
  { subject: { ...approval.subject, origin: { kind: "shell" } } },
  { protectedWrite: true },
  { judgeEscalated: true },
  { subagentOrigin: { childId: "child" } },
  { sessionId: "native-2" },
  { currentRequirementId: { approvalId: "stale" } },
  { availableChoices: approval.availableChoices.slice(0, 1) },
])("does not auto-approve another Muse operation: %j", (override) => {
  expect(
    exactMuseMcpApproval(config, approvalSchema.parse({ ...approval, ...override }), "native-1"),
  ).toBeUndefined();
});
