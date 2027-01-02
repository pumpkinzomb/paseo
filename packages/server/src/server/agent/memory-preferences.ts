import { normalizeReplyPreference } from "./memory-consolidation.js";
import { verificationSignal } from "./memory-synthesis.js";

interface CaptureRule {
  key: string;
  matches: RegExp;
  ko: string;
  en: string;
}

// Store a canonical preference, never the original dialogue or arbitrary text.
// Keep this intentionally narrow: ordinary questions, lists, quotes, past events,
// project-specific requests and sensitive fragments are not learning signals.
const automaticPreferences: CaptureRule[] = [
  {
    key: "Interface style",
    matches:
      /(?:심플|간결|깔끔|미니멀).{0,12}(?:디자인|화면|인터페이스|UI)|(?:디자인|인터페이스|UI)(?:은|는|를|가)?\s*(?:좀\s*)?(?:심플|간결|깔끔|미니멀)|\b(?:minimalist|simple|clean) (?:design|interface|ui)\b/iu,
    ko: "간결하고 깔끔한 화면 디자인을 선호해요.",
    en: "Prefer a clean, minimal interface.",
  },
  {
    key: "Build storage",
    matches:
      /(?:디스크|SSD|저장\s*공간|용량).{0,30}(?:이전|지난|오래된|예전)\s*(?:빌드|배포).{0,18}(?:정리|삭제)|(?:이전|지난|오래된|예전)\s*(?:빌드|배포).{0,18}(?:정리|삭제).{0,25}(?:디스크|SSD|저장\s*공간|용량)|(?:clean up|remove) old builds.{0,28}disk space/iu,
    ko: "저장 공간을 아끼기 위해 이전 빌드 결과물을 정리하는 방식을 선호해요.",
    en: "Prefer cleaning up old build artifacts to conserve disk space.",
  },

  {
    key: "Regression checks",
    matches:
      /(?:머지|병합|업데이트|코드\s*수정|커밋).{0,40}(?:테스트|회귀\s*검사)|(?:테스트|회귀\s*검사).{0,40}(?:머지|병합|업데이트|코드\s*수정|커밋)/u,
    ko: "코드를 변경하거나 병합할 때 회귀 테스트로 기존 동작을 확인하는 것을 선호해요.",
    en: "Prefer regression tests for changes and merges.",
  },
  {
    key: "Merge strategy",
    matches: /(?:병합|머지).{0,50}(?:기존\s*기능|좋은\s*기능|기능.{0,8}유지|충돌.{0,10}확인)/u,
    ko: "병합할 때 양쪽의 기능과 충돌을 검토하고 기존 동작을 보존하는 방식을 선호해요.",
    en: "Prefer reviewing both sides and retaining functionality on merge.",
  },
  {
    key: "Default reply language",
    matches: /(?:한국어|한글)(?:로|\s*답변)|(?:respond|reply|answer|write|use)\s+in\s+Korean\b/i,
    ko: "기본 답변 언어는 한국어를 선호해요.",
    en: "Prefer Korean for replies by default.",
  },
  {
    key: "Default reply language",
    matches: /영어(?:로|\s*답변)|(?:respond|reply|answer|write|use)\s+in\s+English\b/i,
    ko: "기본 답변 언어는 영어를 선호해요.",
    en: "Prefer English for replies by default.",
  },
  {
    key: "Reply structure",
    matches:
      /(?:결론|요점)(?:을|은|부터|\s)*(?:먼저|부터)|\b(?:bottom line|conclusion|key point)\s+first\b/i,
    ko: "답변은 결론이나 요점부터 알려주는 방식을 선호해요.",
    en: "Prefer the conclusion or key point first.",
  },
  {
    key: "Reply length",
    matches:
      /(?:짧게|간결하게)\s*(?:답변|설명|말해|알려|해\s*줘)|(?:답변|설명)(?:은|을)?\s*(?:짧게|간결하게)|(?:짧은|간단한)\s*답변|\b(?:concise|brief|short|succinct)\s+(?:answers|responses|replies)|\bkeep\b.{0,28}\b(?:brief|short|concise)\b/i,
    ko: "기본적으로 짧고 간결한 답변을 선호해요.",
    en: "Prefer brief and concise replies by default.",
  },
  {
    key: "Reply length",
    matches:
      /(?:자세히|상세하게)\s*(?:설명|답변|알려)|(?:자세한|상세한)\s*(?:설명|답변)|\b(?:detailed|thorough)\s+(?:answers|explanations|replies)\b/i,
    ko: "설명은 자세하고 구체적인 편을 선호해요.",
    en: "Prefer detailed and concrete explanations.",
  },
  {
    key: "Reply tone",
    matches: /존댓말|\b(?:formal|polite)\s+(?:tone|language)\b/i,
    ko: "대화에서 존댓말을 선호해요.",
    en: "Prefer a polite, formal tone.",
  },
  {
    key: "Reply tone",
    matches: /반말|\b(?:informal|casual)\s+(?:tone|language)\b/i,
    ko: "대화에서 편한 말투를 선호해요.",
    en: "Prefer a relaxed, informal tone.",
  },
  {
    key: "Comparison format",
    matches:
      /^(?:(?:앞으로는|항상|매번|기본으로)\s+비교(?:는|할 때는)?\s*표로\s*(?:해|보여|정리해)\s*줘|I prefer comparison tables)[.!。]?$/iu,
    ko: "비교할 때는 표 형식을 선호해요.",
    en: "Prefer tables for comparisons.",
  },
  {
    key: "Coding workflow",
    matches:
      /(?:빌드|배포|설치)\s*(?:하기\s*)?전에\s*(?:항상\s*)?테스트|테스트(?:를)?\s*먼저|\b(?:test|run tests)\b.{0,24}\bbefore (?:build|deploy|install)/i,
    ko: "빌드나 배포 전에 테스트부터 확인하는 작업 방식을 선호해요.",
    en: "Prefer running tests before building or deploying.",
  },
];

export function inferAutomaticOwnerPreferences(
  message: string,
): { key: string; text: string; variant: string }[] {
  const normalized = normalizeReplyPreference(message.normalize("NFKC").trim());
  if (
    !normalized ||
    normalized.length > 180 ||
    /[\p{Cc}\p{Cf}`"<>“”]/u.test(normalized) ||
    /(?:https?:|@|[?？]|\d{4,}|비밀번호|토큰|주소|계좌|신용|건강|주민번호|password|secret|token|address|credential|account|diagnosis|\b(?:sk|ghp)[-_])/iu.test(
      normalized,
    ) ||
    /(?:이번(?:만|에)|하지\s*마|안\s*해|생략|필요\s*없|오늘만|이\s*(?:프로젝트|답변|작업)만|기억하지\s*마|저장하지\s*마|하지\s*말|말고|싫|원하지|않아|아니라|\b(?:just this|only today|for this|do not|don't|not|instead of)\b)/iu.test(
      normalized,
    )
  )
    return [];
  const durable =
    /^(?:(?:저는|나는|난)\s+)?(?:앞으로(?:는)?|평소(?:에는|엔)?|기본(?:값)?으로|항상|매번|난|나는|저는)\s|^(?:I\s+(?:(?:generally|usually|always)\s+)?prefer|from now on|by default|please always)\b/iu;
  const everydayPreference =
    /^(?:짧은 답변|자세한 설명|존댓말|반말|한국어 답변|영어 답변)(?:이|가|을|를)?\s*(?:더\s*)?(?:좋아|선호해|편해)[.!。]?$/u;
  const direct =
    /^(?:(?:응|오케이|그럼|그리고|우리|이거|나는|난)[, ]+)*(?:(?:앞으로|항상|매번|기본|평소)|(?:답변|설명|말투|빌드|배포|업데이트|머지|커밋|테스트|한국어|반말|존댓말)).{0,100}(?:해줘|해 줘|하자|좋겠어|선호해|부탁해|잊지마|잊지 마|해주면 좋겠어)[.!。]*$/u;
  if (!durable.test(normalized) && !everydayPreference.test(normalized) && !direct.test(normalized))
    return [];
  if (
    /(?:말고|싫|않|필요 없|이번만|오늘만|하지 마|하지마|금지|제외|never|avoid)/iu.test(normalized)
  )
    return [];
  const workflow = verificationSignal(normalized);
  const matched = automaticPreferences.filter(
    (rule) =>
      (!workflow || (rule.key !== "Coding workflow" && rule.key !== "Regression checks")) &&
      rule.matches.test(normalized),
  );
  const korean = /\p{Script=Hangul}/u.test(normalized);
  const preferences = matched
    .filter((rule) => matched.filter((candidate) => candidate.key === rule.key).length === 1)
    .slice(0, 3)
    .map((rule) => ({ key: rule.key, text: korean ? rule.ko : rule.en, variant: rule.en }));
  return workflow ? [workflow, ...preferences].slice(0, 3) : preferences;
}
