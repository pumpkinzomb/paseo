import { app } from "electron";
import path from "node:path";
import os from "node:os";
import { mkdtempSync, mkdirSync, realpathSync } from "node:fs";
import { createRequire } from "node:module";
import { dispatchDesktopRuntime, smokeOutputParent } from "./runtime-smoke.js";
import { installedMaintenanceMode } from "./local-update/maintenance-mode.js";
import { createSmokeProfile } from "./runtime-smoke-profile.js";

// Configure paths synchronously, before ready or importing any normal startup
// module. Normal startup owns its logging, GUI, registered hosts and controllers.
const loadCommonJs = createRequire(__filename);
if (
  process.platform === "darwin" &&
  process.argv.some((arg) => arg.startsWith("--paseo-installed-maintenance"))
) {
  // Rejection must be quiet too, before flag/environment parsing can fail.
  app.setActivationPolicy("prohibited");
}
let maintenance;
try {
  maintenance = installedMaintenanceMode(process.argv, process.env);
} catch (error) {
  fail(error);
}
if (process.argv.includes("--paseo-start-installed-daemon")) {
  if (process.platform === "darwin") app.setActivationPolicy("prohibited");
  if (process.platform !== "darwin" || !app.isPackaged || process.argv.length !== 2) {
    app.exit(1);
  } else {
    const profile = path.join(app.getPath("appData"), "Paseo", "installed-launcher");
    mkdirSync(profile, { recursive: true, mode: 0o700 });
    app.setPath("userData", profile);
    app.setPath("sessionData", profile);
    void app
      .whenReady()
      .then(async () => {
        const { runInstalledDaemonLauncher } =
          await import("./local-update/installed-daemon-launch.js");
        await runInstalledDaemonLauncher();
        return app.exit(0);
      })
      .catch(fail);
  }
} else if (maintenance) {
  if (maintenance.operation === "inspect" || maintenance.operation === "review-stranded") {
    const output = mkdtempSync(path.join(realpathSync(os.tmpdir()), "paseo-maintenance-inspect-"));
    const profile = path.join(output, "profile");
    mkdirSync(profile, { mode: 0o700 });
    app.setPath("userData", profile);
    app.setPath("sessionData", profile);
    app.setAppLogsPath(path.join(output, "logs"));
  } else if (process.platform === "darwin") {
    // Apply uses the ordinary installed singleton; inspect always uses a fresh
    // temporary Electron profile and only reads the installed home/bundle.
    app.setPath("home", os.homedir());
    app.setPath("appData", path.join(os.homedir(), "Library", "Application Support"));
    app.setPath("userData", path.join(os.homedir(), "Library", "Application Support", "Paseo"));
  }
  if (process.platform === "darwin") app.setActivationPolicy("prohibited");
  void app
    .whenReady()
    .then(async () => {
      if (process.platform === "darwin") app.setActivationPolicy("prohibited");
      const mode = maintenance!;
      if (mode.operation === "review-stranded" || mode.operation === "execute-stranded") {
        const { runStrandedMaintenanceElectron } =
          await import("./local-update/installed-maintenance-electron.js");
        await runStrandedMaintenanceElectron(mode);
      } else {
        const { runInstalledMaintenanceElectron } =
          await import("./local-update/installed-maintenance-electron.js");
        await runInstalledMaintenanceElectron(mode);
      }
      return app.exit(0);
    })
    .catch(fail);
} else
  dispatchDesktopRuntime(process.argv, {
    normal: () => {
      // Electron requires scheme registration and cold-start URL listeners before
      // ready. The normal CommonJS entry must finish synchronously, as before.
      loadCommonJs("./main.js");
    },
    quiet: () => {
      try {
        if (process.platform === "darwin") {
          app.setActivationPolicy("prohibited");
        }
        const parent = smokeOutputParent(process.argv, process.env);
        if (!parent || !app.isPackaged)
          throw new Error("Runtime smoke requires a packaged app and output directory");
        const profile = createSmokeProfile(parent, process.env, [
          app.getPath("userData"),
          app.getPath("appData"),
          app.getAppPath(),
          process.resourcesPath,
        ]);
        for (const key of Object.keys(process.env)) delete process.env[key];
        Object.assign(process.env, profile.env);
        app.setPath("home", profile.home);
        app.setPath("appData", path.join(profile.home, "app-data"));
        app.setPath("userData", profile.userData);
        app.setPath("sessionData", profile.userData);
        app.setPath("temp", profile.temp);
        app.setAppLogsPath(path.join(profile.root, "logs"));
        void import("./runtime-smoke-electron.js")
          .then(({ runElectronRuntimeSmoke }) => runElectronRuntimeSmoke(profile))
          .catch(fail);
      } catch (error) {
        fail(error);
      }
    },
  });

function fail(error: unknown): void {
  process.stdout.write(
    `${JSON.stringify({ mode: process.argv.some((arg) => arg.startsWith("--paseo-installed-maintenance")) ? "installed-maintenance" : "runtime-smoke", ok: false, error: String(error) })}\n`,
  );
  app.exit(1);
}
