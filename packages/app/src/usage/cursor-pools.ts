import { usedPercent } from "./model";
import type { UsageReportEntry } from "./types";

export const CURSOR_POOL_LABELS = {
  cursor_usage: "providerUsage.cursorPools.cursor",
  third_party_usage: "providerUsage.cursorPools.other",
  plan_usage: "providerUsage.cursorPools.total",
} as const;

export function readCursorPools(entry: UsageReportEntry) {
  const { report } = entry;
  if (entry.sourceId !== "cursor" || report.status !== "available") return [];
  return Object.keys(CURSOR_POOL_LABELS).flatMap((id) => {
    const window = report.windows.find((item) => item.id === id);
    const used = window ? usedPercent(window) : null;
    return used !== null && Number.isFinite(used)
      ? [{ id, labelKey: CURSOR_POOL_LABELS[id as keyof typeof CURSOR_POOL_LABELS], used }]
      : [];
  });
}
