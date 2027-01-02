import { hybridRank, type MemoryDocument } from "./hybrid-memory.js";
import type { Similarities } from "./memory-vectors.js";
// Small, bounded banks. Compute term weights over the caller's authorized snapshot only.
const concepts = [
  ["occupation", "직업", "profession"],
  ["deployment", "deploy", "deployed", "rollout", "배포"],
  ["build", "building", "빌드"],
  ["test", "tests", "testing", "테스트"],
  ["login", "로그인"],
  ["reply", "replies", "answer", "answers", "답변", "응답"],
  ["memory", "기억", "메모리"],
  ["install", "installed", "설치"],
  ["오류", "에러", "error", "errors"],
  ["rollback", "롤백"],
  ["merge", "merging", "merged", "머지", "병합"],
  ["timeline", "타임라인"],
  ["render", "rendering", "렌더", "렌더링"],
];
const groups = new Map(concepts.flatMap((group) => group.map((word) => [word, group] as const)));

export function memoryConcept(term: string) {
  return groups.get(term)?.[0];
}

function terms(input: string) {
  const result = new Set<string>();
  for (const raw of input
    .normalize("NFKC")
    .toLowerCase()
    .match(/[\p{L}\p{N}]{2,}/gu) ?? []) {
    result.add(raw);
    const stem = raw.replace(
      /^([가-힣]{2,}?)(?:에서는|으로는|에는|에서도|으로|에서|할때|하기|하면|할|한|을|를|이|가|은|는|도|에|와|과|로)$/u,
      "$1",
    );
    result.add(stem);
  }
  return result;
}

export function rankMemory<T>(
  query: string,
  items: readonly T[],
  describe: (item: T) => MemoryDocument,
  similarities?: Similarities,
  now?: number,
) {
  const docs = items.map((item) => {
    const metadata = describe(item);
    const { title, text } = metadata;
    const heading = terms(title ?? "");
    return { item, metadata, heading, words: new Set([...heading, ...terms(text)]), score: 0 };
  });
  for (const term of terms(query.slice(0, 2048))) {
    const matches = docs.filter(
      (doc) => doc.words.has(term) || groups.get(term)?.some((word) => doc.words.has(word)),
    );
    const weight = Math.log(1 + docs.length / (1 + matches.length));
    for (const doc of matches) {
      const exact = doc.words.has(term) ? 1 : 0.7;
      doc.score += weight * (doc.heading.has(term) ? 2 : exact);
    }
  }
  return hybridRank(
    query,
    docs.map((doc) => doc.metadata),
    docs.map((doc) => doc.score),
    similarities,
    now,
  ).map(({ index, score, related }) => ({
    item: items[index],
    relevant: docs[index].score > 0 || (similarities?.scores[index] ?? 0) >= 0.42,
    score,
    related: related.map((i) => items[i]),
  }));
}
