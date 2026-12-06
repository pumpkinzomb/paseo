import { describe, expect, test, vi } from "vitest";
import { LeadCompactionGate } from "./lead-compaction-gate.js";

function latch() {
  let done!: () => void;
  const promise = new Promise<void>((resolve) => {
    done = resolve;
  });
  return { done, promise };
}

describe("lead compaction admission", () => {
  test("an already-admitted user message wins before compaction starts", async () => {
    const gate = new LeadCompactionGate();
    const pending = latch();
    const input = gate.admitPrompt("lead", () => pending.promise);
    const work = vi.fn(async () => {});
    expect(gate.start("lead", work)).toBeNull();
    pending.done();
    await input;
    expect(work).not.toHaveBeenCalled();
  });

  test.each(["success", "failure"])(
    "held inputs drain once in order after compaction %s",
    async (outcome) => {
      const gate = new LeadCompactionGate();
      const compact = latch();
      const firstTurn = latch();
      const events: string[] = [];
      const maintenance = gate.start("lead", async () => {
        await compact.promise;
        events.push("settled");
        if (outcome === "failure") throw new Error("compaction failed");
      });
      const drained = maintenance?.catch(() => {});
      const first = gate.enqueue("lead", async () => {
        events.push("first");
        return { response: "one", settled: firstTurn.promise };
      });
      const second = gate.enqueue("lead", async () => {
        events.push("second");
        return { response: "two", settled: Promise.resolve() };
      });
      expect(gate.enqueue("different lead", vi.fn())).toBeUndefined();
      expect(events).toEqual([]);
      compact.done();
      await expect(first).resolves.toBe("one");
      expect(events).toEqual(["settled", "first"]);
      firstTurn.done();
      await expect(second).resolves.toBe("two");
      await drained;
      expect(events).toEqual(["settled", "first", "second"]);
    },
  );
});
