/** Only emitted after this attempt's lock was released and no stop was attempted. */
export class PrecommitUpdateRejected extends Error {
  constructor(cause: unknown) {
    super("Update preparation was rejected before shutdown", { cause });
    this.name = "PrecommitUpdateRejected";
  }
}

/** Bounded public category; never expose controller paths or native errors. */
export class UpdateControlMismatch extends Error {
  constructor() {
    super("Exact daemon update transport unavailable");
    this.name = "UpdateControlMismatch";
  }
}

export const updateRuntimeReasons = [
  "runtime_busy",
  "foreground_turn",
  "approval_pending",
  "codex_background_command",
] as const;
export type UpdateRuntimeReason = (typeof updateRuntimeReasons)[number];
export function recognizedUpdateRuntimeReason(reason: unknown): reason is UpdateRuntimeReason {
  return updateRuntimeReasons.some((choice) => choice === reason);
}

/** A verified daemon answered the prepare request with a recognized runtime veto. */
export class UpdateRuntimeBusy extends Error {
  constructor(readonly reason: UpdateRuntimeReason = "runtime_busy") {
    super("Waiting for a provider runtime");
    this.name = "UpdateRuntimeBusy";
  }
}
