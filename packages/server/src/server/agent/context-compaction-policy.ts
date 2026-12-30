import { paseoCompactionCeiling } from "@getpaseo/protocol/context-compaction";
export {
  COMPACTION_KEY,
  CUSTOM_COMPACTION_KEY,
  paseoCheckpointCeiling,
  PASEO_COMPACTION_CEILING,
  compactionSetting,
  paseoCompactionCeiling,
} from "@getpaseo/protocol/context-compaction";

export function reachedPaseoCompactionCeiling(
  usage:
    | { contextWindowUsedTokens?: number | null; contextWindowMaxTokens?: number | null }
    | null
    | undefined,
  value?: unknown,
  provider?: string,
): boolean {
  const ceiling = paseoCompactionCeiling(usage?.contextWindowMaxTokens, value, provider);
  const used = usage?.contextWindowUsedTokens;
  return (
    ceiling !== undefined && typeof used === "number" && Number.isFinite(used) && used >= ceiling
  );
}

export function nativeCompactionOutcome(event: { aborted?: boolean; errorMessage?: string }): {
  outcome?: "failed" | "canceled";
} {
  if (event.aborted) return { outcome: "canceled" };
  if (event.errorMessage) return { outcome: "failed" };
  return {};
}

export interface CompactionSample {
  used: number;
  max: number;
  setting: unknown;
}
// If the user interrupted a compact turn, wait for meaningful growth.
// Near the limit, shorten the retry distance to half of remaining headroom.
export function canRetryAutomaticCompaction(
  prior: CompactionSample | undefined,
  current: CompactionSample,
) {
  if (!prior || prior.max !== current.max || prior.setting !== current.setting) return true;
  const growth = Math.max(
    1,
    Math.min(Math.ceil(current.max * 0.05), Math.ceil((current.max - prior.used) / 2)),
  );
  return current.used >= prior.used + growth;
}
