import { randomUUID } from "node:crypto";
import { describe, expect, test, vi } from "vitest";
import {
  RemoteTaskOutcomeEventSchema,
  type RemoteTaskOutcomeEvent,
} from "@getpaseo/protocol/remote-task-outcomes";
import { createProtectedRemoteOutcomeFeed } from "./remote-workspace-task-outcome-feed.js";

function fixture() {
  const assignmentId = randomUUID();
  const worker = randomUUID();
  const createdAt = "2026-12-01T02:01:01.000Z";
  const row = (character: string, overrides: Partial<RemoteTaskOutcomeEvent> = {}) => ({
    id: character.repeat(64),
    assignmentId,
    childAgentId: worker,
    childWorkspaceId: "fixture-workspace",
    event: "finished" as const,
    createdAt,
    ...overrides,
  });
  let listener: ((value: RemoteTaskOutcomeEvent) => void) | undefined;
  const snapshot = vi.fn(async () => [] as RemoteTaskOutcomeEvent[]);
  const stop = vi.fn(() => { listener = undefined; });
  const sendSnapshot = vi.fn(async (_events: RemoteTaskOutcomeEvent[]) => {});
  const sendUpdate = vi.fn(async (_event: RemoteTaskOutcomeEvent) => {});
  const onFailure = vi.fn();
  const verify = vi.fn<() => Promise<{ state: "queued" } | { state: "accepted"; acceptedAt: string }>>(
    async () => ({ state: "accepted", acceptedAt: "2026-12-01T02:01:00.000Z" }),
  );
  const feed = createProtectedRemoteOutcomeFeed({
    assignmentId,
    verify,
    journal: {
      snapshot,
      observe(id, receive) {
        expect(id).toBe(assignmentId);
        listener = receive;
        return stop;
      },
    },
    sendSnapshot,
    sendUpdate,
    onFailure,
  });
  return { feed, row, snapshot, sendSnapshot, sendUpdate, verify, stop, onFailure, publish: (event: RemoteTaskOutcomeEvent) => listener?.(event) };
}

describe("protected outcome subscription", () => {
  test("captures acceptance during observer attachment without disclosing pre-acceptance rows", async () => {
    const f = fixture();
    const current = f.row("b");
    f.verify.mockResolvedValueOnce({ state: "queued" });
    f.snapshot.mockImplementation(async () => {
      f.publish(current);
      f.publish(f.row("c"));
      return [f.row("a", { createdAt: "2026-12-01T02:00:59.000Z" }), current];
    });
    await f.feed.start();
    expect(f.sendSnapshot).toHaveBeenCalledExactlyOnceWith([current]);
    await expect.poll(() => f.sendUpdate.mock.calls.map(([event]) => event.id)).toEqual(["c".repeat(64)]);
    f.feed.close();
    expect(f.stop).toHaveBeenCalledOnce();
  });

  test("revocation after subscription tears down before emitting the new status", async () => {
    const f = fixture();
    await f.feed.start();
    f.verify.mockRejectedValue(Error("revoked"));
    f.publish(f.row("e"));
    await expect.poll(() => f.stop.mock.calls.length).toBe(1);
    expect(f.sendUpdate).not.toHaveBeenCalled();
    expect(f.onFailure).toHaveBeenCalledOnce();
  });

  test("rejects other-assignment data and malformed status without disclosure", async () => {
    const f = fixture();
    await f.feed.start();
    f.publish(f.row("b", { assignmentId: randomUUID() }));
    expect(f.onFailure).toHaveBeenCalledOnce();
    expect(f.sendUpdate).not.toHaveBeenCalled();
    expect(RemoteTaskOutcomeEventSchema.safeParse(f.row("b", { requestId: randomUUID() })).success).toBe(false);
    expect(RemoteTaskOutcomeEventSchema.safeParse(f.row("b", { event: "permission-required" })).success).toBe(false);
    expect(RemoteTaskOutcomeEventSchema.safeParse(f.row("b", {
      event: "permission-required", requestId: "permission-codex-native",
    })).success).toBe(true);
    expect(RemoteTaskOutcomeEventSchema.safeParse({ ...f.row("b"), text: "untrusted" }).success).toBe(false);
  });
});
