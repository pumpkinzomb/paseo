// Keep policy separate from the model's actual context capacity and usage telemetry.
export const PASEO_COMPACTION_CEILING = 500_000;

export const COMPACTION_KEY = "neko.compactionThreshold";
// 10..95 is a percentage, 10,000..2,000,000 an absolute token budget.
// Values in between are intentionally invalid so no unit is ambiguous.
export function compactionSetting(value: unknown): number | undefined {
  if (typeof value !== "number" || !Number.isInteger(value)) return;
  if ((value >= 10 && value <= 95) || (value >= 10000 && value <= 2000000)) return value;
  return;
}
export function paseoCompactionCeiling(
  max: number | null | undefined,
  value?: unknown,
): number | undefined {
  if (typeof max !== "number" || !Number.isFinite(max) || max <= 0) return;
  const defaultLimit = max > PASEO_COMPACTION_CEILING ? PASEO_COMPACTION_CEILING : 256_000;
  const setting = compactionSetting(value) ?? defaultLimit;
  const threshold = setting < 100 ? Math.floor((max * setting) / 100) : setting;
  return threshold > 0 && threshold < max ? threshold : undefined;
}
export function reachedPaseoCompactionCeiling(
  usage:
    | { contextWindowUsedTokens?: number | null; contextWindowMaxTokens?: number | null }
    | null
    | undefined,
  value?: unknown,
): boolean {
  const ceiling = paseoCompactionCeiling(usage?.contextWindowMaxTokens, value);
  const used = usage?.contextWindowUsedTokens;
  return (
    ceiling !== undefined && typeof used === "number" && Number.isFinite(used) && used >= ceiling
  );
}
