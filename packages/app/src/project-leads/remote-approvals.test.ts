import { expect, it } from "vitest";
import {
  countLinkedRemoteApprovals,
  dedupeLinkedApprovalGroups,
  selectLinkedRemoteToolApprovals,
} from "./remote-approvals";

it("counts only visible descendants of exact linked leads on ready connected hosts", () => {
  const lead = { serverId: "mini", workspaceId: "docs", agentId: "lead", title: "Docs" };
  const session = (serverId: string, isConnected: boolean) => {
    const base: { serverId: string; workspaceId: string; labels: Record<string, string> } = {
      serverId,
      workspaceId: "docs",
      labels: { "paseo.role": "assistant" },
    };
    const linked = {
      ...base,
      labels: { "paseo.parent-agent-id": "lead", "paseo.parent-server-id": serverId },
    };
    return {
      client: { isConnected },
      agents: new Map([
        ["lead", base],
        ["child", linked],
        ["unrelated", base],
      ]),
      pendingPermissions: new Map([
        ["one", { agentId: "child" }],
        ["two", { agentId: "unrelated" }],
      ]),
    };
  };
  expect(
    countLinkedRemoteApprovals(
      [lead, { ...lead, serverId: "offline" }, { ...lead, workspaceId: "old" }],
      { mini: session("mini", true), offline: session("offline", false) },
    ),
  ).toEqual([1, 0, 0]);
});

it("shows tool approvals from the exact linked workspace and returns the destination client", () => {
  const lead = { serverId: "mini", workspaceId: "trader", agentId: "lead", title: "Trader" };
  const client = { isConnected: true };
  const tool = { agentId: "lead", request: { kind: "tool" } };
  const target = {
    client,
    agents: new Map([["lead", { workspaceId: "trader" }]]),
    pendingPermissions: new Map([
      ["exact", tool],
      ["question", { agentId: "lead", request: { kind: "question" } }],
      ["other", { agentId: "sibling", request: { kind: "tool" } }],
    ]),
  };
  const result = selectLinkedRemoteToolApprovals("book", lead, target);
  expect(result?.client).toBe(client);
  expect(result?.permissions).toEqual([tool]);
  expect(selectLinkedRemoteToolApprovals("mini", lead, target)).toBeNull();
  expect(
    selectLinkedRemoteToolApprovals("book", { ...lead, workspaceId: "old" }, target),
  ).toBeNull();
  expect(
    selectLinkedRemoteToolApprovals("book", lead, { ...target, client: { isConnected: false } }),
  ).toBeNull();
  expect(
    selectLinkedRemoteToolApprovals("book", lead, {
      ...target,
      agents: new Map([["lead", { workspaceId: "trader", archivedAt: "today" }]]),
    }),
  ).toBeNull();
});

it("shows a mirrored approval once without merging requests across agents or hosts", () => {
  const exact = { agentId: "lead", request: { id: "request-1" } };
  const otherAgent = { ...exact, agentId: "worker" };
  const next = { ...exact, request: { id: "request-2" } };
  const groups = [
    { lead: { serverId: "mini" }, permissions: [exact] },
    { lead: { serverId: "mini" }, permissions: [exact, otherAgent, otherAgent, next] },
    { lead: { serverId: "mini" }, permissions: [next] },
    { lead: { serverId: "book" }, permissions: [exact] },
  ];
  expect(dedupeLinkedApprovalGroups(groups, [{ serverId: "mini", permission: exact }])).toEqual([
    { lead: { serverId: "mini" }, permissions: [otherAgent, next] },
    { lead: { serverId: "book" }, permissions: [exact] },
  ]);
  expect(groups[1]?.permissions).toEqual([exact, otherAgent, otherAgent, next]);
});
