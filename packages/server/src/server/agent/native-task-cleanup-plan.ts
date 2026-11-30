import type { NativeDeletionRecord } from "./native-session-deletion.js";

export interface NativeTaskCleanupCandidate {
  provider: string;
  sessionId: string;
  descendants: readonly string[];
}

export function assertNativeTaskCascadeOwned(
  candidate: NativeTaskCleanupCandidate,
  selectedAgentIds: ReadonlySet<string>,
  records: readonly NativeDeletionRecord[],
) {
  const affected = new Set([candidate.sessionId, ...candidate.descendants]);
  if (affected.size !== candidate.descendants.length + 1)
    throw new Error("Native task cleanup scope includes repeated identities");
  for (const record of records) {
    const native = record.persistence;
    if (!native || (native.provider === candidate.provider && selectedAgentIds.has(record.id)))
      continue;
    // Provider variants may refer to the same physical Codex/Claude thread.
    // A matching native ID under a different provider id is ambiguous ownership.
    if (
      [native.nativeHandle, native.sessionId].some(
        (handle) => typeof handle === "string" && affected.has(handle),
      )
    )
      throw new Error("A native task descendant is referenced by another Paseo conversation");
  }
}

export function orderNativeTaskCleanup<T extends NativeTaskCleanupCandidate>(
  candidates: readonly T[],
): T[] {
  const pending = [...candidates];
  const ordered: T[] = [];
  while (pending.length > 0) {
    const leaf = pending.findIndex(
      (candidate) =>
        !pending.some(
          (other) =>
            other.provider === candidate.provider &&
            candidate.descendants.includes(other.sessionId),
        ),
    );
    if (leaf < 0) throw new Error("Native task cleanup scopes do not have a leaf order");
    ordered.push(...pending.splice(leaf, 1));
  }
  return ordered;
}
