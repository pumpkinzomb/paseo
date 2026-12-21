import { createHash } from "node:crypto";
import { memoryConcept } from "./memory-recall.js";
import { z } from "zod";

const fingerprint = (term: string) => createHash("sha256").update(term).digest("hex");
export const topicWindow = z
  .array(
    z.object({
      agentId: z.string(),
      messageId: z.string(),
      at: z.number(),
      message: z.string(),
      terms: z.array(z.string()).max(6),
    }),
  )
  .max(120);
type Window = z.infer<typeof topicWindow>;
const generic =
  /^(?:이거|저거|그거|이것|그것|저것|여기|저기|지금|하나|어디|오늘|우리|내가|오빠|내용|경우|이런|저런|이렇게|그렇게|어떻게|해야|왜이렇게|때문|확인|이게|그게|있어|정도|부분|다시|작업|상태|뭐지|문제|다음|하는|보면|그러면|나중|아까|please|this|that|about|there|could|would|your|should|have|with|from|what|when|then|just|into|also|does|make|want|need|more|like|check|some|only|same|other|again|using|after|before|which|where|will|they|think|look|work|show|still|help|change|these|time|than|first|much)$/u;

// Unconfirmed topics leave only bounded fingerprints and message references on disk.
export function topicTerms(message: string) {
  const value = message.normalize("NFKC").trim().toLowerCase();
  if (
    value.length < 8 ||
    value.length > 240 ||
    /[^\p{L} ,.!?。？]|비밀|비번|패스워드|암호|주민|계좌|주소|연락처|토큰|인증|기억하지|저장하지|잊어|개인정보|password|credential|secret|private|token|forget|do not remember|api key/iu.test(
      value,
    )
  )
    return [];
  const terms = new Set<string>();
  for (const token of value.split(/[ ,.!?。？]+/u)) {
    const noun =
      /^([가-힣]{2,10}?)(?:에서는|에서도|에서|으로|에게|까지|부터|관련|은|는|이|가|을|를|에|도|와|과|로)$/u.exec(
        token,
      )?.[1];
    const term = memoryConcept(token) ?? noun ?? (/^[a-z]{4,14}$/u.test(token) ? token : "");
    if (
      !term ||
      generic.test(term) ||
      /(?:[하되있없같않했]는|그런|이런|하는거|하는것|하는게|하는지|했|된|해서|한거|하는|하는걸|인거|하는데|하는건|인데|하고|하는가|되는|되었|있었|하는거야)$/u.test(
        term,
      )
    )
      continue;
    terms.add(memoryConcept(term) ?? term);
  }
  return [...terms].slice(0, 6);
}
export const topicKey = (term: string) => "Topic · " + term;
export function forgetTopic(rows: Window, key?: string) {
  if (!key) return [];
  const hash = fingerprint(key.slice("Topic · ".length).toLowerCase());
  return rows
    .map((row) => ({ ...row, terms: row.terms.filter((id) => id !== hash) }))
    .filter((row) => row.terms.length);
}

export function observeTopics(
  previous: Window,
  terms: string[],
  message: string,
  source: { agentId: string; messageId: string; at: number },
) {
  const digest = fingerprint(
    message
      .normalize("NFKC")
      .trim()
      .toLowerCase()
      .replace(/[\s,.!?。？]/gu, ""),
  );
  if (previous.some((row) => row.messageId === source.messageId || row.message === digest)) return;
  const rows = [...previous, { ...source, message: digest, terms: terms.map(fingerprint) }].slice(
    -120,
  );
  const matches = terms.map((term) => {
    const hash = fingerprint(term);
    const seen = rows.filter((row) => row.terms.includes(hash));
    if (seen.length < 3 || source.at - seen[0]!.at < 20 * 60_000) return [];
    const korean = /[가-힣]/u.test(message);
    return seen.slice(-8).map(({ agentId, messageId, at }) => ({
      agentId,
      messageId,
      at,
      key: topicKey(term),
      variant: "topic:" + term,
      text: korean
        ? "여러 차례 대화한 주제는 ‘" + term + "’입니다."
        : "Recurring conversation topic: " + term + ".",
    }));
  });
  return { rows, matches };
}
