import { expect, it } from "vitest";
import { assignPipelineRole } from "./pipeline-routing";
import type { AgentProfile } from "@getpaseo/protocol/agent-profile";
it("moves a role across providers, preserves other roles and explicitly clears it", () => {
  const profiles: AgentProfile[] = [
    {
      id: "a",
      name: "A",
      provider: "claude",
      model: "opus",
      pipelineRoles: ["advisor", "reviewer"],
    },
    { id: "b", name: "B", provider: "codex", model: "sol" },
  ];
  const updated = assignPipelineRole(profiles, "advisor", "b")!;
  expect(updated.map((p) => p.pipelineRoles)).toEqual([["reviewer"], ["advisor"]]);
  expect(assignPipelineRole(updated, "advisor", "")![1].pipelineRoles).toEqual([]);
  expect(assignPipelineRole(updated, "advisor", "missing")).toBeNull();
  expect(profiles[0].pipelineRoles).toHaveLength(2);
});

it("keeps automatic model choice scoped to one role across fixed changes and removal", () => {
  const profile = { id: "a", provider: "claude", model: "sonnet", name: "team" };
  const first = assignPipelineRole([profile], "advisor", "a", true)!;
  const second = assignPipelineRole(first, "worker", "a", true)!;
  const third = assignPipelineRole(second, "worker", "a")!;
  expect(third[0]).toMatchObject({
    pipelineRoles: ["advisor", "worker"],
    pipelineAutoRoles: ["advisor"],
    model: "sonnet",
  });
  expect(assignPipelineRole(third, "advisor", "")![0]).toMatchObject({
    pipelineRoles: ["worker"],
    pipelineAutoRoles: [],
  });
});
