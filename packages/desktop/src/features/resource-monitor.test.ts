import { it, vi, expect, afterEach } from "vitest";
import { startResourceMonitor } from "./resource-monitor.js";
afterEach(() => {
  vi.useRealTimers();
});
it("reports sustained load once per episode, forgets exited processes and disposes cleanly", () => {
  vi.useFakeTimers();
  const metric = {
    pid: 17,
    type: "Tab",
    cpu: { percentCPUUsage: 15 },
    memory: { workingSetSize: 512 * 1024 },
    name: "private",
  };
  const read = vi.fn(() => [metric]);
  const report = vi.fn();
  const dispose = startResourceMonitor(read, report);
  vi.advanceTimersByTime(30000);
  expect(report).not.toHaveBeenCalled();
  read.mockReturnValueOnce([]);
  vi.advanceTimersByTime(90000);
  expect(report).toHaveBeenCalledTimes(1);
  expect(report.mock.calls[0]?.[0]).toEqual({
    pid: 17,
    type: "Tab",
    cpuPercent: 15,
    workingSetMiB: 512,
  });
  metric.cpu.percentCPUUsage = 1;
  vi.advanceTimersByTime(15000);
  metric.cpu.percentCPUUsage = 20;
  vi.advanceTimersByTime(45000);
  expect(report).toHaveBeenCalledTimes(2);
  dispose();
  expect(vi.getTimerCount()).toBe(0);
});
