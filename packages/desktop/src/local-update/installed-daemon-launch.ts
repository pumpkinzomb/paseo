import { execFile } from "node:child_process";
import os from "node:os";
import path from "node:path";
import { setTimeout as pause } from "node:timers/promises";
import { promisify } from "node:util";
import {
  readDaemonInstance,
  startDaemonInstance,
  verifyInstalledMaintenanceContinuation,
  waitForDaemonReady,
} from "@getpaseo/server/daemon-control";
import {
  createNodeEntrypointInvocation,
  resolveDaemonRunnerEntrypoint,
} from "../daemon/runtime-paths.js";
import { installedDaemonEnv } from "./installed-daemon-env.js";
import { maintenancePaths, maintenanceRecord } from "./installed-maintenance.js";

const exec = promisify(execFile);
type Lock = NonNullable<Awaited<ReturnType<typeof readDaemonInstance>>>;

// The signed updater owns the journal. Only record a supervisor that is still
// parented by the specific installed application launched for this generation.
export async function startFromInstalledApp(
  installed: string,
  home: string,
  grant: string,
  acquired: (lock: Lock) => Promise<void>,
) {
  const { stdout } = await exec(
    path.join(installed, "Contents/Helpers/paseo-installed-daemon"),
    [],
    {
      env: {
        PATH: "/usr/bin:/bin",
        HOME: os.homedir(),
        PASEO_HOME: home,
        PASEO_INSTALLED_MAINTENANCE_GRANT: grant,
      },
      timeout: 20000,
      maxBuffer: 4096,
    },
  );
  const pid = Number(stdout.trim());
  if (!Number.isSafeInteger(pid) || pid <= 1) throw Error("Missing installed launcher PID");
  const deadline = Date.now() + 120000;
  while (Date.now() < deadline) {
    const instance = await readDaemonInstance(home);
    if (instance) {
      const parent = await exec("/bin/ps", ["-p", String(instance.pid), "-o", "ppid="], {
        timeout: 5000,
        maxBuffer: 1024,
      });
      if (Number(parent.stdout.trim()) !== pid) throw Error("Unexpected supervisor parent");
      await acquired(instance);
      return waitForDaemonReady(home, { instance, timeoutMs: 60000 });
    }
    process.kill(pid, 0);
    await pause(100);
  }
  throw Error("Installed launcher did not publish a supervisor");
}

// Runs in the installed app without opening the UI or claiming its singleton.
export async function runInstalledDaemonLauncher() {
  const home = process.env.PASEO_HOME;
  const grant = process.env.PASEO_INSTALLED_MAINTENANCE_GRANT;
  const user = os.homedir();
  if (
    !home ||
    !grant ||
    process.execPath !== path.join(user, "Documents/Paseo/Neko Agent.app/Contents/MacOS/Neko Agent")
  )
    throw Error("Expected installed Paseo launcher");
  await verifyInstalledMaintenanceContinuation(home, grant);
  const { payload } = JSON.parse(Buffer.from(grant, "base64").toString("utf8"));
  const { control } = maintenancePaths(user, payload.candidateToken);
  const phase = JSON.parse((await maintenanceRecord(path.join(control, "phase.json"))).bytes);
  if (phase.phase !== "starting" || phase.generation !== payload.generation)
    throw Error("Unexpected daemon launch phase");
  const invocation = createNodeEntrypointInvocation({
    entrypoint: resolveDaemonRunnerEntrypoint(),
    argvMode: "node-script",
    args: [],
    baseEnv: installedDaemonEnv({
      ...process.env,
      PASEO_INSTALLED_UPDATE_CONTROL: "1",
    }),
  });
  const result = await startDaemonInstance({
    ...invocation,
    home,
    mode: "managed",
    desktopManaged: false,
    timeoutMs: 60000,
  });
  if (!result.spawned) throw Error("Installed launcher refuses daemon adoption");
  // Stay alive until the updater has witnessed the parent PID, even on fast startup.
  const deadline = Date.now() + 20000;
  while (Date.now() < deadline) {
    const record = await maintenanceRecord(path.join(control, "acquired-instance.json")).catch(
      (error) => {
        if (error.code !== "ENOENT") throw error;
        return null;
      },
    );
    if (record) {
      const lock = JSON.parse(record.bytes);
      if (lock.pid === result.instance.pid && lock.startedAt === result.instance.startedAt) return;
    }
    await pause(100);
  }
  throw Error("Supervisor was not acknowledged");
}
