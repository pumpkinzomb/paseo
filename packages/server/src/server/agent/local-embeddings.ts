import { createHash } from "node:crypto";
import { Worker } from "node:worker_threads";
import { join } from "node:path";

export const MODEL_ID = "paraphrase-multilingual-MiniLM-L12-v2@2c4055b1:mean128-v1";
export interface Embedder {
  readonly cold?: boolean;
  embed(texts: string[]): Promise<Float32Array[] | null>;
  rerank?(query: string, passages: string[]): Promise<Float32Array | null>;
  close?(): void;
}
export function packagedEmbedder(warn: () => void) {
  const resources = "resourcesPath" in process ? process.resourcesPath : null;
  if (typeof resources !== "string") return undefined;
  return new LocalEmbeddings(join(resources, "local-memory", "worker.mjs"), warn);
}

// One inference worker per daemon. Never queue turns behind a cold model or retry in a loop.
export class LocalEmbeddings implements Embedder {
  private worker?: Worker;
  get cold() {
    return !this.worker && !this.closed && Date.now() >= this.retryAt;
  }
  private idle?: NodeJS.Timeout;
  private retryAt = 0;
  private pending?: (vectors: Float32Array[] | null) => void;
  private closed = false;
  constructor(
    private readonly path: string,
    private readonly warn: () => void,
  ) {}
  // A late foreground query can finish while the conversation continues.
  // Reuse its vectors for recall and consolidation. Never cache the text or
  // a ranked result (the notebook may have been edited in the meantime).
  private readonly recent = new Map<string, Float32Array>();
  async embed(texts: string[]): Promise<Float32Array[] | null> {
    if (!texts.length || this.closed) return null;
    const keys = texts.map((text) => createHash("sha256").update(text).digest("hex"));
    const known = keys.map((key) => this.recent.get(key));
    const missing = new Map<string, string>();
    for (const [i, key] of keys.entries()) if (!known[i]) missing.set(key, texts[i]);
    const fresh = new Map<string, Float32Array>();
    if (missing.size) {
      const result = await this.infer([...missing.values()]);
      if (this.closed || !result || result.length !== missing.size) return null;
      let index = 0;
      for (const key of missing.keys()) {
        const vector = result[index++];
        fresh.set(key, vector);
        this.recent.set(key, vector);
        if (this.recent.size > 48) this.recent.delete(this.recent.keys().next().value!);
      }
    }
    return keys.map((key, i) => (known[i] ?? fresh.get(key)!).slice());
  }
  async rerank(query: string, passages: string[]) {
    const result = await this.infer({ query, passages });
    return result?.[0] ?? null;
  }
  private async infer(request: string[] | { query: string; passages: string[] }) {
    if (this.pending || this.closed || Date.now() < this.retryAt) return null;
    clearTimeout(this.idle);
    const timeout = setTimeout(() => this.failed(), 30000);
    const result = new Promise<Float32Array[] | null>((resolve) => {
      this.pending = resolve;
    });
    try {
      this.worker ??= this.start();
      this.worker.postMessage(request, []);
    } catch {
      this.failed();
    }
    const rows = await result;
    clearTimeout(timeout);
    this.pending = undefined;
    if (rows && !this.closed) this.idle = setTimeout(() => this.dispose(), 120000).unref();
    return rows;
  }
  private start() {
    const worker = new Worker(this.path, { execArgv: [] });
    worker.on("error", () => {
      if (this.worker === worker) this.failed();
    });
    worker.on("exit", () => {
      if (this.worker === worker) this.failed();
    });
    worker.on("message", (rows: Float32Array[] | null) => {
      if (this.worker !== worker) return;
      if (!rows) this.failed();
      else this.pending?.(rows);
    });
    worker.unref();
    return worker;
  }
  private failed() {
    this.retryAt = Date.now() + 300000;
    this.dispose();
    this.warn();
  }
  private dispose() {
    clearTimeout(this.idle);
    this.recent.clear();
    const old = this.worker;
    this.worker = undefined;
    if (old) void old.terminate();
    this.pending?.(null);
  }
  close() {
    this.closed = true;
    this.dispose();
  }
}
