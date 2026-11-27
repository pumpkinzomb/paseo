// Keep policy separate from the model's actual context capacity and usage telemetry.
export const PASEO_COMPACTION_CEILING = 500_000;

export function paseoCompactionCeiling(max: number | null | undefined): number | undefined {
  return typeof max === "number" && Number.isFinite(max) && max > PASEO_COMPACTION_CEILING
    ? PASEO_COMPACTION_CEILING
    : undefined;
}

export function reachedPaseoCompactionCeiling(
  usage:
    | { contextWindowUsedTokens?: number | null; contextWindowMaxTokens?: number | null }
    | null
    | undefined,
): boolean {
  const ceiling = paseoCompactionCeiling(usage?.contextWindowMaxTokens);
  const used = usage?.contextWindowUsedTokens;
  return (
    ceiling !== undefined && typeof used === "number" && Number.isFinite(used) && used >= ceiling
  );
}
