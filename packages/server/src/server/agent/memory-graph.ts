import { itemTokens } from "./memory-budget.js";

// Only keys survive projection. Raw evidence IDs never go to the model or UI.
type Edge = "reference" | "sharedSource" | "semantic" | "lexical";
interface Insight {
  related: string[];
}
const provenance = new WeakMap<Insight, ReadonlyMap<string, Edge>>();
export function traceLinks<T extends Insight>(insight: T, classify: (key: string) => Edge) {
  provenance.set(insight, new Map(insight.related.map((key) => [key, classify(key)])));
  return insight;
}
export function edgeKind(insight: Insight, key: string) {
  return provenance.get(insight)?.get(key);
}
interface Item {
  key: string;
  text: string;
  relatedTo?: string;
  needsConfirmation?: boolean;
  olderContext?: boolean;
  lastConfirmed?: string;
  updated?: string;
}
// Build a lossless extract from *current*, filtered facts, never from earlier
// digests. Direct queries automatically expand the matching member. Returning
// member IDs lets the caller commit coverage only when the whole group fits.
export function coldDigest(anchor: Item, peers: Item[], available: number) {
  const members = peers.filter(
    (p) => p.relatedTo === anchor.key && (p.needsConfirmation || p.olderContext),
  );
  for (let count = members.length; count >= 2; count--) {
    const group = members.slice(0, count);
    const history = {
      olderFactsToConfirm: group.map((p) => [
        p.key,
        p.text,
        ...(p.lastConfirmed || p.updated ? [p.lastConfirmed ?? p.updated] : []),
      ]),
    };
    const cost = itemTokens({ ...anchor, ...history }) - itemTokens(anchor);
    if (cost <= available && cost < group.reduce((n, p) => n + itemTokens(p), 0))
      return { history, cost, covered: group.map((p) => p.key) };
  }
}
