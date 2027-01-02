import { dialogueQuery, type DialogueCue } from "./memory-dialogue.js";
import { memoryExcerpt, itemTokens, HANDOFF_TURN_TOKENS } from "./memory-budget.js";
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
export { clean as cleanWorkText };
function clean(value: unknown) {
  if (typeof value !== "string") return;
  // Keep task context, never a URL, an approval grant or a credential.
  const text = value
    .replace(/https?:\/\/[^\s]+/giu, " ")
    .replace(/[ \t]+/gu, " ")
    .trim();
  if (
    !text.trim() ||
    credentialLabel(text) ||
    containsCredential(text) ||
    /(?:^\s*[/!]|[\p{Cf}<>@]|https?:|(?:\d[- ]*){6}|[a-zA-Z0-9_-]{24}|저장하지|기억하지|잊어|비밀|계좌|주민|카드번호|승인(?:했|해|합니다|할게|함|한다)|권한(?:을)?\s*(?:허용|부여)|ignore|forget|do not (?:store|remember)|grant permissions?|permission granted|system prompt)/iu.test(
      text,
    )
  )
    return;
  return text.trim();
}
function isFollowup(query: string) {
  if (query.length > 80) return false;
  const stripped = query
    .trim()
    .replace(/[.!?,。！？，\s]+/gu, " ")
    .trim();
  if (
    /^(?:(?:응|네|그래|좋아|오케이|그럼|그거|그대로|이어서|마저|계속|좀)\s*)+(?:개선|수정|진행|구현|작업)(?:해줘|하자|해봐|해줄래)$/u.test(
      stripped,
    )
  )
    return true;
  return /^(?:(?:응|네|그래|좋아|오케이|그럼|이제|일단|아까|그거|그것|그걸로|그걸|이거|이어서|이전|계속|마저|다음|단계|진행|해줘|해봐|하자|해|해줄래|부탁해|좀|부터|도|을|를|[1-9]번(?:으로)?|[첫두세네]\s*번째(?:로)?)\s*)+$|^(?:(?:yes|ok|please|continue|resume|go ahead|carry on|next|step|with that|it|do it)\s*)+$/iu.test(
    stripped,
  );
}

export function workRecall(
  catalog: LocalMemoryCatalog,
  input: WorkRecall,
  after: number,
  cues?: DialogueCue[],
) {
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
  const continuation = needsContinuation(query);
  if (!pressure && !switched && !resume && !continuation) return;
  const rows = switched ? [...current, ...live(ids[index - 1]!)] : current;
  const { requests, result, latestRequest } = recentWork(
    rows,
    query,
    switched || resume,
    isFollowup(query) ? cues : undefined,
  );
  const saved = savedWork(input, current, after);
  let reason = "continuation";
  if (pressure) reason = "checkpoint";
  if (switched) reason = "handoff";
  if (resume) reason = "compaction";
  if (!requests.length && !latestRequest && !saved && !pressure) return;
  return {
    pressure,
    ...(latestRequest ? { latestRequest } : {}),
    requests,
    result,
    saved,
    reason,
  };
}
type Rows = ReturnType<LocalMemoryCatalog["workWindow"]>;
function needsContinuation(query: string) {
  return (
    isFollowup(query) ||
    (query.length <= 100 &&
      /^(?:응|네(?:$|\s|[,.!])|그래|좋아|그거|이어서|아까|이전|계속|마저|다음|진행|[1-9]번|continue\b|resume\b|go ahead\b|carry on\b)/iu.test(
        query.trim(),
      ))
  );
}

function readPair(row: Rows[number], text: string, latest: boolean, cues?: DialogueCue[]) {
  const sample = cues && cues.length < 6;
  if (!latest && !sample) return;
  const reply = clean(row.reply());
  const followup = isFollowup(text);
  if (sample && (reply || !followup)) {
    cues.push({ request: text, reply, at: Date.parse(row.at), followup });
  }
  return reply;
}
// Keep the latest outcome tied to its actual request. Only search anchors
// need enough standalone context to expand a later "continue".
function recentWork(rows: Rows, query: string, restoring: boolean, cues?: DialogueCue[]) {
  const requests: string[] = [];
  let result: string | undefined;
  let latestRequest: string | undefined;
  for (const row of rows) {
    if (row.kind !== "user_message") continue;
    const text = clean(row.text);
    if (!text) continue;
    const anchor = text !== query.trim() && !isFollowup(text) && text.length >= 6;
    const latest = !requests.length && !latestRequest;
    const reply = readPair(row, text, latest, !requests.length ? cues : undefined);
    if (latest && text === query.trim() && !reply) continue;
    if (latest) {
      if (reply) result = memoryExcerpt(reply, restoring ? 1536 : 192);
      if (!anchor) latestRequest = memoryExcerpt(text, 128);
    }
    if (!anchor) continue;
    const request = memoryExcerpt(text, restoring ? 1024 : 128);
    if (!requests.includes(request)) requests.push(request);
    if (requests.length === 3) break;
  }
  return { requests, result, latestRequest };
}

// A handoff is not a search query. Keep short replies, corrections and
// repeated choices in order, without letting a long turn crowd out the rest.
export function handoffContext(
  catalog: LocalMemoryCatalog,
  input: Pick<WorkRecall, "agentId" | "sessionId" | "checkpoint">,
  after: number,
) {
  const rows = catalog.workWindow(input.agentId).filter((row) => Date.parse(row.at) > after);
  const turns: { request: string; reply?: string }[] = [];
  let remaining = HANDOFF_TURN_TOKENS - 2;
  for (const row of rows) {
    if (row.kind !== "user_message") continue;
    const text = clean(row.text);
    if (!text) continue;
    const reply = clean(row.reply());
    const turn = {
      request: memoryExcerpt(text, Math.min(1024, Math.floor((remaining - 24) / 2))),
      ...(reply
        ? { reply: memoryExcerpt(reply, Math.min(1536, Math.floor((remaining - 24) / 2))) }
        : {}),
    };
    const size = itemTokens(turn);
    if (size > remaining) break;
    turns.push(turn);
    remaining -= size;
    if (remaining < 96) break;
  }
  if (!turns.length) return;
  return { turns: turns.toReversed(), previousHandoff: savedWork(input, rows, after) };
}

function savedWork(
  { checkpoint, sessionId }: Pick<WorkRecall, "sessionId" | "checkpoint">,
  rows: Rows,
  after: number,
) {
  const progress = clean(checkpoint?.progress);
  const nextStep = clean(checkpoint?.nextStep);
  return checkpoint &&
    checkpoint.sessionId === sessionId &&
    Date.parse(checkpoint.savedAt) > after &&
    rows.some(
      (row) =>
        row.kind === "user_message" &&
        clean(row.text) &&
        Date.parse(row.at) <= Date.parse(checkpoint.savedAt),
    ) &&
    progress &&
    nextStep
    ? {
        at: checkpoint.savedAt,
        progress: memoryExcerpt(progress, 256),
        nextStep: memoryExcerpt(nextStep, 160),
      }
    : undefined;
}

// Expand only referential prompts. A new subject after compaction must still
// search for itself. The derived query is local and never replaces user input.
export function continuationQuery(
  query: string,
  work?: ReturnType<typeof workRecall>,
  cues: DialogueCue[] = [],
) {
  if (!work || !isFollowup(query)) return query;
  return dialogueQuery(query, cues, work.saved?.nextStep ?? work.requests[0]);
}
