import { paseoCompactionCeiling } from "@getpaseo/protocol/context-compaction";
export {
  COMPACTION_KEY,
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
