import type { StreamItem, CompactionItem } from "../types/stream";
import { advanceTimelinePosition, type TimelinePosition } from "./position";
/**
 * The start that a completion at `end` closes: the nearest earlier compaction, if it is still
 * loading and in the completion's turn. Older unmatched starts stay open; their attempt was
 * interrupted. Without a turn id on both rows, a prompt between them is the turn boundary.
 * A start older than `contiguousFromSeq` also stays open: unloaded history can hold the real one.
 */
function findMatchingLoadingCompactionIndex(
  items: readonly StreamItem[],
  {
    turnId,
    end = items.length,
    contiguousFromSeq = 0,
  }: { turnId: string | undefined; end?: number; contiguousFromSeq?: number },
): number {
  let crossedPrompt = false;
  for (let index = end - 1; index >= 0; index -= 1) {
    const item = items[index];
    if (item.kind === "user_message") {
      // A prompt steered into the completion's own turn is not a boundary.
      crossedPrompt ||= turnId === undefined || item.turnId !== turnId;
    } else if (item.kind === "compaction") {
      if (item.operationId || item.status !== "loading") return -1;
      if (item.timelineCursor && item.timelineCursor.anchorSeq < contiguousFromSeq) return -1;
      const sameTurn = item.turnId && turnId ? item.turnId === turnId : !crossedPrompt;
      return sameTurn ? index : -1;
    }
  }
  return -1;
}

function completeCompaction(
  start: CompactionItem,
  completion: Pick<CompactionItem, "trigger" | "preTokens" | "timelineCursor" | "outcome">,
): CompactionItem {
  return {
    ...start,
    ...advanceTimelinePosition(start.timelineCursor, completion.timelineCursor),
    status: "completed",
    ...(completion.outcome ? { outcome: completion.outcome } : {}),
    trigger: completion.trigger ?? start.trigger,
    preTokens: completion.preTokens ?? start.preTokens,
  };
}

interface TimelineLanes {
  tail: StreamItem[];
  head: StreamItem[];
}

interface LoadedTimeline {
  epoch: string;
  /** Contiguous runs of loaded history. */
  ranges: readonly { startSeq: number; endSeq: number }[];
}

function positionInEpoch(item: StreamItem, epoch: string): TimelinePosition | undefined {
  return item.timelineCursor?.epoch === epoch ? item.timelineCursor : undefined;
}

// A later page can deliver the start of an already joined compaction again.
function dropRepeatedCompactionStarts(lanes: TimelineLanes, epoch: string): TimelineLanes {
  const joinedStarts = new Set<number>();
  for (const item of [...lanes.tail, ...lanes.head]) {
    const position = positionInEpoch(item, epoch);
    if (item.kind === "compaction" && item.status === "completed" && position) {
      joinedStarts.add(position.anchorSeq);
    }
  }
  const isRepeated = (item: StreamItem) => {
    const position = positionInEpoch(item, epoch);
    if (item.kind !== "compaction" || item.status !== "loading" || !position) return false;
    return joinedStarts.has(position.anchorSeq);
  };
  if (!lanes.tail.some(isRepeated) && !lanes.head.some(isRepeated)) return lanes;
  return {
    tail: lanes.tail.filter((item) => !isRepeated(item)),
    head: lanes.head.filter((item) => !isRepeated(item)),
  };
}

// Unloaded history between two ranges can hold the real start, so a pair never spans it.
function isLoadedTogether(
  start: StreamItem,
  completion: TimelinePosition,
  loaded: LoadedTimeline,
): boolean {
  const position = positionInEpoch(start, loaded.epoch);
  if (!position) return false;
  return loaded.ranges.some(
    (range) => range.startSeq <= position.anchorSeq && completion.seq <= range.endSeq,
  );
}

/**
 * Joins compactions whose start and completion were reduced apart, such as on two history pages.
 *
 * A completion still needs its start while it is anchored at its own seq. Joining moves the anchor
 * back to the start, so another pass changes nothing. A row without a position is left alone:
 * nothing says whether it already has its start.
 */
export function reconcileSplitCompactions(
  lanes: TimelineLanes,
  loaded: LoadedTimeline,
): TimelineLanes {
  const current = dropRepeatedCompactionStarts(lanes, loaded.epoch);
  const rows = [...current.tail, ...current.head];
  let tailLength = current.tail.length;
  let joined = false;
  for (let index = 0; index < rows.length; index += 1) {
    const completion = rows[index];
    if (completion.kind !== "compaction" || completion.status !== "completed") continue;
    const position = positionInEpoch(completion, loaded.epoch);
    if (!position || position.anchorSeq !== position.seq) continue;
    const startIndex = findCompactionStart(rows, completion, 0, index);
    const start = rows[startIndex];
    if (
      start?.kind !== "compaction" ||
      start.status !== "loading" ||
      !isLoadedTogether(start, position, loaded)
    )
      continue;

    rows[startIndex] = completeCompaction(start, completion);
    rows.splice(index, 1);
    if (index < tailLength) tailLength -= 1;
    index -= 1;
    joined = true;
  }

  if (!joined) return current;
  return { tail: rows.slice(0, tailLength), head: rows.slice(tailLength) };
}

// Neko operation IDs are authoritative. Infer a turn boundary only for legacy events.
export function findCompactionStart(
  rows: readonly StreamItem[],
  incoming: CompactionItem,
  contiguousFromSeq = 0,
  end = rows.length,
) {
  if (incoming.operationId) {
    for (let i = end - 1; i >= 0; i--) {
      const row = rows[i];
      if (row.kind === "compaction" && row.operationId === incoming.operationId) return i;
    }
    return -1;
  }
  return findMatchingLoadingCompactionIndex(rows, {
    turnId: incoming.turnId,
    contiguousFromSeq,
    end,
  });
}
export function reconcileCompaction(
  state: StreamItem[],
  incoming: CompactionItem,
  contiguousFromSeq = 0,
  preceding: readonly StreamItem[] = [],
): StreamItem[] | null {
  if (incoming.status === "loading" && !incoming.operationId) return null;
  const index = findCompactionStart(
    preceding.length ? [...state, ...preceding] : state,
    incoming,
    contiguousFromSeq,
  );
  const existing = state[index];
  if (existing?.kind !== "compaction") return null;
  if (existing.status === "completed" || incoming.status === "loading") return state;
  return [
    ...state.slice(0, index),
    completeCompaction(existing, incoming),
    ...state.slice(index + 1),
  ];
}
