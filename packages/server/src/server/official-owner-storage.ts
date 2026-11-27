import { execFile } from "node:child_process";
import { constants } from "node:fs";
import { lstat, open, realpath } from "node:fs/promises";
import { homedir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { INSTALLED_MAINTENANCE_TRUST } from "./installed-maintenance-continuation.js";
import { getPidLockInfo } from "./pid-lock.js";

const execute = promisify(execFile);

export function isExactOfficialStorageRegistration(
  value: unknown,
  expected: {
    home: string;
    hostId: string;
    version: string;
    supervisorPid: number;
    uid: number;
  },
  lock: Awaited<ReturnType<typeof getPidLockInfo>>,
): boolean {
  if (!value || typeof value !== "object" || !lock) return false;
  const record = value as Record<string, unknown>;
  return (
    Object.keys(record).sort().join() ===
      "approved,home,listen,pid,schemaVersion,serverId,startedAt,version" &&
    record.schemaVersion === 1 &&
    record.approved === true &&
    record.home === expected.home &&
    record.serverId === expected.hostId &&
    record.version === expected.version &&
    record.pid === expected.supervisorPid &&
    lock.uid === expected.uid &&
    lock.pid === expected.supervisorPid &&
    lock.serverId === expected.hostId &&
    record.startedAt === lock.startedAt &&
    typeof lock.listen === "string" &&
    /^(?:127\.0\.0\.1|\[::1\]):[1-9]\d{0,4}$/.test(lock.listen) &&
    record.listen === lock.listen
  );
}

/** Verification does not change daemon lifecycle ownership. Registration is
 * read lazily: the installer publishes the new PID only after worker readiness. */
export async function officialOwnerStorageAuthority(input: {
  home: string;
  hostId: string;
  version: string;
}): Promise<(() => Promise<boolean>) | undefined> {
  if (
    process.platform !== "darwin" ||
    process.env.PASEO_INSTALLED_UPDATE_CONTROL !== "1" ||
    process.connected !== true ||
    !process.versions.electron
  )
    return;
  const userHome = homedir();
  const bundle = path.join(userHome, "Documents/Paseo/Paseo.app");
  const resources = path.join(bundle, "Contents/Resources");
  const expectedSource = path.join(
    resources,
    "app.asar/node_modules/@getpaseo/server/dist/server/server/official-owner-storage.js",
  );
  const helper = path.join(
    bundle,
    "Contents/Frameworks/Paseo Helper.app/Contents/MacOS/Paseo Helper",
  );
  if (fileURLToPath(import.meta.url) !== expectedSource || process.execPath !== helper) return;
  const uid = process.getuid?.();
  const supervisorPid = process.ppid;
  if (uid === undefined || supervisorPid <= 1) return;
  const sameSupervisor = () => process.connected === true && process.ppid === supervisorPid;
  try {
    if (
      (await realpath(bundle)) !== bundle ||
      (await realpath(helper)) !== helper ||
      (await realpath(input.home)) !== input.home
    )
      return;
    const { bundleId, teamId, authority } = INSTALLED_MAINTENANCE_TRUST;
    await execute(
      "/usr/bin/codesign",
      [
        "--verify",
        "--strict",
        "--deep",
        "-R",
        `=anchor apple generic and identifier "${bundleId}" and certificate leaf[subject.OU] = "${teamId}" and certificate leaf[subject.CN] = "${authority}"`,
        bundle,
      ],
      { timeout: 20_000, maxBuffer: 16_384 },
    );
  } catch {
    return;
  }

  return async () => {
    try {
      if (!sameSupervisor()) return false;
      const root = path.join(userHome, ".paseo-installed");
      const dir = await lstat(root);
      if (
        !dir.isDirectory() ||
        dir.uid !== uid ||
        (dir.mode & 0o777) !== 0o700 ||
        (await realpath(root)) !== root
      )
        return false;
      const fd = await open(
        path.join(root, "daemon.json"),
        constants.O_RDONLY | constants.O_NOFOLLOW,
      );
      try {
        const stat = await fd.stat();
        if (
          !stat.isFile() ||
          stat.uid !== uid ||
          (stat.mode & 0o777) !== 0o600 ||
          stat.nlink !== 1 ||
          stat.size > 8192
        )
          return false;
        const value: unknown = JSON.parse(await fd.readFile("utf8"));
        const lock = await getPidLockInfo(input.home);
        return (
          sameSupervisor() &&
          isExactOfficialStorageRegistration(value, { ...input, supervisorPid, uid }, lock)
        );
      } finally {
        await fd.close();
      }
    } catch {
      return false;
    }
  };
}
