export interface LocalUpdatePreparation {
  schemaVersion: 1;
  predecessorRevision: string;
}

const fullRevision = /^[a-f0-9]{40}$/;

/** Recognize signed preparation metadata, not an approval or an actionable offer. */
export function readLocalUpdatePredecessor(
  value: unknown,
  sourceRevision: string,
): LocalUpdatePreparation | null {
  if (!value || typeof value !== "object" || Array.isArray(value)) return null;
  const record = value as Record<string, unknown>;
  const { schemaVersion, predecessorRevision } = record;
  if (
    Object.keys(record).length !== 2 ||
    schemaVersion !== 1 ||
    typeof predecessorRevision !== "string" ||
    !fullRevision.test(predecessorRevision) ||
    !fullRevision.test(sourceRevision) ||
    predecessorRevision === sourceRevision
  )
    return null;
  return { schemaVersion, predecessorRevision };
}
