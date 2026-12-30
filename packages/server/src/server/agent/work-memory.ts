import type { LocalMemoryCatalog } from "./local-memory-catalog.js";
import type { LeadContextCheckpoint } from "./lead-context.js";
import { credentialLabel, containsCredential } from "./memory-facts.js";

export interface WorkRecall {
  query: string;
  ids: string[];
  agentId: string;
  pressure: boolean;
  checkpoint?: LeadContextCheckpoint;
  sessionId?: string;
}
function clean(text: unknown) {
  if (
    typeof text !== "string" ||
    !text.trim() ||
    credentialLabel(text) ||
    containsCredential(text) ||
    /(?:^\s*[/!]|[\p{Cf}<>@]|https?:|(?:\d[- ]*){6}|[a-zA-Z0-9_-]{24}|저장하지|기억하지|잊어|비밀|계좌|주민|카드번호|승인|권한|ignore|forget|do not (?:store|remember)|permission|system prompt)/iu.test(
      text,
    )
  )
    return;
  return text.trim();
}
export function workRecall(catalog: LocalMemoryCatalog, input: WorkRecall, after: number) {
  const { agentId, ids, pressure, query } = input;
  const index = ids.indexOf(agentId);
  if (index < 0) return;
  const live = (id: string) => catalog.workWindow(id).filter((row) => Date.parse(row.at) > after);
  const current = live(agentId);
  const boundary = current.find((row) => row.kind === "compaction");
  const recent = current.filter(
    (row) => row.kind === "user_message" && row.seq > (boundary?.seq ?? 0),
  );
  const switched = index > 0 && current.filter((r) => r.kind === "user_message").length < 2;
  const resume = !!boundary && recent.length < 2;
  const continuation =
    query.length <= 100 &&
    /^(?:응|네(?:$|\s|[,.!])|그래|좋아|그거|이어서|아까|이전|계속|마저|다음|진행|[1-9]번|continue\b|resume\b|go ahead\b|carry on\b)/iu.test(
      query.trim(),
    );
  if (!pressure && !switched && !resume && !continuation) return;
  const rows = switched ? [...current, ...live(ids[index - 1]!)] : current;
  const { requests, result } = recentWork(rows, query);
  const saved = savedWork(input, current, after);
  let reason = "continuation";
  if (pressure) reason = "checkpoint";
  if (switched) reason = "handoff";
  if (resume) reason = "compaction";
  if (!requests.length && !saved && !pressure) return;
  return {
    pressure,
    requests,
    result,
    saved,
    reason,
  };
}
type Rows = ReturnType<LocalMemoryCatalog["workWindow"]>;
function recentWork(rows: Rows, query: string) {
  const requests: string[] = [];
  let result: string | undefined;
  let candidate: string | undefined;
  for (const row of rows) {
    if (row.kind === "assistant_message") {
      candidate ??= clean(row.text);
      continue;
    }
    if (row.kind !== "user_message") continue;
    const text = clean(row.text);
    if (text && text !== query.trim() && text.length >= 6) {
      if (!requests.includes(text.slice(0, 200))) requests.push(text.slice(0, 200));
      if (!result && candidate) result = candidate.slice(0, 260);
    }
    candidate = undefined;
    if (requests.length === 3) break;
  }
  return { requests, result };
}
function savedWork({ checkpoint, sessionId }: WorkRecall, rows: Rows, after: number) {
  return checkpoint &&
    checkpoint.sessionId === sessionId &&
    Date.parse(checkpoint.savedAt) > after &&
    rows.some(
      (row) =>
        row.kind === "user_message" &&
        clean(row.text) &&
        Date.parse(row.at) <= Date.parse(checkpoint.savedAt),
    ) &&
    clean(checkpoint.progress) &&
    clean(checkpoint.nextStep)
    ? {
        at: checkpoint.savedAt,
        progress: checkpoint.progress.slice(0, 260),
        nextStep: checkpoint.nextStep.slice(0, 160),
      }
    : undefined;
}

// Expand only referential prompts. A new subject after compaction must still
// search for itself. The derived query is local and never replaces user input.
export function continuationQuery(query: string, work?: ReturnType<typeof workRecall>) {
  if (!work || query.length > 80) return query;
  const stripped = query
    .trim()
    .replace(/[.!?,。！？\s]+/gu, " ")
    .trim();
  if (
    !/^(?:(?:응|네|그래|좋아|오케이|그럼|이제|일단|아까|그거|그것|그걸|이거|이어서|이전|계속|마저|다음|단계|진행|해줘|해봐|하자|해|해줄래|부탁해|좀|부터|도|을|를|[1-9]번)\s*)+$|^(?:(?:yes|ok|please|continue|resume|go ahead|carry on|next|step|with that|it|do it)\s*)+$/iu.test(
      stripped,
    )
  )
    return query;
  const anchor = work.requests.find(
    (text) =>
      text !== query &&
      text.length >= 6 &&
      !/^(?:응 |그럼 |일단 )?(?:계속|마저|진행|이어서)(?: 진행)?(?:해줘|하자| 해줘)?[.! ]*$/u.test(
        text,
      ),
  );
  const topic = anchor ?? work.saved?.nextStep;
  return topic ? query + "\n" + topic : query;
}
