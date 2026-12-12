import { randomUUID } from "node:crypto";
import { expect, test, vi } from "vitest";
import type { RemoteAssignmentReceipt } from "../../remote-assignment-receipts.js";
import type { RemoteTaskOutcomeEvent } from "../../remote-workspace-task-outcomes.js";
import { RemoteManagementOutcomes } from "./remote-management-outcomes.js";

const id = randomUUID();
const receipt: RemoteAssignmentReceipt = {
  assignmentId: id, messageId: id, state: "outcome_unknown", fingerprint: "sealed",
  proof: {
    bindingId: randomUUID(),
    managerServerId: "book", managerAgentId: randomUUID(),
    leadServerId: "mini", leadAgentId: randomUUID(), leadWorkspaceId: "source", projectId: "project",
  },
};
const request: RemoteTaskOutcomeEvent = {
  assignmentId: id, id: "a".repeat(64), childAgentId: randomUUID(), childWorkspaceId: "task",
  event: "permission-required", requestId: randomUUID(), createdAt: new Date().toISOString(),
};
type Handlers = {
  snapshot(events: readonly RemoteTaskOutcomeEvent[]): Promise<void>;
  update(event: RemoteTaskOutcomeEvent): Promise<void>;
};

test("reattaches on real host transitions, keeps a disconnected request unverified, and only applies exact typed resolution", async () => {
  const put = vi.fn(async () => {});
  const resolvePermission = vi.fn(async () => {});
  const sessions: Handlers[] = [];
  let linked = true;
  const service = new RemoteManagementOutcomes({
    localServerId: "book",
    inbox: { put, resolvePermission },
    read: async (assignmentId) => assignmentId === id ? receipt : undefined,
    list: async () => [receipt],
    ownerLinkCurrent: async () => linked,
    subscribe: async (_receipt, handler, signal) => {
      sessions.push(handler);
      await new Promise<void>((resolve) => signal.addEventListener("abort", () => resolve(), { once: true }));
    },
    onError: vi.fn(),
  });
  try {
    await service.onlineHosts(new Set(["mini"]));
    await vi.waitFor(() => expect(sessions).toHaveLength(1));
    await expect(sessions[0]!.snapshot([{ ...request, assignmentId: randomUUID() }])).rejects.toThrow("assignment");
    expect(put).not.toHaveBeenCalled();
    await sessions[0]!.snapshot([request]);
    expect(put).toHaveBeenCalledOnce();
    const provenance = vi.mocked(put).mock.calls[0] as unknown as [{ pin: Parameters<typeof service.verify>[0] }];
    const pin = provenance[0].pin;
    expect(service.hasLivePermission(pin, request)).toBe(true);
    await service.onlineHosts(new Set());
    expect(service.hasLivePermission(pin, request)).toBe(false);
    await expect(service.verify(pin)).resolves.toBe(false);
    await expect(service.verifyInbox(pin)).resolves.toBe(true);
    await sessions[0]!.update({ ...request, id: "b".repeat(64), event: "permission-resolved" });
    expect(resolvePermission).not.toHaveBeenCalled();
    await service.onlineHosts(new Set(["mini"]));
    await vi.waitFor(() => expect(sessions).toHaveLength(2));
    await sessions[1]!.snapshot([{ ...request, id: "b".repeat(64), event: "permission-resolved" }]);
    expect(resolvePermission).toHaveBeenCalledExactlyOnceWith("mini", request.childAgentId, request.requestId, {
      assignmentId: id, workspaceId: request.childWorkspaceId,
    });
    expect(service.hasLivePermission(pin, request)).toBe(false);
    linked = false;
    await service.ownerChanged(receipt.proof.managerAgentId);
    await sessions[1]!.update(request);
    expect(put).toHaveBeenCalledOnce();
    await expect(service.verifyInbox(pin)).resolves.toBe(false);
  } finally { await service.close(); }
});
