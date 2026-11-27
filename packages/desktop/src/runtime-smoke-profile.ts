import { existsSync, mkdirSync, mkdtempSync, realpathSync, writeFileSync } from "node:fs";
import path from "node:path";
import os from "node:os";

export function createSmokeProfile(
  parent: string,
  inherited: NodeJS.ProcessEnv,
  protectedRoots: string[] = [],
) {
  if (realpathSync(parent) !== parent)
    throw new Error("Smoke output path must not contain symlinks");
  const userHome = inherited.HOME ?? inherited.USERPROFILE ?? os.homedir();
  for (const protectedRoot of [
    path.join(userHome, ".paseo"),
    path.join(userHome, "Library"),
    path.join(userHome, ".config"),
    path.join(userHome, ".local"),
    ...protectedRoots,
  ]) {
    const protectedPath = existsSync(protectedRoot)
      ? realpathSync(protectedRoot)
      : path.resolve(protectedRoot);
    const relative = path.relative(protectedPath, parent);
    if (
      relative === "" ||
      (!relative.startsWith(`..${path.sep}`) && relative !== ".." && !path.isAbsolute(relative))
    ) {
      throw new Error("Smoke output overlaps protected runtime state");
    }
  }
  const root = mkdtempSync(path.join(parent, "paseo-runtime-smoke-"));
  const home = path.join(root, "home");
  const daemonHome = path.join(root, "daemon");
  const userData = path.join(root, "user-data");
  const temp = path.join(root, "tmp");
  for (const directory of [home, daemonHome, userData, temp, path.join(home, "app-data")]) {
    mkdirSync(directory, { mode: 0o700 });
  }
  // Only OS launch essentials cross this boundary. No credentials or controllers.
  const env: NodeJS.ProcessEnv = {};
  for (const key of ["PATH", "SystemRoot", "WINDIR", "COMSPEC", "LANG", "LC_ALL"]) {
    if (inherited[key]) env[key] = inherited[key];
  }
  Object.assign(env, {
    HOME: home,
    USERPROFILE: home,
    TMPDIR: temp,
    TMP: temp,
    TEMP: temp,
    XDG_CONFIG_HOME: path.join(home, ".config"),
    XDG_CACHE_HOME: path.join(home, ".cache"),
    XDG_DATA_HOME: path.join(home, ".local", "share"),
    XDG_STATE_HOME: path.join(home, ".local", "state"),
    PASEO_HOME: daemonHome,
    PASEO_LISTEN: "127.0.0.1:0",
  });
  writeFileSync(
    path.join(daemonHome, "config.json"),
    JSON.stringify({
      daemon: { listen: "127.0.0.1:0", usage: { enabled: false }, relay: { enabled: false } },
    }),
    { mode: 0o600, flag: "wx" },
  );
  return { root, home, daemonHome, userData, temp, env };
}
export type SmokeProfile = ReturnType<typeof createSmokeProfile>;
