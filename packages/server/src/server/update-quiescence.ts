import { randomUUID } from "node:crypto";
import type { RuntimeCleanupCandidate } from "./agent/idle-runtime-cleanup/index.js";

/** A local-only primitive, deliberately NOT registered on the session protocol.
 * Wiring a transport is unsafe until every admission source uses this fence.
 */
export interface UpdateBinding {
  mode: "renderer" | "daemon";
  daemonIdentity: string;
  candidateDigest: string;
}
export interface UpdateTicket extends UpdateBinding {
  token: string;
  expiresAt: number;
  epoch: number;
}
export class UpdateBlocked extends Error {}

/** Known provider busy/safety veto during an otherwise scoped update probe. */
export class UpdateRuntimeVeto extends UpdateBlocked {
  constructor(
    message: string,
    readonly reason:
      | "runtime_busy"
      | "foreground_turn"
      | "approval_pending"
      | "codex_background_command" = "runtime_busy",
  ) {
    super(message);
  }
}

function knownRuntimeWait(mode: UpdateBinding["mode"], runtime: RuntimeCleanupCandidate) {
  if (mode !== "daemon") return null;
  if (runtime.hasPendingApproval?.() || runtime.isAwaitingApproval?.()) return "approval_pending";
  if (runtime.isBusyForeground?.()) return "foreground_turn";
  return null;
}

/** Callers must retain/retry durable deliveries when admission returns null. */
export class UpdateAdmissionFence {
  private fenced = false;
  private shuttingDown = false;
  private preparationHeld = false;
  private reopenRequested = false;
  private active = 0;
  private revision = 0;
  get epoch(): number {
    return this.revision;
  }
  invalidate(): void {
    this.revision++;
  }
  interrupt(): void {
    this.invalidate();
    this.open();
  }
  assertOpen(): void {
    if (this.fenced) throw new UpdateBlocked("update_in_progress");
  }
  /** Host-only stopping lane: no new work, no pending admission, and not shutdown commit. */
  assertUpdatePreparation(): void {
    if (!this.fenced || this.shuttingDown || this.active)
      throw new UpdateBlocked("Verified update preparation fence is not exclusively held");
  }
  enter(): (() => void) | null {
    if (this.fenced) return null;
    this.active++;
    this.revision++;
    let released = false;
    return () => {
      if (!released) this.active--;
      released = true;
    };
  }
  get pending(): number {
    return this.active;
  }
  close(): void {
    this.fenced = true;
    this.reopenRequested = false;
  }
  open(): void {
    if (this.shuttingDown) return;
    if (this.preparationHeld) {
      this.reopenRequested = true;
      return;
    }
    this.fenced = false;
    this.reopenRequested = false;
  }
  /** A revocation may invalidate running preparation, but cannot admit new work
   * while an already dispatched graceful cancellation is still unwinding. */
  holdUpdatePreparation(): () => void {
    this.assertUpdatePreparation();
    if (this.preparationHeld) throw new UpdateBlocked("Update preparation is already held");
    this.preparationHeld = true;
    let released = false;
    return () => {
      if (released) return;
      released = true;
      this.preparationHeld = false;
      if (this.reopenRequested) this.open();
    };
  }
  /** Irreversible for this process. Lease expiry, abort, plugin events and dispose
   * must never reopen admission once official graceful shutdown has begun. */
  sealForShutdown(): void {
    this.shuttingDown = true;
    this.fenced = true;
  }
}

export interface UpdateQuiescenceOptions {
  identity(): string;
  fence: UpdateAdmissionFence;
  /** Must include all live runtimes, including internal/provider subagents. */
  runtimes(): readonly RuntimeCleanupCandidate[];
  /** Nonempty until every ingress is reversibly fenced and preserves rejected work. */
  missingIngressCoverage(): readonly string[];
  /** Read-only checks for approvals, lifecycle/event tails and durable deliveries. */
  blockers(mode: UpdateBinding["mode"]): readonly string[];
  /** Runs only for a verified installed daemon replacement while exclusive admission is fenced. */
  prepareDaemon?(assertCurrent: () => void, ticket: UpdateTicket): Promise<void>;
  /** Resume reversible daemon preparation only on precommit abort, rejection or expiry. */
  releaseDaemonPreparation?(): void;
  /** Supported graceful lifecycle stop only. Never signal or force-kill. */
  stop(options: { keepTerminals: true }): Promise<void>;
  ttlMs?: number;
}

export function createUpdateQuiescence(options: UpdateQuiescenceOptions) {
  const ttl = options.ttlMs ?? 15_000;
  if (!Number.isFinite(ttl) || ttl < 1 || ttl > 60_000) throw new Error("Invalid lease TTL");
  let lease: UpdateTicket | null = null;
  let phase: "preparing" | "ready" | "held" | "committing" | null = null;
  let startedAt = 0;
  let timer: ReturnType<typeof setTimeout> | undefined;
  let prepareDaemonInFlight: Promise<void> | undefined;
  let cancelPreparation: (() => void) | undefined;
  let releaseAfterPreparation: (() => void) | undefined;
  function release() {
    clearTimeout(timer);
    const reversibleDaemon = lease?.mode === "daemon" && phase !== "committing";
    lease = null;
    phase = null;
    const reopen = () => {
      options.fence.open();
      if (reversibleDaemon) options.releaseDaemonPreparation?.();
    };
    if (prepareDaemonInFlight) {
      // Expiry invalidates the plan immediately, but an already dispatched
      // cancellation must settle before ordinary work can start again.
      releaseAfterPreparation ??= reopen;
    } else {
      reopen();
    }
    const cancel = cancelPreparation;
    cancelPreparation = undefined;
    cancel?.();
  }
  function validate(ticket: UpdateTicket, allowInvalidated = false) {
    if (
      !lease ||
      ticket.token !== lease.token ||
      ticket.mode !== lease.mode ||
      ticket.epoch !== lease.epoch ||
      (!allowInvalidated && options.fence.epoch !== lease.epoch) ||
      ticket.daemonIdentity !== lease.daemonIdentity ||
      ticket.candidateDigest !== lease.candidateDigest ||
      ticket.expiresAt !== lease.expiresAt ||
      options.identity() !== lease.daemonIdentity ||
      Date.now() >= lease.expiresAt
    ) {
      throw new UpdateBlocked("Stale or mismatched update lease");
    }
  }
  function check(mode: UpdateBinding["mode"]) {
    const missing = options.missingIngressCoverage();
    const blockers = options.blockers(mode);
    if (missing.length || blockers.length || options.fence.pending) {
      throw new UpdateBlocked(
        `Update not quiescent: ${[
          ...missing,
          ...blockers,
          ...(options.fence.pending ? ["admitted work pending"] : []),
        ].join(", ")}`,
      );
    }
  }
  async function probe(ticket: UpdateTicket) {
    validate(ticket);
    check(ticket.mode);
    const isEligible = (runtime: RuntimeCleanupCandidate) =>
      ticket.mode === "daemon" && runtime.isEligibleForInstalledUpdate
        ? runtime.isEligibleForInstalledUpdate()
        : runtime.isEligible();
    const approvalPending = (agentId: string) =>
      new UpdateRuntimeVeto(
        `Session ${agentId} has a pending approval this provider cannot carry across restart. No approval was granted.`,
        "approval_pending",
      );
    const hasDaemonContinuation = async (runtime: RuntimeCleanupCandidate) =>
      ticket.mode === "renderer" ||
      Boolean(runtime.sessionId) ||
      (await runtime.isUnstartedForInstalledUpdate?.()) === true;
    const before = options.runtimes();
    for (const runtime of before) {
      // A never-started conversation has a Paseo registration but no native
      // conversation to resume. It still needs positive provider stop proof.
      if (!(await hasDaemonContinuation(runtime)))
        throw new UpdateBlocked(`Runtime safety unknown: ${runtime.agentId} (no resumable handle)`);
      if (!runtime.canStopRuntime)
        throw new UpdateBlocked(`Runtime safety unknown: ${runtime.agentId} (no provider probe)`);
      if (!isEligible(runtime)) {
        const waiting = knownRuntimeWait(ticket.mode, runtime);
        if (waiting === "approval_pending") throw approvalPending(runtime.agentId);
        if (waiting)
          throw new UpdateRuntimeVeto(
            "An agent foreground is still active or awaiting approval",
            waiting,
          );
        throw new UpdateBlocked(`Runtime safety unknown: ${runtime.agentId} (runtime not idle)`);
      }
      // Expiry revokes the fence even when a provider probe never resolves.
      let probeTimer: ReturnType<typeof setTimeout> | undefined;
      const result = await Promise.race([
        ticket.mode === "daemon" && runtime.provider === "codex" && runtime.probeRuntimeStop
          ? runtime.probeRuntimeStop()
          : runtime.canStopRuntime(),
        new Promise<never>((_, reject) => {
          probeTimer = setTimeout(
            () => reject(new UpdateBlocked("Provider probe timed out")),
            Math.max(0, ticket.expiresAt - Date.now()),
          );
          probeTimer.unref();
        }),
      ]).finally(() => clearTimeout(probeTimer));
      validate(ticket);
      if (result === "unknown")
        throw new UpdateBlocked(
          `Runtime safety unknown: ${runtime.agentId} (provider proof absent)`,
        );
      if (!isEligible(runtime))
        throw new UpdateBlocked(`Runtime safety unknown: ${runtime.agentId} (runtime changed)`);
      if (result === "approval_pending") throw approvalPending(runtime.agentId);
      if (result === "runtime_settling")
        throw new UpdateRuntimeVeto("An idle Codex runtime still has readback in flight");
      if (result === "codex_background_command")
        throw new UpdateRuntimeVeto(
          "A Codex background command cannot be preserved across the update",
          "codex_background_command",
        );
      if (result !== true && result !== "ready")
        throw new UpdateRuntimeVeto(`Runtime veto: ${runtime.agentId}`);
    }
    check(ticket.mode);
    validate(ticket);
    const after = options.runtimes();
    if (after.length !== before.length)
      throw new UpdateBlocked("Runtime set changed during probe");
    for (const runtime of before) {
      const next = after.find((candidate) =>
        candidate.identity === runtime.identity &&
        candidate.agentId === runtime.agentId &&
        (ticket.mode === "renderer" || candidate.sessionId === runtime.sessionId),
      );
      if (!next || !(await hasDaemonContinuation(runtime)) ||
          !(await hasDaemonContinuation(next)) || !isEligible(runtime) || !isEligible(next))
        throw new UpdateBlocked("Runtime set changed during probe");
    }
    // An async blank-session lookup is not a lease extension. Recheck before commit.
    validate(ticket);
    check(ticket.mode);
    const final = options.runtimes();
    if (final.length !== after.length || after.some((runtime) =>
      !final.some((next) =>
        next.identity === runtime.identity &&
        next.agentId === runtime.agentId &&
        (ticket.mode === "renderer" || next.sessionId === runtime.sessionId) &&
        isEligible(next),
      )
    )) throw new UpdateBlocked("Runtime set changed during probe");
  }
  async function commit(ticket: UpdateTicket, persistApprovedHold?: () => Promise<void>) {
    validate(ticket);
    if (phase !== "ready") throw new UpdateBlocked("Lease not ready");
    phase = "preparing";
    try {
      await probe(ticket);
    } catch (error) {
      if (lease?.token === ticket.token) release();
      throw error;
    }
    if (ticket.mode === "renderer") {
      phase = "held";
      return { ...lease! };
    }
    phase = "committing";
    clearTimeout(timer);
    options.fence.sealForShutdown();
    // A persisted update intent may now exist. Any failure must remain fenced;
    // only scoped recovery can reconcile it, not TTL expiry or renderer abort.
    if (persistApprovedHold) {
      await persistApprovedHold();
      await probe(ticket);
    }
    await options.stop({ keepTerminals: true });
  }
  return {
    dispose() {
      release();
    },
    async prepare(binding: UpdateBinding): Promise<UpdateTicket> {
      if (lease) throw new UpdateBlocked("Update already pending");
      if (prepareDaemonInFlight)
        throw new UpdateRuntimeVeto("Previous update preparation is still settling");
      if (
        !["renderer", "daemon"].includes(binding.mode) ||
        binding.daemonIdentity !== options.identity() ||
        !/^[a-f0-9]{64}$/.test(binding.candidateDigest)
      ) {
        throw new UpdateBlocked("Invalid update binding");
      }
      startedAt = Date.now();
      const ticket = {
        ...binding,
        token: randomUUID(),
        epoch: options.fence.epoch,
        expiresAt: Date.now() + ttl,
      };
      lease = ticket;
      phase = "preparing";
      options.fence.close();
      timer = setTimeout(release, ttl);
      timer.unref();
      try {
        if (ticket.mode === "daemon" && options.prepareDaemon) {
          const prepareDaemon = options.prepareDaemon;
          const releaseHold = options.fence.holdUpdatePreparation();
          const canceled = new Promise<never>((_resolve, reject) => {
            cancelPreparation = () => reject(new UpdateBlocked("Update preparation expired"));
          });
          const task = Promise.resolve().then(() =>
            prepareDaemon(() => {
              validate(ticket);
              options.fence.assertUpdatePreparation();
            }, ticket),
          );
          prepareDaemonInFlight = task;
          const settled = () => {
            if (prepareDaemonInFlight !== task) return;
            const reopen = releaseAfterPreparation;
            releaseAfterPreparation = undefined;
            releaseHold();
            prepareDaemonInFlight = undefined;
            reopen?.();
          };
          void task.then(settled, settled);
          await Promise.race([task, canceled]);
          cancelPreparation = undefined;
          validate(ticket);
        }
        await probe(ticket);
        phase = "ready";
        return { ...ticket };
      } catch (error) {
        if (lease === ticket) release();
        throw error;
      }
    },
    inspect(ticket: UpdateTicket) {
      validate(ticket);
      check(ticket.mode);
      return { ...lease!, phase };
    },
    renew(ticket: UpdateTicket) {
      validate(ticket);
      check(ticket.mode);
      if (phase !== "ready" && phase !== "held") throw new UpdateBlocked("Lease not renewable");
      const expiresAt = Math.min(Date.now() + ttl, startedAt + 600_000);
      if (expiresAt <= Date.now()) throw new UpdateBlocked("Maximum lease duration reached");
      lease = { ...lease!, expiresAt };
      clearTimeout(timer);
      timer = setTimeout(release, expiresAt - Date.now());
      timer.unref();
      return { ...lease };
    },
    /** Final same-event-loop boundary for short synchronous filesystem detach only.
     * Never pass async work here: admission may reopen immediately after return.
     */
    runSynchronousMaintenance<T>(ticket: UpdateTicket, operation: () => T): T {
      validate(ticket);
      check(ticket.mode);
      if (ticket.mode !== "renderer" || phase !== "held")
        throw new UpdateBlocked("Maintenance requires a held renderer lease");
      if (options.runtimes().length)
        throw new UpdateBlocked("Maintenance requires no resident agent runtimes");
      return operation();
    },
    abort(ticket: UpdateTicket) {
      validate(ticket, true);
      if (phase === "committing") throw new UpdateBlocked("Commit outcome must be reconciled");
      release();
    },
    async commitToShutdown(ticket: UpdateTicket, persistApprovedHold: () => Promise<void>) {
      if (ticket.mode !== "daemon") throw new UpdateBlocked("Daemon lease required");
      return commit(ticket, persistApprovedHold);
    },
    commit,
  };
}
