import type { CompactionItem, StreamItem } from "@/types/stream";

export function createCompactionPresentation() {
  const rowsBySource = new WeakMap<StreamItem[], CompactionItem[]>();
  const markers = (items: StreamItem[]) => {
    let rows = rowsBySource.get(items);
    if (!rows) {
      rows = items.filter(
        (item): item is CompactionItem => item.kind === "compaction"
      );
      rowsBySource.set(items, rows);
    }
    return rows;
  };
  let previousTail: StreamItem[] | undefined;
  let previousHead: StreamItem[] | undefined;
  let previousHiddenTail = new Set<CompactionItem>();
  let previousHiddenHead = new Set<CompactionItem>();
  let projectedTail: StreamItem[];
  let projectedHead: StreamItem[];

  function sameSet(left: Set<CompactionItem>, right: Set<CompactionItem>) {
    return (
      left.size === right.size && [...left].every((item) => right.has(item))
    );
  }

  return (
    tail: StreamItem[],
    head: StreamItem[],
    active: boolean,
    turnId?: string | null
  ) => {
    const hidden = [
      new Set<CompactionItem>(),
      new Set<CompactionItem>(),
    ] as const;
    const exact = new Map<string, { index: 0 | 1; row: CompactionItem }>();
    let legacyLoading: { index: 0 | 1; row: CompactionItem } | undefined;
    function visit(rows: CompactionItem[], index: 0 | 1) {
      for (const row of rows) {
        if (row.operationId) {
          const previous = exact.get(row.operationId);
          if (
            previous?.row.status === "completed" ||
            (previous && row.status === "loading")
          ) {
            hidden[index].add(row);
            continue;
          }
          if (previous) hidden[previous.index].add(previous.row);
          exact.set(row.operationId, { index, row });
          continue;
        }
        if (row.status === "completed") {
          if (legacyLoading && legacyLoading.row.turnId === row.turnId) {
            hidden[legacyLoading.index].add(legacyLoading.row);
            legacyLoading = undefined;
          }
          continue;
        }
        // Old daemons recorded native starts without an operation ID. Only the
        // current turn may still be waiting. Never mark an earlier turn successful.
        if (!active || (row.turnId !== undefined && row.turnId !== turnId)) {
          hidden[index].add(row);
          continue;
        }
        if (legacyLoading) hidden[legacyLoading.index].add(legacyLoading.row);
        legacyLoading = { index, row };
      }
    }
    visit(markers(tail), 0);
    visit(markers(head), 1);
    for (const { index, row } of exact.values()) {
      // Managed compaction can run between turns. An operation owned by a
      // finished turn, however, must not spin forever after a reconnect.
      if (
        row.status === "loading" &&
        row.turnId &&
        (!active || (turnId && turnId !== row.turnId))
      ) {
        hidden[index].add(row);
      }
    }
    const [hiddenTail, hiddenHead] = hidden;
    if (previousTail !== tail || !sameSet(previousHiddenTail, hiddenTail)) {
      projectedTail = hiddenTail.size
        ? tail.filter(
            (row) => row.kind !== "compaction" || !hiddenTail.has(row)
          )
        : tail;
      previousTail = tail;
      previousHiddenTail = hiddenTail;
    }
    if (previousHead !== head || !sameSet(previousHiddenHead, hiddenHead)) {
      projectedHead = hiddenHead.size
        ? head.filter(
            (row) => row.kind !== "compaction" || !hiddenHead.has(row)
          )
        : head;
      previousHead = head;
      previousHiddenHead = hiddenHead;
    }
    return { tail: projectedTail, head: projectedHead };
  };
}
