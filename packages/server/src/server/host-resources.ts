import { execFile } from "node:child_process";
import { statfs } from "node:fs/promises";
import { cpus, homedir, type CpuInfo } from "node:os";
import { setTimeout as wait } from "node:timers/promises";
import { promisify } from "node:util";
import type { DaemonHostMetrics } from "@getpaseo/protocol/messages";

type HostResources = Omit<DaemonHostMetrics, "runningLeadCount">;
type DiskMetrics = HostResources["disks"][number];

const run = promisify(execFile);
const CACHE_TTL_MS = 5_000;
let cached: { metrics: HostResources; completedAt: number } | undefined;
let pending: Promise<HostResources> | undefined;

export function calculateCpuPercent(before: CpuInfo[], after: CpuInfo[]): number | null {
  if (before.length === 0 || before.length !== after.length) return null;
  let idle = 0;
  let total = 0;
  for (const [i, { times }] of after.entries()) {
    const old = before[i]!.times;
    for (const key of ["user", "nice", "sys", "idle", "irq"] as const) {
      const elapsed = times[key] - old[key];
      if (elapsed < 0 || !Number.isFinite(elapsed)) return null;
      if (key === "idle") idle += elapsed;
      total += elapsed;
    }
  }
  return total > 0 ? Math.round(((total - idle) * 1_000) / total) / 10 : null;
}

export function parseMacMemoryPressure(value: string): HostResources["memoryPressure"] {
  // The sysctl exposes libdispatch masks, not the kernel's internal enum.
  switch (value.trim()) {
    case "1":
      return "normal";
    case "2":
      return "warning";
    case "4":
      return "critical";
    default:
      return null;
  }
}

export function parseMacLocalVolumes(mounts: string): string[] {
  const names = new Set<string>();
  for (const line of mounts.split("\n")) {
    const match = /^\/dev\/disk\S+ on \/Volumes\/([^/]+) \(([^)]+)\)$/.exec(line);
    if (!match?.[1] || !match[2]) continue;
    const flags = match[2].split(", ");
    if (!flags.includes("local") || flags.includes("nobrowse") || flags.includes("read-only"))
      continue;
    if (match[1] !== "." && match[1] !== "..") names.add(match[1]);
  }
  return [...names].sort().slice(0, 8);
}

async function readCpu(): Promise<number | null> {
  const before = cpus();
  await wait(400);
  return calculateCpuPercent(before, cpus());
}

async function readMemoryPressure(): Promise<HostResources["memoryPressure"]> {
  if (process.platform !== "darwin") return null;
  try {
    const { stdout } = await run(
      "/usr/sbin/sysctl",
      ["-n", "kern.memorystatus_vm_pressure_level"],
      {
        timeout: 1_200,
        maxBuffer: 4_096,
      },
    );
    return parseMacMemoryPressure(stdout);
  } catch {
    return null;
  }
}

async function readDisk(path: string, kind: DiskMetrics["kind"], name: string | null) {
  try {
    const { bavail, blocks, bsize } = await statfs(path);
    const totalBytes = blocks * bsize;
    if (!Number.isSafeInteger(totalBytes) || totalBytes <= 0) return null;
    const availableBytes = Math.max(0, Math.min(totalBytes, bavail * bsize));
    if (!Number.isSafeInteger(availableBytes)) return null;
    return { kind, name, availableBytes, totalBytes };
  } catch {
    return null;
  }
}

async function readMountedDisks(): Promise<DiskMetrics[]> {
  if (process.platform !== "darwin") return [];
  try {
    const { stdout } = await run("/sbin/mount", ["-t", "apfs,hfs,exfat,msdos,ntfs"], {
      timeout: 1_200,
      maxBuffer: 128 * 1_024,
    });
    const scans = parseMacLocalVolumes(stdout).map((name) =>
      readDisk(`/Volumes/${name}`, "mounted", name),
    );
    return (await Promise.all(scans)).filter((disk) => disk !== null);
  } catch {
    return [];
  }
}

function systemDiskPath(): string {
  if (process.platform === "darwin") return "/System/Volumes/Data";
  if (process.platform === "win32") return homedir();
  return "/";
}

async function collectHostResources(): Promise<HostResources> {
  const [cpuPercent, memoryPressure, system, mounted] = await Promise.all([
    readCpu().catch(() => null),
    readMemoryPressure(),
    readDisk(systemDiskPath(), "system", null),
    readMountedDisks(),
  ]);
  return {
    sampledAt: new Date().toISOString(),
    cpuPercent,
    memoryPressure,
    disks: system ? [system, ...mounted] : mounted,
  };
}

export function readHostResources(): Promise<HostResources> {
  if (cached && performance.now() - cached.completedAt < CACHE_TTL_MS) {
    return Promise.resolve(cached.metrics);
  }
  // Sampling is demand-driven and shared across every session of this daemon.
  pending ??= collectHostResources()
    .then((metrics) => {
      cached = { metrics, completedAt: performance.now() };
      return metrics;
    })
    .finally(() => {
      pending = undefined;
    });
  return pending;
}
