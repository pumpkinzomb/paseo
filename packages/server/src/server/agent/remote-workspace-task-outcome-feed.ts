import {
  MAX_REMOTE_TASK_OUTCOMES,
  RemoteTaskOutcomeEventSchema,
  type RemoteTaskOutcomeEvent,
} from "@getpaseo/protocol/remote-task-outcomes";
import type { RemoteAssignmentReceipt } from "./remote-assignment-receipts.js";
import type { RemoteWorkspaceTaskProof } from "./remote-workspace-task-proof.js";

/** Native destination journal; no MCP/runtime callers can append through this interface. */
export interface RemoteWorkspaceTaskOutcomeJournal {
  snapshot(assignmentId: string): Promise<RemoteTaskOutcomeEvent[]>;
  observe(assignmentId: string, listener: (event: RemoteTaskOutcomeEvent) => void): () => void;
}

export function matchesRemoteAssignmentReceipt(
  receipt: RemoteAssignmentReceipt | undefined,
  assignmentId: string,
  proof: RemoteWorkspaceTaskProof,
): boolean {
  if (!receipt || receipt.assignmentId !== assignmentId || receipt.messageId !== assignmentId)
    return false;
  const bound = receipt.proof;
  return (
    bound.bindingId === proof.bindingId &&
    bound.managerServerId === proof.managerServerId &&
    bound.managerAgentId === proof.managerAgentId &&
    bound.leadServerId === proof.leadServerId &&
    bound.leadAgentId === proof.leadAgentId &&
    bound.leadWorkspaceId === proof.leadWorkspaceId &&
    bound.projectId === proof.projectId
  );
}

export function createProtectedRemoteOutcomeFeed(input: {
  assignmentId: string;
  journal: RemoteWorkspaceTaskOutcomeJournal;
  /** Recheck current route, link generation, scoped credential, and exact native receipt. */
  verify(): Promise<
    | { state: "queued" }
    | { state: "accepted"; acceptedAt: string }
  >;
  sendSnapshot(events: RemoteTaskOutcomeEvent[]): Promise<void>;
  sendUpdate(event: RemoteTaskOutcomeEvent): Promise<void>;
  onFailure(): void;
}) {
  const pending = new Map<string, RemoteTaskOutcomeEvent>();
  const seen = new Set<string>();
  let closed = false;
  let snapshotSent = false;
  let flushing = false;
  let stop: (() => void) | undefined;
  const close = () => {
    closed = true;
    pending.clear();
    stop?.();
    stop = undefined;
  };
  const fail = () => {
    if (closed) return;
    close();
    input.onFailure();
  };
  const validated = (event: RemoteTaskOutcomeEvent) => {
    const parsed = RemoteTaskOutcomeEventSchema.parse(event);
    if (parsed.assignmentId !== input.assignmentId) throw Error("Wrong assignment outcome");
    return parsed;
  };
  async function flush() {
    if (flushing || closed || !snapshotSent) return;
    flushing = true;
    try {
      while (!closed && pending.size) {
        const [id, event] = pending.entries().next().value!;
        pending.delete(id);
        if (seen.has(id)) continue;
        // The queued RPC may subscribe before the provider enters the turn,
        // but that proves no status. Only a native accepted receipt can disclose it.
        const current = await input.verify();
        if (closed) return;
        if (current.state !== "accepted" || Date.parse(event.createdAt) < Date.parse(current.acceptedAt))
          continue;
        await input.sendUpdate(event);
        seen.add(id);
      }
    } catch {
      fail();
    } finally {
      flushing = false;
    }
  }
  return {
    close,
    async start() {
      if (closed || stop) throw Error("Outcome feed is not available");
      const phase = await input.verify();
      if (closed) throw Error("Outcome feed is closed");
      const unsubscribe = input.journal.observe(input.assignmentId, (incoming) => {
        if (closed) return;
        try {
          const event = validated(incoming);
          if (!seen.has(event.id)) pending.set(event.id, event);
          if (seen.size + pending.size > MAX_REMOTE_TASK_OUTCOMES) {
            fail();
            return;
          }
          void flush();
        } catch {
          fail();
        }
      });
      if (closed) {
        unsubscribe();
        throw Error("Outcome feed is closed");
      }
      stop = unsubscribe;
      // Read after attachment even when initially queued. A provider may accept
      // during proof verification, before the listener was registered.
      const events = await input.journal.snapshot(input.assignmentId);
      if (events.length > MAX_REMOTE_TASK_OUTCOMES) throw Error("Outcome feed exceeds bounds");
      const rows = events.map(validated);
      if (new Set(rows.map(({ id }) => id)).size !== rows.length)
        throw Error("Outcome feed contains duplicate rows");
      const latest = await input.verify();
      if (closed || (phase.state === "accepted" && latest.state !== "accepted"))
        throw Error("Outcome feed lost authorization");
      const snapshot = latest.state === "accepted"
        ? rows.filter((row) => Date.parse(row.createdAt) >= Date.parse(latest.acceptedAt))
        : [];
      await input.sendSnapshot(snapshot);
      if (closed) return;
      for (const { id } of snapshot) {
        seen.add(id);
        pending.delete(id);
      }
      snapshotSent = true;
      void flush();
    },
  };
}
