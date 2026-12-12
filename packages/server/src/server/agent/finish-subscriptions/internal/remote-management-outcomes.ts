import type { RemoteAssignmentReceipt } from "../../remote-assignment-receipts.js";
import { remoteTaskOutcomeEventSchema, type RemoteTaskOutcomeEvent } from "../../remote-workspace-task-outcomes.js";
import type { ManagementOutcomes } from "./management-outcomes.js";

type Pin = Parameters<ManagementOutcomes["put"]>[0]["pin"];
type Receipt = Pick<RemoteAssignmentReceipt, "assignmentId" | "messageId" | "proof" | "state">;
interface StatusConsumer {
  snapshot(events: readonly RemoteTaskOutcomeEvent[]): Promise<void>;
  update(event: RemoteTaskOutcomeEvent): Promise<void>;
}
type WorkerRequest = Pick<RemoteTaskOutcomeEvent,"childAgentId" | "childWorkspaceId" | "requestId">;
const key = (event: WorkerRequest) => JSON.stringify([event.childAgentId, event.childWorkspaceId, event.requestId]);
// Origin is only opening a status reader, never resending uncertain work.
const eligible = (receipt: Receipt) => receipt.state !== "rejected" &&
  receipt.assignmentId === receipt.messageId;
const toPin = (receipt: Receipt): Pin => ({
  id: receipt.assignmentId,
  managerAgentId: receipt.proof.managerAgentId,
  leadAgentId: receipt.proof.leadAgentId,
  serverId: receipt.proof.leadServerId,
  leadWorkspaceId: receipt.proof.leadWorkspaceId,
  projectId: receipt.proof.projectId,
  ownerLinkId: receipt.proof.bindingId,
});
const same = (a: Pin, b: Pin) => a.id === b.id && a.managerAgentId === b.managerAgentId &&
  a.leadAgentId === b.leadAgentId && a.serverId === b.serverId &&
  a.leadWorkspaceId === b.leadWorkspaceId && a.projectId === b.projectId && a.ownerLinkId === b.ownerLinkId;
type Feed = {
  receipt: Receipt;
  controller: AbortController;
  pending: Set<string>;
  live: boolean;
  serial: Promise<void>;
};
const ABORTED = Symbol("remote management outcome feed closed");

/** Attach only from the origin's native dispatch journal or host lifecycle. Never exposed to a model. */
export class RemoteManagementOutcomes {
  private readonly feeds = new Map<string, Feed>();
  private readonly connected = new Set<string>();
  private closed = false;

  constructor(private readonly deps: {
    localServerId: string;
    inbox: Pick<ManagementOutcomes, "put" | "resolvePermission">;
    read(assignmentId: string): Promise<Receipt | undefined>;
    list(): Promise<readonly Receipt[]>;
    ownerLinkCurrent(pin: Pin): Promise<boolean>;
    subscribe(receipt: Receipt, handler: StatusConsumer, signal: AbortSignal): Promise<void>;
    onError(error: unknown): void;
  }) {}

  private async pinCurrent(pin: Pin): Promise<boolean> {
    const receipt = await this.deps.read(pin.id);
    return Boolean(receipt && eligible(receipt) &&
      receipt.proof.managerServerId === this.deps.localServerId &&
      receipt.proof.leadServerId !== this.deps.localServerId &&
      same(pin, toPin(receipt)) && await this.deps.ownerLinkCurrent(pin));
  }

  verifyInbox(pin: Pin) { return this.pinCurrent(pin); }

  async verify(pin: Pin) {
    const active = this.feeds.get(pin.id);
    return Boolean(active?.live && !active.controller.signal.aborted && await this.pinCurrent(pin) &&
      active === this.feeds.get(pin.id) && active.live);
  }

  hasLivePermission(pin: Pin, request: WorkerRequest) {
    const feed = this.feeds.get(pin.id);
    return Boolean(feed?.live && !feed.controller.signal.aborted &&
      same(pin, toPin(feed.receipt)) && feed.pending.has(key(request)));
  }

  /** Reconnect on actual online/offline changes, not a time-based or agent poll. */
  async onlineHosts(serverIds: ReadonlySet<string>) {
    if (this.closed) return;
    const newlyOnline = new Set([...serverIds].filter((id) => !this.connected.has(id)));
    for (const [id, feed] of this.feeds) {
      if (serverIds.has(feed.receipt.proof.leadServerId)) continue;
      this.feeds.delete(id);
      feed.controller.abort(ABORTED);
    }
    this.connected.clear();
    for (const serverId of serverIds) this.connected.add(serverId);
    if (!newlyOnline.size) return;
    for (const receipt of await this.deps.list())
      if (newlyOnline.has(receipt.proof.leadServerId)) this.staged(receipt);
  }

  async ownerChanged(managerAgentId: string) {
    for (const [id, feed] of this.feeds) {
      if (feed.receipt.proof.managerAgentId !== managerAgentId ||
        await this.pinCurrent(toPin(feed.receipt)) || this.feeds.get(id) !== feed) continue;
      this.feeds.delete(id);
      feed.controller.abort(ABORTED);
    }
  }

  staged(receipt: Receipt, reattaching = false) {
    if (this.closed || !eligible(receipt) || !this.connected.has(receipt.proof.leadServerId) ||
      receipt.proof.managerServerId !== this.deps.localServerId ||
      receipt.proof.leadServerId === this.deps.localServerId ||
      this.feeds.has(receipt.assignmentId)) return;
    if (this.feeds.size >= 64) {
      this.deps.onError(Error("Protected task status subscription capacity reached; native origin and destination records are retained."));
      return;
    }
    const feed: Feed = {
      receipt,
      controller: new AbortController(),
      pending: new Set(),
      live: false,
      serial: Promise.resolve(),
    };
    this.feeds.set(receipt.assignmentId, feed);
    const pin = toPin(receipt);
    const attached = () => !this.closed && !feed.controller.signal.aborted &&
      this.feeds.get(receipt.assignmentId) === feed;
    const apply = (events: readonly RemoteTaskOutcomeEvent[], snapshot: boolean): Promise<void> => {
      const task = feed.serial.then(async () => {
        if (!attached() || !(await this.pinCurrent(pin)) || !attached()) return;
        if (events.length > 256) throw Error("Invalid bounded workspace task status snapshot.");
        const exact = events.map((event) => remoteTaskOutcomeEventSchema.parse(event));
        if (exact.some((event) => event.assignmentId !== receipt.assignmentId))
          throw Error("Remote outcome did not match the accepted assignment.");
        if (snapshot) feed.pending.clear();
        for (const event of exact) {
          if (event.event === "permission-required") feed.pending.add(key(event));
          else if (event.event === "permission-resolved") feed.pending.delete(key(event));
        }
        feed.live = true;
        for (const event of exact) {
          if (!attached()) return;
          if (event.event === "permission-resolved") {
            // The destination only publishes native resolutions for its exact worker
            // and assignment; the origin inbox checks the same canonical IDs.
            await this.deps.inbox.resolvePermission(
              pin.serverId, event.childAgentId, event.requestId!,
              { assignmentId: pin.id, workspaceId: event.childWorkspaceId },
            );
          } else {
            if (event.event === "permission-required" && !feed.pending.has(key(event))) continue;
            await this.deps.inbox.put({
              pin, observationId: event.id, childAgentId: event.childAgentId,
              childServerId: pin.serverId, childWorkspaceId: event.childWorkspaceId,
              event: event.event, ...(event.requestId ? { requestId: event.requestId } : {}),
            });
          }
        }
      });
      feed.serial = task.catch(() => undefined);
      return task;
    };
    let transportClosed = false;
    void Promise.resolve().then(async () => {
      if (!attached() || !(await this.pinCurrent(pin)) || !attached()) return;
      await this.deps.subscribe(receipt, {
        snapshot: (events) => apply(events, true),
        update: (event) => apply([event], false),
      }, feed.controller.signal);
      transportClosed = true;
    }).catch((error) => {
      if (!feed.controller.signal.aborted) this.deps.onError(error);
    }).finally(() => {
      feed.live = false;
      if (this.feeds.get(receipt.assignmentId) !== feed) return;
      this.feeds.delete(receipt.assignmentId);
      // A single physical stream close can precede directory status changes.
      // Reattach once without a timer, then wait for a real host lifecycle event.
      if (transportClosed && !reattaching && !feed.controller.signal.aborted)
        this.staged(receipt, true);
    });
  }

  async close(): Promise<void> {
    this.closed = true;
    const feeds = [...this.feeds.values()];
    for (const feed of feeds) feed.controller.abort(ABORTED);
    this.feeds.clear();
    await Promise.allSettled(feeds.map((feed) => feed.serial));
  }
}
