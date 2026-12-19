import assert from "node:assert/strict";
import test from "node:test";
import {
  ApplyReadbackPending,
  finalizeManagedLocalApplyWithRetry,
  managedApplyBundle,
} from "./finalize-managed-local-apply.mjs";

const scope = { token: "a".repeat(32), digest: "b".repeat(64), attemptId: "attempt-Ab1234" };

test("waits for a delayed applied token and retries only the pinned producer attempt", async () => {
  let time = 0,
    checks = 0;
  const plan = managedApplyBundle(scope);
  const result = await finalizeManagedLocalApplyWithRetry(plan, {
    now: () => time,
    pause: async (ms) => {
      time += ms;
    },
    finalize: async (request) => {
      assert.equal(request, plan);
      ++checks;
      if (time < 30000) throw new ApplyReadbackPending("Pointer still refers to predecessor");
      if (time === 30000) return { state: "retained-in-use" };
      return { state: "published-scratch-retired", token: request.token };
    },
  });
  assert.deepEqual(result, { state: "published-scratch-retired", token: "a".repeat(32) });
  assert.equal(time, 31500);
  assert.equal(checks, 22);
});

test("mismatched installed authority never retries", async () => {
  let checks = 0;
  await assert.rejects(
    finalizeManagedLocalApplyWithRetry(scope, {
      finalize: async () => {
        ++checks;
        throw Error("Installed Apply does not match the prepared release");
      },
      pause: async () => {
        throw Error("must not retry mismatched authority");
      },
    }),
    /Installed Apply does not match/,
  );
  assert.equal(checks, 1);
  assert.throws(
    () => managedApplyBundle({ ...scope, attemptId: "../../unowned" }),
    /Exact installed/,
  );
});

test("keeps retrying transient post-Apply contention past three attempts, never Apply", async () => {
  class InstalledUpdateFinalizationBusy extends Error {}
  let time = 0,
    runs = 0;
  const result = await finalizeManagedLocalApplyWithRetry(scope, {
    now: () => time,
    pause: async (ms) => {
      time += ms;
    },
    finalize: async (input) => {
      assert.equal(input, scope);
      ++runs;
      if (time < 240000) throw new InstalledUpdateFinalizationBusy();
      return { state: "published-scratch-retired" };
    },
  });
  assert.ok(runs > 3);
  assert.equal(result.state, "published-scratch-retired");
});

test("permanently busy releases have a bounded retry window", async () => {
  let time = 0;
  const result = await finalizeManagedLocalApplyWithRetry(scope, {
    now: () => time,
    pause: async (ms) => {
      time += ms;
    },
    finalize: async () => ({ state: "retained-in-use" }),
  });
  assert.equal(time, 180000);
  assert.equal(result.state, "retained-in-use");
});

test("waits for desktop finalization and leaves a stranded intent for explicit recovery", async () => {
  for (const interrupted of [false, true]) {
    let time = 0;
    const busy = Error("Installed finalization requires explicit resumeDigest recovery");
    const result = finalizeManagedLocalApplyWithRetry(scope, {
      now: () => time,
      pause: async (delay) => {
        time += delay;
      },
      finalize: async (request) => {
        assert.equal(request, scope);
        if (interrupted || time < 5000) throw busy;
        return { state: "published-scratch-retired" };
      },
    });
    if (interrupted) {
      await assert.rejects(result, (error) => error === busy);
      assert.equal(time, 900000);
    } else {
      assert.equal((await result).state, "published-scratch-retired");
    }
  }
});
