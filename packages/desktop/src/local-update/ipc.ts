import { recognizedUpdateRuntimeReason, type UpdateRuntimeReason } from "./precommit-rejected.js";
import type { PreparedCandidateDisplay } from "./prepared-candidate-manifest.js";

export interface LocalUpdateFailure {
  code: "blocked" | "failed" | "recovery_required";
  retryable: boolean;
  reason?: "transport_mismatch" | UpdateRuntimeReason;
}
/** Narrow, inert-by-default bridge. Registration is intentionally not wired into main. */
export const LOCAL_UPDATE_CHANNELS = {
  status: "local-update:status",
  request: "local-update:request",
  cancel: "local-update:cancel",
} as const;

export interface LocalUpdateDriverStatus {
  failure?: LocalUpdateFailure;
  /** Native-verified daemon targeted by this update, never the selected remote host. */
  serverId?: string;
  currentVersion: string;
  candidate?: { version: string; token: string };
  phase?: "idle" | "applying" | "waiting" | "failed";
  waitingFor?: UpdateRuntimeReason;
}
export type LocalUpdateRequestResult = void | { status: "canceled" | "superseded" };

export interface LocalUpdateDriver {
  readStatus(): Promise<LocalUpdateDriverStatus>;
  /** Revalidate the pinned candidate in the controller before any filesystem action. */
  requestUpdate(token: string): Promise<LocalUpdateRequestResult>;
  cancelQueuedUpdate?(): Promise<boolean>;
}
export interface LocalUpdateIpcStatus {
  failure?: LocalUpdateFailure;
  /** Native-verified daemon targeted by this update, never the selected remote host. */
  serverId?: string;
  currentVersion: string;
  phase: "idle" | "applying" | "waiting" | "failed";
  waitingFor?: UpdateRuntimeReason;
  canCancel?: boolean;
  canApply: boolean;
  prepared?: PreparedCandidateDisplay;
  candidate?: { version: string; token: string };
}
/** Optional main-process, display-only input. Not exposed through preload. */
export interface PreparedCandidateDiscovery {
  isOwnerOptedIn(): boolean;
  readVerified(): Promise<PreparedCandidateDisplay | null>;
}

type Handler = (event: unknown, ...args: unknown[]) => Promise<unknown>;
export interface LocalUpdateIpcRegistrar {
  handle(channel: string, handler: Handler): void;
  removeHandler(channel: string): void;
}
const validToken = (token: unknown): token is string =>
  typeof token === "string" && /^[a-f0-9]{64}$/.test(token);

export function registerLocalUpdateIpc({
  ipcMain,
  isTrustedSender,
  productionReady = false,
  driver,
  preparedDiscovery,
}: {
  ipcMain: LocalUpdateIpcRegistrar;
  /** Must validate the sender frame and app origin, not merely the window ID. */
  isTrustedSender(event: unknown): boolean;
  productionReady?: boolean;
  driver: LocalUpdateDriver;
  preparedDiscovery?: PreparedCandidateDiscovery;
}): () => void {
  let active: { token: string; promise: Promise<LocalUpdateRequestResult> } | undefined;
  const consumed = new Set<string>();
  let disposed = false;
  let applyEpoch = 0;
  function assertTrusted(event: unknown) {
    if (disposed || !isTrustedSender(event)) throw new Error("Untrusted local update sender");
  }
  async function readPrepared(
    status: LocalUpdateDriverStatus,
    observedApplyEpoch: number,
  ): Promise<PreparedCandidateDisplay | undefined> {
    // No discovery on the request path. An admitted/failed or legacy operation
    // always takes precedence. The opt-in is trusted main state, not IPC input.
    if (
      productionReady &&
      !active &&
      !status.candidate &&
      !status.failure &&
      observedApplyEpoch === applyEpoch &&
      (status.phase === undefined || status.phase === "idle") &&
      preparedDiscovery
    ) {
      try {
        const prepared = preparedDiscovery.isOwnerOptedIn()
          ? await preparedDiscovery.readVerified()
          : null;
        if (
          !disposed &&
          !active &&
          observedApplyEpoch === applyEpoch &&
          prepared?.status === "prepared" &&
          /^[a-f0-9]{40}$/.test(prepared.candidateRevision) &&
          preparedDiscovery.isOwnerOptedIn()
        ) {
          return { status: "prepared", candidateRevision: prepared.candidateRevision };
        }
      } catch {
        // Discovery errors provide no evidence; legacy status remains unchanged.
      }
    }
    return undefined;
  }
  function safeFailure(
    failure: LocalUpdateFailure | undefined,
    canApply: boolean,
  ): LocalUpdateFailure | undefined {
    if (!failure || !["blocked", "failed", "recovery_required"].includes(failure.code)) return;
    const result: LocalUpdateFailure = {
      code: failure.code,
      retryable: canApply && failure.retryable === true,
    };
    if (
      failure.code === "blocked" &&
      (failure.reason === "transport_mismatch" || recognizedUpdateRuntimeReason(failure.reason))
    )
      result.reason = failure.reason;
    return result;
  }
  function waitingStatus(
    status: LocalUpdateDriverStatus,
  ): Pick<LocalUpdateIpcStatus, "waitingFor" | "canCancel"> {
    if (active && status.phase === "waiting" && recognizedUpdateRuntimeReason(status.waitingFor))
      return { waitingFor: status.waitingFor, canCancel: Boolean(driver.cancelQueuedUpdate) };
    return {};
  }
  const readStatus: Handler = async (event, ...args) => {
    assertTrusted(event);
    if (args.length !== 0) throw new Error("Invalid local update status request");
    const observedApplyEpoch = applyEpoch;
    const status = await driver.readStatus().catch(() => {
      throw new Error("Local update status unavailable");
    });
    const candidate = status.candidate;
    const canApply = Boolean(
      productionReady &&
      !active &&
      (status.phase === undefined || status.phase === "idle") &&
      candidate &&
      validToken(candidate.token) &&
      !consumed.has(candidate.token),
    );
    const result: LocalUpdateIpcStatus = {
      currentVersion: status.currentVersion,
      phase: active && status.phase !== "waiting" ? "applying" : (status.phase ?? "idle"),
      canApply,
      ...waitingStatus(status),
    };
    const exposedFailure = safeFailure(status.failure, canApply);
    if (exposedFailure) result.failure = exposedFailure;
    if (status.serverId?.trim()) result.serverId = status.serverId;
    if (canApply && candidate)
      result.candidate = { version: candidate.version, token: candidate.token };
    const prepared = await readPrepared(status, observedApplyEpoch);
    if (prepared) result.prepared = prepared;
    return result;
  };
  const request: Handler = async (event, ...args) => {
    assertTrusted(event);
    if (!productionReady) throw new Error("Local updates are not enabled");
    if (args.length !== 1 || !validToken(args[0])) throw new Error("Invalid local update token");
    const token = args[0];
    if (active) {
      if (active.token === token)
        return active.promise.catch(() => {
          throw new Error("Local update request failed");
        });
      throw new Error("Local update already in progress");
    }
    if (consumed.has(token)) throw new Error("Local update token already used");
    // Set the lock before awaiting any controller operation.
    applyEpoch += 1;
    const promise = Promise.resolve().then(async () => {
      const status = await driver.readStatus();
      if (disposed || status.phase === "applying" || status.candidate?.token !== token) {
        throw new Error("Local update candidate is no longer available");
      }
      consumed.add(token);
      return driver.requestUpdate(token);
    });
    active = { token, promise };
    try {
      const outcome = await promise;
      if (outcome?.status === "canceled") consumed.delete(token);
      return outcome;
    } catch {
      // Only a fresh trusted driver status may authorize replay of this token.
      try {
        const status = await driver.readStatus();
        if (
          status.phase === "idle" &&
          status.failure?.retryable === true &&
          status.candidate?.token === token
        )
          consumed.delete(token);
      } catch {
        /* unknown outcome remains consumed */
      }
      throw new Error("Local update request failed");
    } finally {
      active = undefined;
    }
  };
  const cancel: Handler = async (event, ...args) => {
    assertTrusted(event);
    if (args.length !== 0) throw Error("Invalid local update cancel request");
    const admitted = active;
    if (!productionReady || !admitted || !(await driver.cancelQueuedUpdate?.())) return false;
    consumed.delete(admitted.token);
    return true;
  };
  ipcMain.handle(LOCAL_UPDATE_CHANNELS.status, readStatus);
  try {
    ipcMain.handle(LOCAL_UPDATE_CHANNELS.request, request);
    ipcMain.handle(LOCAL_UPDATE_CHANNELS.cancel, cancel);
  } catch (error) {
    ipcMain.removeHandler(LOCAL_UPDATE_CHANNELS.status);
    ipcMain.removeHandler(LOCAL_UPDATE_CHANNELS.request);
    throw error;
  }
  return () => {
    disposed = true;
    void driver.cancelQueuedUpdate?.().catch(() => {});
    ipcMain.removeHandler(LOCAL_UPDATE_CHANNELS.status);
    ipcMain.removeHandler(LOCAL_UPDATE_CHANNELS.request);
    ipcMain.removeHandler(LOCAL_UPDATE_CHANNELS.cancel);
  };
}
