import type { AgentAttachment, QueuedProviderSwitch } from "@getpaseo/protocol/messages";
import type { AgentPromptSource } from "./envelope.js";

/** Maximum number of persisted queued/dispatching messages allowed per recipient. */
export const MAX_AGENT_QUEUE_DEPTH = 100;

export type QueuedMessageState = "queued" | "dispatching";
export type QueuedMessageUrgency = "steer" | "interrupt";

/** Restricts a recovered pre-0.19.1 prompt to its original provider conversation. */
export interface RecoveredQueueBinding {
  provider: string;
  sessionId: string;
}

export function sameRecoveredQueueBinding(
  a: RecoveredQueueBinding | undefined,
  b: RecoveredQueueBinding | undefined,
): boolean {
  return a?.provider === b?.provider && a?.sessionId === b?.sessionId;
}

export interface PersistedQueuedMessage {
  id: string;
  recipientId: string;
  seq: number;
  enqueuedAt: string;
  text: string;
  attachments: AgentAttachment[];
  source: AgentPromptSource | null;
  sessionMode?: string;
  /** The recipient moves to this provider before the message runs there, alone. */
  providerSwitch?: QueuedProviderSwitch;
  unarchive: boolean;
  clearPendingPermissions: boolean;
  urgency: QueuedMessageUrgency | null;
  held: boolean;
  state: QueuedMessageState;
  dispatchAttemptedAt?: string;
  fingerprint?: string;
  recoveredBinding?: RecoveredQueueBinding;
  /** Process-local authorization must not be silently dropped across restart. */
  requiresDispatchGuard?: true;
}

export type EnqueueStoreInput = Omit<
  PersistedQueuedMessage,
  "seq" | "state" | "dispatchAttemptedAt"
> & {
  /** Insert immediately before this queued item when present, preserving its position. */
  insertBeforeId?: string;
};

export type EnqueueStoreResult =
  | { status: "inserted"; record: PersistedQueuedMessage }
  | { status: "duplicate"; record: PersistedQueuedMessage }
  | { status: "conflict" }
  | { status: "full"; limit: number };

export type PromoteStoreResult =
  | {
      status: "promoted";
      /** Queued items in prefix `0..k` that were promoted, in ascending `seq` order. */
      promoted: PersistedQueuedMessage[];
      /** Full recipient queue after promotion, in ascending `seq` order. */
      items: PersistedQueuedMessage[];
    }
  | { status: "not_found" }
  | { status: "already_dispatching" };

export type WithdrawStoreResult =
  | { status: "withdrawn"; item: PersistedQueuedMessage }
  | { status: "not_found" }
  | { status: "already_dispatching" };

/**
 * Durable persistence boundary for per-recipient queued messages.
 * Implementations serialize mutations per recipient and own sequence assignment,
 * idempotency/conflict checks, capacity enforcement, and atomic state transitions.
 */
export interface AgentMessageQueueStore {
  listAll(): Promise<PersistedQueuedMessage[]>;
  listByRecipient(recipientId: string): Promise<PersistedQueuedMessage[]>;
  enqueue(input: EnqueueStoreInput): Promise<EnqueueStoreResult>;
  markDispatching(
    recipientId: string,
    ids: readonly string[],
    attemptedAt: string,
  ): Promise<PersistedQueuedMessage[]>;
  revertDispatching(recipientId: string, ids: readonly string[]): Promise<void>;
  markHeld(recipientId: string): Promise<PersistedQueuedMessage[]>;
  clearHeld(recipientId: string): Promise<void>;
  clearUrgency(recipientId: string, ids: readonly string[]): Promise<void>;
  promote(
    recipientId: string,
    targetId: string,
    urgency: QueuedMessageUrgency,
  ): Promise<PromoteStoreResult>;
  withdraw(recipientId: string, id: string): Promise<WithdrawStoreResult>;
  remove(recipientId: string, ids: readonly string[]): Promise<void>;
  clearRecipient(recipientId: string): Promise<PersistedQueuedMessage[]>;
}
