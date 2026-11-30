import { createHash } from "node:crypto";
import { readFile, readdir } from "node:fs/promises";
import path from "node:path";
import { z } from "zod";
import { writeJsonFileAtomic } from "../atomic-file.js";

import { QueuedContextInputSchema, type QueuedContextInput } from "./context-queue.js";

const ReceiptSchema = z.object({
  fingerprint: z.string(),
  state: z.enum(["pending", "completed", "context_queued"]),
  queued: QueuedContextInputSchema.optional(),
  agentId: z.string(),
  destinationAgentId: z.string().optional(),
});
interface SendMessageInput {
  agentId: string;
  messageId: string;
  request: unknown;
  send: (control: ContextReceiptControl) => Promise<void>;
  prepare?: () => Promise<void>;
  /** Optional logical receipt owner, stable as a verified handoff adds segments. */
  receiptOwnerAgentId?: string;
  /** Run only before a provider can see this message. Must be idempotent on crash before receipt creation. */
  prepareDestination?: (fingerprint: string) => Promise<string>;
  onDestination?: (agentId: string) => void;
}

export interface ContextReceiptControl {
  markQueued(input: QueuedContextInput): Promise<void>;
  markDispatching(): Promise<void>;
}

/** Owns message delivery receipts; creation is owned by CreationService. */
export class MessageReceipts {
  private readonly pending = new Map<string, Promise<void>>();
  private lastQueuedAt = 0;
  constructor(private readonly directory: string) {}

  send(input: SendMessageInput): Promise<void> {
    // Preserve the existing on-disk identity and shape across daemon upgrades.
    const key = digest(["send", input.receiptOwnerAgentId ?? input.agentId, input.messageId]);
    const previous = this.pending.get(key);
    const result = (previous ? previous.catch(() => undefined) : Promise.resolve()).then(() =>
      this.sendOnce(key, input),
    );
    this.pending.set(key, result);
    void result
      .finally(() => {
        if (this.pending.get(key) === result) this.pending.delete(key);
      })
      .catch(() => undefined);
    return result;
  }

  private async sendOnce(key: string, input: SendMessageInput): Promise<void> {
    const file = path.join(this.directory, `${key}.json`);
    const fingerprint = digest(input.request);
    const existing = await readReceipt(file);
    if (existing) {
      if (existing.fingerprint !== fingerprint) throw new Error("agent_request_key_conflict");
      if (existing.agentId !== (input.receiptOwnerAgentId ?? input.agentId)) throw new Error("agent_request_key_conflict");
      if (existing.state === "completed") {
        input.onDestination?.(existing.destinationAgentId ?? existing.agentId);
        return;
      }
      if (existing.state === "context_queued") throw new Error("agent_request_still_queued");
      // A provider may have accepted the message before its receipt was committed.
      throw new Error("agent_request_outcome_unknown");
    }
    await input.prepare?.();
    const destination = input.prepareDestination ? await input.prepareDestination(fingerprint) : input.agentId;
    const owner = input.receiptOwnerAgentId ?? input.agentId;
    const receipt = { fingerprint, agentId: owner, ...(destination !== owner ? { destinationAgentId: destination } : {}) };
    input.onDestination?.(destination);
    await writeJsonFileAtomic(file, { ...receipt, state: "pending" });
    let queued: QueuedContextInput | undefined;
    await input.send({
      markQueued: async (candidate) => {
        this.lastQueuedAt = Math.max(this.lastQueuedAt + 1, candidate.queuedAt);
        queued = QueuedContextInputSchema.parse({ ...candidate, queuedAt: this.lastQueuedAt });
        if (
          queued.request.agentId !== destination ||
          queued.request.messageId !== input.messageId
        )
          throw new Error("Queued message identity changed.");
        await writeJsonFileAtomic(
          file,
          { ...receipt, state: "context_queued", queued },
          undefined,
          0o600,
        );
      },
      markDispatching: async () => {
        if (!queued) return;
        // If the daemon dies from here on, provider admission is unknown.
        await writeJsonFileAtomic(file, { ...receipt, state: "pending", queued }, undefined, 0o600);
      },
    });
    await writeJsonFileAtomic(file, { ...receipt, state: "completed" });
  }

  async recoverQueued(callbacks: {
    canDispatch(input: QueuedContextInput): Promise<boolean>;
    dispatch(input: QueuedContextInput): Promise<void>;
    onError(error: unknown): void;
  }): Promise<void> {
    const candidates: Array<{ key: string; input: QueuedContextInput }> = [];
    for (const name of await readdir(this.directory).catch((error) => {
      if (error?.code === "ENOENT") return [];
      throw error;
    })) {
      if (!/^[a-f0-9]{64}\.json$/.test(name)) continue;
      try {
        const receipt = await readReceipt(path.join(this.directory, name));
        const input = receipt?.queued;
        if (
          receipt?.state === "context_queued" &&
          input &&
          input.request.agentId === (receipt.destinationAgentId ?? receipt.agentId) &&
          name === digest(["send", receipt.agentId, input.request.messageId]) + ".json"
        )
          candidates.push({ key: name.slice(0, -5), input });
      } catch {
        // This directory is also used by creation receipts; unrelated entries are not ours.
      }
    }
    candidates.sort((a, b) => a.input.queuedAt - b.input.queuedAt);
    const blockedAgents = new Set<string>();
    for (const { key, input } of candidates) {
      if (blockedAgents.has(input.request.agentId) || this.pending.has(key)) continue;
      const file = path.join(this.directory, key + ".json");
      const result = (async () => {
        const current = await readReceipt(file);
        if (current?.state !== "context_queued" || !current.queued) return;
        if (!(await callbacks.canDispatch(current.queued))) {
          blockedAgents.add(input.request.agentId);
          return;
        }
        const { queued, ...receipt } = current;
        await writeJsonFileAtomic(file, { ...receipt, state: "pending", queued }, undefined, 0o600);
        await callbacks.dispatch(queued);
        await writeJsonFileAtomic(file, { ...receipt, state: "completed" });
      })();
      this.pending.set(key, result);
      try {
        await result;
      } catch (error) {
        blockedAgents.add(input.request.agentId);
        callbacks.onError(error);
      } finally {
        if (this.pending.get(key) === result) this.pending.delete(key);
      }
    }
  }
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
