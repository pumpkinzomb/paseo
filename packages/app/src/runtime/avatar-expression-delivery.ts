import type { AgentSnapshotPayload } from "@getpaseo/protocol/messages";
import {
  AvatarExpressionCueSchema,
  type AvatarExpressionCue,
} from "@getpaseo/protocol/avatar-expression";

export interface AvatarExpressionDelivery {
  cue: AvatarExpressionCue | null;
  clientGeneration: number;
  remainingMs: number;
}

function remainingCueMs(input: AvatarExpressionCue, now: number): number | null {
  const parsed = AvatarExpressionCueSchema.safeParse(input);
  if (!parsed.success) return null;
  const cue = parsed.data,
    remaining = Math.min(cue.durationMs, cue.expiresAt - now);
  if (cue.nativeCallId && cue.turnId !== `native:${cue.nativeCallId}`) return null;
  // Fail closed on stale/inconsistent deadlines instead of replaying or extending a pose.
  if (
    remaining <= 0 ||
    cue.issuedAt > now + 1000 ||
    cue.expiresAt - cue.issuedAt !== cue.durationMs
  )
    return null;
  return remaining;
}

/** Live directory deltas only. No retained pose, history demand, polling or snapshot replay. */
export function createAvatarExpressionDelivery() {
  const listeners = new Map<string, Set<(delivery: AvatarExpressionDelivery) => void>>();
  const cursors = new Map<
    string,
    { client: number; generation: string; sequence: number; seen: Set<string> }
  >();
  const key = (serverId: string, agentId: string) => JSON.stringify([serverId, agentId]);
  return {
    subscribe(
      serverId: string,
      agentId: string,
      receive: (delivery: AvatarExpressionDelivery) => void,
    ) {
      const id = key(serverId, agentId),
        set = listeners.get(id) ?? new Set();
      set.add(receive);
      listeners.set(id, set);
      return () => {
        set.delete(receive);
        if (!set.size) listeners.delete(id);
      };
    },
    publish(
      serverId: string,
      agentId: string,
      input: AvatarExpressionCue | null | undefined,
      clientGeneration: number,
      now = Date.now(),
    ) {
      if (input === undefined) return;
      const id = key(serverId, agentId),
        previous = cursors.get(id);
      if (previous && clientGeneration < previous.client) return;
      if (previous) previous.client = clientGeneration;
      let remainingMs = 0;
      if (input !== null) {
        const cue = input,
          remaining = remainingCueMs(cue, now);
        if (remaining === null) return;
        remainingMs = remaining;
        const cursor = previous;
        if (cursor?.generation === cue.generation && cue.sequence <= cursor.sequence) return;
        if (cursor && cursor.generation !== cue.generation && cursor.seen.has(cue.generation))
          return;
        const seen = cursor?.seen ?? new Set<string>();
        seen.add(cue.generation);
        cursors.set(id, {
          client: clientGeneration,
          generation: cue.generation,
          sequence: cue.sequence,
          seen,
        });
      }
      for (const receive of listeners.get(id) ?? [])
        receive({ cue: input, clientGeneration, remainingMs });
    },
    forget(serverId: string, agentId: string) {
      cursors.delete(key(serverId, agentId));
    },
  };
}
export const avatarExpressionDelivery = createAvatarExpressionDelivery();

export function publishAcceptedAvatarExpression(
  serverId: string,
  snapshot: AgentSnapshotPayload,
  acceptedUpdatedAt: Date,
  clientGeneration: number,
) {
  if (acceptedUpdatedAt.toISOString() !== snapshot.updatedAt) return;
  const cue = snapshot.avatarExpression;
  if (cue && !cue.nativeCallId && snapshot.activeTurn && cue.turnId !== snapshot.activeTurn.turnId)
    return;
  avatarExpressionDelivery.publish(serverId, snapshot.id, cue, clientGeneration);
}
