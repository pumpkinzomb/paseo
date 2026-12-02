import { expect, test } from "vitest";
import {
  calculateCpuPercent,
  parseMacLocalVolumes,
  parseMacMemoryPressure,
  readHostResources,
} from "./host-resources.js";

const core = (user: number, idle: number) => ({
  model: "test",
  speed: 0,
  times: { user, nice: 0, sys: 0, idle, irq: 0 },
});

test("CPU percent measures elapsed busy time across all logical cores", () => {
  const before = [core(8500, 1000), core(7500, 3000)];
  expect(calculateCpuPercent(before, [core(8575, 1025), core(7525, 3075)])).toBe(50);
  expect(calculateCpuPercent(before, before)).toBeNull();
  expect(calculateCpuPercent(before, [core(1, 9000), core(7525, 3075)])).toBeNull();
  expect(calculateCpuPercent(before, before.slice(0, 1))).toBeNull();
});

test("macOS pressure level is decoded from the userspace mask only", () => {
  expect(["1", "2\n", "4", "0", "3", ""].map(parseMacMemoryPressure)).toEqual([
    "normal",
    "warning",
    "critical",
    null,
    null,
    null,
  ]);
});

test("mount output includes a real external SSD with spaces, not network or nested mounts", () => {
  expect(
    parseMacLocalVolumes(
      [
        "/dev/disk3s1 on /System/Volumes/Data (apfs, local)",
        "/dev/disk3s3 on /Volumes/Recovery (apfs, local, journaled, nobrowse)",
        "/dev/disk6s1 on /Volumes/App Installer (hfs, local, read-only, noowners)",
        "/dev/disk4s1 on /Volumes/zombcat workspaces (apfs, local, nodev)",
        "//share/network on /Volumes/Network (smbfs, nodev)",
        "/dev/disk7s1 on /Volumes/zombcat workspaces/nested (apfs, local)",
        "/dev/disk8s1 on /Volumes/.. (apfs, local)",
        "/dev/disk9s1 on /Volumes/Other (exfat, local)",
      ].join("\n"),
    ),
  ).toEqual(["Other", "zombcat workspaces"]);
});

test("concurrent callers share a sampled host snapshot with real disk data", async () => {
  const [first, second] = await Promise.all([readHostResources(), readHostResources()]);
  expect(first).toBe(second);
  expect(await readHostResources()).toBe(first);
  expect(first.disks[0]).toMatchObject({ kind: "system", totalBytes: expect.any(Number) });
  expect(first.disks[0]!.availableBytes).toBeLessThanOrEqual(first.disks[0]!.totalBytes);
});
