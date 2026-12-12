import { createHash } from "node:crypto";
import { readFile, readdir } from "node:fs/promises";
import path from "node:path";
import { z } from "zod";
import { writeJsonFileAtomic } from "../atomic-file.js";
import { QueuedContextInputSchema, type QueuedContextInput } from "./context-queue.js";

const ReceiptSchema = z.object({
  fingerprint: z.string(),
  state: z.enum(["pending", "completed", "context_queued", "queue_owned"]),
  destinationAgentId: z.string().optional(),
  queued: QueuedContextInputSchema.optional(),
  agentId: z.string(),
});
interface SendMessageInput {
  agentId: string;
  messageId: string;
  request: unknown;
  /** Stable logical owner for a verified account continuation. */
  receiptOwnerAgentId?: string;
  prepareDestination?: (fingerprint: string) => Promise<string>;
  onDestination?: (destinationAgentId: string) => void;
  /**
   * Delivers the message. It awaits `beforeDispatch` immediately before the provider can receive
   * the message; a failure before that call proves nothing was submitted and leaves no receipt.
   * Returning `"queued"` hands delivery ownership to the queue, so no completed receipt is written
   * until `complete` is called on dispatch.
   */
  send: (beforeDispatch: () => Promise<void>) => Promise<"queued" | void>;
}

interface AcceptMessageInput {
  agentId: string;
  messageId: string;
  request: unknown;
  /** Saves the message with its new owner. */
  admit: () => Promise<void>;
}

/** The identity `send` and `accept` compare a retried request against. */
export function fingerprintRequest(request: unknown): string {
  return digest(request);
}

/** Owns message delivery receipts; creation is owned by CreationService. */
export class MessageReceipts {
  private readonly pending = new Map<string, Promise<void>>();
  constructor(private readonly directory: string) {}

  send(input: SendMessageInput): Promise<void> {
    const key = receiptKey({ agentId: input.receiptOwnerAgentId ?? input.agentId, messageId: input.messageId });
    return this.exclusive(key, () => this.sendOnce(key, input));
  }

  /**
   * Hands a message to an owner that delivers it later. A delivered message is not handed over
   * again, and no receipt is written until that owner calls `complete`.
   */
  accept(input: AcceptMessageInput): Promise<void> {
    const key = receiptKey(input);
    return this.exclusive(key, async () => {
      if (!(await this.isDelivered(key, digest(input.request)))) await input.admit();
    });
  }

  /** True only for the exact persisted provider handoff, never inferred from queue absence. */
  async wasCompleted(input: { agentId: string; messageId: string; fingerprint: string }): Promise<boolean> {
    const receipt = await readReceipt(this.file(receiptKey(input)));
    return Boolean(receipt?.state === "completed" &&
      receipt.agentId === input.agentId && receipt.fingerprint === input.fingerprint);
  }

  /** Records the delivery of an accepted message, so a client's retry reads as done. */
  complete(input: { agentId: string; messageId: string; fingerprint: string }): Promise<void> {
    const { agentId, fingerprint } = input;
    const key = receiptKey(input);
    return this.exclusive(key, async () => {
      const current = await readReceipt(this.file(key));
      if (current && (current.fingerprint !== fingerprint || current.agentId !== agentId))
        throw new Error("agent_request_key_conflict");
      await writeJsonFileAtomic(this.file(key), {
        fingerprint, agentId, state: "completed",
        ...(current?.destinationAgentId ? { destinationAgentId: current.destinationAgentId } : {}),
      }, undefined, 0o600);
    });
  }

  /** One operation per message at a time. */
  private exclusive(key: string, action: () => Promise<void>): Promise<void> {
    const previous = this.pending.get(key);
    const result = (previous ? previous.catch(() => undefined) : Promise.resolve()).then(action);
    this.pending.set(key, result);
    void result
      .finally(() => {
        if (this.pending.get(key) === result) this.pending.delete(key);
      })
      .catch(() => undefined);
    return result;
  }

  private file(key: string): string {
    return path.join(this.directory, `${key}.json`);
  }

  private async isDelivered(key: string, fingerprint: string): Promise<boolean> {
    const existing = await readReceipt(this.file(key));
    if (!existing) return false;
    if (existing.fingerprint !== fingerprint) throw new Error("agent_request_key_conflict");
    if (existing.state === "completed" || existing.state === "queue_owned") return true;
    if (existing.state === "context_queued") throw new Error("agent_request_still_queued");
    // A provider may have accepted the message before its receipt was committed.
    throw new Error("agent_request_outcome_unknown");
  }

  private async sendOnce(key: string, input: SendMessageInput): Promise<void> {
    const file = this.file(key);
    const fingerprint = digest(input.request);
    const owner = input.receiptOwnerAgentId ?? input.agentId;
    const existing = await readReceipt(file);
    if (existing) {
      if (existing.agentId !== owner || existing.fingerprint !== fingerprint)
        throw new Error("agent_request_key_conflict");
      input.onDestination?.(existing.destinationAgentId ?? owner);
      if (existing.state === "completed") return;
      if (existing.state === "queue_owned" || existing.state === "context_queued")
        throw new Error("agent_request_still_queued");
      throw new Error("agent_request_outcome_unknown");
    }
    const destination = input.prepareDestination ? await input.prepareDestination(fingerprint) : input.agentId;
    input.onDestination?.(destination);
    const receipt = { fingerprint, agentId: owner, ...(destination === owner ? {} : { destinationAgentId: destination }) };
    let pending: Promise<void> | null = null;
    const outcome = await input.send(() => {
      pending ??= writeJsonFileAtomic(file, { ...receipt, state: "pending" }, undefined, 0o600);
      return pending;
    });
    if (outcome !== "queued") await writeJsonFileAtomic(file, { ...receipt, state: "completed" }, undefined, 0o600);
  }
  /** Transfer only old, provably undelivered input. The callback admits durably and never dispatches. */
  async migrateLegacyQueued(input: {
    mayAdmit(candidate: QueuedContextInput): Promise<boolean>;
    admit(candidate: QueuedContextInput, fingerprint: string): Promise<void>;
    onWithheld?(reason: "scope" | "routing" | "error"): void;
  }): Promise<void> {
    const entries = await readdir(this.directory).catch((error) => {
      if (error?.code === "ENOENT") return [] as string[];
      throw error;
    });
    const candidates: {key: string; queuedAt: number}[] = [];
    for (const name of entries) {
      if (!/^[a-f0-9]{64}\.json$/.test(name)) continue;
      const key = name.slice(0, -5);
      const found = await readReceipt(this.file(key)).catch(() => null);
      if (found?.state === "context_queued" && found.queued)
        candidates.push({key, queuedAt: found.queued.queuedAt});
    }
    candidates.sort((a, b) => a.queuedAt - b.queuedAt);
    const held = new Set<string>();
    for (const {key} of candidates) {
      await this.exclusive(key, async () => {
        const prior = await readReceipt(this.file(key)).catch(() => null);
        if (prior?.state !== "context_queued" || !prior.queued || held.has(prior.agentId)) return;
        const candidate = prior.queued;
        if (!candidate.request.messageId ||
            receiptKey({agentId: prior.agentId, messageId: candidate.request.messageId}) !== key ||
            candidate.request.agentId !== (prior.destinationAgentId ?? prior.agentId) ||
            (prior.destinationAgentId && prior.destinationAgentId !== prior.agentId)) {
          held.add(prior.agentId);
          input.onWithheld?.("routing");
          return;
        }
        try {
          if (!(await input.mayAdmit(candidate))) {
            held.add(prior.agentId);
            input.onWithheld?.("scope");
            return;
          }
          await input.admit(candidate, prior.fingerprint);
          await writeJsonFileAtomic(this.file(key), {
            fingerprint: prior.fingerprint, agentId: prior.agentId, state: "queue_owned",
          }, undefined, 0o600);
        } catch {
          held.add(prior.agentId);
          input.onWithheld?.("error");
        }
      });
    }
  }

}

// Preserve the existing on-disk identity and shape across daemon upgrades.
function receiptKey(input: { agentId: string; messageId: string }): string {
  return digest(["send", input.agentId, input.messageId]);
}

async function readReceipt(file: string): Promise<z.infer<typeof ReceiptSchema> | null> {
  try {
    return ReceiptSchema.parse(JSON.parse(await readFile(file, "utf8")));
  } catch (error) {
    if (error instanceof Error && "code" in error && error.code === "ENOENT") return null;
    throw error;
  }
}

function digest(value: unknown): string {
  return createHash("sha256")
    .update(
      JSON.stringify(value, (_key, candidate: unknown) => {
        if (candidate !== null && typeof candidate === "object" && !Array.isArray(candidate)) {
          return Object.fromEntries(
            Object.entries(candidate).sort(([a], [b]) => a.localeCompare(b)),
          );
        }
        return candidate;
      }),
    )
    .digest("hex");
}
