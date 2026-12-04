import type {
  DesktopLocalUpdateBridge,
  DesktopLocalUpdateRuntimeReason,
  DesktopLocalUpdateStatus,
} from "@/desktop/host";

export function eligibleLocalUpdate(status: DesktopLocalUpdateStatus | null): boolean {
  return Boolean(
    status?.canApply === true &&
    status.phase === "idle" &&
    (!status.failure || (status.failure.code === "blocked" && status.failure.retryable === true)) &&
    status.candidate?.version?.trim() &&
    /^[a-f0-9]{64}$/.test(status.candidate?.token ?? ""),
  );
}

type Failure = NonNullable<DesktopLocalUpdateStatus["failure"]>;
type Waiting = { canCancel: boolean; reason: DesktopLocalUpdateRuntimeReason };
interface Snapshot {
  status: DesktopLocalUpdateStatus | null;
  pending: boolean;
  waiting: Waiting | null;
  failure: Failure["code"] | null;
  failureReason: NonNullable<Failure["reason"]> | null;
  ready: boolean;
}

const IDLE_POLL_MS = 15000;
const ACTIVE_POLL_MS = 750;
export const initialLocalUpdateSnapshot: Readonly<Snapshot> = {
  status: null,
  pending: false,
  waiting: null,
  failure: null,
  failureReason: null,
  ready: false,
};

function sameStatus(a: Snapshot["status"], b: Snapshot["status"]): boolean {
  if (!a || !b) return a === b;
  return (
    a.currentVersion === b.currentVersion &&
    a.serverId === b.serverId &&
    a.phase === b.phase &&
    a.waitingFor === b.waitingFor &&
    a.canCancel === b.canCancel &&
    a.canApply === b.canApply &&
    a.prepared?.status === b.prepared?.status &&
    a.prepared?.candidateRevision === b.prepared?.candidateRevision &&
    a.candidate?.version === b.candidate?.version &&
    a.candidate?.token === b.candidate?.token &&
    a.failure?.code === b.failure?.code &&
    a.failure?.reason === b.failure?.reason &&
    a.failure?.retryable === b.failure?.retryable
  );
}

/** One observation loop (and one native status call in flight) per renderer bridge. */
export function createLocalUpdateObserver(
  bridge: DesktopLocalUpdateBridge,
  focusTarget: Pick<EventTarget, "addEventListener" | "removeEventListener">,
) {
  let snapshot = initialLocalUpdateSnapshot;
  const listeners = new Set<() => void>();
  let timer: ReturnType<typeof setInterval> | undefined;
  let statusRead: Promise<DesktopLocalUpdateStatus | null> | undefined;
  let refreshTask: Promise<void> | undefined;
  let phaseEpoch = 0;
  let failureOrigin: "poll" | { requestToken: string } | null = null;
  let consumedToken: string | null = null;
  let canceling = false;

  function publish(patch: Partial<Snapshot>) {
    const status = patch.status !== undefined ? patch.status : snapshot.status;
    const waiting = patch.waiting !== undefined ? patch.waiting : snapshot.waiting;
    const next = { ...snapshot, ...patch };
    if (sameStatus(status, snapshot.status)) next.status = snapshot.status;
    if (
      waiting?.canCancel === snapshot.waiting?.canCancel &&
      waiting?.reason === snapshot.waiting?.reason
    )
      next.waiting = snapshot.waiting;
    next.ready =
      next.pending ||
      (eligibleLocalUpdate(next.status) && next.status?.candidate?.token !== consumedToken);
    if (
      next.status === snapshot.status &&
      next.pending === snapshot.pending &&
      next.waiting === snapshot.waiting &&
      next.failure === snapshot.failure &&
      next.failureReason === snapshot.failureReason &&
      next.ready === snapshot.ready
    )
      return;
    const pendingChanged = next.pending !== snapshot.pending;
    snapshot = next;
    if (pendingChanged) resetTimer();
    for (const listener of listeners) listener();
  }

  function getStatus(): Promise<DesktopLocalUpdateStatus | null> {
    if (statusRead) return statusRead;
    // Promise.resolve captures synchronous preload errors as well as rejected IPC calls.
    const task = Promise.resolve()
      .then(() => bridge.status())
      .catch(() => null)
      .finally(() => {
        if (statusRead === task) statusRead = undefined;
      });
    statusRead = task;
    return task;
  }

  function refresh() {
    if (!listeners.size || refreshTask) return;
    const epoch = phaseEpoch;
    const task = getStatus()
      .then((status) => {
        if (!listeners.size || epoch !== phaseEpoch) return;
        if (status?.phase === "waiting" && status.waitingFor) {
          publish({
            waiting: {
              canCancel: status.canCancel === true && Boolean(bridge.cancel),
              reason: status.waitingFor,
            },
          });
          return;
        }
        if (snapshot.pending) {
          if (status?.phase === "applying") publish({ waiting: null });
          return;
        }
        let { failure, failureReason } = snapshot;
        if (status?.failure) {
          failureOrigin ??= "poll";
          failure = status.failure.code;
          failureReason = status.failure.reason ?? null;
        } else if (
          eligibleLocalUpdate(status) &&
          status?.candidate?.token !== consumedToken &&
          (failureOrigin === "poll" ||
            (failureOrigin && status?.candidate?.token !== failureOrigin.requestToken))
        ) {
          failureOrigin = null;
          failure = null;
          failureReason = null;
        }
        publish({ status, waiting: null, failure, failureReason });
      })
      .finally(() => {
        if (refreshTask === task) refreshTask = undefined;
        // A request may have started while this read was in flight. Its status is stale;
        // refresh the new pending phase without starting a second native call in parallel.
        if (epoch !== phaseEpoch) refresh();
      });
    refreshTask = task;
  }

  function resetTimer() {
    if (timer !== undefined) clearInterval(timer);
    timer = listeners.size
      ? setInterval(refresh, snapshot.pending ? ACTIVE_POLL_MS : IDLE_POLL_MS)
      : undefined;
  }

  function subscribe(listener: () => void) {
    const notify = () => listener();
    listeners.add(notify);
    if (listeners.size === 1) {
      focusTarget.addEventListener("focus", refresh);
      resetTimer();
      refresh();
    }
    return () => {
      if (!listeners.delete(notify) || listeners.size !== 0) return;
      focusTarget.removeEventListener("focus", refresh);
      resetTimer();
      // A newly opened surface must not offer a cached candidate before a new read.
      phaseEpoch += 1;
      if (!snapshot.pending) publish({ status: null, waiting: null });
    };
  }

  function request() {
    const token = snapshot.status?.candidate?.token;
    if (
      !listeners.size ||
      snapshot.pending ||
      !token ||
      consumedToken === token ||
      !eligibleLocalUpdate(snapshot.status)
    )
      return;
    phaseEpoch += 1;
    consumedToken = token;
    failureOrigin = null;
    publish({ pending: true, failure: null, failureReason: null });
    void (async () => {
      let settled: Partial<Snapshot> = { status: null };
      let canceled = false;
      try {
        // Readiness in this store is display-only. The native handler independently
        // authorizes the chosen token and verifies all files/daemon identity again.
        const result = await bridge.request(token);
        if (result?.status === "canceled") {
          consumedToken = null;
          canceled = true;
        }
      } catch {
        // An existing poll may have started before the failure. Wait for it, then
        // fetch authoritative status once without overlapping a poll call.
        phaseEpoch += 1;
        await statusRead;
        const status = await getStatus();
        failureOrigin = { requestToken: token };
        settled = {
          status: null,
          failure: status?.failure?.code ?? "failed",
          failureReason: status?.failure?.reason ?? null,
        };
        if (
          status?.failure?.retryable === true &&
          eligibleLocalUpdate(status) &&
          status.candidate?.token === token
        ) {
          consumedToken = null;
          settled.status = status;
        }
      } finally {
        phaseEpoch += 1;
        publish({ ...settled, pending: false, waiting: null });
        if (canceled) refresh();
      }
    })();
    refresh();
  }

  function cancel() {
    if (!listeners.size || canceling || !snapshot.waiting?.canCancel || !bridge.cancel) return;
    canceling = true;
    void (async () => {
      try {
        if (await bridge.cancel?.()) {
          consumedToken = null;
          // Discard a poll that may still show the previous waiting state.
          phaseEpoch += 1;
          publish({ waiting: null });
        }
      } catch {
        // The next trusted status reports whether the original operation is still queued.
      } finally {
        canceling = false;
      }
    })();
  }

  return { getSnapshot: () => snapshot, subscribe, request, cancel };
}
