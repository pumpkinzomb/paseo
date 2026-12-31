import { isLabeledPersonalFact } from "./memory-facts.js";
// A title can be short. An automatic observation must add information beyond the title.
// Explicit user notes, including shorthand, do not pass through this gate.
export function informativeObservation(key: string, text: string) {
  const normalize = (value: string) =>
    value
      .normalize("NFKC")
      .toLowerCase()
      .replace(/[^\p{L}\p{N}]+/gu, "");
  const value = normalize(text);
  if (!value || value === normalize(key) || /^topic\s*·/iu.test(key.trim())) return false;
  if (/^(?:여러 차례 대화한 주제|recurring (?:conversation topic|subject)\b)/iu.test(text.trim()))
    return false;
  const parts = text.trim().split(/[,;|·/、]+/u);
  if (isLabeledPersonalFact(key, text)) return true;
  if (parts.length > 1 && parts.every((part) => /^\s*[\p{L}\p{N}_-]+\s*$/u.test(part)))
    return false;
  if (
    /^(?:[가-힣]+\s+){1,3}[가-힣]+$/u.test(text.trim()) &&
    !/(?:다|요|해|줘|함|음|선호|결정|유지|좋아|싫어|사용|제외|필수|금지|우선|확정|필요|원함|적용|예정|완료)$/u.test(
      value,
    )
  )
    return false;
  return (
    /\s/u.test(text.trim()) ||
    /[가-힣](?:한다|선호|좋아|좋다|싶다|해요|이에요|예요|이다|있다|없다|했다)$/u.test(value)
  );
}
