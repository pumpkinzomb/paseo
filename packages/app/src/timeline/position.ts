export interface TimelinePosition {
  epoch: string;
  /** The latest seq that changed this row. */
  seq: number;
  /** The seq the row started at. Updates never move it; rewinds retire rows by it. */
  anchorSeq: number;
}

/**
 * The position of a row after an update: it moves to the update's seq and stays anchored where it
 * started. Without an incoming position the row keeps the one it has.
 */
export function advanceTimelinePosition(
  existing: TimelinePosition | undefined,
  incoming: TimelinePosition | undefined,
): { timelineCursor?: TimelinePosition } {
  if (!incoming) return existing ? { timelineCursor: existing } : {};
  if (!existing || existing.epoch !== incoming.epoch) return { timelineCursor: incoming };
  const anchorSeq = Math.min(existing.anchorSeq, incoming.anchorSeq);
  if (existing.seq === incoming.seq && existing.anchorSeq === anchorSeq) {
    return { timelineCursor: existing };
  }
  return { timelineCursor: { ...incoming, anchorSeq } };
}
