import { randomUUID } from "node:crypto";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, test, vi } from "vitest";
import { RemoteWorkspaceTaskOutcomes, type RemoteTaskOutcomeInput } from "./remote-workspace-task-outcomes.js";
import type { AcceptedRemoteAssignmentReceipt } from "./remote-assignment-receipts.js";

test("only authoritative accepted work fills the native status journal and exact pending cancellation is durable", async () => {
  const directory = await mkdtemp(join(tmpdir(), "paseo-native-outbox-"));
  let accepted = false;
  let permissionLive = true;
  const assignmentId = randomUUID();
  const proof = {
    bindingId: randomUUID(), managerServerId: "book", managerAgentId: randomUUID(),
    leadServerId: "mini", leadAgentId: randomUUID(), leadWorkspaceId: "trusted-root", projectId: "project",
  };
  const receipt = {
    assignmentId, messageId: assignmentId, proof, fingerprint: "sealed", state: "accepted",
    turnId: "native-turn", acceptedAt: new Date().toISOString(),
  } satisfies AcceptedRemoteAssignmentReceipt;
  const childAgentId = randomUUID();
  const requestId = randomUUID();
  const input: RemoteTaskOutcomeInput = {
    assignmentId, proof, childAgentId, childWorkspaceId: "trusted-task", requestId,
    observationId: randomUUID(), event: "permission-required",
  };
  const deps = {
    directory,
    receipts: { readAccepted: (id: string) => id === assignmentId && accepted ? receipt : null },
    verifyWorker: async (_receipt: AcceptedRemoteAssignmentReceipt, outcome: RemoteTaskOutcomeInput) =>
      outcome.childAgentId === childAgentId && outcome.childWorkspaceId === "trusted-task",
    hasLivePermission: () => permissionLive,
  };
  const store = new RemoteWorkspaceTaskOutcomes(deps);
  const listener = vi.fn();
  const detach = store.observe(assignmentId, listener);
  try {
    await store.publish(input);
    expect(await store.snapshot(assignmentId)).toEqual([]);
    accepted = true;
    await store.publish({ ...input, proof: { ...proof, bindingId: randomUUID() } });
    await store.publish({ ...input, childWorkspaceId: "other-project" });
    expect(await store.snapshot(assignmentId)).toEqual([]);
    await Promise.all([store.publish(input), store.publish(input)]);
    expect(listener).toHaveBeenCalledOnce();
    expect(await store.snapshot(assignmentId)).toMatchObject([{ childAgentId, requestId, event: "permission-required" }]);
    permissionLive = false;
    expect(await store.snapshot(assignmentId)).toEqual([]);
    await store.resolvePermission({ assignmentId, proof, childAgentId, requestId, observationId: input.observationId });
    const recreated = new RemoteWorkspaceTaskOutcomes(deps);
    await recreated.publish(input);
    expect(await recreated.snapshot(assignmentId)).toMatchObject([{ childAgentId, requestId, event: "permission-resolved" }]);
    expect(listener).toHaveBeenCalledTimes(2);
    const serialized = JSON.stringify(await recreated.snapshot(assignmentId));
    expect(serialized).not.toContain("sealed");
    expect(serialized).not.toContain(proof.managerAgentId);
  } finally { detach(); await rm(directory, { recursive: true, force: true }); }
});
