import { describe, expect, it } from "vitest";

import { DEFAULT_DESKTOP_SETTINGS } from "../settings/desktop-settings";
import {
  createQuitLifecycle,
  registerExternalQuitSignals,
  shouldStopDesktopManagedDaemonOnQuit,
  stopDesktopManagedDaemonOnQuitIfNeeded,
} from "./quit-lifecycle";

const SETTINGS_STOP_ON_QUIT = DEFAULT_DESKTOP_SETTINGS;
const SETTINGS_KEEP_RUNNING = {
  ...DEFAULT_DESKTOP_SETTINGS,
  daemon: {
    ...DEFAULT_DESKTOP_SETTINGS.daemon,
    keepRunningAfterQuit: true,
  },
};

function deferred<T>(): { promise: Promise<T>; resolve(value: T): void } {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((resolvePromise) => {
    resolve = resolvePromise;
  });
  return { promise, resolve };
}

const noopRestoreOutputMute = async () => {};

function waitForQuitLifecycle(): Promise<void> {
  return new Promise((resolve) => setImmediate(resolve));
}

describe("quit-lifecycle", () => {
  it("turns external termination signals into one Electron quit", () => {
    const listeners = new Map<NodeJS.Signals, () => void>();
    const quits: string[] = [];

    registerExternalQuitSignals({
      signals: {
        on: (signal, listener) => {
          listeners.set(signal, listener);
        },
      },
      quit: () => quits.push("quit"),
    });

    expect(Array.from(listeners.keys())).toEqual(["SIGHUP", "SIGINT", "SIGTERM"]);
    listeners.get("SIGTERM")?.();
    listeners.get("SIGHUP")?.();
    expect(quits).toEqual(["quit"]);
  });

  it("stops by default and only keeps running when keepRunningAfterQuit is enabled", () => {
    expect(shouldStopDesktopManagedDaemonOnQuit(SETTINGS_STOP_ON_QUIT)).toBe(true);
    expect(shouldStopDesktopManagedDaemonOnQuit(SETTINGS_KEEP_RUNNING)).toBe(false);
  });

  it("short-circuits without inspecting the daemon when keep-running is on", async () => {
    const events: string[] = [];

    const stopped = await stopDesktopManagedDaemonOnQuitIfNeeded({
      settingsStore: { get: async () => SETTINGS_KEEP_RUNNING },
      isDesktopManagedDaemonRunning: () => {
        events.push("inspect");
        return true;
      },
      stopDaemon: async () => {
        events.push("stop");
      },
      showShutdownFeedback: () => {
        events.push("feedback");
      },
    });

    expect(stopped).toBe(false);
    expect(events).toEqual([]);
  });

  it("does not stop a manually started daemon on quit", async () => {
    const events: string[] = [];

    const stopped = await stopDesktopManagedDaemonOnQuitIfNeeded({
      settingsStore: { get: async () => SETTINGS_STOP_ON_QUIT },
      isDesktopManagedDaemonRunning: () => false,
      stopDaemon: async () => {
        events.push("stop");
      },
      showShutdownFeedback: () => {
        events.push("feedback");
      },
    });

    expect(stopped).toBe(false);
    expect(events).toEqual([]);
  });

  it("shows feedback then stops a desktop-managed daemon", async () => {
    const events: string[] = [];

    const stopped = await stopDesktopManagedDaemonOnQuitIfNeeded({
      settingsStore: { get: async () => SETTINGS_STOP_ON_QUIT },
      isDesktopManagedDaemonRunning: () => true,
      stopDaemon: async () => {
        events.push("stop");
      },
      showShutdownFeedback: () => {
        events.push("feedback");
      },
    });

    expect(stopped).toBe(true);
    expect(events).toEqual(["feedback", "stop"]);
  });

  it("revalidates updates after daemon shutdown before exiting", async () => {
    const stopDecision = deferred<boolean>();
    const updateDecision = deferred<boolean>();
    const events: string[] = [];

    const quitLifecycle = createQuitLifecycle({
      app: {
        exit: (code) => {
          events.push(`exit:${code}`);
        },
      },
      closeTransportSessions: () => {
        events.push("close-transports");
      },
      restoreOutputMute: noopRestoreOutputMute,
      stopDesktopManagedDaemonIfNeeded: () => stopDecision.promise,
      installAppUpdateOnQuit: () => updateDecision.promise,
      onFinalQuit: () => events.push("final-quit"),
      createUpdateDeadlineSignal: () => new AbortController().signal,
      onStopError: () => {
        events.push("stop-error");
      },
      onUpdateError: () => {
        events.push("update-error");
      },
    });

    quitLifecycle.handleBeforeQuit({
      preventDefault: () => {
        events.push("prevent-default");
      },
    });

    expect(events).toEqual(["close-transports", "prevent-default"]);

    events.push("daemon-stopped");
    stopDecision.resolve(false);
    await waitForQuitLifecycle();

    expect(events).toEqual(["close-transports", "prevent-default", "daemon-stopped"]);

    events.push("update-checked");
    updateDecision.resolve(false);
    await waitForQuitLifecycle();

    expect(events).toEqual([
      "close-transports",
      "prevent-default",
      "daemon-stopped",
      "update-checked",
      "final-quit",
      "exit:0",
    ]);

    quitLifecycle.handleBeforeQuit({
      preventDefault: () => {
        events.push("second-prevent-default");
      },
    });

    expect(events.at(-1)).toBe("exit:0");
    expect(events).not.toContain("second-prevent-default");
  });

  it("relaunches for an admitted renderer update without stopping daemon or invoking full updater", async () => {
    const events: string[] = [];
    const cleanup = deferred<void>();
    const lifecycle = createQuitLifecycle({
      app: { exit: (code) => events.push(`exit:${code}`) },
      closeTransportSessions: () => {
        events.push("close-ui-transports");
        return cleanup.promise;
      },
      stopDesktopManagedDaemonIfNeeded: async () => {
        events.push("unexpected-daemon-stop");
        return true;
      },
      installAppUpdateOnQuit: async () => {
        events.push("unexpected-full-update");
        return false;
      },
      createUpdateDeadlineSignal: () => new AbortController().signal,
      relaunchApp: () => events.push("relaunch-ui"),
      onFinalQuit: () => events.push("quit-ui"),
      onStopError: () => {},
      onUpdateError: () => {},
    });
    const quit = () => lifecycle.handleBeforeQuit({ preventDefault: () => events.push("veto") });
    expect(lifecycle.requestRendererUpdateRelaunch(quit)).toBe(true);
    expect(lifecycle.requestRendererUpdateRelaunch(quit)).toBe(false);
    await waitForQuitLifecycle();
    expect(events).toEqual(["close-ui-transports", "veto"]);
    cleanup.resolve(undefined);
    await waitForQuitLifecycle();
    expect(events).toEqual(["close-ui-transports", "veto", "relaunch-ui", "quit-ui", "exit:0"]);
  });

  it("cleans up once and relaunches once if the app is explicitly reopened during quit", async () => {
    const close = deferred<void>();
    const deadline = new AbortController();
    const events: string[] = [];
    const lifecycle = createQuitLifecycle({
      app: { exit: (code) => events.push(`exit:${code}`) },
      closeTransportSessions: () => {
        events.push("close");
        return close.promise;
      },
      stopDesktopManagedDaemonIfNeeded: async () => false,
      installAppUpdateOnQuit: async () => {
        events.push("unexpected-update");
        return false;
      },
      createUpdateDeadlineSignal: () => deadline.signal,
      createTransportCloseDeadlineSignal: () => deadline.signal,
      relaunchApp: () => events.push("relaunch"),
      onStopError: () => {},
      onUpdateError: () => {},
    });
    lifecycle.handleBeforeQuit({ preventDefault: () => {} });
    lifecycle.queueRelaunchAfterQuit();
    lifecycle.queueRelaunchAfterQuit();
    await waitForQuitLifecycle();
    expect(events).toEqual(["close"]);
    close.resolve(undefined);
    await waitForQuitLifecycle();
    expect(events).toEqual(["close", "relaunch", "exit:0"]);
  });

  it("still exits without relaunch when desktop cleanup stalls", async () => {
    const deadline = new AbortController();
    const events: string[] = [];
    const lifecycle = createQuitLifecycle({
      app: { exit: (code) => events.push(`exit:${code}`) },
      closeTransportSessions: () => new Promise<void>(() => {}),
      stopDesktopManagedDaemonIfNeeded: async () => false,
      installAppUpdateOnQuit: async () => false,
      createUpdateDeadlineSignal: () => new AbortController().signal,
      createTransportCloseDeadlineSignal: () => deadline.signal,
      relaunchApp: () => events.push("unexpected-relaunch"),
      onTransportCloseError: () => events.push("cleanup-timeout"),
      onStopError: () => {},
      onUpdateError: () => {},
    });
    lifecycle.handleBeforeQuit({ preventDefault: () => {} });
    deadline.abort();
    await waitForQuitLifecycle();
    expect(events).toEqual(["cleanup-timeout", "exit:0"]);
  });

  it("exits the UI without starting an update if daemon shutdown is unresponsive", async () => {
    const stop = deferred<boolean>();
    const deadline = new AbortController();
    const events: string[] = [];
    const lifecycle = createQuitLifecycle({
      app: { exit: (code) => events.push(`exit:${code}`) },
      closeTransportSessions: () => {},
      stopDesktopManagedDaemonIfNeeded: () => stop.promise,
      installAppUpdateOnQuit: async () => {
        events.push("update");
        return false;
      },
      createUpdateDeadlineSignal: () => new AbortController().signal,
      createDaemonStopDeadlineSignal: () => deadline.signal,
      onStopError: () => events.push("stop-error"),
      onUpdateError: () => events.push("update-error"),
    });

    expect(lifecycle.isQuitting()).toBe(false);
    lifecycle.handleBeforeQuit({ preventDefault: () => {} });
    expect(lifecycle.isQuitting()).toBe(true);
    deadline.abort();
    await waitForQuitLifecycle();
    stop.resolve(true);
    await waitForQuitLifecycle();
    expect(events).toEqual(["stop-error", "exit:0"]);
  });

  it("hides promptly and shares one deadline across stalled transports and daemon stop", async () => {
    const deadline = new AbortController();
    const events: string[] = [];
    const lifecycle = createQuitLifecycle({
      app: { exit: (code) => events.push(`exit:${code}`) },
      closeTransportSessions: () => new Promise<void>(() => {}),
      createTransportCloseDeadlineSignal: () => new AbortController().signal,
      createQuitDeadlineSignal: () => deadline.signal,
      stopDesktopManagedDaemonIfNeeded: () => {
        events.push("stop");
        return new Promise<boolean>(() => {});
      },
      installAppUpdateOnQuit: async () => {
        events.push("update");
        return false;
      },
      createUpdateDeadlineSignal: () => new AbortController().signal,
      onQuitAccepted: () => events.push("hide"),
      onTransportCloseError: () => events.push("transport-timeout"),
      onStopError: () => events.push("stop-timeout"),
      onUpdateError: () => {},
    });
    lifecycle.handleBeforeQuit({ preventDefault: () => events.push("prevent-default") });
    events.push("flush-window-state");
    await waitForQuitLifecycle();
    expect(events).toEqual(["prevent-default", "flush-window-state", "hide", "stop"]);
    deadline.abort();
    await waitForQuitLifecycle();
    expect(events).toEqual([
      "prevent-default",
      "flush-window-state",
      "hide",
      "stop",
      "transport-timeout",
      "stop-timeout",
      "exit:0",
    ]);
  });

  it("does not hand off to the updater if the daemon stop helper rejects", async () => {
    const events: string[] = [];
    const lifecycle = createQuitLifecycle({
      app: { exit: () => events.push("exit") },
      closeTransportSessions: () => {},
      stopDesktopManagedDaemonIfNeeded: async () => {
        throw new Error("stop not confirmed");
      },
      installAppUpdateOnQuit: async () => {
        events.push("unexpected-update");
        return false;
      },
      createUpdateDeadlineSignal: () => new AbortController().signal,
      onStopError: () => events.push("stop-error"),
      onUpdateError: () => {},
    });
    lifecycle.handleBeforeQuit({ preventDefault: () => {} });
    await waitForQuitLifecycle();
    expect(events).toEqual(["stop-error", "exit"]);
  });

  it("lets the updater own process exit when a validated update is installing", async () => {
    const exits: number[] = [];
    const quitLifecycle = createQuitLifecycle({
      app: { exit: (code) => exits.push(code) },
      closeTransportSessions: () => {},
      restoreOutputMute: noopRestoreOutputMute,
      stopDesktopManagedDaemonIfNeeded: async () => false,
      installAppUpdateOnQuit: async () => true,
      createUpdateDeadlineSignal: () => new AbortController().signal,
      onStopError: () => {},
      onUpdateError: () => {},
    });

    quitLifecycle.handleBeforeQuit({ preventDefault: () => {} });
    await waitForQuitLifecycle();
    quitLifecycle.handleBeforeQuitForUpdate();
    await waitForQuitLifecycle();

    expect(exits).toEqual([]);
  });

  it("recognizes a repeated quit as updater handoff", async () => {
    const exits: number[] = [];
    let preventedQuitCount = 0;
    const quitLifecycle = createQuitLifecycle({
      app: { exit: (code) => exits.push(code) },
      closeTransportSessions: () => {},
      restoreOutputMute: noopRestoreOutputMute,
      stopDesktopManagedDaemonIfNeeded: async () => false,
      installAppUpdateOnQuit: async () => true,
      createUpdateDeadlineSignal: () => new AbortController().signal,
      onStopError: () => {},
      onUpdateError: () => {},
    });

    quitLifecycle.handleBeforeQuit({
      preventDefault: () => preventedQuitCount++,
    });
    await waitForQuitLifecycle();
    quitLifecycle.handleBeforeQuit({
      preventDefault: () => preventedQuitCount++,
    });
    await waitForQuitLifecycle();

    expect(preventedQuitCount).toBe(1);
    expect(exits).toEqual([]);
  });

  it("exits when the updater does not take ownership before its deadline", async () => {
    const revalidationDeadline = new AbortController();
    const handoffDeadline = new AbortController();
    let deadlineCount = 0;
    const exits: number[] = [];
    const quitLifecycle = createQuitLifecycle({
      app: { exit: (code) => exits.push(code) },
      closeTransportSessions: () => {},
      restoreOutputMute: noopRestoreOutputMute,
      stopDesktopManagedDaemonIfNeeded: async () => false,
      installAppUpdateOnQuit: async () => true,
      createUpdateDeadlineSignal: () =>
        deadlineCount++ === 0 ? revalidationDeadline.signal : handoffDeadline.signal,
      onStopError: () => {},
      onUpdateError: () => {},
    });

    quitLifecycle.handleBeforeQuit({ preventDefault: () => {} });
    await waitForQuitLifecycle();
    handoffDeadline.abort();
    await waitForQuitLifecycle();

    expect(exits).toEqual([0]);
  });

  it("does not intercept a quit started by a manual update", async () => {
    const events: string[] = [];
    const quitLifecycle = createQuitLifecycle({
      app: { exit: (code) => events.push(`exit:${code}`) },
      closeTransportSessions: () => events.push("close-transports"),
      restoreOutputMute: noopRestoreOutputMute,
      stopDesktopManagedDaemonIfNeeded: async () => {
        events.push("stop-daemon");
        return false;
      },
      installAppUpdateOnQuit: async () => {
        events.push("revalidate-update");
        return false;
      },
      createUpdateDeadlineSignal: () => new AbortController().signal,
      onStopError: () => events.push("stop-error"),
      onUpdateError: () => events.push("update-error"),
    });

    quitLifecycle.handleBeforeQuitForUpdate();
    quitLifecycle.handleBeforeQuit({
      preventDefault: () => events.push("prevent-default"),
    });

    await waitForQuitLifecycle();
    expect(events).toEqual(["close-transports"]);
  });

  it("exits when update revalidation reaches its deadline", async () => {
    const deadline = new AbortController();
    const updateDecision = deferred<boolean>();
    const exits: number[] = [];
    const quitLifecycle = createQuitLifecycle({
      app: { exit: (code) => exits.push(code) },
      closeTransportSessions: () => {},
      restoreOutputMute: noopRestoreOutputMute,
      stopDesktopManagedDaemonIfNeeded: async () => false,
      installAppUpdateOnQuit: () => updateDecision.promise,
      createUpdateDeadlineSignal: () => deadline.signal,
      onStopError: () => {},
      onUpdateError: () => {},
    });

    quitLifecycle.handleBeforeQuit({ preventDefault: () => {} });
    await waitForQuitLifecycle();
    deadline.abort();
    await waitForQuitLifecycle();

    expect(exits).toEqual([0]);

    updateDecision.resolve(true);
    await waitForQuitLifecycle();
    expect(exits).toEqual([0]);
  });

  it("starts daemon shutdown immediately and waits for output restoration before exit", async () => {
    const restoreStarted = deferred<void>();
    const releaseRestore = deferred<void>();
    const stopStarted = deferred<void>();
    const exited = deferred<void>();
    const events: string[] = [];

    const quitLifecycle = createQuitLifecycle({
      app: {
        exit: () => {
          events.push("exit");
          exited.resolve();
        },
      },
      closeTransportSessions: () => events.push("close-transports"),
      restoreOutputMute: async () => {
        events.push("restore-mute:start");
        restoreStarted.resolve();
        await releaseRestore.promise;
        events.push("restore-mute:done");
      },
      stopDesktopManagedDaemonIfNeeded: async () => {
        events.push("stop-daemon");
        stopStarted.resolve();
        return false;
      },
      installAppUpdateOnQuit: async () => false,
      createUpdateDeadlineSignal: () => new AbortController().signal,
      onStopError: () => events.push("stop-error"),
      onUpdateError: () => events.push("update-error"),
    });

    quitLifecycle.handleBeforeQuit({ preventDefault: () => events.push("prevent-default") });
    await restoreStarted.promise;
    await stopStarted.promise;
    expect(events).toEqual([
      "close-transports",
      "prevent-default",
      "restore-mute:start",
      "stop-daemon",
    ]);

    releaseRestore.resolve();
    await stopStarted.promise;
    await exited.promise;
    expect(events).toEqual([
      "close-transports",
      "prevent-default",
      "restore-mute:start",
      "stop-daemon",
      "restore-mute:done",
      "exit",
    ]);
  });

  it("keeps a repeated quit blocked while restoreOutputMute is still running", async () => {
    const restoreStarted = deferred<void>();
    const releaseRestore = deferred<void>();
    const exited = deferred<void>();
    let preventedQuitCount = 0;
    const events: string[] = [];

    const quitLifecycle = createQuitLifecycle({
      app: {
        exit: () => {
          events.push("exit");
          exited.resolve();
        },
      },
      closeTransportSessions: () => events.push("close-transports"),
      restoreOutputMute: async () => {
        events.push("restore-mute:start");
        restoreStarted.resolve();
        await releaseRestore.promise;
        events.push("restore-mute:done");
      },
      stopDesktopManagedDaemonIfNeeded: async () => {
        events.push("stop-daemon");
        return false;
      },
      installAppUpdateOnQuit: async () => {
        events.push("install-update");
        return false;
      },
      createUpdateDeadlineSignal: () => new AbortController().signal,
      onStopError: () => events.push("stop-error"),
      onUpdateError: () => events.push("update-error"),
    });

    quitLifecycle.handleBeforeQuit({ preventDefault: () => preventedQuitCount++ });
    await restoreStarted.promise;

    quitLifecycle.handleBeforeQuit({ preventDefault: () => preventedQuitCount++ });
    expect(preventedQuitCount).toBe(2);
    expect(events).toEqual(["close-transports", "restore-mute:start", "stop-daemon"]);

    releaseRestore.resolve();
    await exited.promise;
    expect(events).toEqual([
      "close-transports",
      "restore-mute:start",
      "stop-daemon",
      "restore-mute:done",
      "install-update",
      "exit",
    ]);
  });

  it("invokes restoreOutputMute on before-quit-for-update", async () => {
    const restoreStarted = deferred<void>();
    const events: string[] = [];

    const quitLifecycle = createQuitLifecycle({
      app: { exit: () => events.push("exit") },
      closeTransportSessions: () => events.push("close-transports"),
      restoreOutputMute: async () => {
        events.push("restore-mute");
        restoreStarted.resolve();
      },
      stopDesktopManagedDaemonIfNeeded: async () => false,
      installAppUpdateOnQuit: async () => false,
      createUpdateDeadlineSignal: () => new AbortController().signal,
      onStopError: () => {},
      onUpdateError: () => {},
    });

    quitLifecycle.handleBeforeQuitForUpdate();
    await restoreStarted.promise;
    expect(events).toEqual(["restore-mute"]);
  });
});
