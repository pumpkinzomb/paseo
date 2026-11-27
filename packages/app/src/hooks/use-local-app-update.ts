import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import type { DesktopLocalUpdateRuntimeReason, DesktopLocalUpdateStatus } from "@/desktop/host";
import type { LocalAppUpdate } from "@/components/app-version-status";
import { resolveAppVersion } from "@/utils/app-version";

export function eligibleLocalUpdate(status: DesktopLocalUpdateStatus | null): boolean {
  return Boolean(
    status?.canApply === true &&
    status.phase === "idle" &&
    (!status.failure || (status.failure.code === "blocked" && status.failure.retryable === true)) &&
    status.candidate?.version?.trim() &&
    /^[a-f0-9]{64}$/.test(status.candidate?.token ?? ""),
  );
}

export function useLocalAppUpdate() {
  const [status, setStatus] = useState<DesktopLocalUpdateStatus | null>(null);
  const [pending, setPending] = useState(false);
  const [waiting, setWaiting] = useState<{
    canCancel: boolean;
    reason: DesktopLocalUpdateRuntimeReason;
  } | null>(null);
  const [failure, setFailure] = useState<"blocked" | "failed" | "recovery_required" | null>(null);
  const [failureReason, setFailureReason] = useState<
    "transport_mismatch" | DesktopLocalUpdateRuntimeReason | null
  >(null);
  const alive = useRef(false);
  const locked = useRef(false);
  const failureOrigin = useRef<"poll" | { requestToken: string } | null>(null);
  const consumed = useRef<string | null>(null);
  const bridge = typeof window === "undefined" ? undefined : window.paseoDesktop?.localUpdate;
  useEffect(() => {
    alive.current = true;
    let disposed = false;
    let reading = false;
    const applySettledStatus = (next: DesktopLocalUpdateStatus) => {
      setStatus(next);
      if (next.failure) {
        failureOrigin.current ??= "poll";
        setFailure(next.failure.code);
        setFailureReason(next.failure.reason ?? null);
      } else if (
        eligibleLocalUpdate(next) &&
        next.candidate?.token !== consumed.current &&
        (failureOrigin.current === "poll" ||
          (failureOrigin.current && next.candidate?.token !== failureOrigin.current.requestToken))
      ) {
        failureOrigin.current = null;
        setFailure(null);
        setFailureReason(null);
      }
    };
    const read = async () => {
      if (!bridge || reading) return;
      reading = true;
      const requestInFlight = locked.current;
      try {
        const next = await bridge.status();
        if (disposed || requestInFlight !== locked.current) return;
        if (next.phase === "waiting" && next.waitingFor) {
          setWaiting({
            canCancel: next.canCancel === true && Boolean(bridge.cancel),
            reason: next.waitingFor,
          });
          return;
        }
        if (!requestInFlight || next.phase === "applying") setWaiting(null);
        if (!requestInFlight) {
          applySettledStatus(next);
        }
      } catch {
        if (!disposed && !locked.current) setStatus(null);
      } finally {
        reading = false;
      }
    };
    void read();
    const timer = bridge ? setInterval(() => void read(), pending ? 750 : 15000) : undefined;
    const focus = () => {
      void read();
    };
    if (bridge && typeof window !== "undefined") window.addEventListener("focus", focus);
    return () => {
      disposed = true;
      alive.current = false;
      if (timer) clearInterval(timer);
      if (typeof window !== "undefined") window.removeEventListener("focus", focus);
    };
  }, [bridge, pending]);
  const request = useCallback(() => {
    const token = status?.candidate?.token;
    if (
      !bridge ||
      !eligibleLocalUpdate(status) ||
      !token ||
      locked.current ||
      consumed.current === token
    )
      return;
    locked.current = true;
    consumed.current = token;
    setPending(true);
    failureOrigin.current = null;
    setFailure(null);
    setFailureReason(null);
    let failed = false;
    void (async () => {
      try {
        const outcome = await bridge.request(token);
        if (outcome?.status === "canceled") consumed.current = null;
      } catch {
        failed = true;
        const next = await bridge.status().catch(() => null);
        if (!alive.current) return;
        failureOrigin.current = { requestToken: token };
        setFailure(next?.failure?.code ?? "failed");
        setFailureReason(next?.failure?.reason ?? null);
        if (
          next?.failure?.retryable === true &&
          eligibleLocalUpdate(next) &&
          next.candidate?.token === token
        ) {
          consumed.current = null;
          setStatus(next);
        } else setStatus(null);
      } finally {
        locked.current = false;
        if (alive.current) {
          setPending(false);
          setWaiting(null);
          if (!failed) setStatus(null);
        }
      }
    })();
  }, [bridge, status]);
  const cancel = useCallback(() => {
    if (!bridge?.cancel) return;
    void (async () => {
      try {
        if ((await bridge.cancel?.()) && alive.current) {
          consumed.current = null;
          setWaiting(null);
        }
      } catch {
        // The next trusted status tells whether the queued attempt still exists.
      }
    })();
  }, [bridge]);
  const ready =
    (eligibleLocalUpdate(status) && status?.candidate?.token !== consumed.current) || pending;
  const update = useMemo<LocalAppUpdate>(
    () =>
      status?.candidate && ready
        ? {
            status: "verified",
            releaseId: status.candidate.version,
            pending,
            retryable: status.failure?.retryable === true,
            onUpdateAndRestart: request,
          }
        : { status: "unavailable" },
    [status, ready, pending, request],
  );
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
}
