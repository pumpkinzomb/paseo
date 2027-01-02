import { inferAutomaticOwnerPreferences } from "./memory-preferences.js";
import type { LocalMemoryCatalog } from "./local-memory-catalog.js";
import {
  initialRecovery,
  RECOVERY_PAGE_SIZE,
  RECOVERY_VERSION,
  collect,
  type Recovery,
} from "./memory-recovery.js";

type HistoryReader = Pick<LocalMemoryCatalog, "recoveryPage" | "recoveryPrefixCount">;
// Cursor validation and page processing have no persistence or model side effects.
export function resumeRecovery(
  progress: Recovery | undefined,
  after: number,
  ids: string[],
  catalog: HistoryReader,
  checkPrefix: boolean,
) {
  if (
    !progress ||
    progress.after !== after ||
    progress.extractionVersion !== RECOVERY_VERSION ||
    (checkPrefix &&
      progress.cursors.some(
        (c) => !ids.includes(c.agent) || catalog.recoveryPrefixCount(c.agent, c.seq) !== c.examined,
      ))
  ) {
    const used = progress?.after === after ? progress.patterns?.used : undefined;
    progress = initialRecovery(after);
    if (used) progress.patterns = { fingerprint: "", pair: [], used };
  }

  return progress;
}
export function scanHistory(
  progress: Recovery,
  ids: string[],
  catalog: HistoryReader,
  repair = false,
) {
  let dirty = false;
  for (const agent of ids) {
    const cursor = progress.cursors.find((c) => c.agent === agent);
    const data = catalog.recoveryPage(agent, cursor, false, repair);
    if (!data || (cursor?.epoch === data.epoch && data.rows.length === 0)) continue;
    if (cursor && cursor.epoch !== data.epoch) {
      delete progress.episodes;
      delete progress.unfinished;
      if (progress.patterns)
        progress.patterns = { fingerprint: "", pair: [], used: progress.patterns.used };
      Object.assign(progress, initialRecovery(progress.after));
      return "more";
    }
    for (const row of data.rows) collect(progress, row, inferAutomaticOwnerPreferences);
    const next = {
      agent,
      epoch: data.epoch,
      seq: data.seq,
      examined: (cursor?.examined ?? 0) + data.rows.length,
    };
    if (cursor) Object.assign(cursor, next);
    else progress.cursors.push(next);
    dirty = true;
    if (data.rows.length === RECOVERY_PAGE_SIZE) {
      progress.unfinished = true;
      return "more";
    }
  }
  if (!dirty && !progress.unfinished) return "idle";
  progress.unfinished = false;
  return "ready";
}
