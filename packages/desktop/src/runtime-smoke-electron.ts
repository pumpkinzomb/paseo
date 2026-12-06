import { writeFile } from "node:fs/promises";
import path from "node:path";
import { setTimeout as pause } from "node:timers/promises";
import { app } from "electron";
import {
  startDaemonInstance,
  readDaemonInstance,
  readLocalCredentialForTarget,
  stopDaemonInstance,
  type DaemonInstance,
} from "@getpaseo/server/daemon-control";
import { createHostClient } from "@getpaseo/client/node";
import {
  createNodeEntrypointInvocation,
  resolveDaemonRunnerEntrypoint,
} from "./daemon/runtime-paths.js";
import { runRuntimeSmoke, smokeAbortable } from "./runtime-smoke.js";

import type { SmokeProfile } from "./runtime-smoke-profile.js";

export async function runElectronRuntimeSmoke(profile: SmokeProfile): Promise<void> {
  const { root, daemonHome, env } = profile;
  const deadline = new AbortController();
  const timer = setTimeout(() => deadline.abort(new Error("Runtime smoke timed out")), 60_000);
  const abort = () => deadline.abort(new Error("Runtime smoke interrupted"));
  const beforeQuit = (event: Electron.Event) => {
    event.preventDefault();
    abort();
  };
  process.once("SIGTERM", abort);
  process.once("SIGINT", abort);
  app.on("before-quit", beforeQuit);
  let client: ReturnType<typeof createHostClient> | undefined;
  let owned: DaemonInstance | undefined;
  let error: unknown;
  try {
    await smokeAbortable(app.whenReady(), deadline.signal);
    // Reassert after Electron finishes native application initialization too.
    if (process.platform === "darwin") app.setActivationPolicy("prohibited");
    const invocation = createNodeEntrypointInvocation({
      entrypoint: resolveDaemonRunnerEntrypoint(),
      argvMode: "node-script",
      args: [],
      baseEnv: env,
    });
    await runRuntimeSmoke(
      {
        start: (signal, acquired) =>
          startDaemonInstance({
            ...invocation,
            home: daemonHome,
            mode: "managed",
            desktopManaged: true,
            timeoutMs: 60_000,
            signal,
            onAcquired: (instance) => {
              owned = instance;
              acquired(instance);
            },
          }),
        read: () => readDaemonInstance(daemonHome),
        pause: (signal) => pause(100, undefined, { signal }),
        async probe(listen, signal) {
          const response = await fetch(`http://${listen}/api/health`, { signal });
          if (!response.ok) throw new Error(`Health returned ${response.status}`);
          const credential = readLocalCredentialForTarget(daemonHome, listen);
          if (!credential) throw new Error("Owned daemon did not provision a local credential");
          client = createHostClient(listen, {
            clientId: "packaged-runtime-smoke",
            clientType: "cli",
            localCredential: () => credential,
            reconnect: { enabled: false },
            connectTimeoutMs: 10_000,
          });
          const cancel = () => client?.close();
          signal.addEventListener("abort", cancel, { once: true });
          try {
            signal.throwIfAborted();
            await smokeAbortable(client.connect(), signal);
            await smokeAbortable(client.ping(), signal);
            signal.throwIfAborted();
          } finally {
            signal.removeEventListener("abort", cancel);
          }
        },
        closeClient: () => client?.close(),
        async stop() {
          if (owned) await stopDaemonInstance(daemonHome, { instance: owned, timeoutMs: 10_000 });
        },
      },
      deadline.signal,
    );
  } catch (failure) {
    error = failure;
  } finally {
    clearTimeout(timer);
    app.removeListener("before-quit", beforeQuit);
    process.removeListener("SIGTERM", abort);
    process.removeListener("SIGINT", abort);
  }
  const result = {
    mode: "runtime-smoke",
    ok: error === undefined,
    root,
    ...(error === undefined ? {} : { error: String(error) }),
  };
  await writeFile(path.join(root, "result.json"), `${JSON.stringify(result)}\n`, { mode: 0o600 });
  process.stdout.write(`${JSON.stringify(result)}\n`);
  app.exit(error === undefined ? 0 : 1);
}
