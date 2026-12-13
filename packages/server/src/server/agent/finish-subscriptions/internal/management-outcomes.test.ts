import { mkdtemp, rm } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { expect, test, vi } from "vitest";
import { createAgentMessageDelivery, createMemoryAgentMessageQueueStore, type AgentMessageReceipt } from "../../agent-messages/index.js";
import type { FinishMessages } from "../index.js";
import { createManagementOutcomes } from "./management-outcomes.js";

const pin = {
  id: "assignment",
  managerAgentId: "manager",
  ownerLinkId: "owner-link-1",
  leadAgentId: "project-lead",
  serverId: "same-host",
  leadWorkspaceId: "lead-workspace",
  projectId: "project",
};
const terminal = {
  pin,
  observationId: "watch-1",
  childAgentId: "worker",
  childServerId: "same-host",
  childWorkspaceId: "worker-worktree",
  event: "finished" as const,
};

async function fixture(trackFastSettlement = false) {
  const paseoHome = await mkdtemp(join(tmpdir(), "paseo-management-inbox-"));
  const offers: Parameters<FinishMessages["enqueue"]>[0][] = [];
  const pending = new Map<string, PromiseWithResolvers<"turn_started">>();
  const withdraw = vi.fn(async (_recipient: string, id: string) => {
    pending.delete(id);
    return { status: "withdrawn" as const };
  });
  const errors = vi.fn();
  const durableReceipts = new Set<string>();
  let scopeActive = true;
  let assignmentActive = true;
  let pendingPermission = true;
  const options = {
    paseoHome,
    messages() {
      return {
        dispatchOf: (_recipient, id) => pending.get(id)?.promise,
        withdraw,
        async enqueue(message) {
          offers.push(message);
          const receipt = Promise.withResolvers<"turn_started">();
          pending.set(message.messageId!, receipt);
          return {
            status: "queued",
            messageId: message.messageId!,
            activeTurnBehavior: "queue",
            guidance: "",
            dispatched: receipt.promise,
          } satisfies AgentMessageReceipt;
        },
      } as FinishMessages;
    },
    verify: async () => scopeActive && assignmentActive,
    verifyInbox: async () => scopeActive,
    hasLivePermission: () => pendingPermission,
    wasDelivered: async (_recipient: string, id: string) => durableReceipts.has(id),
    ...(trackFastSettlement ? { isManagerRunning: () => false } : {}),
    onError: errors,
  };
  return {
    service: createManagementOutcomes(options),
    recover: () => createManagementOutcomes(options),
    offers, pending, withdraw, errors, durableReceipts,
    revoke() { scopeActive = false; },
    finishAssignment() { assignmentActive = false; },
    clearPermission() { pendingPermission = false; },
    handoff(index: number) {
      const key = offers[index]!.messageId!;
      durableReceipts.add(key);
      pending.get(key)?.resolve("turn_started");
      pending.delete(key);
    },
    async close() { await rm(paseoHome, { recursive: true, force: true }); },
  };
}

test("durably addresses one outcome to its manager, reserves one lifecycle reoffer, and never wakes after ack", async () => {
  const f = await fixture();
  const { service } = f;
  let recovered: ReturnType<typeof f.recover> | undefined;
  try {
    await service.put(terminal);
    await service.put(terminal);
    await vi.waitFor(() => expect(f.offers).toHaveLength(1));
    expect(f.offers[0]).toMatchObject({ recipientId: "manager", activeTurnBehavior: "queue", unarchive: false });
    await expect(f.offers[0]!.validateBeforeDispatch!()).resolves.toBeUndefined();
    const [row] = await service.list("manager");
    expect(row?.state).toBe("offered");
    expect(await service.list("unrelated-manager")).toEqual([]);
    expect(await service.acknowledge("unrelated-manager", row!.id)).toBe(false);
    await service.settled("manager"); // still queued; don't offer twice
    expect(f.offers).toHaveLength(1);
    f.handoff(0);
    await vi.waitFor(async () => expect((await service.list("manager"))[0]?.state).toBe("handed_off"));
    await service.close();
    recovered = f.recover();
    await recovered.resumeRecorded();
    expect(f.offers).toHaveLength(1);
    await recovered.settled("manager");
    expect(f.offers).toHaveLength(2);
    f.handoff(1);
    await recovered.settled("manager");
    expect(f.offers).toHaveLength(2);
    expect(await recovered.acknowledge("manager", row!.id)).toBe(true);
    await recovered.settled("manager");
    await recovered.put(terminal);
    expect(await recovered.list("manager")).toEqual([]);
    expect(f.offers).toHaveLength(2);
  } finally {
    await service.close();
    await recovered?.close();
    await f.close();
  }
});

test("a resolved, revoked, or nonlocal permission cannot wake the manager again", async () => {
  const f = await fixture();
  const { service } = f;
  try {
    const permission = { ...terminal, event: "permission-required" as const, requestId: "actual-card" };
    await service.put({ ...permission, childServerId: "unverified-peer" });
    await service.put(permission);
    await vi.waitFor(() => expect(f.offers).toHaveLength(1));
    f.clearPermission();
    await expect(f.offers[0]!.validateBeforeDispatch!()).rejects.toThrow("resolved");
    await service.resolvePermission("different-host", "worker", "actual-card");
    expect(f.withdraw).not.toHaveBeenCalled();
    await service.resolvePermission("same-host", "worker", "actual-card");
    expect(f.withdraw).toHaveBeenCalledOnce();
    await service.settled("manager");
    expect(await service.list("manager")).toEqual([]);
    await service.put({ ...terminal, observationId: "different-turn" });
    await vi.waitFor(() => expect(f.offers).toHaveLength(2));
    f.revoke();
    await expect(f.offers[1]!.validateBeforeDispatch!()).rejects.toThrow("authorized");
    await service.settled("manager");
    expect(f.offers).toHaveLength(2);
    expect(await service.list("manager")).toEqual([]);
  } finally { await service.close(); await f.close(); }
});


test("a fast Lead turn settling before its first handoff receipt does not strand an unresolved outcome", async () => {
  const f = await fixture(true);
  const { service } = f;
  try {
    await service.put(terminal);
    await vi.waitFor(() => expect(f.offers).toHaveLength(1));
    await service.settled("manager");
    expect(f.offers).toHaveLength(1);
    f.handoff(0);
    await vi.waitFor(() => expect(f.offers).toHaveLength(2));
    f.handoff(1);
    await service.settled("manager");
    expect(f.offers).toHaveLength(2);
  } finally { await service.close(); await f.close(); }
});


test("a crash after an uncertain dispatch retains the outcome for the manager without automatically replaying it", async () => {
  const f = await fixture();
  let recovered: ReturnType<typeof f.recover> | undefined;
  try {
    await f.service.put(terminal);
    await vi.waitFor(() => expect(f.offers).toHaveLength(1));
    const first = f.offers[0]!.messageId!;
    f.pending.delete(first); // queue disappeared; do not infer it reached the provider
    await f.service.close();
    recovered = f.recover();
    await recovered.resumeRecorded();
    await recovered.settled("manager");
    expect(f.offers).toHaveLength(1);
    expect(await recovered.list("manager")).toMatchObject([{ state: "offered", attempts: 1 }]);
    // A durable handoff receipt, if later reconciled from the exact message,
    // is different from an absent queue record and allows one bounded reoffer.
    f.durableReceipts.add(first);
    await recovered.settled("manager");
    expect(f.offers).toHaveLength(2);
  } finally { await f.service.close(); await recovered?.close(); await f.close(); }
});


test("an occupied inbox explicitly rejects backpressure without evicting valid unresolved records", async () => {
  const f = await fixture();
  try {
    f.service.stop("manager");
    for (let number = 0; number < 64; number++)
      await f.service.put({ ...terminal, observationId: "bounded-event-" + number });
    await expect(f.service.put({ ...terminal, observationId: "overflow" }))
      .rejects.toThrow("inbox is full; the original direct worker notification is retained");
    expect(await f.service.list("manager")).toHaveLength(16);
    expect(f.offers).toHaveLength(0);
  } finally { await f.service.close(); await f.close(); }
});

test("an addressed list continues without treating its cursor as permission", async () => {
  const f = await fixture();
  const { service } = f;
  try {
    service.stop("manager");
    for (let number = 0; number < 18; number++)
      await service.put({ ...terminal, observationId: "list-event-" + number });
    const first = await service.listPage("manager");
    expect(first.outcomes).toHaveLength(16);
    expect(first.nextCursor).toBe(first.outcomes.at(-1)!.id);
    expect(await service.list("manager")).toEqual(first.outcomes);
    expect(await service.acknowledge("manager", first.nextCursor!)).toBe(true);
    const remaining = await service.listPage("manager", first.nextCursor!);
    expect(remaining.outcomes).toHaveLength(2);
    expect(remaining.nextCursor).toBeNull();
    expect(remaining.outcomes.every((row) => !first.outcomes.some((entry) => entry.id === row.id))).toBe(true);
    expect(await service.listPage("unrelated-manager", first.nextCursor!)).toEqual({
      outcomes: [], nextCursor: null,
    });
    f.revoke();
    expect(await service.listPage("manager", first.nextCursor!)).toEqual({
      outcomes: [], nextCursor: null,
    });
  } finally { await service.close(); await f.close(); }
});

test("an ended assignment does not reoffer, but unresolved status stays visible under its original owner link", async () => {
  const f = await fixture();
  try {
    await f.service.put(terminal);
    await vi.waitFor(() => expect(f.offers).toHaveLength(1));
    f.handoff(0);
    f.finishAssignment();
    await f.service.settled("manager");
    expect(f.offers).toHaveLength(1);
    const [row] = await f.service.list("manager");
    expect(row).toMatchObject({ event: "finished" });
    f.revoke();
    expect(await f.service.list("manager")).toEqual([]);
    expect(await f.service.acknowledge("manager", row!.id)).toBe(false);
  } finally { await f.service.close(); await f.close(); }
});

test("a known-unsent sealed notice survives queue and inbox restart and waits for restored owner assignment proof", async () => {
  const paseoHome = await mkdtemp(join(tmpdir(), "paseo-restored-manager-outcome-"));
  const store = createMemoryAgentMessageQueueStore();
  const offers: string[] = [];
  const ready = Promise.withResolvers<void>();
  const live = (running: boolean) => {
    const delivery = createAgentMessageDelivery({
      store,
      isRunning: () => running,
      dispatch: async (request) => {
        expect(request.admit()).toBe(true);
        request.markProviderHandoff();
        offers.push(...request.messageIds);
        return "turn_started";
      },
      onError: () => {},
    });
    const inbox = createManagementOutcomes({
      paseoHome,
      messages: () => delivery,
      verify: async () => true,
      onError: () => {},
    });
    return { delivery, inbox };
  };
  const first = live(true);
  let restarted: ReturnType<typeof live> | undefined;
  try {
    await first.inbox.put(terminal);
    await vi.waitFor(async () => expect(await store.listAll()).toMatchObject([{ state: "queued" }]));
    const [saved] = await store.listAll();
    await first.inbox.close();
    await first.delivery.close();
    restarted = live(false);
    await restarted.delivery.start({
      restoreGuard: (record) => restarted!.inbox.restoredGuard(record, ready.promise),
    });
    expect(restarted.inbox.restoredGuard({ ...saved!, state: "dispatching" }, ready.promise)).toBeUndefined();
    const changed = restarted.inbox.restoredGuard({ ...saved!, text: "unrelated text" }, ready.promise);
    expect(changed).toBeTypeOf("function");
    expect(offers).toEqual([]);
    await restarted.inbox.resumeRecorded();
    ready.resolve();
    await expect(changed!()).rejects.toThrow("does not match");
    await vi.waitFor(() => expect(offers).toEqual([saved!.id]));
    await vi.waitFor(async () => expect(await restarted!.inbox.list("manager"))
      .toMatchObject([{ state: "handed_off", attempts: 1 }]));
  } finally {
    ready.resolve();
    await first.inbox.close();
    await first.delivery.close();
    await restarted?.inbox.close();
    await restarted?.delivery.close();
    await rm(paseoHome, { recursive: true, force: true });
  }
});
