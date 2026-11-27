import { randomUUID } from "node:crypto";

export type LeadCompactionEvent =
  | { operationId: string; phase: "started" }
  | { operationId: string; phase: "finished"; outcome: "succeeded" | "failed" | "canceled" };

interface Lane {
  maintenance: Promise<void>;
  tail: Promise<void>;
}

/** Optional compaction owns a per-session admission lane, not a provider prompt. */
export class LeadCompactionGate {
  private readonly promptAdmissions = new Map<string, number>();
  private readonly lanes = new Map<string, Lane>();

  start(
    key: string,
    work: () => Promise<void>,
    publish: (event: LeadCompactionEvent) => void = () => {},
  ): Promise<void> | null {
    if (this.lanes.has(key) || this.promptAdmissions.has(key)) return null;
    // Publish the lane synchronously, before invoking the adapter.
    const operationId = randomUUID();
    const maintenance = Promise.resolve().then(async () => {
      publish({ operationId, phase: "started" });
      try {
        await work();
      } catch (error) {
        publish({ operationId, phase: "finished", outcome: "failed" });
        throw error;
      }
      publish({ operationId, phase: "finished", outcome: "succeeded" });
    });
    const drained = maintenance.then(
      () => undefined,
      () => undefined,
    );
    const lane = { maintenance: drained, tail: drained };
    this.lanes.set(key, lane);
    this.clearAfter(key, lane, drained);
    return maintenance;
  }

  admitPrompt<T>(key: string, start: () => Promise<T>): Promise<T> {
    this.promptAdmissions.set(key, (this.promptAdmissions.get(key) ?? 0) + 1);
    return Promise.resolve()
      .then(start)
      .finally(() => {
        const count = this.promptAdmissions.get(key) ?? 1;
        if (count === 1) this.promptAdmissions.delete(key);
        else this.promptAdmissions.set(key, count - 1);
      });
  }

  waitForMaintenance(key: string): Promise<void> | undefined {
    return this.lanes.get(key)?.maintenance;
  }

  enqueue<T>(
    key: string,
    dispatch: () => Promise<{ response: T; settled: Promise<void> }>,
  ): Promise<T> | undefined {
    const lane = this.lanes.get(key);
    if (!lane) return undefined;
    const admitted = lane.tail.then(dispatch);
    const tail = admitted
      .then(({ settled }) => settled)
      .then(
        () => undefined,
        () => undefined,
      );
    lane.tail = tail;
    this.clearAfter(key, lane, tail);
    return admitted.then(({ response }) => response);
  }

  private clearAfter(key: string, lane: Lane, tail: Promise<void>): void {
    void tail.then(() => {
      if (this.lanes.get(key) === lane && lane.tail === tail) this.lanes.delete(key);
    });
  }
}
