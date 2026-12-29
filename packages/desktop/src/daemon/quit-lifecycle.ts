import type { DesktopSettingsStore } from "../settings/desktop-settings.js";

interface QuitLifecycleSettings {
  daemon: {
    keepRunningAfterQuit: boolean;
  };
}

interface BeforeQuitEvent {
  preventDefault(): void;
}

interface BeforeQuitApp {
  exit(code: number): void;
}

interface ExternalQuitSignalSource {
  on(signal: NodeJS.Signals, listener: () => void): unknown;
}

interface QuitLifecycle {
  handleBeforeQuit(event: BeforeQuitEvent): void;
  handleBeforeQuitForUpdate(): void;
  isQuitting(): boolean;
  queueRelaunchAfterQuit(): void;
  /** Main-process only, after a verified renderer generation is staged. */
  requestRendererUpdateRelaunch(quit: () => void): boolean;
}

interface DeferredUpdateQuit {
  promise: Promise<boolean>;
  resolve(): void;
}

export interface StopOnQuitDeps {
  settingsStore: Pick<DesktopSettingsStore, "get">;
  isDesktopManagedDaemonRunning: () => boolean;
  stopDaemon: () => Promise<unknown>;
  showShutdownFeedback: () => void;
}

export function registerExternalQuitSignals({
  signals,
  quit,
}: {
  signals: ExternalQuitSignalSource;
  quit: () => void;
}): void {
  let quitRequested = false;
  for (const signal of ["SIGHUP", "SIGINT", "SIGTERM"] satisfies NodeJS.Signals[]) {
    signals.on(signal, () => {
      if (quitRequested) return;
      quitRequested = true;
      quit();
    });
  }
}

export function shouldStopDesktopManagedDaemonOnQuit(settings: QuitLifecycleSettings): boolean {
  return !settings.daemon.keepRunningAfterQuit;
}

export async function stopDesktopManagedDaemonOnQuitIfNeeded(
  deps: StopOnQuitDeps,
): Promise<boolean> {
  const settings = await deps.settingsStore.get();
  if (!shouldStopDesktopManagedDaemonOnQuit(settings)) {
    return false;
  }

  if (!deps.isDesktopManagedDaemonRunning()) {
    return false;
  }

  deps.showShutdownFeedback();
  await deps.stopDaemon();
  return true;
}

function waitForDeadline(signal: AbortSignal): Promise<boolean> {
  if (signal.aborted) {
    return Promise.resolve(false);
  }

  return new Promise((resolve) => {
    signal.addEventListener("abort", () => resolve(false), { once: true });
  });
}

function createDeferredUpdateQuit(): DeferredUpdateQuit {
  let resolvePromise!: (started: boolean) => void;
  const promise = new Promise<boolean>((resolve) => {
    resolvePromise = resolve;
  });
  return { promise, resolve: () => resolvePromise(true) };
}

export function createQuitLifecycle({
  app,
  restoreOutputMute,
  closeTransportSessions,
  isDevUpdateCommitted = () => false,
  stopDesktopManagedDaemonIfNeeded,
  installAppUpdateOnQuit,
  createUpdateDeadlineSignal,
  createQuitDeadlineSignal = () => AbortSignal.timeout(2_000),
  createDaemonStopDeadlineSignal = () => AbortSignal.timeout(20_000),
  createTransportCloseDeadlineSignal = () => AbortSignal.timeout(350),
  relaunchApp = () => {},
  onQuitAccepted = () => {},
  onFinalQuit = () => {},
  onTransportCloseError = () => {},
  onStopError,
  onUpdateError,
}: {
  app: BeforeQuitApp;
  restoreOutputMute?: () => Promise<void>;
  closeTransportSessions: () => void | Promise<void>;
  isDevUpdateCommitted?: () => boolean;
  stopDesktopManagedDaemonIfNeeded: () => Promise<boolean>;
  installAppUpdateOnQuit: (signal: AbortSignal) => Promise<boolean>;
  createUpdateDeadlineSignal: () => AbortSignal;
  createQuitDeadlineSignal?: () => AbortSignal;
  createDaemonStopDeadlineSignal?: () => AbortSignal;
  createTransportCloseDeadlineSignal?: () => AbortSignal;
  relaunchApp?: () => void;
  onQuitAccepted?: () => void;
  onFinalQuit?: () => void;
  onTransportCloseError?: (error: unknown) => void;
  onStopError: (error: unknown) => void;
  onUpdateError: (error: unknown) => void;
}): QuitLifecycle {
  // The first quit waits for daemon shutdown and update revalidation. A validated
  // update re-fires app.quit(); otherwise app.exit(0) bypasses Electron's macOS
  // window-all-closed handler, which would veto that second quit.
  let quitting = false;
  let quittingForUpdate = false;
  const updateQuit = createDeferredUpdateQuit();
  let relaunchRequested = false;
  let rendererUpdateRequested = false;
  let transportClose: Promise<boolean> | undefined;

  function finishQuit(): void {
    try {
      if (relaunchRequested) relaunchApp();
    } catch (error) {
      onTransportCloseError(error);
    } finally {
      try {
        onFinalQuit();
      } catch (error) {
        onTransportCloseError(error);
      } finally {
        app.exit(0);
      }
    }
  }

  async function finishTransportClose(quitDeadline: AbortSignal): Promise<void> {
    if (
      !(await Promise.race([
        transportClose ?? Promise.resolve(true),
        waitForDeadline(AbortSignal.any([quitDeadline, createTransportCloseDeadlineSignal()])),
      ]))
    ) {
      onTransportCloseError(new Error("Timed out closing desktop transports on quit."));
    }
  }

  let restoringAudio = false;
  function handleBeforeQuit(event: BeforeQuitEvent): void {
    if (!transportClose) {
      try {
        restoringAudio = Boolean(restoreOutputMute);
        const restoration = Promise.resolve()
          .then(restoreOutputMute)
          .catch(onTransportCloseError)
          .finally(() => {
            restoringAudio = false;
          });
        transportClose = Promise.all([Promise.resolve(closeTransportSessions()), restoration]).then(
          () => true,
          (error) => {
            onTransportCloseError(error);
            return true;
          },
        );
      } catch (error) {
        onTransportCloseError(error);
        transportClose = Promise.resolve(true);
      }
    }
    // A committed supervisor UI restart retains the daemon and skips the packaged updater.
    if (isDevUpdateCommitted()) return;
    if (quittingForUpdate) return;
    if (quitting) {
      if (rendererUpdateRequested || restoringAudio) {
        event.preventDefault();
        return;
      }
      // MacUpdater's no-relaunch path calls app.quit() without emitting
      // before-quit-for-update. A second quit is equivalent handoff evidence.
      updateQuit.resolve();
      return;
    }
    quitting = true;
    event.preventDefault();
    // Give any later before-quit listeners (e.g. final window state) the
    // synchronous event first, then take the UI offscreen while cleanup runs.
    queueMicrotask(() => {
      try {
        onQuitAccepted();
      } catch (error) {
        onTransportCloseError(error);
      }
    });
    const quitDeadline = createQuitDeadlineSignal();
    if (rendererUpdateRequested) {
      relaunchRequested = true;
      void finishTransportClose(quitDeadline).finally(finishQuit);
      return;
    }
    const stopDeadline = AbortSignal.any([quitDeadline, createDaemonStopDeadlineSignal()]);
    // Submit the owned daemon stop immediately. Renderer/browser cleanup can hang;
    // the detached stop helper must have a chance to start before Electron exits.
    let daemonStopTimedOut = false;
    const daemonStop = Promise.race([
      Promise.resolve()
        .then(stopDesktopManagedDaemonIfNeeded)
        .then(
          () => "finished" as const,
          (error) => {
            if (!daemonStopTimedOut) onStopError(error);
            return "failed" as const;
          },
        ),
      waitForDeadline(stopDeadline).then(() => {
        daemonStopTimedOut = true;
        return "timed-out" as const;
      }),
    ]);

    void (async () => {
      await finishTransportClose(quitDeadline);
      const stopOutcome = await daemonStop;
      if (stopOutcome !== "finished") {
        if (stopOutcome === "timed-out") {
          onStopError(new Error("Timed out waiting for the managed daemon on quit."));
        }
        // Do not begin an update while the previous shutdown is still unconfirmed.
        finishQuit();
        return;
      }

      if (relaunchRequested || quitDeadline.aborted) {
        finishQuit();
        return;
      }
      const signal = AbortSignal.any([quitDeadline, createUpdateDeadlineSignal()]);
      const updateInstallation = installAppUpdateOnQuit(signal).catch((error) => {
        onUpdateError(error);
        return false;
      });
      const installingUpdate = await Promise.race([updateInstallation, waitForDeadline(signal)]);
      if (installingUpdate) {
        const handoffStarted = await Promise.race([
          updateQuit.promise,
          waitForDeadline(AbortSignal.any([quitDeadline, createUpdateDeadlineSignal()])),
        ]);
        if (handoffStarted) {
          return;
        }
      }

      finishQuit();
    })();
  }

  return {
    handleBeforeQuit,
    requestRendererUpdateRelaunch(quit) {
      if (quitting || quittingForUpdate || rendererUpdateRequested || isDevUpdateCommitted())
        return false;
      rendererUpdateRequested = true;
      try {
        quit();
      } catch (error) {
        if (!quitting) rendererUpdateRequested = false;
        throw error;
      }
      return true;
    },
    queueRelaunchAfterQuit() {
      if (quitting && !quittingForUpdate && !isDevUpdateCommitted()) relaunchRequested = true;
    },
    isQuitting: () => quitting || quittingForUpdate || isDevUpdateCommitted(),
    handleBeforeQuitForUpdate() {
      quittingForUpdate = true;
      void restoreOutputMute?.().catch(onTransportCloseError);
      updateQuit.resolve();
    },
  };
}
