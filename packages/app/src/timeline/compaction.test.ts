import { it, expect } from "vitest";
import type { CompactionItem } from "../types/stream";
import { reconcileSplitCompactions, reconcileCompaction } from "./compaction";
const start: CompactionItem = {
  kind: "compaction",
  id: "a",
  timestamp: new Date(0),
  operationId: "A",
  turnId: "one",
  status: "loading",
  timelineCursor: { epoch: "e", seq: 1, anchorSeq: 1 },
};
const finish: CompactionItem = {
  ...start,
  id: "b",
  turnId: "two",
  status: "completed",
  outcome: "failed",
  timelineCursor: { epoch: "e", seq: 3, anchorSeq: 3 },
};
it("preserves failed operation identity when pages meet across turns", () => {
  const lanes = { tail: [start], head: [finish] };
  expect(
    reconcileSplitCompactions(lanes, {
      epoch: "e",
      ranges: [
        { startSeq: 1, endSeq: 1 },
        { startSeq: 3, endSeq: 3 },
      ],
    }),
  ).toBe(lanes);
  const loaded = { epoch: "e", ranges: [{ startSeq: 1, endSeq: 3 }] };
  const result = reconcileSplitCompactions(lanes, loaded);
  expect(result.head).toHaveLength(0);
  expect(result.tail).toMatchObject([
    { operationId: "A", outcome: "failed", timelineCursor: { anchorSeq: 1, seq: 3 } },
  ]);
  expect(reconcileSplitCompactions(result, loaded)).toBe(result);
});
it("never matches legacy completions or different operations to an identified start", () => {
  for (const operationId of [undefined, "B"])
    expect(reconcileCompaction([start], { ...finish, turnId: "one", operationId })).toBeNull();
});
