import { execFileSync } from "node:child_process";
import { realpathSync, statSync } from "node:fs";
import path from "node:path";
import os from "node:os";

/** Maintenance bypasses GUI shell initialization. Add only conventional, owned
 * tool directories; never import shell startup or inherited runtime overrides. */
export function installedDaemonEnv(env: NodeJS.ProcessEnv, home = os.homedir()): NodeJS.ProcessEnv {
  const entries = (env.PATH ?? "/usr/bin:/bin:/usr/sbin:/sbin").split(path.delimiter);
  for (const directory of [
    path.join(home, ".local", "bin"),
    "/opt/homebrew/bin",
    "/usr/local/bin",
  ]) {
    try {
      const stat = statSync(directory);
      if (
        !stat.isDirectory() ||
        (stat.uid !== 0 && stat.uid !== process.getuid?.()) ||
        stat.mode & 0o022
      )
        continue;
      if (!entries.includes(directory)) entries.push(directory);
    } catch {
      // An absent optional tool directory does not block maintenance.
    }
  }
  const temp = stableInstalledTemp(env);
  return { ...env, PATH: entries.join(path.delimiter), TMPDIR: temp, TMP: temp, TEMP: temp };
}

/** Persistent successors must not retain the maintenance controller's disposable scratch. */
export function stableInstalledTemp(env: NodeJS.ProcessEnv): string {
  const queryEnv = { ...env };
  delete queryEnv.TMPDIR;
  delete queryEnv.TMP;
  delete queryEnv.TEMP;
  if (process.platform !== "darwin")
    throw new Error("Installed persistent temp discovery is unavailable on this host");
  const reported = execFileSync("/usr/bin/getconf", ["DARWIN_USER_TEMP_DIR"], {
    env: queryEnv,
    encoding: "utf8",
    timeout: 5000,
  }).trim();
  const canonical = realpathSync(reported),
    info = statSync(canonical);
  // This OS-owned namespace cannot name a checkout, candidate or control directory.
  if (
    !/^\/private\/var\/folders\/[^/]+\/[^/]+\/T$/.test(canonical) ||
    !info.isDirectory() ||
    info.uid !== process.getuid?.() ||
    info.mode & 0o077
  )
    throw new Error("Installed persistent temp root is not a private OS user directory");
  return canonical;
}
