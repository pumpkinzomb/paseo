import type { OwnerMemorySnapshot } from "@getpaseo/protocol/messages";
import type { LocalMemoryCatalog } from "./local-memory-catalog.js";
import { semanticNeighbors, type Neighbors } from "./memory-network.js";

// A notebook revision can be repaired in place. A generation also distinguishes
// two builds for the same revision when a repair invalidates in-flight work.
export class MemoryMapIndex {
  private cache?: { revision: number; links: Neighbors };
  private build?: { revision: number; generation: number; work: Promise<void> };
  private generation = 0;
  constructor(
    private readonly catalog: Pick<LocalMemoryCatalog, "notebookVectors"> | undefined,
    private readonly read: () => Promise<OwnerMemorySnapshot>,
    private readonly open: () => boolean,
  ) {}
  linksFor(revision: number) {
    return this.cache?.revision === revision ? this.cache.links : undefined;
  }
  has(revision: number) {
    return this.linksFor(revision) !== undefined;
  }
  invalidate() {
    this.generation++;
    this.cache = undefined;
  }
  settled() {
    return this.build?.work;
  }
  seed(snapshot: OwnerMemorySnapshot, vectors: Float32Array[]) {
    if (this.open() && snapshot.enabled)
      this.cache = {
        revision: snapshot.revision,
        links: semanticNeighbors(snapshot.entries, vectors),
      };
  }
  async refresh(active: () => boolean): Promise<void> {
    const catalog = this.catalog;
    const allowed = () => this.open() && active();
    if (!catalog || !allowed()) return;
    const snapshot = await this.read();
    const { revision } = snapshot;
    if (!allowed() || !snapshot.enabled || snapshot.entries.length < 2 || this.has(revision))
      return;
    const generation = this.generation;
    const prior = this.build;
    if (prior) {
      await prior.work;
      if (prior.revision !== revision || prior.generation !== generation)
        await this.refresh(active);
      return;
    }
    const work = catalog
      .notebookVectors(snapshot)
      .then(async (vectors) => {
        if (!vectors || !allowed() || generation !== this.generation) return;
        const current = await this.read();
        if (
          allowed() &&
          current.enabled &&
          current.revision === revision &&
          generation === this.generation
        )
          return this.seed(snapshot, vectors);
        return undefined;
      })
      .catch(() => {
        /* Explicit and lexical edges remain usable without local vectors. */
      })
      .finally(() => {
        this.build = undefined;
      });
    this.build = { revision, generation, work };
    return work;
  }
}
