import { availableParallelism, freemem, totalmem } from "node:os";
import { statfs } from "node:fs/promises";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { readHostResources } from "./host-resources.js";

const GiB = 1024 ** 3;
const exec = promisify(execFile);
type Pressure = "normal" | "warning" | "critical" | null;
interface Sample {
  cpuPercent: number | null;
  memoryPressure: Pressure;
  swapOutMiBps: number | null;
  freeDiskGiB: number | null;
}
type Kind = "build" | "test" | "dependencies" | "container" | "render" | "research";
const unknown: Sample = {
  cpuPercent: null,
  memoryPressure: null,
  swapOutMiBps: null,
  freeDiskGiB: null,
};
const cores = availableParallelism();
const memory = totalmem() / GiB;
export function budget(sample: Sample, cpu = cores, ram = memory) {
  const { memoryPressure: p, swapOutMiBps: swap, cpuPercent: busy, freeDiskGiB: disk } = sample;
  const constrained =
    p === "critical" ||
    p === "warning" ||
    (busy ?? 0) >= 85 ||
    (swap ?? 0) >= 16 ||
    (disk !== null && disk < 8);
  const slots = constrained
    ? 1
    : Math.max(1, Math.min(4, Math.floor(cpu / 4), Math.floor(ram / 8)));
  const jobs = constrained
    ? 1
    : Math.max(1, Math.min(6, Math.floor((cpu - 1) / slots), Math.floor(ram / slots / 2)));
  return { slots, jobs, constrained };
}

// Launch defaults only. A project, user or provider can explicitly select other values.
export function buildDefaults(jobs: number, env: NodeJS.ProcessEnv = process.env) {
  const result: Record<string, string> = {};
  for (const key of [
    "CARGO_BUILD_JOBS",
    "RAYON_NUM_THREADS",
    "CMAKE_BUILD_PARALLEL_LEVEL",
    "COMPOSE_PARALLEL_LIMIT",
    "VITEST_MAX_WORKERS",
  ]) {
    if (env[key] === undefined) result[key] = String(jobs);
  }
  return result;
}
export function classifyWork(command: string): Kind | undefined {
  for (const segment of command.split(/[;&|\n]/)) {
    const executable = segment
      .trim()
      .replace(/^(?:\w+=\S+\s+)*/, "")
      .replace(/^(?:(?:env|command|npx|time|exec|pnpm exec)\s+)*/, "")
      .replace(/^\S*\//, "");
    const kind = classifyExecutable(executable);
    if (kind) return kind;
  }
  return undefined;
}
function classifyExecutable(command: string): Kind | undefined {
  // Hints only. Never parse, reconstruct or change the command used for execution.
  if (/^docker(?:\s+(?:compose|buildx))?\s+(?:[^\n;&|]*?\s)?(?:build|bake|pull)\b/.test(command))
    return "container";
  if (/^(?:ffmpeg|blender|handbrakecli)\b/i.test(command)) return "render";
  if (/^(?:pnpm|npm|yarn|bun|pip3?|uv)\s+(?:install|ci|sync)\b/.test(command))
    return "dependencies";
  if (
    /^(?:vitest|jest|pytest|playwright|nextest|go test|cargo test|(?:npm|pnpm|yarn|bun) (?:run )?test)\b/.test(
      command,
    )
  )
    return "test";
  if (
    /^(?:xcodebuild|cmake|ninja|make|tsc|tsgo|gradlew?|mvn|swift build|go build|cargo (?:build|check|clippy)|(?:npm|pnpm|yarn|bun|vite|next|turbo) (?:run )?(?:build|typecheck))\b/.test(
      command,
    )
  )
    return "build";
  return undefined;
}
export function swapBytes(text: string) {
  const pages = Number(text.match(/^Swapouts:\s+(\d+)/m)?.[1]);
  const size = Number(text.match(/page size of (\d+) bytes/)?.[1]);
  return Number.isSafeInteger(pages * size) ? pages * size : null;
}
let previous: { bytes: number; at: number } | undefined;
async function swapRate() {
  if (process.platform !== "darwin") return null;
  const now = performance.now();
  const { stdout } = await exec("/usr/bin/vm_stat", [], { timeout: 800, maxBuffer: 8192 });
  const bytes = swapBytes(stdout);
  if (bytes === null) return null;
  const last = previous;
  previous = { bytes, at: now };
  if (!last || now <= last.at || now - last.at > 60_000 || last.bytes > bytes) return null;
  return Math.round(((bytes - last.bytes) * 1000) / (now - last.at) / 1024 ** 2);
}
let snapshot: { at: number; promise: Promise<Sample> } | undefined;
function estimatePressure(ratio: number): Pressure {
  if (process.platform === "darwin") return null;
  if (ratio < 0.03) return "critical";
  if (ratio < 0.1) return "warning";
  return "normal";
}
function sharedSample() {
  const at = performance.now();
  if (snapshot && at - snapshot.at < 5000) return snapshot.promise;
  const promise = Promise.all([readHostResources(), swapRate().catch(() => null)]).then(
    ([host, swapOutMiBps]) => {
      const disk = host.disks.find((d) => d.kind === "system");
      const ratio = freemem() / totalmem();
      return {
        cpuPercent: host.cpuPercent,
        memoryPressure: host.memoryPressure ?? estimatePressure(ratio),
        swapOutMiBps,
        freeDiskGiB: disk ? Math.floor(disk.availableBytes / GiB) : null,
      } satisfies Sample;
    },
  );
  snapshot = { at, promise };
  return promise;
}
async function measure(cwd?: string): Promise<Sample> {
  const host = await sharedSample();
  if (!cwd) return host;
  const disk = await statfs(cwd).catch(() => null);
  return disk ? { ...host, freeDiskGiB: Math.floor((disk.bavail * disk.bsize) / GiB) } : host;
}

interface Ticket {
  kind: Kind;
  disk: number | null;
  start: (urgent: boolean) => void;
}
export class HostWorkload {
  private active = new Set<Ticket>();
  private queue: Ticket[] = [];
  private delayed = 0;
  private overflow = 0;
  private last = unknown;
  private refresh?: NodeJS.Timeout;
  private watch() {
    if (this.refresh || !this.queue.length) return;
    this.refresh = setTimeout(() => {
      this.refresh = undefined;
      void this.inspect().then(() => this.drain());
    }, 5000);
  }
  constructor(
    private readonly probe: (cwd?: string) => Promise<Sample> = measure,
    private readonly waitMs = 6000,
  ) {}
  private async inspect(cwd?: string) {
    let timer: NodeJS.Timeout | undefined;
    try {
      this.last = await Promise.race([
        this.probe(cwd),
        new Promise<Sample>((resolve) => {
          timer = setTimeout(() => resolve(unknown), 900);
        }),
      ]);
    } catch {
      this.last = unknown;
    } finally {
      clearTimeout(timer);
    }
    return this.last;
  }
  async status() {
    const metrics = await this.inspect();
    this.drain();
    return {
      ...metrics,
      ...budget(metrics),
      cores,
      memoryGiB: Math.round(memory),
      running: this.active.size,
      workloads: [...new Set([...this.active].map((t) => t.kind))],
      waiting: this.queue.length,
      delayed: this.delayed,
      overflow: this.overflow,
    };
  }
  private plan(ticket: Ticket) {
    return budget({ ...this.last, freeDiskGiB: ticket.disk ?? this.last.freeDiskGiB });
  }
  private drain() {
    while (this.queue.length && this.active.size < this.plan(this.queue[0]!).slots)
      this.queue[0]!.start(false);
    this.watch();
  }
  async run<T>(
    kind: Kind,
    signal: AbortSignal | undefined,
    task: (jobs: number) => Promise<T>,
    options: { cwd?: string; immediate?: boolean } = {},
  ): Promise<T> {
    signal?.throwIfAborted();
    const sampled = options.immediate ? this.last : await this.inspect(options.cwd);
    signal?.throwIfAborted();
    const { ticket: admitted, jobs } = await new Promise<{ ticket: Ticket; jobs: number }>(
      (resolve, reject) => {
        let timer: NodeJS.Timeout | undefined;
        const remove = () => {
          clearTimeout(timer);
          signal?.removeEventListener("abort", abort);
          const index = this.queue.indexOf(ticket);
          if (index >= 0) this.queue.splice(index, 1);
          if (!this.queue.length) {
            clearTimeout(this.refresh);
            this.refresh = undefined;
          }
        };
        const abort = () => {
          remove();
          this.drain();
          reject(signal?.reason);
        };
        const ticket: Ticket = {
          kind,
          disk: sampled.freeDiskGiB,
          start: (urgent) => {
            remove();
            const plan = this.plan(ticket);
            if (urgent && !options.immediate) this.overflow++;
            this.active.add(ticket);
            resolve({ ticket, jobs: this.active.size > plan.slots ? 1 : plan.jobs });
          },
        };
        if (options.immediate) {
          ticket.start(true);
          return;
        }
        this.queue.push(ticket);
        this.drain();
        if (!this.active.has(ticket)) {
          this.delayed++;
          signal?.addEventListener("abort", abort, { once: true });
          // The connected command RPC has 45s total, including a 30s child process.
          if (kind !== "research") timer = setTimeout(() => ticket.start(true), this.waitMs);
        }
      },
    );
    try {
      signal?.throwIfAborted();
      return await task(jobs);
    } finally {
      this.active.delete(admitted);
      this.drain();
    }
  }
}
export function providerBuildDefaults(base: Record<string, string | undefined>) {
  return buildDefaults(budget(unknown).jobs, base);
}
export const hostWorkload = new HostWorkload();
