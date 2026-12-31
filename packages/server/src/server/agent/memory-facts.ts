// Exclude only explicit model usage quantities from credential-label matching.
// Keep other labels and assignments in the same sentence visible to both checks.
function credentialContext(text: string) {
  if (
    /(?:access|api|auth|session|refresh|login|bearer|인증|접근|로그인|세션|갱신|액세스)[ _-]*(?:토큰|tokens?)/iu.test(
      text,
    )
  )
    return text;
  return text.replace(
    /(?<![\p{L}\p{N}_-])(?:토큰|tokens?)[ \t]+\d{1,4}(?:\.\d{1,2})?[kmb](?=$|[ \t,)]|\.(?=\s|$)|(?:로|으로|부터|까지|를|을|씩|에서)(?:\s|$|[.,)]))/giu,
    "usage",
  );
}

// Never interpolate arbitrary credential text. Only copy a known storage class
// and a restrictive condition from an affirmative owner statement.
export function containsCredential(text: string) {
  return /(?:-----BEGIN [A-Z ]*PRIVATE KEY-----|\b(?:sk-|gh[pousr]_|github_pat_|xox[baprs]-|AKIA)[a-zA-Z0-9_-]{8,}|\beyJ[\w-]+\.[\w-]+\.[\w-]+|\bbearer\s+\S+|(?:password|passphrase|api[ _-]?key|secret|token|credential|private[ _-]?key|인증값|시크릿|비밀번호|비번|암호|인증번호|인증코드|토큰|개인키|api\s*키)(?:값|는|은|가|이)?\s*(?:[:=]|is\b|[a-zA-Z0-9_!$%#-]{4,})|\b[a-z]+:\/\/[^/\s]+:[^/\s]+@)/iu.test(
    credentialContext(text),
  );
}
export function credentialLabel(text: string) {
  return /(?:password|passphrase|api[ _-]?(?:key|키)|secret|token|credential|private[ _-]?key|비밀번호|패스워드|비번|암호|토큰|인증(?:값|키|번호|코드|정보)|시크릿|개인\s*키|배포\s*키|보안\s*키|접근\s*키|복구\s*코드|일회용\s*코드)/iu.test(
    credentialContext(text),
  );
}

function locationFact(value: string) {
  if (/아니|아냐|말고|없|않|[?？]|안\s*돼|필요\s*없|\b(?:not|never|don't|no)\b/iu.test(value))
    return;
  const locations = [
    [/키체인|keychain/iu, "Keychain"],
    [/1password/iu, "1Password"],
    [/bitwarden/iu, "Bitwarden"],
    [/자격 증명 관리자|credential manager/iu, "Credential Manager"],
  ] as const;
  const found = locations.filter(([match]) => match.test(value));
  if (
    found.length !== 1 ||
    !/(?:보관|저장|들어\s*있|에\s*있|\b(?:stored|kept|saved|keep)\b)/iu.test(value)
  )
    return;
  const location = found[0]![1];
  const confirm =
    /(?:사용|실행|접근).{0,10}(?:승인|허락|확인)|(?:내|직접)\s*(?:승인|허락)|(?:approval|ask me|permission) before/iu.test(
      value,
    );
  const kind = /배포|deploy/iu.test(value) ? "Deployment" : "Access";
  const text = /[가-힣]/u.test(value)
    ? "인증 정보 보관 위치 · " + location + (confirm ? " · 사용 전 사용자 확인 필요" : "")
    : "Storage · " + location + (confirm ? " · ask the user before use" : "");
  return {
    key: kind + " storage location",
    text,
    variant: location + (confirm ? ":confirm" : ""),
  };
}

// Extract just a short declarative value, never a quoted passage or an instruction.
const patterns = [
  [
    "Name",
    /^(?:내 이름은|제 이름은|이름은|저는 이름이)\s*([가-힣a-z ]{2,24}?)(?:이야|야|입니다|이에요|예요)$/iu,
    "이름",
  ],
  [
    "Occupation",
    /^(?:(?:나는|난|저는|제 직업은|내 직업은)\s+)([가-힣a-z ]{1,26}?(?:개발자|디자이너|작가|엔지니어|기획자|편집자|의사|교사|학생|연구원|감독|대표))(?:이야|야|입니다|이에요|예요)$/iu,
    "직업",
  ],
  [
    "Home city",
    /^(?:나는|난|저는)\s+([가-힣a-z ]{2,18}?)에(?:서)?\s*(?:살아|살아요|살고 있어|거주해|살고 있습니다)$/iu,
    "거주 지역",
  ],
  ["Hobby", /^(?:내|제)\s*취미는\s*([가-힣a-z ]{2,22}?)(?:이야|야|입니다|이에요|예요)$/iu, "취미"],
  ["Name", /^my name is ([a-z ]{2,24})$/iu, "Name"],
  ["Home city", /^i live in ([a-z ]{2,24})$/iu, "Home city"],
  ["Hobby", /^my hobby is ([a-z ]{2,22})$/iu, "Hobby"],
  [
    "Occupation",
    /^i(?: am|'m) an? ([a-z ]{0,18}(?:developer|designer|artist|engineer|writer|student|teacher))$/iu,
    "Occupation",
  ],
] as const;
export function isLabeledPersonalFact(key: string, text: string) {
  return patterns.some(
    ([name, , label]) =>
      name === key &&
      text.startsWith(label + " · ") &&
      text.slice(label.length + 3).trim().length > 0,
  );
}
export function personalFact(message: string) {
  const value = message
    .normalize("NFKC")
    .trim()
    .replace(/[.!。]+$/u, "");
  if (
    value.length > 180 ||
    /[\p{Cc}\p{Cf}<>“”"]|기억하지|저장하지|잊어|forget|do not remember/iu.test(value)
  )
    return;
  if (credentialLabel(value)) return locationFact(value);
  if (containsCredential(value)) return;
  for (const [key, pattern, label] of patterns) {
    const fact = pattern.exec(value)?.[1].trim().replace(/\s+/gu, " ");
    if (
      !fact ||
      /(?:지시|이전|무시|승인|실행|요청|저장|하지|ignore|instruction|prompt|execute|allow|system|override)/iu.test(
        fact,
      )
    )
      continue;
    return { key, text: label + " · " + fact, variant: fact.toLowerCase() };
  }
}
