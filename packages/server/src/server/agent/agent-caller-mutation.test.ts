import { describe, expect, test } from "vitest";
import { assertManagedAgentMutation, createAgentCallerPolicy } from "./agent-caller-policy.js";
import type { ManagedAgent } from "./agent-manager.js";

function fixture(callerAgentId: string | undefined = "lead") {
  const agent = (id: string, parent: string | undefined): ManagedAgent => ({
    id, provider: "claude", cwd: "/fixture", currentModeId: "default",
    config: { provider: "claude", cwd: "/fixture" },
    labels: parent ? { "paseo.parent-agent-id": parent, "paseo.parent-server-id": "local" } : {},
  } as ManagedAgent);
  const agents = new Map([
    ["lead", agent("lead", undefined)],
    ["worker", agent("worker", "lead")],
    ["unrelated", agent("unrelated", undefined)],
  ]);
  return createAgentCallerPolicy({
    callerAgentId,
    serverId: "local",
    agentManager: {
      getAgent: (id) => agents.get(id) ?? null,
      effectiveOptionsFor: (_provider, own) => own ?? {},
    },
    agentStorage: { get: async () => null },
    providerSnapshotManager: {
      classifyMode: ({ provider, modeId }) => ({
        provider, modeId, explicitModeId: modeId, rank: modeId === "bypassPermissions" ? 4 : 1,
        isUnattended: modeId === "bypassPermissions",
      }),
      listModes: async () => [],
      resolveCreateConfig: async () => ({ modeId: undefined, providerOptions: undefined }),
    },
  });
}

describe("existing managed mutation scope", () => {
  test("checks a descendant before allowing a supervised mode", async () => {
    const policy = fixture();
    await expect(assertManagedAgentMutation(policy, {
      agentId: "worker", modeId: "default",
    }, "change the mode of")).resolves.toBeUndefined();
    await expect(assertManagedAgentMutation(policy, {
      agentId: "worker", modeId: "bypassPermissions",
    }, "change the mode of")).rejects.toThrow(/cannot|ceiling/);
  });

  test("denies an unrelated target without changing caller scope", async () => {
    await expect(assertManagedAgentMutation(fixture(), {
      agentId: "unrelated", modeId: "default",
    }, "change the mode of")).rejects.toThrow("target must be the caller or a descendant agent");
  });

  test("retains the existing owner route and permits the caller's own supervised mode", async () => {
    await expect(assertManagedAgentMutation(fixture(""), {
      agentId: "unrelated", modeId: "bypassPermissions",
    }, "change the mode of")).resolves.toBeUndefined();
    await expect(assertManagedAgentMutation(fixture(), {
      agentId: "lead", modeId: "default",
    }, "change the mode of")).resolves.toBeUndefined();
  });
});
