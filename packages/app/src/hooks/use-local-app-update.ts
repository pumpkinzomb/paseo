import { useMemo, useSyncExternalStore } from "react";
import type { DesktopLocalUpdateBridge } from "@/desktop/host";
import type { LocalAppUpdate } from "@/components/app-version-status";
import { resolveAppVersion } from "@/utils/app-version";
import {
  createLocalUpdateObserver,
  eligibleLocalUpdate,
  initialLocalUpdateSnapshot,
} from "./use-local-app-update-observer";

export { eligibleLocalUpdate };

const observers = new WeakMap<
  DesktopLocalUpdateBridge,
  ReturnType<typeof createLocalUpdateObserver>
>();
const getInitialSnapshot = () => initialLocalUpdateSnapshot;
const subscribeUnavailable = () => () => {};
const noAction = () => {};

function getObserver(bridge: DesktopLocalUpdateBridge, focusTarget: Window) {
  let observer = observers.get(bridge);
  if (!observer) {
    observer = createLocalUpdateObserver(bridge, focusTarget);
    observers.set(bridge, observer);
  }
  return observer;
}

export function useLocalAppUpdate() {
  const bridge = typeof window === "undefined" ? undefined : window.paseoDesktop?.localUpdate;
  const observer = bridge ? getObserver(bridge, window) : null;
  const { status, pending, waiting, failure, failureReason, ready } = useSyncExternalStore(
    observer?.subscribe ?? subscribeUnavailable,
    observer?.getSnapshot ?? getInitialSnapshot,
    getInitialSnapshot,
  );
  const request = observer?.request ?? noAction;
  const cancel = observer?.cancel ?? noAction;
  return useMemo(() => {
    const update: LocalAppUpdate =
      status?.candidate && ready
        ? {
            status: "verified",
            releaseId: status.candidate.version,
            pending,
            retryable: status.failure?.retryable === true,
            onUpdateAndRestart: request,
          }
        : { status: "unavailable" };
    return {
      version: status?.currentVersion || resolveAppVersion(),
      serverId: status?.serverId,
      update,
      ready,
      waiting,
      cancel,
      prepared:
        !waiting &&
        !pending &&
        !failure &&
        status?.phase === "idle" &&
        status.canApply === false &&
        !status.candidate &&
        status.prepared?.status === "prepared" &&
        /^[a-f0-9]{40}$/.test(status.prepared.candidateRevision),
      failure,
      failureReason,
    };
  }, [status, ready, pending, request, waiting, cancel, failure, failureReason]);
}
