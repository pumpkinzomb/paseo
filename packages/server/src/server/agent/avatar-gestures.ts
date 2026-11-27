import { randomUUID } from "node:crypto";
import {
  AvatarActionInputSchema,
  type AvatarActionInput,
  type AvatarActionAudit,
} from "@getpaseo/protocol/avatar-gesture";

export interface AvatarInteractionTarget {
  input: { agentId: string; leadAgentId: string; workspaceId: string };
  signal: AbortSignal;
  validate(): Promise<boolean>;
}
export interface AvatarGestureRoute {
  valid(): boolean;
  /** Busy means a safe steer is unavailable, not permission to interrupt/replace. */
  deliver(input: AvatarActionAudit): Promise<"delivered" | "busy">;
  whenReady(callback: () => void): () => void;
}
interface Entry {
  sequence: number;
  seen: Set<string>;
  pending: PendingAction | null;
  processing: PendingAction | null;
  timer?: ReturnType<typeof setTimeout>;
  expiry?: ReturnType<typeof setTimeout>;
  unlisten?: () => void;
  inFlight: boolean;
  lastSent: number;
  closed: boolean;
  target: AvatarInteractionTarget;
  route: AvatarGestureRoute;
}
interface PendingAction {
  audit: AvatarActionAudit;
  latestSequence: number;
  receipts: { resolve(): void; reject(error: Error): void }[];
}

/** Socket/view-owned nonverbal input; 200ms aggregation and 750ms pacing, no audio waits. */
export class AvatarGestureRuntime {
  private readonly owners = new WeakMap<object, Map<string, Entry>>();
  private readonly entries = new Set<Entry>();
  constructor(private readonly failed: (error: unknown) => void) {}
  get hasDemand() {
    return [...this.entries].some((entry) => entry.inFlight || Boolean(entry.pending));
  }

  async submit(
    owner: object,
    raw: AvatarActionInput,
    target: AvatarInteractionTarget,
    route: AvatarGestureRoute,
  ) {
    const input = AvatarActionInputSchema.parse(raw);
    if (target.signal.aborted || !route.valid()) throw new Error("Avatar interaction view changed");
    const entry = this.entryFor(owner, input, target, route);
    // Reserve ordering before asynchronous directory validation. Concurrent socket
    // requests may finish lookup in reverse order without losing repeated pokes.
    const valid = await target.validate();
    if (!valid || entry.closed || target.signal.aborted || !route.valid())
      throw new Error("Avatar interaction view changed");
    if (!entry.route.valid()) throw new Error("Avatar interaction conversation changed");
    this.coalesce(entry, input);
    const pending = entry.pending!;
    const delivered = new Promise<void>((resolve, reject) =>
      pending.receipts.push({ resolve, reject }),
    );
    // Callers may inspect admission separately; attach rejection handling immediately
    // while still returning the original completion for the socket reply.
    void delivered.catch(() => {});
    this.schedule(entry);
    return { delivered };
  }

  private entryFor(
    owner: object,
    input: AvatarActionInput,
    target: AvatarInteractionTarget,
    route: AvatarGestureRoute,
  ): Entry {
    let leases = this.owners.get(owner);
    if (!leases) {
      leases = new Map();
      this.owners.set(owner, leases);
    }
    let entry = leases.get(input.leaseId);
    const previous = entry;
    if (entry && (entry.closed || !entry.route.valid())) {
      this.cancel(entry);
      entry = undefined;
    }
    if (!entry) {
      entry = {
        sequence: previous?.sequence ?? 0,
        seen: previous?.seen ?? new Set(),
        pending: null,
        processing: null,
        inFlight: false,
        lastSent: previous?.lastSent ?? -Infinity,
        closed: false,
        target,
        route,
      };
      leases.set(input.leaseId, entry);
      this.entries.add(entry);
      const current = entry;
      target.signal.addEventListener(
        "abort",
        () => {
          this.cancel(current);
          if (leases!.get(input.leaseId) === current) leases!.delete(input.leaseId);
        },
        { once: true },
      );
    }
    if (entry.closed || input.sequence <= entry.sequence || entry.seen.has(input.eventId))
      throw new Error("Stale avatar interaction");
    entry.sequence = input.sequence;
    entry.seen.add(input.eventId);
    while (entry.seen.size > 64) entry.seen.delete(entry.seen.values().next().value!);
    return entry;
  }

  private coalesce(entry: Entry, input: AvatarActionInput) {
    const previousAction = entry.pending;
    const gesture = input.gesture;
    if (
      previousAction &&
      previousAction.audit.gesture.kind === gesture.kind &&
      previousAction.audit.gesture.region === gesture.region
    ) {
      if (previousAction.receipts.length >= 8)
        throw new Error("Too many avatar touches waiting for delivery");
      previousAction.audit.gesture.count = Math.min(
        8,
        previousAction.audit.gesture.count + gesture.count,
      );
      previousAction.audit.gesture.durationMs = Math.min(
        5000,
        previousAction.audit.gesture.durationMs + gesture.durationMs,
      );
      previousAction.latestSequence = Math.max(previousAction.latestSequence, input.sequence);
    } else {
      // Different regions form a new latest action; an already-delivered action is never replayed.
      if (previousAction && input.sequence < previousAction.latestSequence)
        throw new Error("Avatar touch superseded by a newer action");
      if (previousAction)
        this.finish(previousAction, new Error("Avatar touch replaced by a newer action"));
      entry.pending = {
        audit: { eventId: randomUUID(), receivedAt: Date.now(), gesture: { ...gesture } },
        latestSequence: input.sequence,
        receipts: [],
      };
    }
  }

  private finish(action: PendingAction, error?: Error) {
    for (const receipt of action.receipts.splice(0)) {
      if (error) receipt.reject(error);
      else receipt.resolve();
    }
  }
  private cancel(entry: Entry, error = new Error("Avatar interaction cancelled or view changed")) {
    entry.closed = true;
    if (entry.pending) this.finish(entry.pending, error);
    if (entry.processing) this.finish(entry.processing, error);
    entry.pending = null;
    clearTimeout(entry.timer);
    clearTimeout(entry.expiry);
    entry.unlisten?.();
    entry.unlisten = undefined;
    if (!entry.inFlight) this.entries.delete(entry);
  }
  private schedule(entry: Entry) {
    if (entry.closed || entry.inFlight || entry.timer || entry.unlisten || !entry.pending) return;
    entry.timer = setTimeout(
      () => {
        entry.timer = undefined;
        void this.flush(entry).catch(this.failed);
      },
      Math.max(200, entry.lastSent + 750 - Date.now()),
    );
    entry.timer.unref();
  }
  private async flush(entry: Entry) {
    if (entry.closed || entry.inFlight || !entry.pending) return;
    const action = entry.pending;
    entry.pending = null;
    entry.processing = action;
    entry.inFlight = true;
    entry.unlisten?.();
    entry.unlisten = undefined;
    try {
      if (
        Date.now() - action.audit.receivedAt > 8000 ||
        !entry.route.valid() ||
        !(await entry.target.validate()) ||
        entry.closed
      ) {
        this.cancel(entry);
        return;
      }
      const delivered = await entry.route.deliver(action.audit);
      if (delivered === "busy" && !entry.closed) {
        if (entry.pending)
          this.finish(action, new Error("Avatar touch replaced by a newer action"));
        else entry.pending = action;
        // Subscribe, then recheck via a queued flush: a completion between admission and
        // subscription cannot strand the event. There is no background state polling.
        entry.unlisten = entry.route.whenReady(() =>
          queueMicrotask(() => {
            entry.unlisten?.();
            entry.unlisten = undefined;
            clearTimeout(entry.expiry);
            this.schedule(entry);
          }),
        );
        entry.expiry = setTimeout(
          () =>
            this.cancel(
              entry,
              new Error("Avatar interaction expired while this conversation was busy"),
            ),
          Math.max(0, action.audit.receivedAt + 8000 - Date.now()),
        );
        entry.expiry.unref();
      } else {
        entry.lastSent = Date.now();
        this.finish(action);
      }
    } catch (error) {
      // Provider errors can be ambiguous acceptance. Never retry such an input automatically.
      this.cancel(
        entry,
        error instanceof Error ? error : new Error("Avatar interaction delivery failed"),
      );
      this.failed(error);
    } finally {
      entry.inFlight = false;
      entry.processing = null;
      if (entry.closed) this.entries.delete(entry);
      else if (!entry.unlisten) this.schedule(entry);
    }
  }
}
