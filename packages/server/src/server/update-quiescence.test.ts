import { afterEach, expect, it, vi } from "vitest";
import { createUpdateQuiescence, UpdateAdmissionFence } from "./update-quiescence.js";
import type { RuntimeCleanupCandidate } from "./agent/idle-runtime-cleanup/index.js";
const binding = {
  mode: "daemon" as const,
  daemonIdentity: "pid:42:started:123:server:abc",
  candidateDigest: "a".repeat(64),
};
function fixture() {
  const fence = new UpdateAdmissionFence();
  const runtime: RuntimeCleanupCandidate = {
    identity: {},
    agentId: "agent",
    parentAgentId: undefined,
    provider: "fixture",
    sessionId: "session",
    lastActivityAt: 0,
    isEligible: () => true,
    canStopRuntime: vi.fn(async () => true),
    closeIfEligible: vi.fn(async () => true),
  };
  const options = {
    identity: () => binding.daemonIdentity,
    fence,
    runtimes: () => [runtime],
    missingIngressCoverage: () => [] as string[],
    blockers: () => [] as string[],
    stop: vi.fn(async () => {}),
    ttlMs: 100,
  };
  return { fence, runtime, options, lease: createUpdateQuiescence(options) };
}
afterEach(() => vi.useRealTimers());
it("fences admission and abort restores it without dropping admitted work", async () => {
  const f = fixture();
  const leave = f.fence.enter()!;
  await expect(f.lease.prepare(binding)).rejects.toThrow("admitted work pending");
  expect(f.fence.pending).toBe(1);
  leave();
  leave();
  const ticket = await f.lease.prepare(binding);
  expect(f.fence.enter()).toBeNull();
  f.lease.abort(ticket);
  expect(f.fence.enter()).not.toBeNull();
  expect(f.options.stop).not.toHaveBeenCalled();
});
it("checkpoints daemon-only work under admission and releases it exactly once on abort", async () => {
  const f = fixture();
  let parked = false;
  const release = vi.fn(() => {
    f.fence.assertOpen();
    parked = false;
  });
  const prepare = vi.fn(async (assertCurrent: () => void) => {
    expect(f.fence.enter()).toBeNull();
    assertCurrent();
    parked = true;
  });
  const q = createUpdateQuiescence({
    ...f.options,
    blockers: () => (parked ? [] : ["finish-subscriptions-pending"]),
    prepareDaemon: prepare,
    releaseDaemonPreparation: release,
  });
  await expect(q.prepare({ ...binding, mode: "renderer" })).rejects.toThrow("finish-subscriptions");
  expect(prepare).not.toHaveBeenCalled();
  expect(release).not.toHaveBeenCalled();
  const ticket = await q.prepare(binding);
  expect(prepare).toHaveBeenCalledOnce();
  expect(release).not.toHaveBeenCalled();
  q.abort(ticket);
  expect(release).toHaveBeenCalledOnce();
  expect(f.options.stop).not.toHaveBeenCalled();
});

it("expires preparation, rejects overlapping leases while it unwinds, and cannot commit its late result", async () => {
  vi.useFakeTimers();
  const f = fixture();
  let finish!: () => void;
  const release = vi.fn();
  const q = createUpdateQuiescence({
    ...f.options,
    prepareDaemon: async (assertCurrent) => {
      assertCurrent();
      await new Promise<void>((resolve) => (finish = resolve));
      assertCurrent();
    },
    releaseDaemonPreparation: release,
  });
  const pending = expect(q.prepare(binding)).rejects.toThrow("preparation expired");
  await vi.advanceTimersByTimeAsync(101);
  await pending;
  expect(release).not.toHaveBeenCalled();
  expect(f.fence.enter()).toBeNull();
  await expect(q.prepare(binding)).rejects.toThrow(
    /previous update preparation is still settling/i,
  );
  finish();
  await vi.advanceTimersByTimeAsync(0);
  expect(f.options.stop).not.toHaveBeenCalled();
  expect(release).toHaveBeenCalledOnce();
  expect(f.fence.enter()).not.toBeNull();
});

it("outside interrupt invalidates preparation immediately without admitting work during a cancellation", async () => {
  const f = fixture();
  let finish!: () => void;
  let started!: () => void;
  const entered = new Promise<void>((resolve) => (started = resolve));
  const q = createUpdateQuiescence({
    ...f.options,
    prepareDaemon: async (assertCurrent) => {
      assertCurrent();
      started();
      await new Promise<void>((resolve) => (finish = resolve));
      assertCurrent();
    },
  });
  const pending = expect(q.prepare(binding)).rejects.toThrow("Stale");
  await entered;
  f.fence.interrupt();
  expect(f.fence.enter()).toBeNull();
  finish();
  await pending;
  expect(f.fence.enter()).not.toBeNull();
  expect(f.options.stop).not.toHaveBeenCalled();
});

it("does not resume reversible observers after the official shutdown is sealed", async () => {
  const f = fixture();
  const release = vi.fn();
  const q = createUpdateQuiescence({ ...f.options, releaseDaemonPreparation: release });
  const ticket = await q.prepare(binding);
  await q.commit(ticket);
  q.dispose();
  expect(release).not.toHaveBeenCalled();
  expect(f.fence.enter()).toBeNull();
});

it("expires a ready lease and rejects stale commit", async () => {
  vi.useFakeTimers();
  const f = fixture();
  const ticket = await f.lease.prepare(binding);
  await vi.advanceTimersByTimeAsync(101);
  expect(f.fence.enter()).not.toBeNull();
  await expect(f.lease.commit(ticket)).rejects.toThrow("Stale");
});
it("blocks uncovered ingress, unknown safety, pending approvals and provider veto", async () => {
  for (const kind of ["coverage", "approval", "unknown", "veto"]) {
    const f = fixture();
    if (kind === "coverage") f.options.missingIngressCoverage = () => ["scheduler"];
    if (kind === "approval") f.options.blockers = () => ["pending approval"];
    if (kind === "unknown") f.runtime.canStopRuntime = undefined;
    if (kind === "veto") f.runtime.canStopRuntime = async () => false;
    await expect(f.lease.prepare(binding)).rejects.toThrow();
    expect(f.fence.enter()).not.toBeNull();
    expect(f.options.stop).not.toHaveBeenCalled();
  }
});
it("revalidates runtime races and rechecks provider veto at commit", async () => {
  const f = fixture();
  const ticket = await f.lease.prepare(binding);
  f.runtime.canStopRuntime = async () => {
    f.runtime.isEligible = () => false;
    return true;
  };
  await expect(f.lease.commit(ticket)).rejects.toThrow("Runtime safety unknown");
  expect(f.options.stop).not.toHaveBeenCalled();
  expect(f.fence.enter()).not.toBeNull();
});
it("queues only a positively classified runtime settlement, never stops on an unknown proof", async () => {
  const f = fixture();
  Object.assign(f.runtime, { provider: "codex" });
  f.runtime.probeRuntimeStop = vi.fn(async () => "runtime_settling");
  await expect(f.lease.prepare(binding)).rejects.toMatchObject({ reason: "runtime_busy" });
  expect(f.options.stop).not.toHaveBeenCalled();
  f.runtime.probeRuntimeStop = vi.fn(async () => "unknown");
  await expect(f.lease.prepare(binding)).rejects.toThrow("(provider proof absent)");
  expect(f.options.stop).not.toHaveBeenCalled();
});

it("requires exact ticket and commits only terminal-preserving stop", async () => {
  const f = fixture();
  const ticket = await f.lease.prepare(binding);
  await expect(f.lease.commit({ ...ticket, candidateDigest: "b".repeat(64) })).rejects.toThrow();
  await expect(f.lease.commit({ ...ticket, token: "wrong" })).rejects.toThrow();
  await f.lease.commit(ticket);
  expect(f.options.stop).toHaveBeenCalledWith({ keepTerminals: true });
  expect(f.fence.enter()).toBeNull();
  expect(f.runtime.closeIfEligible).not.toHaveBeenCalled();
});
it("times out a hanging provider and reopens admission", async () => {
  vi.useFakeTimers();
  const f = fixture();
  f.runtime.canStopRuntime = () => new Promise(() => {});
  const pending = expect(f.lease.prepare(binding)).rejects.toThrow("timed out");
  await vi.advanceTimersByTimeAsync(101);
  await pending;
  expect(f.fence.enter()).not.toBeNull();
});
it("does not release the fence on uncertain stop failure", async () => {
  const f = fixture();
  const ticket = await f.lease.prepare(binding);
  f.options.stop.mockRejectedValueOnce(new Error("lost acknowledgment"));
  await expect(f.lease.commit(ticket)).rejects.toThrow("lost acknowledgment");
  expect(f.fence.enter()).toBeNull();
  expect(() => f.lease.abort(ticket)).toThrow("reconciled");
});
it("rejects daemon replacement and runtime membership changes", async () => {
  const f = fixture();
  const ticket = await f.lease.prepare(binding);
  f.options.identity = () => "replacement";
  await expect(f.lease.commit(ticket)).rejects.toThrow("Stale");
  expect(f.options.stop).not.toHaveBeenCalled();
  const g = fixture();
  g.runtime.canStopRuntime = async () => {
    g.options.runtimes = () => [];
    return true;
  };
  await expect(g.lease.prepare(binding)).rejects.toThrow("Runtime set changed");
  expect(g.fence.enter()).not.toBeNull();
});
it("rejects simultaneous prepares and double commits", async () => {
  const f = fixture();
  const ticket = await f.lease.prepare(binding);
  await expect(f.lease.prepare(binding)).rejects.toThrow("already pending");
  await f.lease.commit(ticket);
  await expect(f.lease.commit(ticket)).rejects.toThrow("not ready");
  expect(f.options.stop).toHaveBeenCalledTimes(1);
});
it("renderer commit holds the fence, renews within a bound, and abort releases without stop", async () => {
  vi.useFakeTimers();
  const f = fixture();
  let ticket = await f.lease.prepare({ ...binding, mode: "renderer" });
  await f.lease.commit(ticket);
  expect(f.fence.enter()).toBeNull();
  await vi.advanceTimersByTimeAsync(50);
  ticket = f.lease.renew(ticket);
  expect(f.lease.inspect(ticket).phase).toBe("held");
  await vi.advanceTimersByTimeAsync(51);
  expect(f.fence.enter()).toBeNull();
  f.lease.abort(ticket);
  expect(f.fence.enter()).not.toBeNull();
  expect(f.options.stop).not.toHaveBeenCalled();
});
it("external event invalidation prevents commit and renewal but allows safe abort", async () => {
  const f = fixture();
  const ticket = await f.lease.prepare({ ...binding, mode: "renderer" });
  f.fence.invalidate();
  expect(() => f.lease.inspect(ticket)).toThrow("Stale");
  expect(() => f.lease.renew(ticket)).toThrow("Stale");
  await expect(f.lease.commit(ticket)).rejects.toThrow("Stale");
  f.lease.abort(ticket);
  expect(f.fence.enter()).not.toBeNull();
});

it("refuses maintenance with resident runtimes even when safe for renderer updates", async () => {
  const f = fixture();
  const ticket = await f.lease.prepare({ ...binding, mode: "renderer" });
  await f.lease.commit(ticket);
  const detach = vi.fn();
  expect(() => f.lease.runSynchronousMaintenance(ticket, detach)).toThrow("no resident");
  expect(detach).not.toHaveBeenCalled();
  f.lease.abort(ticket);
});
it("refuses maintenance before the renderer lease reaches held phase", async () => {
  const f = fixture();
  f.options.runtimes = () => [];
  const ticket = await f.lease.prepare({ ...binding, mode: "renderer" });
  expect(() => f.lease.runSynchronousMaintenance(ticket, vi.fn())).toThrow("held renderer");
  f.lease.abort(ticket);
});

it("rejects synchronous maintenance when the held lease has expired", async () => {
  vi.useFakeTimers();
  const f = fixture();
  f.options.runtimes = () => [];
  const ticket = await f.lease.prepare({ ...binding, mode: "renderer" });
  await f.lease.commit(ticket);
  await vi.advanceTimersByTimeAsync(101);
  const detach = vi.fn();
  expect(() => f.lease.runSynchronousMaintenance(ticket, detach)).toThrow("Stale");
  expect(detach).not.toHaveBeenCalled();
});

it("allows unclassified sessions without a handle only for renderer replacement", async () => {
  const f = fixture();
  Object.assign(f.runtime, { sessionId: null });
  await expect(f.lease.prepare(binding)).rejects.toThrow("Runtime safety unknown");
  const ticket = await f.lease.prepare({ ...binding, mode: "renderer" });
  await f.lease.commit(ticket);
  expect(f.options.stop).not.toHaveBeenCalled();
  f.lease.abort(ticket);
  f.runtime.canStopRuntime = async () => false;
  await expect(f.lease.prepare({ ...binding, mode: "renderer" })).rejects.toThrow("Runtime veto");
  f.runtime.canStopRuntime = undefined;
  await expect(f.lease.prepare({ ...binding, mode: "renderer" })).rejects.toThrow(
    "Runtime safety unknown",
  );
});

it("commits a proven blank session without a native handle, but keeps provider vetoes", async () => {
  const f = fixture();
  Object.assign(f.runtime, { sessionId: null, isUnstartedForInstalledUpdate: () => true });
  f.runtime.canStopRuntime = async () => false;
  await expect(f.lease.prepare(binding)).rejects.toThrow("Runtime veto");
  f.runtime.canStopRuntime = async () => true;
  const ticket = await f.lease.prepare(binding);
  await f.lease.commit(ticket);
  expect(f.options.stop).toHaveBeenCalledTimes(1);
});

it("rechecks blank eligibility after provider inventory and again before commit", async () => {
  const f = fixture();
  let unstarted = true;
  Object.assign(f.runtime, { sessionId: null, isUnstartedForInstalledUpdate: () => unstarted });
  f.runtime.canStopRuntime = async () => {
    unstarted = false;
    return true;
  };
  await expect(f.lease.prepare(binding)).rejects.toThrow("Runtime set changed");
  unstarted = true;
  f.runtime.canStopRuntime = async () => true;
  const ticket = await f.lease.prepare(binding);
  unstarted = false;
  await expect(f.lease.commit(ticket)).rejects.toThrow("no resumable handle");
  expect(f.options.stop).not.toHaveBeenCalled();
});

it("official shutdown sealing survives lease dispose, expiry and activity interruption", async () => {
  vi.useFakeTimers();
  const f = fixture();
  await f.lease.prepare(binding);
  f.fence.sealForShutdown();
  f.lease.dispose();
  f.fence.interrupt();
  f.fence.open();
  await vi.advanceTimersByTimeAsync(1000);
  expect(f.fence.enter()).toBeNull();
  expect(() => f.fence.assertOpen()).toThrow("update_in_progress");
});
it("shutdown sealing preserves already admitted work accounting", () => {
  const fence = new UpdateAdmissionFence();
  const leave = fence.enter()!;
  fence.sealForShutdown();
  expect(fence.pending).toBe(1);
  expect(fence.enter()).toBeNull();
  leave();
  expect(fence.pending).toBe(0);
  fence.interrupt();
  expect(fence.enter()).toBeNull();
});

it("durable daemon handoff keeps ingress sealed until official stop", async () => {
  const f = fixture();
  const ticket = await f.lease.prepare(binding);
  const events: string[] = [];
  f.options.stop.mockImplementation(async () => {
    events.push("stop");
    expect(f.fence.enter()).toBeNull();
  });
  await f.lease.commitToShutdown(ticket, async () => {
    expect(f.fence.enter()).toBeNull();
    events.push("persist");
  });
  expect(events).toEqual(["persist", "stop"]);
  f.lease.dispose();
  expect(f.fence.enter()).toBeNull();
});
it("failed durable hold never stops or reopens admission", async () => {
  const f = fixture();
  const ticket = await f.lease.prepare(binding);
  await expect(
    f.lease.commitToShutdown(ticket, async () => {
      throw Error("fsync failed");
    }),
  ).rejects.toThrow("fsync failed");
  f.lease.dispose();
  f.fence.interrupt();
  expect(f.options.stop).not.toHaveBeenCalled();
  expect(f.fence.enter()).toBeNull();
});
it("activity changing during durable persistence prevents stop and stays fenced", async () => {
  const f = fixture();
  const ticket = await f.lease.prepare(binding);
  await expect(
    f.lease.commitToShutdown(ticket, async () => {
      f.fence.interrupt();
    }),
  ).rejects.toThrow("Stale");
  expect(f.options.stop).not.toHaveBeenCalled();
  expect(f.fence.enter()).toBeNull();
});

it("defers a known active foreground of a resumable session before probing or stopping", async () => {
  const f = fixture();
  let foreground = true;
  f.runtime.isEligible = () => !foreground;
  f.runtime.isBusyForeground = () => foreground;
  await expect(f.lease.prepare(binding)).rejects.toMatchObject({ reason: "foreground_turn" });
  expect(f.runtime.canStopRuntime).not.toHaveBeenCalled();
  expect(f.options.stop).not.toHaveBeenCalled();
  const admit = f.fence.enter();
  expect(admit).not.toBeNull();
  admit?.();
  foreground = false;
  const ticket = await f.lease.prepare(binding);
  await f.lease.commit(ticket);
  expect(f.options.stop).toHaveBeenCalledOnce();
});

it("does not classify unverified or unknown runtime eligibility as a waitable foreground", async () => {
  const f = fixture();
  f.runtime.canStopRuntime = undefined;
  f.runtime.isEligible = () => false;
  f.runtime.isBusyForeground = () => true;
  await expect(f.lease.prepare(binding)).rejects.toThrow("Runtime safety unknown");
  f.runtime.canStopRuntime = async () => true;
  f.runtime.isBusyForeground = () => false;
  await expect(f.lease.prepare(binding)).rejects.toThrow("Runtime safety unknown");
  expect(f.options.stop).not.toHaveBeenCalled();
});

it("queues a positively evidenced Codex command, but not unknown; rechecks full prepare after clear", async () => {
  const f = fixture();
  Object.assign(f.runtime, { provider: "codex" });
  const probe = vi
    .fn<NonNullable<RuntimeCleanupCandidate["probeRuntimeStop"]>>()
    .mockResolvedValueOnce("codex_background_command")
    .mockResolvedValueOnce("unknown")
    .mockResolvedValue("ready");
  f.runtime.probeRuntimeStop = probe;
  await expect(f.lease.prepare(binding)).rejects.toMatchObject({
    reason: "codex_background_command",
  });
  await expect(f.lease.prepare(binding)).rejects.toThrow("Runtime safety unknown");
  expect(f.options.stop).not.toHaveBeenCalled();
  const ticket = await f.lease.prepare(binding);
  await f.lease.commit(ticket);
  expect(probe).toHaveBeenCalledTimes(4);
  expect(f.runtime.canStopRuntime).not.toHaveBeenCalled();
  expect(f.options.stop).toHaveBeenCalledExactlyOnceWith({ keepTerminals: true });
});

it("waits for positively identified approval without approving or stopping the agent", async () => {
  const f = fixture();
  let approval = true;
  f.runtime.isEligible = () => !approval;
  f.runtime.isAwaitingApproval = () => approval;
  await expect(f.lease.prepare(binding)).rejects.toMatchObject({ reason: "approval_pending" });
  expect(f.runtime.canStopRuntime).not.toHaveBeenCalled();
  expect(f.options.stop).not.toHaveBeenCalled();
  approval = false;
  const ticket = await f.lease.prepare(binding);
  f.lease.abort(ticket);
});

it("never trusts an approval marker on a runtime without resumable stop capability", async () => {
  const f = fixture();
  f.runtime.isEligible = () => false;
  f.runtime.isAwaitingApproval = () => true;
  f.runtime.canStopRuntime = undefined;
  await expect(f.lease.prepare(binding)).rejects.toThrow("Runtime safety unknown");
  expect(f.options.stop).not.toHaveBeenCalled();
});

it("allows host stopping only under an exclusive preparation fence, never open or shutdown admission", () => {
  const fence = new UpdateAdmissionFence();
  expect(() => fence.assertUpdatePreparation()).toThrow("not exclusively held");
  const leave = fence.enter()!;
  fence.close();
  expect(() => fence.assertUpdatePreparation()).toThrow("not exclusively held");
  leave();
  expect(() => fence.assertUpdatePreparation()).not.toThrow();
  expect(fence.enter()).toBeNull();
  fence.sealForShutdown();
  expect(() => fence.assertUpdatePreparation()).toThrow("not exclusively held");
});

it("accepts restart-certified replies only for daemon replacement without widening idle collection", async () => {
  const f = fixture();
  Object.assign(f.runtime, { provider: "codex" });
  f.runtime.isEligible = () => false;
  f.runtime.hasPendingApproval = () => true;
  let certified = true;
  f.runtime.isEligibleForInstalledUpdate = () => certified;
  f.runtime.probeRuntimeStop = async () => "ready";
  await expect(f.lease.prepare({ ...binding, mode: "renderer" })).rejects.toThrow(
    "runtime not idle",
  );
  const ticket = await f.lease.prepare(binding);
  certified = false;
  await expect(f.lease.commit(ticket)).rejects.toMatchObject({ reason: "approval_pending" });
  expect(f.options.stop).not.toHaveBeenCalled();
  certified = true;
  const next = await f.lease.prepare(binding);
  await f.lease.commit(next);
  expect(f.options.stop).toHaveBeenCalledOnce();
  expect(f.runtime.isEligible()).toBe(false);
});

it("surfaces a native approval found only by the fresh provider probe", async () => {
  const f = fixture();
  Object.assign(f.runtime, { provider: "codex" });
  f.runtime.probeRuntimeStop = async () => "approval_pending";
  await expect(f.lease.prepare(binding)).rejects.toMatchObject({
    message: expect.stringContaining("cannot carry across restart"),
    reason: "approval_pending",
  });
  expect(f.options.stop).not.toHaveBeenCalled();
});
