import type { StreamItem } from "@/types/stream";

function isReaction(item: StreamItem): boolean {
  return item.kind === "assistant_message" && item.source === "avatar_reaction";
}

function reuseRows(
  next: StreamItem[],
  original: StreamItem[],
  previous?: StreamItem[],
): StreamItem[] {
  for (const candidate of [original, previous]) {
    if (
      candidate &&
      candidate.length === next.length &&
      candidate.every((item, index) => item === next[index])
    )
      return candidate;
  }
  return next;
}

function reactionKey(item: StreamItem): string {
  return item.kind === "assistant_message" && item.messageId
    ? `assistant:${item.messageId}`
    : item.id;
}

function sourceStarts(rows: StreamItem[]) {
  const cursors = new Map<string, { epoch: string; seq: number }>();
  for (const item of rows) {
    const cursor =
      (item.kind === "assistant_message" || item.kind === "thought"
        ? item.timelineStartCursor
        : undefined) ?? item.timelineCursor;
    const old = cursors.get(reactionKey(item));
    if (cursor && (!old || old.epoch !== cursor.epoch || cursor.seq < old.seq))
      cursors.set(reactionKey(item), cursor);
  }
  return cursors;
}

function placeReactions(
  rows: StreamItem[],
  reactions: StreamItem[],
  anchors: Map<string, number>,
): StreamItem[] {
  const cursors = sourceStarts(rows);
  const work = rows.filter((item) => !isReaction(item));
  const buckets = new Map<number, StreamItem[]>();
  for (const reaction of reactions) {
    let position = 0;
    // Source starts survive advancing timestamps/cursors, completion and replay.
    // Timestamp anchors serve only rows without canonical sequence information.
    for (let index = 0; index < work.length; index++) {
      const left = cursors.get(reactionKey(work[index])),
        right = cursors.get(reactionKey(reaction));
      const before =
        left && right && left.epoch === right.epoch
          ? left.seq <= right.seq
          : anchors.get(reactionKey(work[index]))! <= anchors.get(reactionKey(reaction))!;
      if (before) position = index + 1;
    }
    const bucket = buckets.get(position) ?? [];
    bucket.push(reaction);
    buckets.set(position, bucket);
  }
  const ordered: StreamItem[] = [];
  for (let index = 0; index <= work.length; index++) {
    ordered.push(...(buckets.get(index) ?? []));
    if (index < work.length) ordered.push(work[index]);
  }
  return ordered;
}

/** Logical head ownership stays with coding; display uses each row's first appearance. */
export function createAvatarReactionOrder() {
  let previous: { tail: StreamItem[]; head: StreamItem[] } | undefined;
  let anchors = new Map<string, number>();
  return (tail: StreamItem[], head: StreamItem[]) => {
    const rows = [...tail, ...head];
    const nextAnchors = new Map<string, number>();
    for (const item of rows) {
      const identity = reactionKey(item);
      nextAnchors.set(
        identity,
        Math.min(
          nextAnchors.get(identity) ?? Infinity,
          anchors.get(identity) ?? Infinity,
          item.timestamp.getTime(),
        ),
      );
    }
    anchors = nextAnchors;
    const reactions = rows.filter(isReaction);
    if (!reactions.length) return { tail, head };
    const ordered = placeReactions(rows, reactions, anchors);
    const firstHead = head.find((item) => !isReaction(item)) ?? head[0];
    const boundary = firstHead ? ordered.indexOf(firstHead) : ordered.length;
    previous = {
      tail: reuseRows(ordered.slice(0, boundary), tail, previous?.tail),
      head: reuseRows(ordered.slice(boundary), head, previous?.head),
    };
    return previous;
  };
}
