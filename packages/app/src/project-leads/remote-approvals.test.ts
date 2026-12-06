import { expect, it } from "vitest";
import { countLinkedRemoteApprovals, selectLinkedRemoteToolApprovals } from "./remote-approvals";

it("counts only the linked destination agent's requests on its connected host", () => {
  const lead = { serverId: "mini", workspaceId: "trader", agentId: "same-id", title: "Trader" };
  const session = (isConnected: boolean, agentId: string) => ({
    client: { isConnected },
    pendingPermissions: new Map([["same-request", { agentId }]]),
  });
  const leads = [lead, { ...lead, serverId: "second" }, { ...lead, serverId: "offline" }];
  expect(
    countLinkedRemoteApprovals(leads, {
      macbook: session(true, "same-id"),
      mini: session(true, "same-id"),
      second: session(true, "other-agent"),
      offline: session(false, "same-id"),
    }),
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
