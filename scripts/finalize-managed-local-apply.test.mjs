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
