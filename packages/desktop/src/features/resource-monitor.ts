interface Metric {
  pid: number;
  type: string;
  cpu: { percentCPUUsage: number };
  memory: { workingSetSize: number };
}

// Keep only counters, never URLs, window titles, command lines or conversation data.
export function startResourceMonitor(
  read: () => Metric[],
  report: (detail: {
    pid: number;
    type: string;
    cpuPercent: number;
    workingSetMiB: number;
  }) => void,
) {
  const samples = new Map<number, number>();
  const timer = setInterval(() => {
    try {
      const hot = new Set<number>();
      for (const metric of read()) {
        const cpu = metric.cpu.percentCPUUsage;
        if (!Number.isFinite(cpu) || cpu < 8) continue;
        hot.add(metric.pid);
        const count = (samples.get(metric.pid) ?? 0) + 1;
        samples.set(metric.pid, count);
        if (count === 3)
          report({
            pid: metric.pid,
            type: metric.type,
            cpuPercent: Math.round(cpu),
            workingSetMiB: Math.round(metric.memory.workingSetSize / 1024),
          });
      }
      for (const pid of samples.keys()) if (!hot.has(pid)) samples.delete(pid);
    } catch {
      // Process metrics can disappear during renderer shutdown.
      samples.clear();
    }
  }, 15000);
  timer.unref();
  return () => clearInterval(timer);
}
