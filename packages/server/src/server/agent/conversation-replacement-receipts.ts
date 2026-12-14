import { randomUUID } from "node:crypto";

type Source = Readonly<{
  sourceAgentId: string;
  sourceUpdatedAt: string;
  sourceHead?: { epoch: string; endSeq: number | null; retirementCount: number };
  workspaceId: string;
  boundaryMessageId: string;
  boundaryEpoch: string;
  boundarySeq: number;
  /** SHA-256 of the server-rendered context, or null for a verified empty prefix. */
  contextDigest: string | null;
  rerollPromptDigest?: string;
}>;

const MAX_RECEIPTS = 256;
const LIFETIME_MS = 10 * 60_000;

/** In-process receipts: issue only after the owner requests a replacement and
 * the server verifies the exact fork boundary. Ordinary forks never issue one. */
export class ConversationReplacementReceipts {
  private readonly pending = new Map<
    string,
    {
      ownerConnection: object;
      source: Source;
      expiresAt: number;
    }
  >();

  constructor(private readonly now = Date.now) {}

  issue(ownerConnection: object, source: Source): string {
    const now = this.now();
    for (const [id, receipt] of this.pending) {
      if (receipt.expiresAt <= now) this.pending.delete(id);
    }
    if (this.pending.size >= MAX_RECEIPTS)
      throw new Error("Too many unfinished conversation replacements");
    const id = randomUUID();
    this.pending.set(id, {
      ownerConnection,
      source: { ...source, ...(source.sourceHead ? { sourceHead: { ...source.sourceHead } } : {}) },
      expiresAt: now + LIFETIME_MS,
    });
    return id;
  }

  /** Call only with the server's accepted creation result, not a request body. */
  consumeAccepted(
    id: string,
    ownerConnection: object,
    replacement: {
      agentId: string;
      workspaceId: string;
      initialPromptAccepted: boolean;
      contextDigest: string | null;
      promptDigest?: string;
    },
  ) {
    const receipt = this.pending.get(id);
    if (!receipt || receipt.ownerConnection !== ownerConnection) return null;
    if (receipt.expiresAt <= this.now()) {
      this.pending.delete(id);
      return null;
    }
    if (
      !replacement.initialPromptAccepted ||
      replacement.workspaceId !== receipt.source.workspaceId ||
      replacement.contextDigest !== receipt.source.contextDigest ||
      (receipt.source.rerollPromptDigest !== undefined &&
        replacement.promptDigest !== receipt.source.rerollPromptDigest) ||
      replacement.agentId === receipt.source.sourceAgentId
    )
      return null;
    this.pending.delete(id);
    return { ...receipt.source, replacementAgentId: replacement.agentId };
  }
}
