import { cosine, type Similarities } from "./memory-vectors.js";

export interface MemoryDocument {
  title?: string;
  text: string;
  updated: number;
  evidence?: readonly string[];
}
interface Candidate {
  index: number;
  updated: number;
  lexical: number;
  semantic: number;
  temporal: number;
  graph: number;
  score: number;
  related: number[];
}

function timeWindow(query: string, now: number) {
  const day = new Date(now);
  day.setHours(0, 0, 0, 0);
  const start = day.getTime();
  const exact = query.match(/\b(\d{4})-(\d{2})-(\d{2})\b/u);
  if (exact) {
    const date = new Date(Number(exact[1]), Number(exact[2]) - 1, Number(exact[3]));
    return [date.getTime(), date.setDate(date.getDate() + 1)];
  }
  if (/어제|\byesterday\b/iu.test(query)) return [day.setDate(day.getDate() - 1), start];
  if (/오늘|\btoday\b/iu.test(query)) return [start, now + 1];
  if (/지난주|지난 주|\blast week\b/iu.test(query)) {
    const end = day.setDate(day.getDate() - ((day.getDay() + 6) % 7));
    return [day.setDate(day.getDate() - 7), end];
  }
  if (/최근|요즘|\brecent(?:ly)?\b/iu.test(query))
    return [day.setDate(day.getDate() - 30), now + 1];
  return undefined;
}

function relationships(docs: MemoryDocument[], vectors?: Float32Array[]) {
  const links = docs.map(() => [] as number[]);
  for (let i = 0; i < docs.length; i++) {
    for (let j = 0; j < i; j++) {
      const shared = docs[i].evidence?.some((id) => docs[j].evidence?.includes(id));
      if (shared || (vectors && cosine(vectors[i], vectors[j]) >= 0.79)) {
        links[i].push(j);
        links[j].push(i);
      }
    }
  }
  return links;
}

function fuse(
  candidates: Candidate[],
  field: "lexical" | "semantic" | "temporal" | "graph",
  weight: number,
) {
  const ranked = candidates.filter((c) => c[field] > 0).sort((a, b) => b[field] - a[field]);
  let rank = 0;
  for (const [i, c] of ranked.entries()) {
    if (i && c[field] !== ranked[i - 1][field]) rank = i;
    c.score += (weight * 10) / (10 + rank);
  }
}

function rerank(candidates: Candidate[], vectors?: Float32Array[]) {
  const remaining = new Set(candidates);
  // Shortlisted candidates retain their original, potentially sparse indices.
  const penalties = new Map<Candidate, number>();
  const ordered: Candidate[] = [];
  while (remaining.size) {
    let best: Candidate | undefined;
    let max = -Infinity;
    for (const item of remaining) {
      const redundancy = penalties.get(item) ?? 0;
      const utility = item.score * (1 - redundancy);
      if (utility > max || (utility === max && best && item.updated > best.updated)) {
        best = item;
        max = utility;
      }
    }
    if (!best) break;
    ordered.push(best);
    remaining.delete(best);
    if (vectors)
      for (const item of remaining)
        penalties.set(
          item,
          Math.max(
            penalties.get(item) ?? 0,
            cosine(vectors[item.index], vectors[best.index]) - 0.7,
          ),
        );
  }
  return ordered;
}

export function hybridRank(
  query: string,
  docs: MemoryDocument[],
  lexical: number[],
  similarities?: Similarities,
  now = Date.now(),
) {
  const window = timeWindow(query, now);

  const candidates = docs.map(({ updated }, index) => {
    const similarity = similarities?.scores[index] ?? 0;
    const temporal =
      window && updated >= window[0] && updated < window[1]
        ? 1 + (updated - window[0]) / (window[1] - window[0])
        : 0;
    return {
      index,
      updated,
      lexical: lexical[index],
      semantic: similarity >= 0.42 ? similarity : 0,
      temporal,
      graph: 0,
      score: 0,
      related: [] as number[],
    };
  });
  // Score every record, but bound quadratic graph and diversity work independently.
  const windowSize = 64;
  const best = candidates
    .toSorted((a, b) => b.semantic + Math.log1p(b.lexical) - (a.semantic + Math.log1p(a.lexical)))
    .slice(0, windowSize);
  const links = relationships(
    best.map((c) => docs[c.index]),
    similarities?.vectors && best.map((c) => similarities.vectors[c.index]),
  );
  for (const [i, item] of best.entries()) item.related = links[i].map((j) => best[j].index);
  const relevant = candidates.filter((c) => c.semantic || c.lexical);
  for (const c of relevant) {
    c.graph = c.related.filter((i) => candidates[i].semantic || candidates[i].lexical).length;
  }
  fuse(candidates, "lexical", 1);
  fuse(candidates, "semantic", 1.15);
  fuse(relevant.length ? relevant : candidates, "temporal", 1.4);
  fuse(relevant, "graph", 0.2);
  for (const c of candidates) c.score += c.semantic * 0.8 + Math.log1p(c.lexical) * 0.35;
  for (const candidate of relevant) {
    const logit = similarities?.cross?.get(candidate.index);
    if (logit !== undefined) candidate.score *= 1 + 0.55 * Math.tanh(logit / 5);
  }
  if (candidates.length <= windowSize) return rerank(candidates, similarities?.vectors);
  candidates.sort((a, b) => b.score - a.score || b.updated - a.updated);
  return [
    ...rerank(candidates.slice(0, windowSize), similarities?.vectors),
    ...candidates.slice(windowSize),
  ];
}
