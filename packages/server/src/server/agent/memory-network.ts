import { linkNames } from "./memory-insights.js";
import type { OwnerMemorySnapshot } from "@getpaseo/protocol/messages";
import { isLegacyMemoryTopic, memoryLinkResolver } from "@getpaseo/protocol/memory-quality";
import { cosine } from "./memory-vectors.js";

type Note = OwnerMemorySnapshot["entries"][number];
export type Neighbors = Map<string, string[]>;

// Keep the nearest semantic neighbors only. For large notebooks use a bounded
// inverted index over dominant signed coordinates, not an all-pairs matrix.
export function semanticNeighbors(notes: Note[], vectors: Float32Array[]): Neighbors {
  const buckets = new Map<number, number[]>();
  const scores = new Map<number, Map<number, number>>();
  function offer(i: number, j: number, score: number) {
    const row = scores.get(i) ?? new Map<number, number>();
    if (row.size === 3) {
      let weakest = -1;
      for (const [key, value] of row) if (weakest < 0 || value < row.get(weakest)!) weakest = key;
      if (score <= row.get(weakest)!) return;
      row.delete(weakest);
    }
    row.set(j, score);
    scores.set(i, row);
  }
  for (const [i, note] of notes.entries()) {
    if (isLegacyMemoryTopic(note)) continue;
    const v = vectors[i];
    const keys =
      notes.length <= 64
        ? [0]
        : Array.from(v.keys())
            .sort((a, b) => Math.abs(v[b]) - Math.abs(v[a]))
            .slice(0, 6)
            .map((k) => (v[k] < 0 ? -1 - k : k));
    const candidates = new Set<number>();
    for (const k of keys) {
      const bucket = buckets.get(k) ?? [];
      for (const j of bucket) candidates.add(j);
      bucket.push(i);
      if (bucket.length > 64) bucket.shift();
      buckets.set(k, bucket);
    }
    for (const j of candidates) {
      const score = cosine(v, vectors[j]);
      // Similarity is navigation evidence, never agreement or a new fact.
      if (score < 0.8) continue;
      offer(i, j, score);
      offer(j, i, score);
    }
  }
  return new Map(
    [...scores].map(([i, row]) => [
      notes[i].key,
      [...row]
        .sort((a, b) => b[1] - a[1])
        .slice(0, 3)
        .map(([j]) => notes[j].key),
    ]),
  );
}

export function networkSummary(notes: Note[], insights: { key: string; related: string[] }[]) {
  const visible = notes.filter((n) => !isLegacyMemoryTopic(n));
  const resolve = memoryLinkResolver(visible.map((n) => n.key));
  const seen = new Set<string>();
  const connected = new Set<string>();
  let missing = 0;
  function connect(a: string, b: string) {
    if (a === b) return;
    connected.add(a);
    connected.add(b);
    seen.add(JSON.stringify([a, b].sort()));
  }
  for (const note of visible) {
    const links = linkNames(note.text);
    for (const key of links) {
      const target = resolve(key);
      if (target) connect(note.key, target);
      else missing++;
    }
  }
  const direct = seen.size;
  for (const item of insights) {
    if (!resolve(item.key)) continue;
    for (const key of item.related) if (resolve(key)) connect(item.key, key);
  }
  return {
    notes: visible.length,
    direct,
    suggested: seen.size - direct,
    isolated: visible.length - connected.size,
    missingLinks: missing,
  };
}
