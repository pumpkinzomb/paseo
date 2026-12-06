import { spawn } from "node:child_process";
import { dirname } from "node:path";

// Electron may no longer service JS timers during native Node/libuv cleanup.
// The fixed helper can only signal its own still-live, exact GUI parent.
const WATCH_FINAL_QUIT = `
owner=$1
executable=$2
ticks=$3
parent_is_owned_gui() {
  parent=$(/bin/ps -p "$$" -o ppid= | /usr/bin/tr -d '[:space:]')
  [ "$parent" = "$owner" ] || return 1
  command=$(/bin/ps -ww -p "$owner" -o comm=) || return 1
  [ "$command" = "$executable" ]
}
while [ "$ticks" -gt 0 ]; do
  parent_is_owned_gui || exit 0
  /bin/sleep 0.2
  ticks=$((ticks - 1))
done
parent_is_owned_gui || exit 0
/bin/kill -KILL "$owner"
`;

/**
 * Call only from Electron's final quit event, after our ordinary shutdown
 * work and window handling. A clean exit leaves the helper nothing to do.
 * This does not signal the daemon or any renderer/provider process.
 */
export function armMacFinalQuitWatchdog({
  platform = process.platform,
  executable = process.execPath,
  pid = process.pid,
  graceMs = 2_000,
  start = spawn,
  onError,
}: {
  platform?: NodeJS.Platform;
  executable?: string;
  pid?: number;
  graceMs?: number;
  start?: typeof spawn;
  onError(error: unknown): void;
}): void {
  if (platform !== "darwin" || !Number.isSafeInteger(pid) || pid <= 1) return;
  if (!Number.isSafeInteger(graceMs) || graceMs < 100 || graceMs > 30_000) return;
  const macOS = dirname(executable);
  const contents = dirname(macOS);
  const bundle = dirname(contents);
  if (!bundle.endsWith(".app") || macOS !== `${bundle}/Contents/MacOS`) return;
  try {
    const watcher = start(
      "/bin/sh",
      [
        "-c",
        WATCH_FINAL_QUIT,
        "paseo-final-quit",
        String(pid),
        executable,
        String(Math.ceil(graceMs / 200)),
      ],
      { detached: true, stdio: "ignore", shell: false },
    );
    watcher.once("error", onError);
    watcher.unref();
  } catch (error) {
    onError(error);
  }
}
