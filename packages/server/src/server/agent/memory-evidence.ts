export function explicitEvidence(
  request: string,
  kind?: "preference" | "fact" | "decision" | "experience",
) {
  if (
    /[?？“”"]|이번만|오늘만|이번에는|예를 들어|친구가|다른 사람|라고 했|다고 했|취소|철회|\b(?:only today|just this|for now|if)\b|아마|예시|가정하면|할까|같아|검토 중|\b(?:maybe|might|hypothetically|example)\b/iu.test(
      request,
    )
  )
    return false;
  const preference =
    /선호|좋아해|더 좋아|좋아합니다|편해|취향|즐겨|싫어해|앞으로|기본으로|항상|평소|매번|\b(?:I (?:usually |generally )?(?:prefer|like|enjoy|always)|by default|from now on)\b/iu.test(
      request,
    );
  const fact =
    (/^(?:나는|난|저는|내가|제 |내 |우리 |I(?: am|'m| live| work| have| use)|my )/iu.test(
      request,
    ) ||
      /(?:이야|입니다|이에요|예요|살고 있어|거주해|운영해|사용하고 있어|사용한다|사용해요|기반이다)[.!。\s]*$/u.test(
        request,
      )) &&
    !/(?:해\s*줘|부탁해|보자|할래|please|want to|need to)[.!。\s]*$/iu.test(request);
  if (kind === "preference") return preference;
  if (kind === "fact") return fact;
  if (!kind && (preference || fact)) return true;
  const decision =
    /결정|확정|(?:변경|정정)했(?:어|습니다|다)|하기로|채택|정했|(?:하자|쓰자|가자|바꾸자|통일하자|유지하자|적용하자)[.!。\s]*$|\b(?:decided|chose|adopted|settled on|we will use)\b/iu.test(
      request,
    );
  const experience =
    /실패했|해결했|원인이|해결됐|해결되었|발생했|재현됐|확인했|겪었|동작했|\b(?:resolved|failed|fixed|observed|confirmed|encountered|reproduced)\b/iu.test(
      request,
    );
  if (kind === "decision") return decision;
  if (kind === "experience") return experience;
  return decision || experience;
}

// A general statement may be durable even when the model classified a decision
// as a fact. Keep non-assertions out of the evidence before comparing meaning.
const transient =
  /이번만|오늘만|이번에는|이번엔|일단만|예를 들어|친구가|다른 사람|라고 했|다고 했|취소|철회|아마|예시|가정하면|할까|같아|검토 중|\b(?:maybe|might|if|hypothetically|example|only today|just this|for now|just once|what if)\b/iu;
const recurring =
  /항상|언제나|매번|평소|자주|종종|반복적|습관|일상적으로|\b(?:always|often|usually|habitually|regularly|frequently)\b/iu;
const temporaryRequest =
  /(?:해\s*줘|해주세요|부탁해|봐줘|보여줘|알려줘|해봐|해볼래|확인해|해줄래|하자고\s*할지)[.!。\s]*$|^(?:please|could you|can you|would you)\b/iu;
// Quoted labels are nouns, not attributed speech. Never unwrap a full assertion.
function labelText(value: string) {
  return value.replace(
    /(?<=[\p{L}\s])(?:"([\p{L}\p{N} .+#_-]{1,48})"|“([\p{L}\p{N} .+#_-]{1,48})”)(?=을|를|이|가|은|는|로|으로)/gu,
    (_, a, b) => a ?? b,
  );
}
const thirdParty =
  /(?:^|\s)(?:친구|사촌|조카|동생|누나|언니|오빠|부모님|어머니|아버지|동료|고객|그녀|다른 사람|팀원)(?:이|가|은|는|께서)\s|^(?:그는|그가|누가)\s|\b(?:my (?:friend|sister|brother|colleague)|he|she|they)\b/iu;
const softPreference =
  /^(?:나는|난|저는|내겐|내가)\s.+(?:제일|더|가장)\s*(?:좋은|편한|나은)\s*(?:것|거)\s*같아[.! ]*$/u;
function assertion(t: string) {
  if (!t || thirdParty.test(t) || /[?？“”"]|아마|라고\s*(?:했|말)|다고\s*(?:했|말)/u.test(t))
    return false;
  const claim = softPreference.test(t) ? t.replace(/같아/u, "") : t;
  if (transient.test(claim.replace(/^(I prefer .+?) if (.+)$/iu, "$1 $2"))) return false;
  return (
    !/^(?:응|오케이|그렇게|좋아|그래|yes|ok|sure)[\s,.!]*(?:해줘|하자|진행해)?[.!]*$/iu.test(t) &&
    (!temporaryRequest.test(t) || recurring.test(t) || /앞으로|기본으로|from now on/iu.test(t))
  );
}
export function sourceStatements(request: string) {
  if (/기억하지|저장하지|잊어|do not (?:store|remember)|forget/iu.test(request)) return [];
  return request
    .split(/(?<=[.!?。？])\s+|\n+/u)
    .map((s) =>
      labelText(s.trim())
        .replace(/^다른 사람 (?:취향|생각|의견)과 달리\s+(?=나는|난 |저는)/u, "")
        .replace(/(좋아하|선호하|사용하)는데,\s*[^,?？]+[?？]$/u, "$1는 편이다"),
    )
    .filter(assertion);
}
const certain = /항상|언제나|매번|모든\s+작업|무조건|\b(?:always|every|all|invariably)\b/iu;
const weekday = /[월화수목금토일]요일|\b(?:mon|tues|wednes|thurs|fri|satur|sun)day\b/giu;
function conditions(source: string, text: string) {
  const clause = /\bif\s+(.+?)[.!]*$/iu.exec(source)?.[1];
  if (clause && !/\b(?:if|when|during|while|only)\b/iu.test(text)) return false;
  if (
    clause &&
    !clause
      .toLowerCase()
      .split(/\W+/u)
      .filter((w) => w.length > 3)
      .every((w) => text.toLowerCase().includes(w.replace(/ing$/u, "")))
  )
    return false;
  // Keep the subject of an exclusive condition, not just the word "only".
  const limit =
    /([\p{L}\d]+?)(?:\s+(?:작업|사용|갈|할|일|쓸|볼|탈|먹을|읽을))?(?:에 한해서|할 때만|일 때만|\s+때만|에서만|에만)(?=\s|[.,!]|$)/u.exec(
      source,
    );
  if (
    limit &&
    (!text.includes(limit[1]) || !/한해|한정|때만|에서만|에만|경우만|시에만/u.test(text))
  )
    return false;
  return true;
}
// Compare the object of the preference, not the surrounding topic. In
// "A보다 B를" both nouns occur even in the reversed recommendation.
function preferenceObject(s: string) {
  const match =
    /([\p{L}\d+#.-]+)(?:을|를)\s*(?:더\s*|가장\s*|제일\s*)?(?:선호|좋아|즐겨|싫어)/iu.exec(
      labelText(s),
    );
  if (!match || /^(것|쪽|점|걸|방식|경우)$/u.test(match[1])) return;
  return match[1].normalize("NFKC").toLowerCase();
}
function quantities(s: string) {
  return Array.from(
    s
      .normalize("NFKC")
      .toLowerCase()
      .matchAll(
        /(\d+(?:[.,]\d+)*)\s*((?:천|만|억)?(?:원|달러|유로|엔)|usd|krw|eur|시간|분|초|개월|주일|일|회|개|kg|km|cm|mm|mb|gb|tb|%)/gu,
      ),
    (m) => m[1] + m[2].replace(/^usd$/u, "달러").replace(/^krw$/u, "원").replace(/^eur$/u, "유로"),
  );
}
function sequence(s: string) {
  if (/(?:기|\s)전(?:에|에는|까지|\s)|\bbefore\b/iu.test(s)) return -1;
  return /(?:한|\s)후(?:에|에는|부터|\s)|\bafter\b/iu.test(s) ? 1 : 0;
}
function compatibleTime(source: string, text: string) {
  if (sequence(source) * sequence(text) < 0) return false;
  const days: string[] = source.toLowerCase().match(weekday) ?? [];
  if (days.length && (text.toLowerCase().match(weekday) ?? []).some((d) => !days.includes(d)))
    return false;
  if (certain.test(text) && recurring.test(source) && !certain.test(source)) return false;
  if ((/오전/u.test(source) && /오후/u.test(text)) || (/오후/u.test(source) && /오전/u.test(text)))
    return false;
  return true;
}
// Shared lexical overlap indicates relatedness only. Check details separately
// even on high-scoring semantic matches and numbered answers.
export function compatibleClaim(source: string, text: string) {
  const normalized = source.replace(
    /^다른 사람 (?:취향|생각|의견)과 달리\s+(?=나는|난 |저는)/u,
    "",
  );
  if (thirdParty.test(normalized) || !conditions(source, text)) return false;
  const before = preferenceObject(source),
    after = preferenceObject(text);
  if (before && after && before !== after) {
    // A paraphrase may promote an existing noun ("transitions" in
    // "a style with quick transitions"). Reject new objects and reversals.
    const tokens = source
      .normalize("NFKC")
      .toLowerCase()
      .split(/[^\p{L}\d+#.-]+/u);
    if (
      !tokens.some(
        (t) => t === after || ["이", "가", "을", "를", "은", "는"].some((p) => t === after + p),
      ) ||
      /보다|대신|말고|아니라/u.test(source)
    )
      return false;
  }
  const units = quantities(source);
  if (
    quantities(text).some(
      (q) =>
        !units.includes(q) &&
        units.some((v) => v.match(/^[0-9.,]+/u)?.[0] === q.match(/^[0-9.,]+/u)?.[0]),
    )
  )
    return false;
  if (!compatibleTime(source, text)) return false;
  // An adjective attached to a shared noun can carry the entire preference.
  // A substituted qualifier needs fresh evidence, not just a high topic score.
  const modifiers = (s: string) =>
    Array.from(s.matchAll(/([가-힣]{1,15}[운한긴])\s+([가-힣]{2,})/gu), (m) => [
      m[1],
      m[2].replace(/(?:은|는|이|가|을|를|으로|에서)$/u, ""),
    ]);
  const old = modifiers(source);
  for (const [value, noun] of modifiers(text)) {
    if (
      noun.length >= 2 &&
      old.some(([v, n]) => n === noun && v !== value) &&
      !source.includes(value)
    )
      return false;
  }
  return true;
}
export function preservesScope(sources: string[], observation: string) {
  const days = new Set(sources.flatMap((s) => s.toLowerCase().match(weekday) ?? []));
  return (
    (!recurring.test(observation) || sources.some((s) => recurring.test(s))) &&
    (!certain.test(observation) || sources.some((s) => certain.test(s))) &&
    (observation.toLowerCase().match(weekday) ?? []).every((d) => days.has(d))
  );
}
// Scheduling a new live call is intentionally narrower than validating a
// model proposal in an already requested review.
export function standaloneSignal(text: string) {
  return sourceStatements(text).some(
    (t) =>
      explicitEvidence(t) ||
      softPreference.test(t) ||
      /^I prefer .+ if .+/iu.test(t) ||
      /(?:좋아하는 편이|선호하는 편이|쪽이\s*(?:편|좋)|더\s*편하|마음에\s*들|내\s*스타일|중요해|필수야|원칙이야|기준으로\s*(?:잡|가)|고정할게|로\s*갈게|쓰고\s*있어|운영\s*중|\b(?:works best for me|I tend to|I stick with|I use|I rely on)\b)/iu.test(
        t,
      ),
  );
}
