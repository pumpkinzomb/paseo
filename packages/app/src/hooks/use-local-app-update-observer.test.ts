import { afterEach, describe, expect, it, vi } from "vitest";
import type { DesktopLocalUpdateStatus } from "@/desktop/host";
import { createLocalUpdateObserver } from "./use-local-app-update-observer";

const accepted: DesktopLocalUpdateStatus = {
  currentVersion: "1",
  serverId: "native-host",
  phase: "idle",
  canApply: true,
  candidate: { version: "2", token: "a".repeat(64) },
};
const waiting: DesktopLocalUpdateStatus = {
  currentVersion: "1",
  serverId: "native-host",
  phase: "waiting",
  canApply: false,
  canCancel: true,
  waitingFor: "foreground_turn",
};
const tick = () => vi.advanceTimersByTimeAsync(0);
function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (reason: Error) => void;
  const promise = new Promise<T>((yes, no) => {
    resolve = yes;
    reject = no;
  });
  return { promise, resolve, reject };
}

afterEach(() => vi.useRealTimers());

describe("shared desktop local update observation", () => {
  it("uses one timer and focus listener across project and footer subscribers", async () => {
    vi.useFakeTimers();
    const status = vi.fn(async () => structuredClone(accepted));
    const focus = new EventTarget();
    const add = vi.spyOn(focus, "addEventListener");
    const remove = vi.spyOn(focus, "removeEventListener");
    const observer = createLocalUpdateObserver({ status, request: vi.fn() }, focus);
    const footer = vi.fn();
    const stops = [
      observer.subscribe(footer),
      ...Array.from({ length: 20 }, () => observer.subscribe(() => {})),
    ];
    await tick();
    expect(status).toHaveBeenCalledTimes(1);
    expect(add).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(60_000);
    expect(status).toHaveBeenCalledTimes(5);
    expect(footer).toHaveBeenCalledTimes(1); // new IPC objects with equal status don't repaint.
    focus.dispatchEvent(new Event("focus"));
    await tick();
    expect(status).toHaveBeenCalledTimes(6);
    for (const stop of stops) stop();
    expect(remove).toHaveBeenCalledTimes(1);
    expect(vi.getTimerCount()).toBe(0);
    focus.dispatchEvent(new Event("focus"));
    await vi.advanceTimersByTimeAsync(60_000);
    expect(status).toHaveBeenCalledTimes(6);
  });

  it("does not overlap focus reads and does not publish an off-screen result", async () => {
    vi.useFakeTimers();
    const first = deferred<DesktopLocalUpdateStatus>();
    const status = vi.fn().mockReturnValueOnce(first.promise).mockResolvedValueOnce(accepted);
    const focus = new EventTarget();
    const observer = createLocalUpdateObserver({ status, request: vi.fn() }, focus);
    const onStatus = vi.fn();
    const unsubscribe = observer.subscribe(onStatus);
    await tick();
    for (let i = 0; i < 5; i++) focus.dispatchEvent(new Event("focus"));
    await vi.advanceTimersByTimeAsync(30_000);
    expect(status).toHaveBeenCalledTimes(1);
    unsubscribe();
    first.resolve(accepted);
    await tick();
    expect(onStatus).not.toHaveBeenCalled();
    const stop = observer.subscribe(onStatus);
    expect(observer.getSnapshot().ready).toBe(false);
    await tick();
    expect(status).toHaveBeenCalledTimes(2);
    expect(observer.getSnapshot().ready).toBe(true);
    stop();
  });

  it("shares one request, fast waiting status and cancel across subscribers", async () => {
    vi.useFakeTimers();
    const outcome = deferred<{ status: "canceled" }>();
    let next = accepted;
    const status = vi.fn(async () => next);
    const request = vi.fn(() => outcome.promise);
    const cancel = vi.fn(async () => {
      next = accepted;
      outcome.resolve({ status: "canceled" });
      return true;
    });
    const observer = createLocalUpdateObserver({ status, request, cancel }, new EventTarget());
    const unsubscribes = [observer.subscribe(vi.fn()), observer.subscribe(vi.fn())];
    await tick();
    observer.request();
    observer.request();
    expect(request).toHaveBeenCalledExactlyOnceWith(accepted.candidate!.token);
    next = waiting;
    await vi.advanceTimersByTimeAsync(750);
    expect(observer.getSnapshot()).toMatchObject({
      pending: true,
      waiting: { canCancel: true, reason: "foreground_turn" },
    });
    observer.cancel();
    observer.cancel();
    await tick();
    expect(cancel).toHaveBeenCalledTimes(1);
    expect(observer.getSnapshot()).toMatchObject({ pending: false, waiting: null, ready: true });
    for (const unsubscribe of unsubscribes) unsubscribe();
  });

  it("never releases a consumed token on unknown failure and allows verified retry", async () => {
    vi.useFakeTimers();
    const outcome = deferred<void>();
    let next = accepted;
    const request = vi.fn(() => outcome.promise);
    const observer = createLocalUpdateObserver(
      { status: async () => next, request },
      new EventTarget(),
    );
    const unsubscribe = observer.subscribe(vi.fn());
    await tick();
    observer.request();
    outcome.reject(Error("private"));
    await tick();
    observer.request();
    expect(observer.getSnapshot()).toMatchObject({ failure: "failed", ready: false });
    expect(request).toHaveBeenCalledTimes(1);
    unsubscribe();

    const retryable = { ...accepted, failure: { code: "blocked" as const, retryable: true } };
    const attempt = vi.fn(async () => {
      next = retryable;
      throw Error("private");
    });
    const retryObserver = createLocalUpdateObserver(
      { status: async () => next, request: attempt },
      new EventTarget(),
    );
    const stop = retryObserver.subscribe(vi.fn());
    await tick();
    retryObserver.request();
    await tick();
    expect(retryObserver.getSnapshot()).toMatchObject({ failure: "blocked", ready: true });
    retryObserver.request();
    await tick();
    expect(attempt).toHaveBeenCalledTimes(2);
    stop();
  });
});
