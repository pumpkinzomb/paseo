import assert from "node:assert/strict";
import test from "node:test";
import { completeReviewedDirectMaintenance } from "./direct-maintenance-release-flow.mjs";

const expected = {
  token: "1".repeat(32),
  revision: "2".repeat(40),
  planSha256: "3".repeat(64),
};
const installed = {
  operation: "apply",
  state: "complete",
  revision: expected.revision,
  digest: expected.planSha256,
};
function setup() {
  const calls = [];
  const ports = {
    prepareOwnedArchive: async () => {
      calls.push("prepare");
    },
    applyOnce: async () => {
      calls.push("apply");
      return installed;
    },
    reopenInstalled: async () => {
      calls.push("reopen");
    },
    waitForFinalized: async () => {
      calls.push("finalized");
      return true;
    },
    settleFinalized: async () => {
      calls.push("cleanup");
      return { state: "retired" };
    },
  };
  return { calls, ports };
}
test("reviewed direct launcher settles only after Apply, reopen and finalized receipt", async () => {
  const { calls, ports } = setup();
  const outcome = await completeReviewedDirectMaintenance(expected, ports);
  assert.deepEqual(calls, ["prepare", "apply", "reopen", "finalized", "cleanup"]);
  assert.deepEqual(outcome, { install: installed, cleanup: { state: "retired" } });
});
test("no finalize receipt: keep the candidate and the entire producer", async () => {
  const { calls, ports } = setup();
  ports.waitForFinalized = async () => false;
  assert.equal(
    (await completeReviewedDirectMaintenance(expected, ports)).cleanup.state,
    "awaiting-exact-finalization",
  );
  assert.deepEqual(calls, ["prepare", "apply", "reopen"]);
});
test("wrong signed Apply response never reopens or removes a producer", async () => {
  const { calls, ports } = setup();
  ports.applyOnce = async () => ({ ...installed, digest: "4".repeat(64) });
  await assert.rejects(
    completeReviewedDirectMaintenance(expected, ports),
    /completion unconfirmed/,
  );
  assert.deepEqual(calls, ["prepare"]);
});
test("custody error does not replay the completed Apply", async () => {
  const { calls, ports } = setup();
  ports.settleFinalized = async () => {
    throw Error("cleanup volume unavailable");
  };
  assert.deepEqual((await completeReviewedDirectMaintenance(expected, ports)).cleanup, {
    state: "retained-for-exact-retry",
    reason: "cleanup volume unavailable",
  });
  assert.deepEqual(calls, ["prepare", "apply", "reopen", "finalized"]);
});

test("unprovable managed archive leaves signed Apply untouched", async () => {
  const { calls, ports } = setup();
  ports.prepareOwnedArchive = async () => {
    throw Error("Unknown producer");
  };
  await assert.rejects(completeReviewedDirectMaintenance(expected, ports), /Unknown producer/);
  assert.deepEqual(calls, []);
});
