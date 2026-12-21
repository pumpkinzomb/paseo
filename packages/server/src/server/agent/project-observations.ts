import {
  splitProjectWikiLesson,
  type RetrospectiveSnapshot,
} from "./project-retrospective-store.js";
type Lesson = RetrospectiveSnapshot["memory"][number];

// Derive patterns from the active approved set. No copied claims survive a replacement.
function anchors(text: string) {
  const words =
    text
      .normalize("NFC")
      .toLowerCase()
      .match(/[\p{L}\p{N}._/-]+/gu) ?? [];
  const phrases = new Set<string>();
  for (let i = 0; i < words.length - 1; i++) {
    const pair = words.slice(i, i + 2);
    if (
      pair.some(
        (word) =>
          word.length < 2 ||
          /^(the|of|and|in|or|to|before|after|for|from|then|with|on|is|are|및|그리고|먼저|응답은|통해)$/u.test(
            word,
          ),
      )
    )
      continue;
    const phrase = pair.join(" ");
    if (phrase.length >= 5 && phrase.length <= 72) phrases.add(phrase);
  }
  return phrases;
}
export function projectObservations(memory: Lesson[], matched?: Set<string>) {
  const groups = new Map<string, Lesson[]>();
  for (const note of memory) {
    if (note.supersededBy) continue;
    const { lesson } = splitProjectWikiLesson(note.lesson);
    for (const phrase of anchors(lesson)) groups.set(phrase, [...(groups.get(phrase) ?? []), note]);
  }
  const used = new Set<string>();
  const observations = [];
  for (const [phrase, notes] of [...groups].sort(
    (a, b) => b[1].length - a[1].length || b[0].length - a[0].length,
  )) {
    if (notes.length < 2 || (matched && !notes.some((note) => matched.has(note.id)))) continue;
    const sourceIds = notes.map((n) => n.id);
    if (sourceIds.some((id) => used.has(id))) continue;
    const independent = new Set<string>();
    let count = 0;
    for (const note of notes) {
      if (note.evidenceIds.some((id) => independent.has(id))) continue;
      for (const id of note.evidenceIds) independent.add(id);
      count++;
    }
    if (count < 2) continue;
    for (const id of sourceIds) used.add(id);
    observations.push({
      observation:
        "서로 독립된 기록 " +
        count +
        "건에서 ‘" +
        phrase +
        "’ 관련 내용이 반복됐어요. 현재 적용 여부는 원문에서 확인하세요.",
      confidence: count >= 3 ? "high" : "moderate",
      sourceIds,
      evidenceIds: [...new Set(notes.flatMap((n) => n.evidenceIds))],
      latestAt: Math.max(...notes.map((n) => n.approvedAt)),
    });
    if (observations.length === 3) break;
  }
  return observations.length ? { observations } : {};
}
