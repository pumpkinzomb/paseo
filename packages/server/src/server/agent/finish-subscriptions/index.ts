import {
  UpdateBlocked,
  UpdateRuntimeVeto,
  type UpdateAdmissionFence,
} from "../../update-quiescence.js";
import { setTimeout as pause } from "node:timers/promises";
import { HostObservationError } from "../host-operations/index.js";
import { randomUUID } from "node:crypto";
import type { Logger } from "pino";
import type { FinishObservationResult } from "./internal/observation-buffer.js";
import type { AgentMessageDelivery } from "../agent-messages/index.js";
import { getParentAddressFromLabels } from "@getpaseo/protocol/agent-labels";
import {
  FINISH_NOTIFICATION_MESSAGE_LIMIT,
  formatFinishNotificationBody,
  finishNotificationEvents,
  type FinishNotificationReason,
} from "./internal/notification.js";
export { createJsonFinishSubscriptionStore } from "./internal/json-store.js";

export interface FinishSubscription {
  id: string;
  callerAgentId: string;
  childAgentId: string;
  serverId?: string;
  /** Creation subscriptions stop reporting after the child is detached. */
  requireParentOwnership?: boolean;
  /** Optional progress carried across an installed daemon replacement. */
  checkpoint?: FinishWatchCheckpoint;
}
export interface FinishWatchOutcome {
  reason: FinishNotificationReason;
  title: string;
  lastMessage: string | null;
  parentOwned?: boolean;
  requests: { id: string; name: string }[];
}
export interface FinishWatchCheckpoint {
  pending?: FinishWatchOutcome;
  acknowledged?: true;
  acknowledgedRecordIds?: string[];
  permissions: string[];
}
export interface FinishSubscriptionStore {
  list(): Promise<FinishSubscription[]>;
  put(subscription: FinishSubscription): Promise<void>;
  remove(id: string): Promise<void>;
  /** Persist the exact captured IDs as one mutation where supported. */
  removeMany?(ids: readonly string[]): Promise<void>;
}
export interface FinishObservationSession {
  next(): Promise<FinishObservationResult>;
  close(): Promise<void>;
}
export interface FinishObservation {
  open(subscription: FinishSubscription, signal: AbortSignal): Promise<FinishObservationSession>;
}
interface Dependencies extends FinishObservation {
  updateAdmission?: UpdateAdmissionFence;
  store: FinishSubscriptionStore;
  messages(): AgentMessageDelivery;
  callerIsActive(agentId: string): Promise<boolean>;
  serverId: string;
  logger: Logger;
  retryDelayMs?: number;
}
export interface FinishRegistration {
  /** The prompt was accepted. Replaces preceding registrations for this pair. */
  accept(): void;
  /** Rejected dispatch preserves preceding registrations. */
  reject(): Promise<void>;
}
export interface FinishSubscriptions {
  getUpdateBlockers(mode?: "renderer" | "daemon"): string[];
  start(): Promise<void>;
  /** Only the installed daemon update lane may park durable observers. */
  prepareForInstalledUpdate(): Promise<void>;
  /** Reversible lease release resumes the original watchers on this process. */
  resumeAfterInstalledUpdateAbort(): void;
  /** Pending notification intent, including registration, recovery and unacknowledged delivery. */
  hasPendingForCaller(agentId: string): boolean;
  hasPendingForAgent(agentId: string): boolean;
  register(
    input: Omit<FinishSubscription, "id">,
    pendingDispatch?: boolean,
  ): Promise<FinishRegistration>;
  close(): Promise<void>;
}
interface Watch {
  records: FinishSubscription[];
  controller: AbortController;
  decision: Promise<boolean>;
  decide(accepted: boolean): void;
  pending: boolean;
  delivering: boolean;
  outcome?: FinishWatchOutcome;
  acknowledged: boolean;
  permissions: Set<string>;
  lastCheckpoint?: string;
  checkpointRecordId?: string;
  task?: Promise<void>;
}
function key(record: FinishSubscription): string {
  return JSON.stringify([record.callerAgentId, record.childAgentId, record.serverId]);
}

/** Owns durable intent, live observation, supersession, and dispatch acknowledgment. */
export function createFinishSubscriptions(deps: Dependencies): FinishSubscriptions {
  function assertUpdateOpen(): void {
    deps.updateAdmission?.assertOpen();
  }
  const tasks = new Set<Promise<void>>();
  const watches = new Map<string, Set<Watch>>();
  let closed = false;
  let recovering = true;
  let updating: { resume: () => void; untilResumed: Promise<void>; ready: boolean } | undefined;
  function assertWatchWritesOpen() {
    if (updating) throw new UpdateBlocked("update_in_progress");
    assertUpdateOpen();
  }
  const registering = new Map<string, number>();
  let mutations = Promise.resolve();
  let pendingMutations = 0;
  function serialize<T>(action: () => Promise<T>): Promise<T> {
    pendingMutations++;
    const result = mutations.then(action).finally(() => {
      pendingMutations--;
    });
    mutations = result.then(
      () => undefined,
      () => undefined,
    );
    return result;
  }
  function attach(records: FinishSubscription[], pending: boolean): Watch {
    let decide!: Watch["decide"];
    const decision = new Promise<boolean>((resolve) => {
      decide = resolve;
    });
    // A checkpoint only exists on its watch's first intent. Recover the newest
    // durable copy before coalescing any predecessor/candidate duplicates.
    const savedRecord = records.findLast((record) => record.checkpoint);
    const saved = savedRecord?.checkpoint;
    const watch: Watch = {
      records,
      controller: new AbortController(),
      pending,
      decision,
      decide,
      delivering: false,
      outcome: saved?.pending,
      acknowledged: saved?.acknowledged === true,
      permissions: new Set(saved?.permissions),
      lastCheckpoint: saved && JSON.stringify(saved),
      checkpointRecordId: savedRecord?.id,
    };
    const group = watches.get(key(records[0]!)) ?? new Set<Watch>();
    group.add(watch);
    watches.set(key(records[0]!), group);
    if (!pending) decide(true);
    watch.task = run(watch, group).catch((error) =>
      deps.logger.error({ err: error }, "Finish subscription failed"),
    );
    tasks.add(watch.task);
    void watch.task.then(() => tasks.delete(watch.task!));
    return watch;
  }
  function stop(watch: Watch, group: Set<Watch>): void {
    watch.controller.abort();
    watch.decide(false);
    group.delete(watch);
    if (!group.size && watches.get(key(watch.records[0]!)) === group)
      watches.delete(key(watch.records[0]!));
  }
  async function checkpoint(watch: Watch, group: Set<Watch>): Promise<void> {
    await serialize(async () => {
      if (!group.has(watch)) return;
      const progress: FinishWatchCheckpoint = {
        ...(watch.outcome
          ? {
              pending: {
                reason: watch.outcome.reason,
                title: watch.outcome.title,
                lastMessage:
                  watch.outcome.lastMessage?.trim().slice(0, FINISH_NOTIFICATION_MESSAGE_LIMIT) ??
                  null,
                parentOwned: watch.outcome.parentOwned,
                requests: watch.outcome.requests.map(({ id, name }) => ({ id, name })),
              },
            }
          : {}),
        ...(watch.acknowledged
          ? {
              acknowledged: true,
              acknowledgedRecordIds: watch.records.map(({ id }) => id).sort(),
            }
          : {}),
        permissions: [...watch.permissions],
      };
      const desired = JSON.stringify(progress);
      if (desired === watch.lastCheckpoint) return;
      if (!watch.lastCheckpoint && !watch.outcome && !watch.acknowledged && !watch.permissions.size)
        return;
      const record =
        watch.records.find(({ id }) => id === watch.checkpointRecordId) ?? watch.records[0]!;
      await deps.store.put({ ...record, checkpoint: progress });
      watch.lastCheckpoint = desired;
      watch.checkpointRecordId = record.id;
    });
  }
  async function park(watch: Watch, group: Set<Watch>): Promise<void> {
    const update = updating;
    if (!update) return;
    await checkpoint(watch, group);
    await abortable(update.untilResumed, watch.controller.signal);
  }
  async function remove(watch: Watch): Promise<void> {
    // Only IDs captured by this observer are eligible; newer registrations survive.
    const ids = watch.records.map(({ id }) => id);
    if (ids.length > 1 && deps.store.removeMany) return deps.store.removeMany(ids);
    // A non-transactional injected store must keep its durable ack until all
    // other records are gone, regardless of the order loaded at startup.
    const owner = watch.checkpointRecordId;
    for (const id of ids) if (id !== owner) await deps.store.remove(id);
    if (owner) await deps.store.remove(owner);
  }
  async function delay(signal: AbortSignal, attempt: number): Promise<void> {
    try {
      await pause(
        Math.min((deps.retryDelayMs ?? 1000) * 2 ** Math.min(attempt, 3), 5000),
        undefined,
        { signal },
      );
    } catch (error) {
      if (!signal.aborted) throw error;
    }
  }
  async function abortable<T>(operation: Promise<T>, signal: AbortSignal): Promise<T> {
    let abort!: () => void;
    const cancellation = new Promise<never>((_resolve, reject) => {
      abort = () => reject(signal.reason);
      if (signal.aborted) abort();
      else signal.addEventListener("abort", abort, { once: true });
    });
    try {
      return await Promise.race([operation, cancellation]);
    } finally {
      signal.removeEventListener("abort", abort);
    }
  }
  async function decisions(group: Set<Watch>): Promise<void> {
    // New candidates may arrive while an older dispatch decision is pending.
    while (true) {
      if (closed) return;
      const pending = [...group].filter((watch) => watch.pending);
      if (!pending.length) return;
      await Promise.all(pending.map((watch) => watch.decision));
    }
  }
  async function suppressed(
    record: FinishSubscription,
    result?: FinishWatchOutcome,
  ): Promise<boolean> {
    if (!(await deps.callerIsActive(record.callerAgentId))) return true;
    return Boolean(record.requireParentOwnership && result?.parentOwned === false);
  }

  function projectOutcome(
    record: FinishSubscription,
    result: FinishObservationResult,
  ): FinishWatchOutcome {
    const parent = result.final
      ? getParentAddressFromLabels(result.final.labels, record.serverId ?? deps.serverId)
      : null;
    return {
      reason: reasonFor(result),
      title: result.final?.title ?? record.childAgentId,
      lastMessage: result.lastMessage,
      parentOwned: result.final
        ? parent?.agentId === record.callerAgentId && parent.serverId === deps.serverId
        : undefined,
      // Rich live permissions remain available in memory; the checkpoint
      // deliberately copies only identifiers and names from these objects.
      requests: result.final?.pendingPermissions ?? [],
    };
  }
  function reasonFor(result: FinishObservationResult): FinishNotificationReason {
    if (result.reason === "host unreachable" || result.reason === "host removed")
      return result.reason;
    if (!result.final) return "is unavailable";
    if (result.final.status === "closed") return "was closed";
    if (result.status === "error") return "errored";
    if (result.status === "permission") return "needs permission";
    return result.reason ?? "finished";
  }
  async function deliver(
    record: FinishSubscription,
    result: FinishWatchOutcome,
    permissions: Set<string>,
    signal: AbortSignal,
  ): Promise<boolean> {
    assertWatchWritesOpen();
    const requests = result.requests;
    const reason = result.reason;
    for (const id of permissions)
      if (!requests.some((request) => request.id === id)) permissions.delete(id);
    const acknowledgments: Promise<unknown>[] = [];
    for (const request of reason === "needs permission" ? requests : [undefined]) {
      if (signal.aborted) return false;
      if (request && permissions.has(request.id)) continue;
      const title = result.title;
      const receipt = deps.messages().enqueue({
        recipientId: record.callerAgentId,
        prompt: formatFinishNotificationBody({
          childAgentId: record.childAgentId,
          serverId: record.serverId ?? deps.serverId,
          remote: !!record.serverId && record.serverId !== deps.serverId,
          title,
          reason,
          lastAssistantMessage: result.lastMessage,
          permissionRequest: request,
        }),
        source: {
          kind: "agent-notification",
          agentId: record.childAgentId,
          serverId: record.serverId ?? deps.serverId,
          title,
          event: finishNotificationEvents[reason],
          ...(reason === "needs permission" && request ? { permissionRequestId: request.id } : {}),
        },
        activeTurnBehavior: "steer",
        unarchive: false,
      });
      acknowledgments.push(
        receipt.dispatched.then(() => {
          if (request) permissions.add(request.id);
          return undefined;
        }),
      );
    }
    const settled = await abortable(Promise.allSettled(acknowledgments), signal);
    const failure = settled.find((item) => item.status === "rejected");
    if (failure?.status === "rejected") throw failure.reason;
    if (signal.aborted) return false;
    if (reason !== "needs permission") return true;
    return false;
  }
  async function dispatchOutcome(
    watch: Watch,
    record: FinishSubscription,
    outcome: FinishWatchOutcome,
  ): Promise<void> {
    watch.delivering = true;
    try {
      watch.acknowledged = await deliver(
        record,
        outcome,
        watch.permissions,
        watch.controller.signal,
      );
    } finally {
      watch.delivering = false;
    }
  }

  async function retireWatch(watch: Watch, group: Set<Watch>): Promise<"done"> {
    if (watch.acknowledged) await checkpoint(watch, group);
    await serialize(() => remove(watch));
    stop(watch, group);
    return "done";
  }

  async function watchStep(
    watch: Watch,
    group: Set<Watch>,
    record: FinishSubscription,
    observeNext: () => Promise<FinishObservationResult | undefined>,
  ): Promise<"done" | "again" | "retry"> {
    const signal = watch.controller.signal;
    if (updating) {
      await park(watch, group);
      return "again";
    }
    assertWatchWritesOpen();
    if (await suppressed(record)) {
      assertWatchWritesOpen();
      return retireWatch(watch, group);
    }
    if (!watch.outcome && !watch.acknowledged) {
      const observed = await observeNext();
      if (observed) watch.outcome = projectOutcome(record, observed);
      if (watch.outcome && updating) {
        // A paused observer may still capture a finite terminal event.
        // Retain it durably; any outstanding lease must prove quiescence again.
        deps.updateAdmission?.invalidate();
        await park(watch, group);
        return "again";
      }
    }
    if (!watch.outcome && !watch.acknowledged) return "retry";
    if (signal.aborted) return "done";
    await decisions(group);
    if (signal.aborted) return "done";
    assertWatchWritesOpen();
    if (await suppressed(record, watch.outcome)) {
      assertWatchWritesOpen();
      return retireWatch(watch, group);
    }
    if (!watch.acknowledged && watch.outcome) await dispatchOutcome(watch, record, watch.outcome);
    // This is the commit of already acknowledged delivery, not new ingress.
    if (watch.acknowledged) return retireWatch(watch, group);
    watch.outcome = undefined;
    if (watch.lastCheckpoint) await checkpoint(watch, group);
    return "again";
  }

  async function run(watch: Watch, group: Set<Watch>): Promise<void> {
    const signal = watch.controller.signal;
    if (!(await watch.decision) || signal.aborted) return;
    const record = {
      ...watch.records[0]!,
      requireParentOwnership: watch.records.every(
        (intent) => intent.requireParentOwnership === true,
      ),
    };
    let observation: FinishObservationSession | undefined;
    let remoteFailures = 0;
    let retries = 0;
    let warned = false;
    async function observeNext(): Promise<FinishObservationResult | undefined> {
      try {
        observation ??= await deps.open(record, signal);
        const result = await abortable(observation.next(), signal);
        remoteFailures = 0;
        return result;
      } catch (error) {
        await observation?.close();
        observation = undefined;
        signal.throwIfAborted();
        if (!(error instanceof HostObservationError) || !record.serverId) throw error;
        if (error.reason === "connecting") return undefined;
        if (error.reason === "unreachable" && ++remoteFailures < 3) return undefined;
        // Host visibility ends this subscription; it says nothing about child completion.
        return {
          status: "error",
          final: null,
          lastMessage: null,
          error: null,
          reason: error.reason === "removed" ? "host removed" : "host unreachable",
        };
      }
    }
    try {
      while (!signal.aborted) {
        try {
          const next = await watchStep(watch, group, record, observeNext);
          if (next === "done") return;
          if (next === "retry") {
            await delay(signal, retries++);
            continue;
          }
          retries = 0;
          warned = false;
        } catch (error) {
          if (signal.aborted) return;
          if (!warned && !(error instanceof UpdateBlocked)) {
            deps.logger.warn(
              { err: error, subscription: record.id },
              "Retrying finish subscription",
            );
            warned = true;
          }
          await delay(signal, retries++);
        }
      }
    } finally {
      await observation?.close();
    }
  }

  function attachRecovered(records: FinishSubscription[]): void {
    const remaining = new Map(records.map((record) => [record.id, record]));
    for (const record of records) {
      if (!remaining.has(record.id) || !record.checkpoint?.acknowledged) continue;
      const cohort = [record];
      remaining.delete(record.id);
      for (const id of record.checkpoint.acknowledgedRecordIds ?? []) {
        const captured = remaining.get(id);
        if (!captured) continue;
        cohort.push(captured);
        remaining.delete(id);
      }
      // Acknowledgment applies only to the original cohort, never a newer
      // same-key registration persisted before restart.
      attach(cohort, false);
    }
    if (remaining.size) attach([...remaining.values()], false);
  }

  function pendingDispatchExists(): boolean {
    return [...watches.values()].some((group) =>
      [...group].some((watch) => watch.pending || watch.delivering),
    );
  }

  return {
    getUpdateBlockers: (mode) => [
      ...(recovering ? ["finish-subscriptions-recovering"] : []),
      ...(registering.size || pendingMutations ? ["finish-subscriptions-mutating"] : []),
      ...((mode !== "daemon" || !updating?.ready) && (watches.size || tasks.size)
        ? ["finish-subscriptions-pending"]
        : []),
      ...(updating && pendingDispatchExists() ? ["finish-subscriptions-dispatching"] : []),
    ],
    async prepareForInstalledUpdate() {
      if (!deps.updateAdmission)
        throw new UpdateBlocked("Finish subscription update fence unavailable");
      deps.updateAdmission.assertUpdatePreparation();
      if (closed || updating)
        throw new UpdateBlocked(
          "Finish subscription service is not ready to begin update preparation",
        );
      if (recovering || registering.size || pendingMutations || pendingDispatchExists())
        throw new UpdateRuntimeVeto(
          "Finish subscription registration or delivery is still settling",
          "runtime_busy",
        );
      let resume!: () => void;
      const untilResumed = new Promise<void>((resolve) => {
        resume = resolve;
      });
      const preparation = { untilResumed, resume, ready: false };
      updating = preparation;
      try {
        for (const group of watches.values())
          for (const watch of group) await checkpoint(watch, group);
        deps.updateAdmission.assertUpdatePreparation();
        if (updating !== preparation || closed || pendingDispatchExists())
          throw new UpdateBlocked("Finish subscription update checkpoint changed");
        preparation.ready = true;
      } catch (failure) {
        if (updating === preparation) updating = undefined;
        resume();
        throw failure;
      }
    },
    resumeAfterInstalledUpdateAbort() {
      if (closed || !updating) return;
      const update = updating;
      updating = undefined;
      update.resume();
    },
    hasPendingForCaller(agentId) {
      if (recovering || registering.has(agentId)) return true;
      for (const group of watches.values()) {
        for (const watch of group) if (watch.records[0]!.callerAgentId === agentId) return true;
      }
      return false;
    },
    hasPendingForAgent(agentId) {
      if (recovering || registering.size || pendingMutations) return true;
      for (const group of watches.values()) {
        for (const watch of group)
          if (
            watch.records.some(
              (record) => record.callerAgentId === agentId || record.childAgentId === agentId,
            )
          )
            return true;
      }
      return false;
    },
    start: () => {
      const release = deps.updateAdmission?.enter();
      if (deps.updateAdmission && !release)
        return Promise.reject(new UpdateBlocked("update_in_progress"));
      return serialize(async () => {
        const groups = new Map<string, FinishSubscription[]>();
        for (const record of await deps.store.list()) {
          const records = groups.get(key(record)) ?? [];
          records.push(record);
          groups.set(key(record), records);
        }
        for (const records of groups.values()) attachRecovered(records);
        recovering = false;
      }).finally(() => release?.());
    },
    register: (input, pendingDispatch = false) => {
      const release = deps.updateAdmission?.enter();
      if (deps.updateAdmission && !release)
        return Promise.reject(new UpdateBlocked("update_in_progress"));
      registering.set(input.callerAgentId, (registering.get(input.callerAgentId) ?? 0) + 1);
      return serialize(async () => {
        if (closed) throw new Error("Finish subscriptions are closed");
        const record: FinishSubscription = {
          ...input,
          serverId: input.serverId === deps.serverId ? undefined : input.serverId,
          id: randomUUID(),
        };
        await deps.store.put(record);
        const group = watches.get(key(record)) ?? new Set<Watch>();
        const predecessors = [...group];
        const watch = attach([record], true);
        const actualGroup = watches.get(key(record))!;
        const registration: FinishRegistration = {
          accept() {
            if (!watch.pending || closed) return;
            watch.pending = false;
            for (const prior of predecessors) stop(prior, actualGroup);
            watch.decide(true);
            void serialize(async () => {
              for (const prior of predecessors) await remove(prior);
            }).catch((error) =>
              deps.logger.error({ err: error }, "Failed to remove superseded finish subscriptions"),
            );
          },
          reject: () =>
            serialize(async () => {
              await remove(watch);
              stop(watch, actualGroup);
            }),
        };
        if (!pendingDispatch) registration.accept();
        return registration;
      }).finally(() => {
        release?.();
        const remaining = registering.get(input.callerAgentId)! - 1;
        if (remaining) registering.set(input.callerAgentId, remaining);
        else registering.delete(input.callerAgentId);
      });
    },
    async close() {
      // Shutdown drains existing observers after ingress is permanently sealed.
      // It must not reopen admission or be treated as a new registration.
      closed = true;
      await mutations;
      if (updating)
        for (const group of watches.values())
          for (const watch of group) await checkpoint(watch, group);
      for (const group of watches.values())
        for (const watch of group) {
          watch.controller.abort();
          watch.decide(false);
        }
      await mutations;
      await Promise.all(tasks);
      await deps.store.list();
      // Dispatch may still be pending. The delivery owner drains it after observers stop.
    },
  };
}

export { createFinishObservation } from "./internal/observation.js";
