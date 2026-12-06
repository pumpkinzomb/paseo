import type { AgentTimelineFetchResult } from "./agent-timeline-store-types.js";
import type {
  AgentTimelineItem,
  LatestPlainAssistantTarget,
  LatestPostToolAssistantTarget,
} from "./agent-sdk-types.js";

interface ProjectedRow {
  item: AgentTimelineItem;
  turnId?: string;
  providerMessageId?: string;
}

export function selectLatestPlainAssistantContext(input: {
  rows: readonly ProjectedRow[];
  messageId: string;
  running: boolean;
}): LatestPlainAssistantTarget {
  if (input.running) throw new Error("Wait until the active response has finished.");
  const index = input.rows.findLastIndex(
    ({ item }) => item.type === "assistant_message" || item.type === "user_message",
  );
  const answer = input.rows[index];
  if (
    answer?.item.type !== "assistant_message" ||
    answer.item.messageId !== input.messageId ||
    answer.item.source ||
    answer.item.voiceCallId ||
    !answer.turnId
  )
    throw new Error("Only the latest plain-text assistant answer can be changed.");
  // A provider reasoning row is read-only. Never allow an unfamiliar row,
  // a tool/permission/goal event, or a row after the selected answer.
  const turn = input.rows.filter(
    (row) => row.turnId === answer.turnId && row.item.type !== "reasoning",
  );
  const question = turn[0];
  if (
    turn.length !== 2 ||
    turn[1] !== answer ||
    question?.item.type !== "user_message" ||
    !question.item.messageId ||
    !question.item.confirmedPlainUserText ||
    !question.providerMessageId ||
    question.item.source ||
    question.item.voiceCallId
  )
    throw new Error(
      "This answer includes unverified context or actions; its conversation was not changed.",
    );
  if (index !== input.rows.length - 1)
    throw new Error("This answer has later context; its conversation was not changed.");
  return {
    assistantMessageId: answer.providerMessageId ?? answer.item.messageId,
    userMessageId: question.item.messageId,
    userProviderMessageId: question.providerMessageId,
    userText: question.item.text,
  };
}

/** Distinct owner-only path. A projected tool record is not sufficient native
 * proof; the provider must independently verify its persisted raw context. */
export function selectLatestPostToolAssistantContext(input: {
  rows: readonly ProjectedRow[];
  messageId: string;
  running: boolean;
}): LatestPostToolAssistantTarget {
  if (input.running) throw new Error("Wait until the active response has finished.");
  const answer = input.rows.at(-1);
  if (
    answer?.item.type !== "assistant_message" ||
    answer.item.messageId !== input.messageId ||
    answer.item.source ||
    answer.item.voiceCallId ||
    !answer.turnId
  )
    throw new Error("Only the exact latest assistant answer can be changed.");
  const turn = input.rows.filter((row) => row.turnId === answer.turnId);
  const question = turn[0];
  if (
    question?.item.type !== "user_message" ||
    !question.item.messageId ||
    !question.item.confirmedPlainUserText ||
    !question.providerMessageId ||
    question.item.source ||
    question.item.voiceCallId ||
    turn.at(-1) !== answer
  )
    throw new Error("The original question could not be verified.");
  const additionalUserInputs = assertFinishedToolRows(
    turn.slice(1, -1),
    question.providerMessageId,
  );
  return {
    ...(additionalUserInputs.length ? { additionalUserInputs } : {}),
    assistantMessageId: answer.providerMessageId ?? answer.item.messageId,
    userMessageId: question.item.messageId,
    userProviderMessageId: question.providerMessageId,
    userText: question.item.text,
  };
}

function assertFinishedToolRows(rows: readonly ProjectedRow[], firstProviderId: string) {
  let calls = 0;
  const additional: { providerMessageId: string; text: string }[] = [];
  const seen = new Set([firstProviderId]);
  for (const { item, providerMessageId } of rows) {
    if (item.type === "reasoning") continue;
    if (item.type === "user_message") {
      if (
        !item.confirmedPlainUserText ||
        !item.messageId ||
        item.source ||
        item.voiceCallId ||
        !providerMessageId ||
        seen.has(providerMessageId) ||
        additional.length >= 15
      )
        throw new Error("An additional question in the answer turn could not be verified.");
      additional.push({ providerMessageId, text: item.text });
      seen.add(providerMessageId);
      continue;
    }
    if (item.type !== "tool_call" || item.agentMessage || item.status === "running" || !item.callId)
      throw new Error("The action history could not be verified.");
    calls++;
  }
  if (!calls && !additional.length) throw new Error("This answer has no completed action history.");
  return additional;
}

/** Read-only preflight against the current provider segment and exact displayed answer. */
export function inspectLatestAssistantBoundary(input: {
  timeline: Pick<AgentTimelineFetchResult,
    "epoch" | "rows" | "activeSegmentStartSeq" | "window" | "retirementCount" |
    "hasNewer" | "gap" | "staleCursor">;
  messageId: string;
  boundary: { epoch: string; seq: number };
  running: boolean;
  postTool: boolean;
}) {
  const { timeline, messageId, boundary, running } = input;
  const rows = timeline.rows.filter((row) => row.seqStart > timeline.activeSegmentStartSeq);
  const selected = rows.at(-1);
  if (
    timeline.gap || timeline.staleCursor || timeline.hasNewer ||
    boundary.epoch !== timeline.epoch ||
    selected?.seqEnd !== boundary.seq ||
    selected.item.type !== "assistant_message" ||
    selected.item.messageId !== messageId
  ) {
    throw new Error("The selected message changed. Reopen the current answer.");
  }
  const select = input.postTool ? selectLatestPostToolAssistantContext : selectLatestPlainAssistantContext;
  const target = select({ rows, messageId, running });
  return {
    target,
    // Retirement and projection-only changes can keep the selected row id but change the native
    // history that backs it. A caller must re-read and compare this version before adopting.
    version: JSON.stringify([timeline.epoch, timeline.window.maxSeq, timeline.retirementCount]),
  };
}
