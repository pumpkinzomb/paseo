import type { OwnerMemorySnapshot } from "@getpaseo/protocol/messages";

type Note = OwnerMemorySnapshot["entries"][number];
export interface Signal {
  agentId: string;
  messageId: string;
  variant: string;
  text: string;
  at: number;
}
export interface Inference {
  confidence: "moderate" | "high";
  evidence: { agentId: string; messageId: string; at: number }[];
}
export function support(signals: Inference["evidence"]): Inference {
  const distinct = new Map<string, Inference["evidence"][number]>();
  for (const item of signals) {
    const id = JSON.stringify([item.agentId, item.messageId]);
    if (!distinct.has(id)) distinct.set(id, item);
  }
  const evidence = [...distinct.values()]
    .sort((a, b) => a.at - b.at)
    .slice(-12)
    .map(({ agentId, messageId, at }) => ({ agentId, messageId, at }));
  const high =
    evidence.length >= 3 &&
    (new Set(evidence.map((item) => item.agentId)).size >= 2 ||
      evidence.at(-1)!.at - evidence[0].at >= 86400000);
  return { confidence: high ? "high" : "moderate", evidence };
}

// Only combine controlled preference fragments. No raw chat or project data.
const phases = [
  ["build", "빌드"],
  ["deployment", "배포"],
  ["installation", "설치"],
  ["update", "업데이트"],
] as const;
export function verificationSignal(message: string) {
  if (
    !/^(?:(?:앞으로는?|앞으로|항상|매번|기본으로)\s+|(?:I prefer|please always|by default|from now on)\s+)/iu.test(
      message,
    )
  )
    return;
  const phase = phases.find(
    ([en, ko]) =>
      message.includes(ko) || message.toLowerCase().includes(en.replace(/ment$|ation$/u, "")),
  );
  if (
    !phase ||
    !/(?:빌드|배포|설치|업데이트)(?:하기|할 때|할때|할 때마다)?\s*(?:전(?:에)?|마다)\s*(?:항상\s*)?(?:테스트|검증)|(?:run tests|test|verify|validate|check)\b.{0,24}\bbefore (?:build|deploy|install|updat)/iu.test(
      message,
    )
  )
    return;
  const korean = /[가-힣]/u.test(message);
  return {
    key: "Coding workflow",
    variant: "verify:" + phase[0],
    text: korean
      ? phase[1] + " 전에 테스트를 먼저 확인하는 방식을 선호해요."
      : "Prefer verification before " + phase[0] + ".",
  };
}

export function synthesize(signals: Signal[], prior?: Note) {
  const last = signals.at(-1)!;
  const variants = new Set(signals.map((item) => item.variant));
  if (!signals.every((item) => item.variant.startsWith("verify:")))
    return variants.size === 1 ? last.text : undefined;
  const selected = phases.filter(
    ([en, ko]) =>
      variants.has("verify:" + en) ||
      (prior?.source.kind === "conversation" &&
        (prior.text.includes(ko) || prior.text.includes(en))),
  );
  if (!selected.length) return;
  if (selected.length === 1) return last.text;
  return /[가-힣]/u.test(last.text)
    ? "변경을 적용하기 전에 검증을 먼저 하는 편을 선호해요. 확인된 단계는 " +
        selected.map((item) => item[1]).join("·") +
        "예요."
    : "Prefer verifying changes before applying them across " +
        selected.map((item) => item[0]).join(", ") +
        ".";
}

export function canRevise(prior: Note, inference: Inference, previous?: Inference) {
  if (prior.source.kind !== "conversation" || !previous || inference.confidence !== "high")
    return false;
  const seen = new Set(previous.evidence.map((e) => JSON.stringify([e.agentId, e.messageId])));
  return inference.evidence.every(
    (e) =>
      !seen.has(JSON.stringify([e.agentId, e.messageId])) && e.at > previous.evidence.at(-1)!.at,
  );
}
