import { describe, expect, it } from "vitest";
import type { AgentModelDefinition } from "@getpaseo/protocol/agent-types";
import { buildLeadCreationRequest } from "./lead-creation";

describe("Lead creation", () => {
  const model: AgentModelDefinition = {
    provider: "codex",
    id: "gpt-6.2-sol",
    label: "GPT-6.2 Sol",
    thinkingOptions: [{ id: "high", label: "High" }],
  };

  it("asks the exact host to create a fresh logical Lead in the chosen workspace", () => {
    expect(
      buildLeadCreationRequest({
        target: { serverId: "mini", hostLabel: "Mac mini", workspaceId: "workspace" },
        provider: "codex",
        model,
        thinkingOptionId: "high",
        requestId: "existing-request-id",
      }),
    ).toEqual({
      newSession: true,
      workspaceId: "workspace",
      provider: "codex",
      model: "gpt-6.2-sol",
      thinkingOptionId: "high",
      requestId: "existing-request-id",
    });
  });

  it("does not send the current room when the user creates a new Lead from the project header", () => {
    const result = buildLeadCreationRequest({
      target: { serverId: "mini", hostLabel: "Mac mini", projectId: "project" },
      provider: "codex",
      model,
      requestId: "standalone-request",
    });
    expect(result).toMatchObject({ projectId: "project", newSession: true });
    expect(result).not.toHaveProperty("workspaceId");
  });

  it("does not silently transfer a Codex effort to a Cursor model with the same ID", () => {
    const args = {
      target: { serverId: "mini", hostLabel: "Mac mini" },
      provider: "cursor",
      model: { ...model, provider: "cursor", thinkingOptions: [{ id: "medium", label: "Medium" }] },
      requestId: "request-id",
    };
    expect(() => buildLeadCreationRequest({ ...args, thinkingOptionId: "high" })).toThrow();
    expect(buildLeadCreationRequest(args)).not.toHaveProperty("thinkingOptionId");
  });
});
