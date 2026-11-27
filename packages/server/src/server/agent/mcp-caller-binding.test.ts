import { expect, it } from "vitest";
import { createAgentMcpCallerBinding } from "./mcp-caller-binding.js";

it("scopes the capability to exactly one agent and daemon run", () => {
  const run = createAgentMcpCallerBinding();
  const bearer = `Bearer ${run.tokenFor("agent-a")}`;
  expect(run.verifies("agent-a", bearer)).toBe(true);
  expect(run.verifies("agent-b", bearer)).toBe(false);
  expect(run.verifies(["agent-a", "agent-a"], bearer)).toBe(false);
  expect(run.verifies("agent-a", undefined)).toBe(false);
  expect(run.verifies("agent-a", "Bearer old-shared-token")).toBe(false);
  expect(createAgentMcpCallerBinding().verifies("agent-a", bearer)).toBe(false);
});
