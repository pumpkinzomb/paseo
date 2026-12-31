// Historical automatic topics stay editable, but are not evidence of a preference or decision.
export function isLegacyMemoryTopic(note: { key: string; text: string; source: { kind: string } }) {
  if (note.source.kind !== "conversation" || !note.key.startsWith("Topic · ")) return false;
  const term = note.key.slice("Topic · ".length);
  return (
    note.text === "여러 차례 대화한 주제는 ‘" + term + "’입니다." ||
    note.text === "Recurring conversation topic: " + term + "."
  );
}

// Prefer exact titles. Accept a spacing variant only when it has one possible target.
export function memoryLinkResolver(keys: string[]) {
  const normalize = (s: string) => s.normalize("NFKC").trim().toLowerCase();
  const exact = new Map(keys.map((key) => [normalize(key), key]));
  const folded = new Map<string, string | undefined>();
  for (const key of keys) {
    const id = normalize(key).replace(/\s+/gu, " ");
    folded.set(id, folded.has(id) ? undefined : key);
  }
  return (title: string) => {
    const id = normalize(title);
    return exact.get(id) ?? folded.get(id.replace(/\s+/gu, " "));
  };
}
