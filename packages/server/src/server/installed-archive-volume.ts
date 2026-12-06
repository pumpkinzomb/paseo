import { lstat } from "node:fs/promises";
import { execFile } from "node:child_process";
import { promisify } from "node:util";

const exec = promisify(execFile);
const uuidPattern = "[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}";

/** Only query a validated device node for the exact locally resolved folder. */
export async function readInstalledArchiveVolume(root: string, expectedDev: number) {
  if (process.platform !== "darwin") return undefined;
  const opts = { timeout: 2500, maxBuffer: 64 * 1024, env: { LC_ALL: "C" } };
  try {
    const before = await lstat(root);
    if (before.dev !== expectedDev) return undefined;
    const device = (await exec("/bin/df", ["-P", root], opts)).stdout
      .split("\n")[1]?.match(/^(\/dev\/disk[0-9]+(?:s[0-9]+)+)\s/)?.[1];
    if (!device) return undefined;
    const info = (await exec("/usr/sbin/diskutil", ["info", "-plist", device], opts)).stdout;
    const volumeUuid = info.match(new RegExp(`<key>VolumeUUID</key>\\s*<string>(${uuidPattern})</string>`, "i"))?.[1]?.toLowerCase();
    const after = await lstat(root);
    if (after.dev !== before.dev || after.ino !== before.ino) return undefined;
    return volumeUuid;
  } catch {
    // No stable ID means legacy strict verification, not a weaker fallback.
    return undefined;
  }
}

export function mapArchivedDevice(
  original: { dev: number; ino: number },
  observed: { dev: number; ino: number },
  recordedUuid: string | undefined,
  mountedUuid: string | undefined,
) {
  if (original.ino !== observed.ino) return null;
  if (original.dev === observed.dev) return null;
  if (!recordedUuid || recordedUuid !== mountedUuid) return null;
  return <T extends { dev: number; ino: number }>(expected: T): T =>
    expected.dev === original.dev ? { ...expected, dev: observed.dev } : expected;
}
