import type { RemoteWorkspaceTaskOutcomes } from "../remote-workspace-task-outcomes.js";
import type { ManagementOutcomes } from "./internal/management-outcomes.js";
import type { RemoteManagerAssignmentPin } from "../remote-assignment-receipts.js";
import { setTimeout as pause } from "node:timers/promises";
import { HostObservationError } from "../host-operations/index.js";
import { randomUUID } from "node:crypto";
import type { Logger } from "pino";
import type { WaitForFinishResult } from "@getpaseo/client/internal/daemon-client";
import type { FinishObservationResult } from "./internal/observation-buffer.js";
import {
  AgentMessageWithdrawnError,
  type AgentMessageDelivery,
  type RecipientClosureReason,
} from "../agent-messages/index.js";
import { getParentAddressFromLabels } from "@getpaseo/protocol/agent-labels";
import {
  formatFinishNotificationBody,
  finishNotificationEvents,
  type FinishNotificationReason,
} from "./internal/notification.js";
import {
  createFollowing,
  FOLLOW_LIMIT,
  type Decision,
  type FollowOutcome,
  type Notice,
} from "./internal/following.js";
import { createReportTracker, type ReportTracker } from "./internal/report-tracker.js";
export { createJsonFinishSubscriptionStore } from "./internal/json-store.js";

/** Immutable, same-host linkage. This is attribution, never authority to review. */
export interface ManagementAssignmentPin {
  id: string;
  managerAgentId: string;
  leadAgentId: string;
  serverId: string;
  leadWorkspaceId: string;
  projectId: string;
  ownerLinkId: string;
}
export interface ManagementAssignmentAdmission {
  managerToLead?: ManagementAssignmentPin;
  leadToWorker?: ManagementAssignmentPin;
  remoteLeadToWorker?: RemoteManagerAssignmentPin;
}

export interface FinishSubscription {
  id: string;
  callerAgentId: string;
  childAgentId: string;
  serverId?: string;
  /** Creation subscriptions stop reporting after the child is detached. */
  requireParentOwnership?: boolean;
  /**
   * Set once the child ended a turn with work pending that will start its next turn. The
   * subscription then follows the child silently until it settles or the follow limit passes.
   */
  followingSince?: string;
  /** The agent message whose completion this reports. Withdrawing it ends the subscription. */
  messageId?: string;
  acceptedManagementAssignment?: ManagementAssignmentPin;
  managementAssignment?: ManagementAssignmentPin;
  remoteManagementAssignment?: RemoteManagerAssignmentPin;
  /** Set when the recipient was archived or deleted before the queued prompt was delivered. */
  undeliveredReason?: RecipientClosureReason;
}
/**
 * Work that will start the child's next turn without a new prompt from the caller.
 * Recurring triggers such as heartbeats are not pending work: they never settle.
 */
export type PendingWork = "turn" | "background work" | "queued messages" | "delegated agents";
export interface FinishSubscriptionStore {
  list(): Promise<FinishSubscription[]>;
  put(subscription: FinishSubscription): Promise<void>;
  remove(id: string): Promise<void>;
}
export interface FinishObservationSession {
  next(): Promise<FinishObservationResult>;
  close(): Promise<void>;
}
/** What finish subscriptions need from message delivery. */
export type FinishMessages = Pick<
  AgentMessageDelivery,
  "dispatchOf" | "enqueue" | "hasPending" | "onEnqueued" | "waitForDispatch" | "withdraw"
>;
export type FinishObservationReportTracker = Pick<ReportTracker, "onActivity" | "isReported">;
export interface FinishObservation {
  open(
    subscription: FinishSubscription,
    signal: AbortSignal,
    reportTracker?: FinishObservationReportTracker,
    onPermissionResolved?: (requestId: string) => void,
  ): Promise<FinishObservationSession>;
  /** The child's own pending work. Empty when its host cannot tell, as for remote children. */
  pendingWork(subscription: FinishSubscription): readonly PendingWork[];
  /** Whether the child currently has an in-flight turn (including starting turns). */
  isTurnRunning?(subscription: FinishSubscription): boolean;
}
interface Dependencies extends FinishObservation {
  hasLifecycleSubscription?: (record: FinishSubscription) => boolean;
  managementOutcomes?: ManagementOutcomes;
  remoteOutcomes?: () => RemoteWorkspaceTaskOutcomes | undefined;
  store: FinishSubscriptionStore;
  messages(): FinishMessages;
  callerIsActive(agentId: string): Promise<boolean>;
  validateManagementAssignment?(pin: ManagementAssignmentPin): Promise<boolean>;
  validateRemoteManagementAssignment?(
    pin: RemoteManagerAssignmentPin,
    workerId: string,
  ): Promise<boolean>;
  serverId: string;
  logger: Logger;
  retryDelayMs?: number;
  /** How long a child with pending work is followed before its last reply is reported. */
  followLimitMs?: number;
}
export interface FinishRegistration {
  /** The prompt was accepted. Replaces preceding registrations for this pair. */
  accept(): void;
  /** Rejected dispatch preserves preceding registrations. */
  reject(): Promise<void>;
  /** Follow a queued prompt's dispatch promise through acceptance or non-withdrawal failure. */
  followDispatch(dispatched: Promise<unknown>): void;
}
export interface FinishSubscriptions {
  listManagementOutcomes(managerAgentId: string): ReturnType<ManagementOutcomes["list"]>;
  listManagementOutcomesPage(
    managerAgentId: string,
    cursor?: string,
  ): ReturnType<ManagementOutcomes["listPage"]>;
  acknowledgeManagementOutcome(managerAgentId: string, outcomeId: string): Promise<boolean>;
  start(): Promise<void>;
  /** Pending notification intent, including registration, recovery and unacknowledged delivery. */
  hasPendingForCaller(agentId: string): boolean;
  hasPendingForAgent(agentId: string): boolean;
  /** How many distinct agents, on any host, the caller holds an open subscription on. */
  awaitedCount(agentId: string, localOnly?: boolean): number;
  /** Called with the caller whenever its `awaitedCount` changed. Returns the way to stop. */
  onAwaitedChange(listener: (callerAgentId: string) => void): () => void;
  register(
    input: Omit<FinishSubscription, "id">,
    pendingDispatch?: boolean,
    management?: ManagementAssignmentAdmission,
  ): Promise<FinishRegistration>;
  resolveManagementAssignment(
    leadAgentId: string,
    id: string,
  ): Promise<ManagementAssignmentPin | null>;
  managementAssignmentCurrent(pin: ManagementAssignmentPin): Promise<boolean>;
  /** The message was withdrawn before delivery, so there is no completion to report. */
  withdraw(messageId: string): Promise<void>;
  /** The recipient was archived or deleted before the queued prompt was delivered. */
  recipientClosed(messageId: string, reason: RecipientClosureReason): Promise<void>;
  close(): Promise<void>;
}
interface Watch {
  notifiedPermissions: Set<string>;
  records: FinishSubscription[];
  controller: AbortController;
  decision: Promise<boolean>;
  decide(accepted: boolean): void;
  pending: boolean;
  finishing?: boolean;
  recheckOnStop?: Set<Watch>;
  reportTracker: ReportTracker;
  task?: Promise<void>;
  /** Decides a followed child's state again; see `createFollowing`. */
  recheck?(): void;
}
function key(
  record: Pick<FinishSubscription, "callerAgentId" | "childAgentId" | "serverId">,
): string {
  return JSON.stringify([record.callerAgentId, record.childAgentId, record.serverId]);
}
function isUndelivered(watch: Watch): boolean {
  return watch.records.some((record) => record.undeliveredReason !== undefined);
}
const DEFAULT_FOLLOW_LIMIT_MS = 24 * 60 * 60_000;

/** Owns durable intent, live observation, supersession, and dispatch acknowledgment. */
export function createFinishSubscriptions(deps: Dependencies): FinishSubscriptions {
  const tasks = new Set<Promise<void>>();
  const watches = new Map<string, Set<Watch>>();
  let closed = false;
  let recovering = true;
  const recoveredClosures = new Map<string, RecipientClosureReason>();
  let unsubscribeEnqueued: (() => void) | undefined;
  const registering = new Map<string, number>();
  const awaitedListeners = new Set<(callerAgentId: string) => void>();
  let mutations = Promise.resolve();
  let pendingMutations = 0;
  function normalizeServerId(serverId: string | undefined): string | undefined {
    return serverId === deps.serverId ? undefined : serverId;
  }
  function awaitedCount(agentId: string, localOnly = false): number {
    const awaited = new Set<string>();
    for (const group of watches.values())
      for (const watch of group) {
        const { callerAgentId, childAgentId, serverId } = watch.records[0]!;
        if (
          callerAgentId === agentId &&
          (!localOnly || !normalizeServerId(serverId)) &&
          !deps.hasLifecycleSubscription?.(watch.records[0]!)
        )
          awaited.add(JSON.stringify([childAgentId, serverId]));
      }
    return awaited.size;
  }
  /** Runs a change to the watches and tells listeners if it changed what the caller awaits. */
  function changingAwaited(callerAgentId: string, change: () => void): void {
    const before = awaitedCount(callerAgentId);
    change();
    if (awaitedCount(callerAgentId) === before) return;
    for (const listener of awaitedListeners) {
      try {
        listener(callerAgentId);
      } catch (error) {
        deps.logger.error({ err: error }, "Awaited agents listener failed");
      }
    }
  }
  function ensureMessageSubscription(): void {
    if (unsubscribeEnqueued || closed) return;
    unsubscribeEnqueued = deps.messages().onEnqueued(({ recipientId, source }) => {
      if (source?.kind !== "agent-message") return;
      const group = watches.get(
        key({
          callerAgentId: recipientId,
          childAgentId: source.agentId,
          serverId: normalizeServerId(source.serverId),
        }),
      );
      if (!group) return;
      for (const watch of group) {
        if (!watch.pending) watch.reportTracker.markReported();
      }
    });
  }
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
    const watch: Watch = {
      notifiedPermissions: new Set(),
      records,
      controller: new AbortController(),
      pending,
      decision,
      decide,
      reportTracker: createReportTracker({ remote: Boolean(records[0]!.serverId) }),
    };
    const group = watches.get(key(records[0]!)) ?? new Set<Watch>();
    changingAwaited(records[0]!.callerAgentId, () => {
      group.add(watch);
      watches.set(key(records[0]!), group);
    });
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
    changingAwaited(watch.records[0]!.callerAgentId, () => {
      group.delete(watch);
      if (!group.size && watches.get(key(watch.records[0]!)) === group)
        watches.delete(key(watch.records[0]!));
    });
  }
  /**
   * A watch that ends without telling its caller leaves that caller's own watchers with no event:
   * the caller may have no work left now.
   */
  function recheckCallerOf(watch: Watch): void {
    const { callerAgentId } = watch.records[0]!;
    for (const group of watches.values())
      for (const watcher of group) {
        const record = watcher.records[0]!;
        if (record.childAgentId === callerAgentId && !record.serverId) watcher.recheck?.();
      }
  }
  async function remove(watch: Watch): Promise<void> {
    // Only IDs captured by this observer are eligible; newer registrations survive.
    for (const record of watch.records) await deps.store.remove(record.id);
  }
  function currentManagementPins(leadAgentId: string): ManagementAssignmentPin[] {
    const pins: ManagementAssignmentPin[] = [];
    for (const group of watches.values())
      for (const watch of group) {
        if (watch.pending || watch.controller.signal.aborted) continue;
        for (const record of watch.records) {
          const pin = record.acceptedManagementAssignment;
          if (
            pin?.leadAgentId === leadAgentId &&
            pin.serverId === deps.serverId &&
            !record.serverId &&
            pin.id === record.messageId &&
            record.callerAgentId === pin.managerAgentId &&
            record.childAgentId === pin.leadAgentId
          )
            pins.push(pin);
        }
      }
    return pins;
  }
  function samePin(a: ManagementAssignmentPin, b: ManagementAssignmentPin): boolean {
    return (
      a.id === b.id &&
      a.managerAgentId === b.managerAgentId &&
      a.leadAgentId === b.leadAgentId &&
      a.serverId === b.serverId &&
      a.leadWorkspaceId === b.leadWorkspaceId &&
      a.projectId === b.projectId &&
      a.ownerLinkId === b.ownerLinkId
    );
  }
  async function managementAssignmentCurrent(pin: ManagementAssignmentPin): Promise<boolean> {
    if (!deps.validateManagementAssignment || closed || recovering) return false;
    const pins = currentManagementPins(pin.leadAgentId);
    if (pins.length !== 1 || !samePin(pins[0]!, pin)) return false;
    if (!(await deps.validateManagementAssignment(pin))) return false;
    const after = currentManagementPins(pin.leadAgentId);
    return !closed && after.length === 1 && samePin(after[0]!, pin);
  }

  /** A watch that supersedes its group's older ones once its prompt is dispatched. */
  function attachPending(
    record: FinishSubscription,
    management?: ManagementAssignmentAdmission,
  ): FinishRegistration {
    const predecessors = [...(watches.get(key(record)) ?? [])];
    const watch = attach([record], true);
    const group = watches.get(key(record))!;
    let accepting = false;
    function activate() {
      if (!watch.pending || closed || watch.controller.signal.aborted) return;
      watch.pending = false;
      const superseded = predecessors.filter((prior) => !isUndelivered(prior));
      for (const prior of superseded) {
        // A follow-up replaces the observation, not the worker's pending card.
        for (const id of prior.notifiedPermissions) watch.notifiedPermissions.add(id);
        stop(prior, group);
      }
      watch.decide(true);
      void serialize(async () => {
        for (const prior of superseded) await remove(prior);
      }).catch((error) =>
        deps.logger.error({ err: error }, "Failed to remove superseded finish subscriptions"),
      );
    }
    function accept(): void {
      if (!watch.pending || closed || accepting) return;
      if (!management) return activate();
      accepting = true;
      // Only actual provider acknowledgment can add provenance. The staged row contains
      // neither pin; a crash before this commit is deliberately not inferred as acceptance.
      void serialize(async () => {
        if (!watch.pending || closed || watch.controller.signal.aborted) return;
        const manager = management.managerToLead;
        const worker = management.leadToWorker;
        const remoteWorker = management.remoteLeadToWorker;
        if (
          manager &&
          deps.validateManagementAssignment &&
          (await deps.validateManagementAssignment(manager))
        )
          record.acceptedManagementAssignment = manager;
        if (worker && (await managementAssignmentCurrent(worker)))
          record.managementAssignment = worker;
        if (
          remoteWorker &&
          (await deps.validateRemoteManagementAssignment?.(remoteWorker, record.childAgentId))
        )
          record.remoteManagementAssignment = remoteWorker;
        if (
          record.acceptedManagementAssignment ||
          record.managementAssignment ||
          record.remoteManagementAssignment
        )
          await deps.store.put(record);
      }).then(activate, (error) => {
        // A failed checkpoint never suppresses the original direct Lead's reports.
        delete record.acceptedManagementAssignment;
        delete record.managementAssignment;
        delete record.remoteManagementAssignment;
        deps.logger.warn({ err: error }, "Could not persist accepted management assignment");
        activate();
      });
    }
    function reject(): Promise<void> {
      return serialize(async () => {
        if (isUndelivered(watch)) return;
        await remove(watch);
        stop(watch, group);
      });
    }
    return {
      accept,
      reject,
      followDispatch(dispatched) {
        void dispatched
          .then(
            () => accept(),
            (error) => {
              if (error instanceof AgentMessageWithdrawnError) return;
              return reject();
            },
          )
          .catch((error) =>
            deps.logger.error({ err: error }, "Failed to remove rejected finish subscription"),
          );
      },
    };
  }
  /** A subscription whose prompt is still queued waits for it, as it did before the restart. */
  function restore(records: FinishSubscription[]): void {
    const accepted: FinishSubscription[] = [];
    const queued: Array<{ record: FinishSubscription; dispatched: Promise<unknown> }> = [];
    for (const record of records) {
      if (record.undeliveredReason) {
        attach([record], false);
        continue;
      }
      const dispatched =
        !record.serverId && record.messageId
          ? deps.messages().dispatchOf(record.childAgentId, record.messageId)
          : undefined;
      if (dispatched) queued.push({ record, dispatched });
      else accepted.push(record);
    }
    if (accepted.length) attach(accepted, false);
    for (const { record, dispatched } of queued) attachPending(record).followDispatch(dispatched);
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
    result?: WaitForFinishResult,
  ): Promise<boolean> {
    if (!(await deps.callerIsActive(record.callerAgentId))) return true;
    if (!record.requireParentOwnership || !result?.final) return false;
    const parent = getParentAddressFromLabels(
      result.final.labels,
      record.serverId ?? deps.serverId,
    );
    return parent?.agentId !== record.callerAgentId || parent.serverId !== deps.serverId;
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
  /** Interim notices repeat, so each is its own message. */
  function noticeId(
    record: FinishSubscription,
    notice: Notice,
    permissionId: string | undefined,
  ): string | undefined {
    if (permissionId) return `${record.id}:permission:${permissionId}`;
    return notice.pendingWork ? undefined : `${record.id}:final`;
  }
  async function retractPermissionNotice(record: FinishSubscription, requestId: string) {
    await deps.messages().withdraw(record.callerAgentId, `${record.id}:permission:${requestId}`);
  }
  async function publishRemoteManagementOutcome(
    record: FinishSubscription,
    notice: Notice,
    requestId?: string,
  ) {
    const remote = record.remoteManagementAssignment;
    if (
      remote &&
      notice.result?.final?.workspaceId &&
      !notice.pendingWork &&
      !notice.followLimit &&
      remote.leadServerId === deps.serverId &&
      record.callerAgentId === remote.leadAgentId &&
      (!record.serverId || record.serverId === deps.serverId)
    ) {
      await deps
        .remoteOutcomes?.()
        ?.publish({
          assignmentId: remote.assignmentId,
          proof: remote,
          observationId: record.id,
          childAgentId: record.childAgentId,
          childWorkspaceId: notice.result.final.workspaceId,
          event: finishNotificationEvents[notice.reason],
          ...(requestId ? { requestId } : {}),
        })
        .catch((err) =>
          deps.logger.warn({ err }, "Could not persist the typed remote manager outcome"),
        );
    }
  }
  async function captureManagementOutcome(
    record: FinishSubscription,
    notice: Notice,
    requestId?: string,
  ) {
    await publishRemoteManagementOutcome(record, notice, requestId);
    const assignment = record.managementAssignment;
    if (
      !assignment ||
      !deps.managementOutcomes ||
      notice.pendingWork ||
      notice.followLimit ||
      !notice.result?.final?.workspaceId ||
      record.callerAgentId !== assignment.leadAgentId
    )
      return;
    const workerHost = record.serverId ?? deps.serverId;
    const parent = getParentAddressFromLabels(notice.result.final.labels, workerHost);
    if (parent?.serverId !== deps.serverId || parent.agentId !== record.callerAgentId) return;
    await deps.managementOutcomes
      .put({
        pin: assignment,
        observationId: record.id,
        childAgentId: record.childAgentId,
        childServerId: workerHost,
        childWorkspaceId: notice.result.final.workspaceId,
        event: finishNotificationEvents[notice.reason],
        ...(requestId ? { requestId } : {}),
      })
      .catch((err) => deps.logger.warn({ err }, "Could not record the addressed manager outcome"));
  }
  async function dismissManagementPermission(record: FinishSubscription, requestId: string) {
    const remote = record.remoteManagementAssignment;
    if (
      remote &&
      remote.leadServerId === deps.serverId &&
      record.callerAgentId === remote.leadAgentId
    )
      await deps
        .remoteOutcomes?.()
        ?.resolvePermission({
          assignmentId: remote.assignmentId,
          proof: remote,
          childAgentId: record.childAgentId,
          requestId,
          observationId: record.id,
        })
        .catch((err) =>
          deps.logger.warn({ err }, "Could not persist the typed worker permission resolution"),
        );
    if (record.managementAssignment)
      await deps.managementOutcomes
        ?.resolvePermission(record.serverId ?? deps.serverId, record.childAgentId, requestId)
        .catch((err) =>
          deps.logger.warn({ err }, "Could not dismiss a settled manager permission notice"),
        );
  }
  async function deliver(
    record: FinishSubscription,
    notice: Notice,
    permissions: Set<string>,
    resolved: Set<string>,
    signal: AbortSignal,
  ): Promise<void> {
    // Lifecycle subscribers receive a single wake. Management receipts are committed separately.

    const { reason, result } = notice;
    const requests = result?.final?.pendingPermissions ?? [];
    function enqueueNotice(request: (typeof requests)[number] | undefined) {
      const title = result?.final?.title ?? record.childAgentId;
      return deps.messages().enqueue({
        recipientId: record.callerAgentId,
        // A restart can observe the same outcome again while its notice is still queued.
        // Naming the notice after the outcome makes that the same message.
        messageId: noticeId(record, notice, request?.id),
        text: formatFinishNotificationBody({
          childAgentId: record.childAgentId,
          serverId: record.serverId ?? deps.serverId,
          remote: !!record.serverId && record.serverId !== deps.serverId,
          title,
          reason,
          snapshot: result?.final,
          lastAssistantMessage: result?.lastMessage ?? null,
          permissionRequest: request,
          pendingWork: notice.pendingWork,
          followLimit: notice.followLimit,
          undeliveredMessageId: record.undeliveredReason ? record.messageId : undefined,
        }),
        source: {
          kind: "agent-notification",
          agentId: record.childAgentId,
          serverId: record.serverId ?? deps.serverId,
          title,
          event: finishNotificationEvents[reason],
          ...(reason === "needs permission" && request ? { permissionRequestId: request.id } : {}),
        },
        // A finish report steers when the provider supports it and queues until turn end otherwise.
        activeTurnBehavior: "steer",
        unarchive: false,
      });
    }
    for (const id of permissions)
      if (!requests.some((request) => request.id === id)) permissions.delete(id);
    const acknowledgments: Promise<unknown>[] = [];
    for (const request of reason === "needs permission" ? requests : [undefined]) {
      if (signal.aborted) return;
      if (request && (permissions.has(request.id) || resolved.has(request.id))) continue;
      await captureManagementOutcome(record, notice, request?.id);
      if (request && resolved.has(request.id))
        await dismissManagementPermission(record, request.id);

      const acknowledge = () => {
        if (request) permissions.add(request.id);
      };
      if (deps.hasLifecycleSubscription?.(record)) {
        acknowledge();
        continue;
      }
      const receipt = await enqueueNotice(request);
      acknowledgments.push(
        receipt.dispatched.then(acknowledge, (error) => {
          // A withdrawn notice was removed on purpose. Sending it again would undo that.
          if (!(error instanceof DOMException) || error.name !== "AbortError") throw error;
          acknowledge();
        }),
      );
      // If the child resolved the request while enqueue was persisting, remove
      // just this notification, never an already-dispatched message.
      if (request && resolved.has(request.id)) await retractPermissionNotice(record, request.id);
    }
    await abortable(Promise.all(acknowledgments), signal);
  }
  function delegationWatches(agentId: string): Watch[] {
    const matching: Watch[] = [];
    for (const group of watches.values())
      for (const watch of group)
        if (watch.records[0]!.callerAgentId === agentId) matching.push(watch);
    return matching;
  }
  function delegations(agentId: string): FinishSubscription[] {
    return delegationWatches(agentId).map((watch) => watch.records[0]!);
  }
  function delegates(agentId: string): boolean {
    return registering.has(agentId) || delegations(agentId).length > 0;
  }
  /**
   * Whether one of the agent's delegations can still bring it a notice. A delegate that has settled
   * is about to report; a delegate that only waits on agents in `chain` never will, so agents that
   * wait on each other settle together.
   */
  function awaitsDelegates(agentId: string, chain: Set<string>, observer?: Watch): boolean {
    if (registering.has(agentId)) return true;
    chain.add(agentId);
    return delegationWatches(agentId).some((watch) => {
      const delegation = watch.records[0]!;
      // A remote delegate's work is known only to its host.
      if (delegation.serverId) return true;
      const delegate = delegation.childAgentId;
      if (chain.has(delegate)) return false;
      const awaits =
        deps.pendingWork(delegation).length > 0 ||
        delegations(delegate).length === 0 ||
        awaitsDelegates(delegate, chain, observer);
      if (awaits && watch.finishing && observer) {
        watch.recheckOnStop ??= new Set();
        watch.recheckOnStop.add(observer);
      }
      return awaits;
    });
  }
  /** Everything that will start the child's next turn by itself. */
  function pendingWork(record: FinishSubscription, observer?: Watch): PendingWork[] {
    const work = [...deps.pendingWork(record)];
    // A remote child's own subscriptions live on its host.
    if (!record.serverId && awaitsDelegates(record.childAgentId, new Set(), observer))
      work.push("delegated agents");
    return work;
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
    async function end(notified: boolean): Promise<true> {
      await remove(watch);
      stop(watch, group);
      if (!notified) recheckCallerOf(watch);
      else if (watch.recheckOnStop?.size) {
        for (const watcher of watch.recheckOnStop) watcher.recheck?.();
      }
      return true;
    }
    const following = record.undeliveredReason
      ? undefined
      : createFollowing({
          records: watch.records,
          store: deps.store,
          limitMs: deps.followLimitMs ?? DEFAULT_FOLLOW_LIMIT_MS,
          pendingWork: () => pendingWork(record, watch),
          isTurnRunning: () => deps.isTurnRunning?.(record) ?? false,
          reportedToCaller: () => watch.reportTracker.isReported(),
          onTurnCompleted: () => watch.reportTracker.onActivity({ type: "turn_completed" }),
          reasonFor,
        });
    watch.recheck = following?.recheck;
    const permissions = watch.notifiedPermissions;
    const resolved = new Set<string>();
    const onPermissionResolved = (requestId: string) => {
      if (signal.aborted || resolved.has(requestId)) return;
      resolved.add(requestId);
      if (resolved.size > 256) resolved.delete(resolved.values().next().value!);
      void dismissManagementPermission(record, requestId);
      void retractPermissionNotice(record, requestId).catch((error) =>
        deps.logger.warn(
          { err: error, subscription: record.id },
          "Could not retract resolved permission notice",
        ),
      );
    };
    let observation: FinishObservationSession | undefined;
    /** One outcome and how far it got. Retries resume it: nothing is lost or sent twice. */
    let current: { outcome?: FollowOutcome; decision?: Decision; sent: boolean } | undefined =
      record.undeliveredReason
        ? {
            decision: {
              notice: {
                reason: record.undeliveredReason === "deleted" ? "was deleted" : "was archived",
                result: null,
              },
              done: true,
            },
            sent: false,
          }
        : undefined;
    let remoteFailures = 0;
    let retries = 0;
    let warned = false;
    async function observeNext(): Promise<FollowOutcome | undefined> {
      try {
        observation ??= await deps.open(record, signal, watch.reportTracker, onPermissionResolved);
        const result = await following!.next(abortable(observation.next(), signal), signal);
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
    async function decide(outcome: FollowOutcome): Promise<Decision | "suppressed"> {
      // A queued follow-up cannot start until the current permission is answered.
      // Its pending registration must not hold the running turn's checkpoint.
      if (outcome === FOLLOW_LIMIT || outcome.status !== "permission" || watch.pending)
        await decisions(group);
      signal.throwIfAborted();
      if (await suppressed(record, outcome === FOLLOW_LIMIT ? undefined : outcome))
        return "suppressed";
      return following!.decide(outcome);
    }
    /** Handles one outcome. Returns true once the subscription has ended. */
    async function step(): Promise<boolean> {
      if (!current?.sent && (await suppressed(record))) return end(false);
      if (!current) {
        const outcome = await observeNext();
        if (!outcome) {
          await delay(signal, retries++);
          return false;
        }
        current = { outcome, sent: false };
      }
      signal.throwIfAborted();
      let { decision } = current;
      if (!decision) {
        const decided = await decide(current.outcome!);
        if (decided === "suppressed") return end(false);
        decision = decided;
        current = { ...current, decision };
      }
      const { notice, done } = decision;
      if (done) watch.finishing = true;
      if (notice && !current.sent) {
        await deliver(record, notice, permissions, resolved, signal);
        signal.throwIfAborted();
        current.sent = true;
      }
      // A removal failure retries only the commit, never the already accepted callback.
      if (done) {
        // A substantive direct child report suppresses a redundant parent wake,
        // not a separate authenticated manager assignment's durable outcome.
        const outcome = current.outcome;
        if (!notice && outcome && outcome !== FOLLOW_LIMIT && outcome.status !== "permission")
          await captureManagementOutcome(record, { reason: reasonFor(outcome), result: outcome });
        return end(notice !== undefined);
      }
      current = undefined;
      retries = 0;
      warned = false;
      return false;
    }
    try {
      while (!signal.aborted) {
        try {
          if (await step()) return;
        } catch (error) {
          if (signal.aborted) return;
          // Delivery and storage failures retain the captured outcome and durable intent.
          // They do not spend the remote-observation budget or change the child's outcome.
          if (!warned) {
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

  return {
    listManagementOutcomes: (managerAgentId) =>
      deps.managementOutcomes?.list(managerAgentId) ?? Promise.resolve([]),
    listManagementOutcomesPage: (managerAgentId, cursor) =>
      deps.managementOutcomes?.listPage(managerAgentId, cursor) ??
      Promise.resolve({ outcomes: [], nextCursor: null }),
    acknowledgeManagementOutcome: (managerAgentId, outcomeId) =>
      deps.managementOutcomes?.acknowledge(managerAgentId, outcomeId) ?? Promise.resolve(false),
    hasPendingForCaller(agentId) {
      return recovering || delegates(agentId);
    },
    hasPendingForAgent(agentId) {
      if (recovering || registering.size || pendingMutations) return true;
      return [...watches.values()].some((group) =>
        [...group].some((watch) =>
          watch.records.some(
            (record) => record.callerAgentId === agentId || record.childAgentId === agentId,
          ),
        ),
      );
    },
    awaitedCount,
    onAwaitedChange(listener) {
      awaitedListeners.add(listener);
      return () => awaitedListeners.delete(listener);
    },
    start: () =>
      serialize(async () => {
        ensureMessageSubscription();
        const groups = new Map<string, FinishSubscription[]>();
        for (const stored of await deps.store.list()) {
          const recoveredReason =
            !stored.undeliveredReason && stored.messageId
              ? recoveredClosures.get(stored.messageId)
              : undefined;
          const record: FinishSubscription = recoveredReason
            ? { ...stored, undeliveredReason: recoveredReason }
            : stored;
          const records = groups.get(key(record)) ?? [];
          records.push(record);
          groups.set(key(record), records);
        }
        recoveredClosures.clear();
        for (const records of groups.values()) restore(records);
        recovering = false;
      }),
    managementAssignmentCurrent,
    async resolveManagementAssignment(leadAgentId, id) {
      // accept() checkpoints asynchronously. Wait for already queued writes and
      // their activation before checking pins, never for a future provider ack.
      await mutations;
      const pins = currentManagementPins(leadAgentId);
      const pin = pins.length === 1 && pins[0]!.id === id ? pins[0]! : null;
      return pin && (await managementAssignmentCurrent(pin)) ? { ...pin } : null;
    },
    register: (input, pendingDispatch = false, management) => {
      registering.set(input.callerAgentId, (registering.get(input.callerAgentId) ?? 0) + 1);
      return serialize(async () => {
        if (closed) throw new Error("Finish subscriptions are closed");
        ensureMessageSubscription();
        if (management) {
          const {
            managerToLead: manager,
            leadToWorker: worker,
            remoteLeadToWorker: remoteWorker,
          } = management;
          const remoteAssignmentValid = async (pin: NonNullable<typeof remoteWorker>) =>
            pin.leadServerId === deps.serverId &&
            pin.managerServerId !== deps.serverId &&
            pin.leadAgentId === input.callerAgentId &&
            input.requireParentOwnership &&
            deps.validateRemoteManagementAssignment?.(pin, input.childAgentId);
          if (
            !pendingDispatch ||
            (input.serverId && input.serverId !== deps.serverId) ||
            [manager, worker, remoteWorker].filter(Boolean).length !== 1 ||
            (remoteWorker && !(await remoteAssignmentValid(remoteWorker))) ||
            (manager &&
              (manager.serverId !== deps.serverId ||
                manager.id !== input.messageId ||
                manager.managerAgentId !== input.callerAgentId ||
                manager.leadAgentId !== input.childAgentId)) ||
            (worker &&
              (worker.serverId !== deps.serverId ||
                worker.leadAgentId !== input.callerAgentId ||
                !(await managementAssignmentCurrent(worker))))
          )
            throw Error("No exact accepted management assignment");
        }
        const record: FinishSubscription = {
          ...input,
          acceptedManagementAssignment: undefined,
          managementAssignment: undefined,
          remoteManagementAssignment: undefined,
          serverId: normalizeServerId(input.serverId),
          id: randomUUID(),
        };
        await deps.store.put(record);
        const registration = attachPending(record, management);
        if (!pendingDispatch) registration.accept();
        return registration;
      }).finally(() => {
        const remaining = registering.get(input.callerAgentId)! - 1;
        if (remaining) registering.set(input.callerAgentId, remaining);
        else registering.delete(input.callerAgentId);
      });
    },
    withdraw: (messageId) =>
      serialize(async () => {
        for (const record of await deps.store.list())
          if (record.messageId === messageId) await deps.store.remove(record.id);
        for (const group of watches.values())
          for (const watch of group) {
            const kept = watch.records.filter((record) => record.messageId !== messageId);
            if (kept.length === watch.records.length) continue;
            if (kept.length) {
              watch.records.splice(0, watch.records.length, ...kept);
              continue;
            }
            stop(watch, group);
            recheckCallerOf(watch);
          }
      }),
    recipientClosed: (messageId, reason) =>
      serialize(async () => {
        if (closed) return;
        const matchedWatches: Array<{ watch: Watch; record: FinishSubscription }> = [];
        for (const group of watches.values()) {
          for (const watch of group) {
            if (!watch.pending) continue;
            const record = watch.records.find(
              (entry) => entry.messageId === messageId && !entry.undeliveredReason,
            );
            if (record) matchedWatches.push({ watch, record });
          }
        }
        if (matchedWatches.length) {
          for (const { watch, record } of matchedWatches) {
            const updated: FinishSubscription = { ...record, undeliveredReason: reason };
            try {
              await deps.store.put(updated);
            } catch (error) {
              deps.logger.warn(
                { err: error, subscription: record.id, messageId, reason },
                "Could not persist closure reason for finish subscription; delivering live",
              );
            }
            const index = watch.records.indexOf(record);
            if (index >= 0) watch.records[index] = updated;
            watch.pending = false;
            watch.decide(true);
          }
          return;
        }
        if (recovering) {
          recoveredClosures.set(messageId, reason);
          try {
            for (const record of await deps.store.list()) {
              if (record.messageId === messageId && !record.undeliveredReason) {
                await deps.store.put({ ...record, undeliveredReason: reason });
              }
            }
          } catch (error) {
            deps.logger.warn(
              { err: error, messageId, reason },
              "Could not persist recovered closure reason for finish subscription",
            );
          }
        }
      }),
    async close() {
      closed = true;
      unsubscribeEnqueued?.();
      unsubscribeEnqueued = undefined;
      await mutations;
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
