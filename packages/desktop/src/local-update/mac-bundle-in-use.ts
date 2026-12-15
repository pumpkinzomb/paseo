import { execFile } from "node:child_process";
import { promisify } from "node:util";

const exec = promisify(execFile);
export async function macBundleInUse(file: string) {
  if (process.platform !== "darwin") return true;
  const env = { PATH: "/usr/bin:/bin:/usr/sbin:/sbin", LC_ALL: "C" };
  const ps = await exec("/bin/ps", ["-axo", "command="], {
    timeout: 5000,
    maxBuffer: 4 * 1024 * 1024,
    env,
  });
  if (ps.stderr || ps.stdout.includes(file)) return true;
  try {
    const result = await exec(
      "/usr/sbin/lsof",
      ["-nP", "-a", "-u", String(process.getuid!()), "-t", "+D", file],
      { timeout: 10000, maxBuffer: 1024 * 1024, env },
    );
    return Boolean(result.stderr || result.stdout.trim());
  } catch (error) {
    const result = error as { code?: number; stdout?: string; stderr?: string };
    if (result.code === 1 && !result.stdout && !result.stderr) return false;
    throw error;
  }
}
