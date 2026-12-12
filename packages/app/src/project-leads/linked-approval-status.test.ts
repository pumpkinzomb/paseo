import { expect, it } from "vitest";
import { countLinkedApprovalStatus } from "./linked-approval-status";

const agent = (parent?: string, otherHost = false) => ({
  serverId: "mac",
  workspaceId: "demo-workspace",
  labels: parent
    ? ({
        "paseo.parent-agent-id": parent,
        "paseo.parent-server-id": otherHost ? "remote" : "mac",
      } as Record<string, string>)
    : ({ "paseo.role": "assistant" } as Record<string, string>),
});

it("counts only visible linked teams, never returns request data or a decision capability", () => {
  const directory = new Map<string, ReturnType<typeof agent> & { archivedAt?: Date }>([
    ["design", agent()],
    ["docs", agent("design")],
    ["review", agent("docs")],
    ["other", agent()],
    ["test-copy", agent("other")],
    ["remote", agent("design", true)],
    ["archived", { ...agent("design"), archivedAt: new Date() }],
    ["cycle1", agent("cycle2")],
    ["cycle2", agent("cycle1")],
  ]);
  const pending = new Map(
    ["design", "docs", "review", "test-copy", "remote", "archived", "cycle1", "missing"].map(
      (id) => [id, { agentId: id, request: { kind: "fixture", contents: "must not be returned" } }],
    ),
  );
  expect([
    ...countLinkedApprovalStatus("mac", ["design", "design", "docs"], directory, pending),
  ]).toEqual([["design", 3]]);
  expect([...countLinkedApprovalStatus("mac", [], directory, pending)]).toEqual([]);
  pending.delete("docs");
  expect([...countLinkedApprovalStatus("mac", ["design"], directory, pending)]).toEqual([
    ["design", 2],
  ]);
  pending.clear();
  expect(countLinkedApprovalStatus("mac", ["design"], directory, pending).size).toBe(0);
});
