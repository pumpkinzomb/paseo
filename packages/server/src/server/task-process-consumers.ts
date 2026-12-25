import { execFile } from "node:child_process";
import { promisify } from "node:util";
import path from "node:path";
const exec = promisify(execFile);
export const TASK_IN_USE = "Task checkout still has an open process or file consumer";

/** Fail closed when process inspection is unavailable; never stop an external process. */
export async function assertNoTaskConsumers(root: string) {
  if (process.platform === "win32" || !process.getuid)
    throw new Error("Task consumer inspection is unavailable on this host");
  const [{ stdout: commands }, { stdout: files }, { stdout: environments }] = await Promise.all([
    exec("ps", ["-axo", "pid=,command="], { maxBuffer: 16 * 1024 ** 2, timeout: 10_000 }),
    exec(
      process.platform === "darwin" ? "/usr/sbin/lsof" : "lsof",
      ["-nP", "-a", "-u", String(process.getuid()), "-Fpn"],
      {
        maxBuffer: 32 * 1024 ** 2,
        timeout: 10_000,
      },
    ),
    exec("ps", ["eww", "-U", String(process.getuid()), "-o", "pid=,command="], {
      maxBuffer: 32 * 1024 ** 2,
      timeout: 10000,
    }),
  ]);
  const hasFile = files
    .split("\n")
    .some(
      (line) =>
        line.startsWith("n") &&
        (line.slice(1) === root || line.slice(1).startsWith(`${root}${path.sep}`)),
    );
  const hasCommand = commands.split("\n").some((line) => line.includes(root));
  if (hasFile || hasCommand || hasTaskTempConsumer(root, environments))
    throw new Error(TASK_IN_USE);
}

/** Inspect only temp references; never retain or report the surrounding process environment. */
export function hasTaskTempConsumer(root: string, environments: string): boolean {
  const canonical = root.replace(/^\/var\//, "/private/var/");
  return environments.split("\n").some((line) => {
    const fields = line.matchAll(
      /(?:^|\s)(?:TMPDIR|TMP|TEMP)=(.*?)(?=\s[A-Za-z_][A-Za-z0-9_]*=|$)/g,
    );
    for (const field of fields) {
      const value = field[1].trim().replace(/^\/var\//, "/private/var/");
      if (value === canonical || value.startsWith(canonical + path.sep)) return true;
    }
    return false;
  });
}
