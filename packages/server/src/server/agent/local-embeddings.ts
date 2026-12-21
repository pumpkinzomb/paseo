import { Worker } from "node:worker_threads";
import { join } from "node:path";

export const MODEL_ID = "paraphrase-multilingual-MiniLM-L12-v2@2c4055b1:mean128-v1";
export interface Embedder {
  embed(texts: string[]): Promise<Float32Array[] | null>;
  rerank?(query: string, passages: string[]): Promise<Float32Array | null>;
  close?(): void;
  warm?(): void;
}
export function packagedEmbedder(warn: () => void) {
  const resources = "resourcesPath" in process ? process.resourcesPath : null;
  if (typeof resources !== "string") return undefined;
  return new LocalEmbeddings(join(resources, "local-memory", "worker.mjs"), warn);
}

// One inference worker per daemon. Never queue turns behind a cold model or retry in a loop.
export class LocalEmbeddings implements Embedder {
  private worker?: Worker;
  private idle?: NodeJS.Timeout;
  private retryAt = 0;
  private pending?: (vectors: Float32Array[] | null) => void;
  private closed = false;
  constructor(
    private readonly path: string,
    private readonly warn: () => void,
  ) {}
  warm() {
    if (this.worker || this.closed || Date.now() < this.retryAt) return;
    try {
      this.worker = this.start();
      this.idle = setTimeout(() => this.dispose(), 120000).unref();
    } catch {
      this.failed();
    }
  }
  async embed(texts: string[]) {
    return texts.length ? this.infer(texts) : null;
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
