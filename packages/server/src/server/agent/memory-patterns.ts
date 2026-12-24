import type { Embedder } from "./local-embeddings.js";
import { cosine } from "./memory-vectors.js";
import { experience, type Episode } from "./memory-recovery.js";
import { originalDigest } from "./memory-consolidation.js";
import type { LocalMemoryCatalog } from "./local-memory-catalog.js";

const intent =
  /(?:선호|좋겠|좋겟|좋을듯|좋아|중요|원해|기본적|항상|평소|방식|우선|의도|앞으로|원칙|편해|스타일|prefer|usually|by default|important|always)/iu;
const transient =
  /(?:이번|오늘|잠깐|일시적|일단만|지금만|당분간|이번엔|이번에|방금|한 번만|한번만|다음까지만|only today|this time|for now|temporarily|just once)/iu;

export function candidates(episodes: Episode[], ids: string[], after: number) {
  const scoped = episodes
    .filter((e) => ids.includes(e.agentId) && e.at > after)
    .sort((a, b) => a.at - b.at);
  return [...new Map(scoped.map((e) => [e.originalDigest, e])).values()].slice(-48);
}
export function readEpisodes(catalog: LocalMemoryCatalog, refs: Episode[]) {
  const result = [];
  for (let i = 0; i < refs.length; i += 16) {
    for (const row of catalog.admittedExcerpts(refs.slice(i, i + 16))) {
      const ref = experience(row);
      if (ref) result.push({ row, ref });
    }
  }
  return result;
}
type Example = ReturnType<typeof readEpisodes>[number];
function pairScore(a: Example, b: Example, vectors: Map<string, Float32Array>) {
  if (!intent.test(a.row.text) && !intent.test(b.row.text)) return 0;
  const normalized = (s: string) => s.toLowerCase().replace(/[\s\p{P}]/gu, "");
  if (normalized(a.row.text) === normalized(b.row.text)) return 0;
  const similarity = cosine(vectors.get(a.ref.originalDigest)!, vectors.get(b.ref.originalDigest)!);
  if (similarity < 0.55) return 0;
  const common = a.ref.terms.filter((t) => b.ref.terms.includes(t)).length;
  return similarity + Math.min(common, 3) * 0.16;
}
// Cache only notebook-local derived vectors. Never enqueue a model turn or retry a busy worker.
export class PatternIndex {
  private vectors = new Map<string, Float32Array>();
  clear() {
    this.vectors.clear();
  }
  private async index(items: Example[], model: Embedder, active: () => boolean) {
    const keys = new Set(items.map((x) => x.ref.originalDigest));
    for (const k of this.vectors.keys()) if (!keys.has(k)) this.vectors.delete(k);
    const missing = items.filter((x) => !this.vectors.has(x.ref.originalDigest));
    for (let i = 0; i < missing.length; i += 8) {
      if (!active()) return false;
      const page = missing.slice(i, i + 8);
      const vectors = await model.embed(page.map((x) => x.row.text));
      if (!active() || vectors?.length !== page.length) return false;
      page.forEach((x, j) => this.vectors.set(x.ref.originalDigest, vectors[j]));
    }
    return true;
  }
  async find(catalog: LocalMemoryCatalog, refs: Episode[], active: () => boolean) {
    const model = catalog.synthesisModel();
    if (!model?.rerank || !active()) return;
    const items = readEpisodes(catalog, refs).filter((x) => !transient.test(x.row.text));
    if (items.length < 2 || !items.some((x) => intent.test(x.row.text))) return [];
    if (!(await this.index(items, model, active))) return;
    const pairs = [];
    for (const [i, a] of items.entries())
      for (const b of items.slice(0, i)) {
        const score = pairScore(a, b, this.vectors);
        if (score > 0) pairs.push({ a, b, score });
      }
    for (const { a, b } of pairs.sort((x, y) => y.score - x.score).slice(0, 4)) {
      if (!active()) return;
      const scores = await model.rerank(a.row.text, [b.row.text]);
      if (!scores || !active()) return;
      if (scores[0] >= 0) return [originalDigest(b.row), originalDigest(a.row)];
    }
    return [];
  }
}
