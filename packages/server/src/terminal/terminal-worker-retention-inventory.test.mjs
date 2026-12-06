import assert from "node:assert/strict";
import { test } from "vitest";
import { createTerminalWorkerPool } from "./terminal-worker-pool.js";

function worker(workerPid, count, state = { ready: true }) {
  return {
    workerPid,
    workerRecordId: "worker-" + workerPid,
    exited: new Promise(() => {}),
    ready: async () => state.ready,
    stopRecovery() {},
    manager: {
      subscribeTerminalsChanged() {},
      subscribeTerminalActivity() {},
      subscribeTerminalWorkspaceContributionChanged() {},
      listDirectories: () => ["/fixture"],
      countRetainedWorkspaceWriters: async (id, root) => {
        assert.equal(id, "wks_target");
        assert.equal(root, "/fixture/task");
        return count;
      },
    },
  };
}

test("retention inventory proves ready incumbent and draining workers, not a cached empty list", async () => {
  const seen = [];
  const current = worker(101, 0);
  const old = worker(98, 2);
  const pool = createTerminalWorkerPool({
    current,
    draining: [old],
    closeAll: async () => {},
    incompatible: null,
    assertInventoryOwned: async (pids) => {
      seen.push(pids.map((item) => item.pid));
    },
  });
  assert.equal(await pool.countRetainedWorkspaceWriters("wks_target", "/fixture/task"), 2);
  assert.deepEqual(seen, [
    [101, 98],
    [101, 98],
  ]);
});

test("unknown ledger, zero incumbents and worker readiness changes are not idle evidence", async () => {
  const state = { ready: true };
  const current = worker(101, 0, state);
  const base = { draining: [], closeAll: async () => {}, incompatible: null };
  const none = createTerminalWorkerPool({
    ...base,
    current: null,
    assertInventoryOwned: async () => {},
  });
  await assert.rejects(
    none.countRetainedWorkspaceWriters("wks_target", "/fixture/task"),
    /evidence is unavailable/,
  );
  const missing = createTerminalWorkerPool({ ...base, current });
  await assert.rejects(
    missing.countRetainedWorkspaceWriters("wks_target", "/fixture/task"),
    /evidence is unavailable/,
  );
  const changing = createTerminalWorkerPool({
    ...base,
    current,
    assertInventoryOwned: async () => {
      state.ready = false;
    },
  });
  await assert.rejects(
    changing.countRetainedWorkspaceWriters("wks_target", "/fixture/task"),
    /not ready/,
  );
});
