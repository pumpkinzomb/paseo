import type { AvatarPresenceInput } from "@getpaseo/protocol/avatar-expression";

/** A finite lease heartbeat, never a state poll or a frame callback. */
export function createAvatarPresenceLease(
  target: Pick<AvatarPresenceInput, "agentId" | "leadAgentId" | "workspaceId">,
  leaseId: string,
  send: (input: AvatarPresenceInput) => Promise<number | null>,
) {
  const identity = {
    agentId: target.agentId,
    leadAgentId: target.leadAgentId,
    workspaceId: target.workspaceId,
  };
  let enabled = false,
    disposed = false,
    sequence = 0;
  let expiresAt: number | null = null;
  let pending: Promise<number | null> | null = null;
  let timer: ReturnType<typeof setTimeout> | undefined;
  const pulse = (): Promise<number | null> => {
    clearTimeout(timer);
    const sent = ++sequence;
    let request: Promise<number | null>;
    try {
      request = send({ ...identity, leaseId, sequence: sent, active: true });
    } catch (error) {
      request = Promise.reject(error);
    }
    pending = request;
    void request.then(
      (expiry) => {
        if (pending === request) pending = null;
        if (!disposed && enabled && sent === sequence) {
          expiresAt = expiry;
          timer = setTimeout(() => {
            void pulse().catch(() => {});
          }, 5000);
        }
        return undefined;
      },
      () => {
        if (pending === request) pending = null;
        if (sent === sequence) expiresAt = null;
        // No timed retry. Only a new deliberate input or visibility/connection
        // transition can request a fresh current-view acquisition after failure.
        return undefined;
      },
    );
    return request;
  };
  const setEnabled = (next: boolean) => {
    if (disposed || next === enabled) return;
    enabled = next;
    clearTimeout(timer);
    expiresAt = null;
    if (next) void pulse().catch(() => {});
    else void send({ ...identity, leaseId, sequence: ++sequence, active: false }).catch(() => {});
  };
  return {
    setEnabled,
    readyForInput(): Promise<number | null> {
      if (disposed || !enabled)
        return Promise.reject(new Error("Avatar interaction view inactive"));
      if (pending) return pending;
      if (expiresAt && expiresAt > Date.now()) return Promise.resolve(expiresAt);
      return pulse();
    },
    dispose() {
      setEnabled(false);
      disposed = true;
      clearTimeout(timer);
    },
  };
}
