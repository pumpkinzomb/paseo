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
