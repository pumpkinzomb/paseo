import { randomUUID } from "node:crypto";
import {
  AvatarExpressionInputSchema,
  type AvatarExpressionCue,
  type AvatarExpressionInput,
} from "@getpaseo/protocol/avatar-expression";

interface ExpressionAgent {
  lifecycle: string;
  activeTurnId: string | null;
  avatarExpression?: AvatarExpressionCue | null;
}

/** Runtime-only state: never copied into agent storage, labels or plugin metadata. */
export class AvatarExpressionRuntime<T extends ExpressionAgent> {
  private readonly identities = new WeakMap<T, { generation: string; sequence: number }>();
  private readonly cancelledTurns = new WeakMap<T, string>();
  private readonly timers = new WeakMap<T, ReturnType<typeof setTimeout>>();
  private readonly manualRevisions = new WeakMap<T, number>();
  manualRevision(agent: T): number {
    return this.manualRevisions.get(agent) ?? 0;
  }
  constructor(private readonly changed: (agent: T) => void) {}

  set(agent: T, input: AvatarExpressionInput): AvatarExpressionCue {
    const parsed = AvatarExpressionInputSchema.parse(input);
    if (
      agent.lifecycle !== "running" ||
      !agent.activeTurnId ||
      this.cancelledTurns.get(agent) === agent.activeTurnId
    )
      throw new Error("Avatar expressions require your current live turn.");
    this.manualRevisions.set(agent, this.manualRevision(agent) + 1);
    return this.issue(agent, parsed, agent.activeTurnId);
  }

  /** Host-only native call authority; never exposed through the agent tool or client RPC. */
  setNative(agent: T, input: AvatarExpressionInput, callId: string): AvatarExpressionCue {
    return this.issue(agent, AvatarExpressionInputSchema.parse(input), `native:${callId}`, callId);
  }

  private issue(
    agent: T,
    parsed: AvatarExpressionInput,
    turnId: string,
    nativeCallId?: string,
  ): AvatarExpressionCue {
    this.clear(agent, false);
    const durationMs = Math.round((parsed.duration ?? 4) * 1000);
    const issuedAt = Date.now();
    const identity = this.identities.get(agent) ?? { generation: randomUUID(), sequence: 0 };
    this.identities.set(agent, identity);
    const cue: AvatarExpressionCue = {
      generation: identity.generation,
      sequence: ++identity.sequence,
      turnId,
      ...(nativeCallId ? { nativeCallId } : {}),
      expression: parsed.expression,
      strength: parsed.strength ?? 0.75,
      durationMs,
      issuedAt,
      expiresAt: issuedAt + durationMs,
    };
    agent.avatarExpression = cue;
    const timer = setTimeout(() => {
      if (agent.avatarExpression !== cue) return;
      this.clear(agent);
    }, durationMs);
    timer.unref();
    this.timers.set(agent, timer);
    this.changed(agent);
    return cue;
  }

  cancel(agent: T, emit = true): void {
    if (agent.activeTurnId) this.cancelledTurns.set(agent, agent.activeTurnId);
    this.clear(agent, emit);
  }

  terminal(agent: T, type: string, turnId: string | undefined, fromHistory: boolean): void {
    if (agent.avatarExpression?.nativeCallId) return;
    if (fromHistory || (turnId && turnId !== agent.activeTurnId)) return;
    // Normal completion keeps the original expiry through final text/voice playback.
    if (type === "turn_failed" || type === "turn_canceled") this.cancel(agent, false);
  }

  clear(agent: T, emit = true): void {
    clearTimeout(this.timers.get(agent));
    this.timers.delete(agent);
    if (!agent.avatarExpression) return;
    agent.avatarExpression = null;
    if (emit) this.changed(agent);
  }
}
