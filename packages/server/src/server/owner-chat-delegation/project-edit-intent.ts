type EditIntent = { projectLabel: string };

const qualifiers =
  /(?:하지\s*마|하지\s*말|하지는\s*마|아니라|대신|외에도|뿐만|만약|어떻게|방법|예를\s*들|가능|할\s*수|할까|수정할\s*경우|인용|명령어|방금|이전|삭제|이동|배포|설치|실행|커밋|푸시|네트워크|권한|인터넷|클론)/u;
const request = /(?:수정|편집|업데이트|고쳐)\s*(?:해\s*)?(?:줘요|주세요|줘)[.!]?$/u;

export function looksLikeOwnerProjectEdit(text: string): boolean {
  const value = text.trim().normalize("NFC");
  return (
    value.length <= 600 &&
    !/[\r\n<>?;"`\u0000-\u001f]/u.test(value) &&
    request.test(value) &&
    !qualifiers.test(value)
  );
}

/**
 * Recognize one narrow, affirmative local editing request. Only call on the
 * authenticated owner's original, attachment-free message. A match is a
 * candidate, not authorization: the owner turn and unique target still need
 * to be proved and the runner must enforce the resulting boundary.
 */
export function parseOwnerProjectEditIntent(
  text: string,
  knownLabels: readonly string[],
): EditIntent | null {
  const value = text.trim().normalize("NFC");
  if (!looksLikeOwnerProjectEdit(value)) return null;

  const fold = (s: string) => s.normalize("NFC").toLocaleLowerCase("en-US");
  const lowered = fold(value);
  const matches = knownLabels.filter((displayName) => {
    const label = fold(displayName.trim());
    if (!label || label.length > 90 || /[/\\'"`]/u.test(label) || !lowered.startsWith(label))
      return false;
    return /^(?:의\s+|\s+프로젝트(?:의\s+|에서\s+|\s+)|에서\s+|\s+)/u.test(
      lowered.slice(label.length),
    );
  });
  if (matches.length !== 1) return null;
  const projectLabel = matches[0]!.trim();
  const remainder = lowered.slice(fold(projectLabel).length);
  if (/(?:다른\s*프로젝트|함께|그리고|및|(?:에서|에서의)\s*가져)/u.test(remainder)) return null;
  if (
    knownLabels.some(
      (other) =>
        fold(other.trim()) !== fold(projectLabel) &&
        other.trim().length > 0 &&
        remainder.includes(fold(other.trim())),
    )
  )
    return null;
  return { projectLabel };
}
