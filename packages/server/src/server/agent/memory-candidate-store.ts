import { MemoryFailureKindSchema } from "@getpaseo/protocol/messages";
import { backfillState } from "./memory-backfill.js";
import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { z } from "zod";
import { writePrivateFileAtomic } from "../private-files.js";
import { episodeSchema, receiptSchema, recoverySchema, type Receipt } from "./memory-recovery.js";
import { synthesisWork, type ConversationConsolidator } from "./memory-consolidation.js";
import type { LocalMemoryCatalog } from "./local-memory-catalog.js";

export const EVIDENCE_CAP = 96;
const EvidenceSchema = z
  .object({
    key: z.string().max(60),
    text: z.string().max(160),
    variant: z.string().max(160),
    agentId: z.string().max(200),
    messageId: z.string().max(200),
    at: z.number().int().nonnegative(),
  })
  .strict();
const CandidateStateSchema = z
  .object({
    evidence: z.array(EvidenceSchema).max(EVIDENCE_CAP),
    backfill: backfillState.optional(),
    topics: z.unknown().optional(), // Read and discard the retired candidate window.
    recentEpisodes: z.array(episodeSchema).max(128).optional(),
    recovery: recoverySchema.optional(),
    legacyReceipts: z.array(receiptSchema).max(472).optional(),
    reviewedSources: z.array(z.string()).max(96).optional(),
    outstanding: z.array(synthesisWork).max(12).optional(),
    gaps: z
      .array(
        synthesisWork.extend({
          provider: z.string(),
          failureKind: MemoryFailureKindSchema.optional(),
          reason: z.enum(["failed", "empty", "invalid", "pending"]),
        }),
      )
      .optional(),
    offeredThrough: z.number().optional(),
    lastOffer: z.number().optional(),
    references: z
      .array(
        z.object({
          agentId: z.string().max(200),
          messageId: z.string().max(200),
          at: z.number(),
          originalDigest: z
            .string()
            .regex(/^[0-9a-f]{64}$/)
            .optional(),
        }),
      )
      .max(16)
      .optional(),
    lastReviewAt: z.number().int().nonnegative(),
  })
  .strict();
export type CandidateState = z.infer<typeof CandidateStateSchema>;

// Before v3, context decoration could drop the confirmation flag even
// though native owner capture had already recorded the exact message digest.
function legacyReceipts(state: CandidateState, after: number) {
  const refs = new Map<string, Receipt>();
  for (const ref of [
    ...(state.recovery?.episodes ?? []),
    ...(state.recentEpisodes ?? []),
    ...(state.references ?? []),
    ...(state.outstanding ?? []).flatMap((item) => item.refs),
  ]) {
    const parsed = receiptSchema.safeParse(ref);
    if (parsed.success && parsed.data.at > after)
      refs.set(JSON.stringify([ref.agentId, ref.messageId]), parsed.data);
  }
  return [...refs.values()];
}

// One serialized queue per notebook. Edits stay private until the atomic write succeeds.
export class MemoryCandidateStore {
  private readonly file: string;
  private candidateState?: CandidateState;
  private pending: Promise<unknown> = Promise.resolve();
  constructor(
    home: string,
    private readonly engine: ConversationConsolidator,
    private readonly boundary: () => Promise<{ enabled: boolean; after: number }>,
    private readonly catalog?: LocalMemoryCatalog,
  ) {
    this.file = join(home, "personal-memory-candidates-v1.json");
  }
  get current() {
    return this.candidateState;
  }
  run<T>(work: (state: CandidateState) => Promise<T>): Promise<T> {
    const next = this.pending
      .catch(() => undefined)
      .then(async () => {
        if (!this.candidateState) {
          const raw = await readFile(this.file, "utf8").catch((error) => {
            if (error.code === "ENOENT") return null;
            throw error;
          });
          const loaded = await this.loadCandidateState(raw);
          const { enabled, after } = await this.boundary();
          loaded.legacyReceipts ??= legacyReceipts(loaded, after);
          this.catalog?.setReceipts(enabled ? loaded.legacyReceipts : [], after);
          this.engine.resumeAfter(loaded.offeredThrough ?? 0);
          if (loaded.references?.length) {
            for (const item of this.catalog?.admittedExcerpts(loaded.references) ?? [])
              this.engine.observe(item);
          }
          this.candidateState = loaded;
        }
        return work(structuredClone(this.candidateState));
      });
    this.pending = next;
    return next;
  }

  private async loadCandidateState(raw: string | null): Promise<CandidateState> {
    if (raw === null) return { evidence: [], lastReviewAt: 0 };
    const state = CandidateStateSchema.parse(JSON.parse(raw));
    const evidence = state.evidence.filter((item) => !item.variant.startsWith("topic:"));
    if (state.topics !== undefined || evidence.length !== state.evidence.length) {
      delete state.topics;
      state.evidence = evidence;
      // The engine has not resumed yet. Preserve its saved references verbatim.
      await writePrivateFileAtomic(this.file, JSON.stringify(state) + "\n");
    }
    return state;
  }

  async save(state: CandidateState): Promise<void> {
    state.references = this.engine.references();
    await writePrivateFileAtomic(this.file, JSON.stringify(state) + "\n");
    this.candidateState = state;
  }
}
