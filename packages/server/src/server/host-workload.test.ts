import { createProviderEnvSpec } from "./agent/provider-launch-config.js";
import { expect, it, vi, afterEach } from "vitest";
import { budget, buildDefaults, classifyWork, HostWorkload, swapBytes } from "./host-workload.js";
const normal = {
  memoryPressure: "normal" as const,
  cpuPercent: 25,
  swapOutMiBps: 0,
  freeDiskGiB: 60,
};
const loaded = { ...normal, memoryPressure: "warning" as const };
afterEach(() => {
  vi.useRealTimers();
});
it("uses pressure and recent writes rather than historical swap occupancy", () => {
  expect(budget(normal, 8, 16)).toMatchObject({ slots: 2, jobs: 3 });
  expect(budget(normal, 12, 24)).toMatchObject({ slots: 3, jobs: 3 });
  for (const load of [
    loaded,
    { ...normal, cpuPercent: 90 },
    { ...normal, swapOutMiBps: 28 },
    { ...normal, freeDiskGiB: 4 },
  ]) {
    expect(budget(load, 12, 24)).toEqual({ slots: 1, jobs: 1, constrained: true });
  }
  expect(
    swapBytes("Mach Virtual Memory Statistics: (page size of 16384 bytes)\nSwapouts: 123."),
  ).toBe(123 * 16384);
  expect(swapBytes("unknown")).toBeNull();
});
it("only provides build defaults and leaves explicit settings intact", () => {
  const env = { CARGO_BUILD_JOBS: "7", VITEST_MAX_WORKERS: "3" };
  const defaults = buildDefaults(2, env);
  expect(defaults.CARGO_BUILD_JOBS).toBeUndefined();
  expect(defaults.VITEST_MAX_WORKERS).toBeUndefined();
  expect(defaults.COMPOSE_PARALLEL_LIMIT).toBe("2");
  expect(defaults.RAYON_NUM_THREADS).toBe("2");
});
it("does not queue light commands", () => {
  for (const cmd of [
    "pwd",
    "git status",
    "git log -1",
    "ls -l",
    "cat package.json",
    "node --version",
    "echo make",
    "cat ./dist/jest",
    "git log --grep=pytest",
  ])
    expect(classifyWork(cmd)).toBeUndefined();
  for (const cmd of [
    "pnpm run build",
    "cargo test",
    "docker compose -f x.yml build",
    "docker buildx build .",
    "pytest",
    "blender -b",
    "pnpm install",
    "ffmpeg -i x",
    "cd web && pnpm exec vitest run",
  ])
    expect(classifyWork(cmd)).toBeDefined();
});
function latch() {
  let release!: () => void;
  const done = new Promise<void>((resolve) => {
    release = resolve;
  });
  return { done, release };
}
it("shares FIFO slots across projects, releases on failure and skips canceled requests", async () => {
  const pool = new HostWorkload(async () => loaded);
  const gate = latch(),
    start = latch();
  const first = pool.run("dependencies", undefined, async () => {
    start.release();
    await gate.done;
    throw Error("failed");
  });
  await start.done;
  const order: number[] = [];
  const controller = new AbortController();
  const second = pool.run("test", controller.signal, async () => order.push(2));
  const third = pool.run("build", undefined, async () => order.push(3));
  const fourth = pool.run("render", undefined, async () => order.push(4));
  expect(await pool.status()).toMatchObject({ running: 1, waiting: 3 });
  controller.abort();
  await expect(second).rejects.toThrow();
  expect(order).toEqual([]);
  gate.release();
  await expect(first).rejects.toThrow("failed");
  await Promise.all([third, fourth]);
  expect(order).toEqual([3, 4]);
  expect(await pool.status()).toMatchObject({ running: 0, waiting: 0 });
});
it("a request for immediate execution and the queue deadline both make progress", async () => {
  vi.useFakeTimers();
  const pool = new HostWorkload(async () => loaded);
  const gate = latch();
  const first = pool.run("build", undefined, () => gate.done);
  await vi.advanceTimersByTimeAsync(0);
  const task = vi.fn(async (jobs: number) => jobs);
  const next = pool.run("test", undefined, task);
  expect(await pool.run("container", undefined, async (jobs) => jobs, { immediate: true })).toBe(1);
  await vi.advanceTimersByTimeAsync(5999);
  expect(task).not.toHaveBeenCalled();
  await vi.advanceTimersByTimeAsync(1);
  expect(await next).toBe(1);
  gate.release();
  await first;
  expect(await pool.status()).toMatchObject({ overflow: 1, waiting: 0, running: 0 });
  expect(vi.getTimerCount()).toBe(0);
});
it("a stuck probe cannot stop work", async () => {
  vi.useFakeTimers();
  const pool = new HostWorkload(() => new Promise(() => {}));
  const result = pool.run("test", undefined, async () => true);
  await vi.advanceTimersByTimeAsync(901);
  expect(await result).toBe(true);
});

it("applies provider defaults only for agent launches, after explicit overrides", () => {
  const baseEnv = { CARGO_BUILD_JOBS: "17" };
  expect(createProviderEnvSpec({ baseEnv }).envOverlay.RAYON_NUM_THREADS).toBeUndefined();
  const spec = createProviderEnvSpec({
    baseEnv,
    overlays: [{ PASEO_AGENT_ID: "worker", VITEST_MAX_WORKERS: "9" }],
  });
  expect(spec.envOverlay.CARGO_BUILD_JOBS).toBeUndefined();
  expect(spec.envOverlay.VITEST_MAX_WORKERS).toBe("9");
  expect(spec.envOverlay.RAYON_NUM_THREADS).toMatch(/^[1-6]$/);
});
it("preserves a queued workspace disk constraint across status queries", async () => {
  const pool = new HostWorkload(async (cwd) => (cwd ? { ...normal, freeDiskGiB: 1 } : normal));
  const gate = latch();
  const first = pool.run("build", undefined, () => gate.done, { immediate: true });
  const next = pool.run("render", undefined, async (jobs) => jobs, { cwd: "external" });
  await vi.waitFor(async () => expect((await pool.status()).waiting).toBe(1));
  gate.release();
  await first;
  expect(await next).toBe(1);
});
