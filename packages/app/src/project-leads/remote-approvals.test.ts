import { expect, it } from "vitest";
import { countLinkedRemoteApprovals } from "./remote-approvals";

it("counts only the linked destination agent's requests on its connected host", () => {
  const lead = { serverId: "mini", workspaceId: "trader", agentId: "same-id", title: "Trader" };
  const session = (isConnected: boolean, agentId: string) => ({
    client: { isConnected },
    pendingPermissions: new Map([["same-request", { agentId }]]),
  });
  const leads = [lead, { ...lead, serverId: "second" }, { ...lead, serverId: "offline" }];
  expect(countLinkedRemoteApprovals(leads, {
    macbook: session(true, "same-id"),
    mini: session(true, "same-id"),
    second: session(true, "other-agent"),
    offline: session(false, "same-id"),
  })).toEqual([1, 0, 0]);
});
