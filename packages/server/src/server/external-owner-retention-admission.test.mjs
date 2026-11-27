import assert from "node:assert/strict";
import test from "node:test";
import { inspectNativeExternalOwnerWriters } from "./external-owner-retention-admission.ts";
import { WorkspaceTaskFinalizationGate } from "./workspace-task-finalization-gate.ts";

test("pending provider lifetime admission prevents archive of its workspace, never its sibling", () => {
  const gate = new WorkspaceTaskFinalizationGate();
  const pending = gate.admitProviderRegistration("wks_target");
  assert.throws(() => gate.enter("wks_target"), /activity admission is pending/);
  gate.enter("wks_sibling").close();
  pending();
  const held = gate.enter("wks_target");
  held.commit();
  assert.throws(() => gate.admitProviderRegistration("wks_target"), /lifecycle admission is held/);
  assert.doesNotThrow(() => gate.admitProviderRegistration("wks_sibling")());
  held.close();
});

test("native writer inventory never substitutes missing evidence or a failed worker for idle", async () => {
  const target = { workspaceId: "wks_target", worktreeRoot: "/fixture/task" };
  const native = {
    agents: {
      assertWorkspaceRegistrationClosuresConfirmed: (id) => assert.equal(id, target.workspaceId),
      listAgents: () => [
        { workspaceId: "wks_sibling", lifecycle: "active" },
        { workspaceId: "wks_target", lifecycle: "closed" },
      ],
    },
    terminals: { countRetainedWorkspaceWriters: async () => 0 },
    setup: { isRunning: () => false },
    scripts: { listForWorkspace: () => [], hasPendingRestoreForWorkspace: () => true },
  };
  await assert.rejects(
    inspectNativeExternalOwnerWriters(target, native),
    /inventory is incomplete/,
  );
  const attested = { ...native, attestUnmanagedWritersAbsent: async () => {} };
  assert.deepEqual(await inspectNativeExternalOwnerWriters(target, attested), {
    liveAgents: 0,
    terminals: 0,
    setup: true,
    services: 0,
  });
  await assert.rejects(
    inspectNativeExternalOwnerWriters(target, {
      ...attested,
      terminals: {
        countRetainedWorkspaceWriters: async () => {
          throw Error("no owned worker");
        },
      },
    }),
    /no owned worker/,
  );
});
