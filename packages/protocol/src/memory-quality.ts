// Historical automatic topics stay editable, but are not evidence of a preference or decision.
export function isLegacyMemoryTopic(note: { key: string; text: string; source: { kind: string } }) {
  if (note.source.kind !== "conversation" || !note.key.startsWith("Topic · ")) return false;
  const term = note.key.slice("Topic · ".length);
  return (
    note.text === "여러 차례 대화한 주제는 ‘" + term + "’입니다." ||
    note.text === "Recurring conversation topic: " + term + "."
  );
}
