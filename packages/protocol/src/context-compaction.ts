// Keep policy separate from the model's actual context capacity and usage telemetry.
export const PASEO_COMPACTION_CEILING = 512_000;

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
  const setting = compactionSetting(value) ?? PASEO_COMPACTION_CEILING;
  const threshold = setting < 100 ? Math.floor((max * setting) / 100) : setting;
  return threshold > 0 && threshold < max ? threshold : undefined;
}
