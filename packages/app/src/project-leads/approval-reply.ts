import type {
  AgentPermissionAction,
  AgentPermissionResponse,
} from "@getpaseo/protocol/agent-types";
import { isAgentToolCallItem, type StreamItem } from "@/types/stream";
import type { PendingPermission } from "@/types/shared";
import type { RemoteProjectLead } from "@getpaseo/protocol/project-lead-links";

interface Destination<T> {
  lead: RemoteProjectLead;
  client: T;
  permissions: PendingPermission[];
}

export function isAffirmativeApprovalReply(text: string): boolean {
  const reply = text
    .normalize("NFC")
    .trim()
    .toLowerCase()
    .replace(/[.,!。！]+$/u, "")
    .trim();
  return (
    /^(?:응+|ㅇㅇ|웅|네|예|넵|그래|좋아(?:요)?|오케이|ㅇㅋ|알겠어|물론(?:이지)?|괜찮아|동의해|okay|ok|yes|yep|sure)(?:[,. ]+(?:(?:그렇게|그대로|바로|지금)\s*)?(?:해\s*줘|해|하세요|해도\s*돼|진행(?:해(?:\s*줘|도\s*돼)?|하세요|해주세요)|설치해(?:\s*줘|도\s*돼)?|실행해(?:\s*줘|도\s*돼)?|승인(?:해(?:\s*줘)?|할게|합니다)|go ahead|proceed|you can))?$/u.test(
      reply,
    ) ||
    /^(?:(?:그렇게|그대로|바로|지금)\s*)?(?:해\s*줘|해|하세요|해도\s*돼|진행(?:해(?:\s*줘|도\s*돼)?|하세요|해주세요)|설치해(?:\s*줘|도\s*돼)?|실행해(?:\s*줘|도\s*돼)?|승인(?:해(?:\s*줘)?|할게|합니다)|go ahead|proceed|you can)$/u.test(
      reply,
    )
  );
}

function asksAboutExactTool(text: string, command: string, leadTitle: string): boolean {
  const tool = command.trim();
  if (!tool) return false;
  // The actual command must be quoted in full. A prefix can name another command
  // with additional flags or more shell operations.
  const exact = ["`" + tool + "`", '"' + tool + '"'].find((quote) => text.includes(quote));
  if (!exact) return false;
  const withoutCommand = text.replace(exact, " ");
  const title = leadTitle.trim();
  const quotedTitle =
    title && ["`" + title + "`", '"' + title + '"'].find((quote) => withoutCommand.includes(quote));
  if (!quotedTitle) return false;
  const rest = withoutCommand
    .replace(quotedTitle, " ")
    .normalize("NFC")
    .replace(/\s+/g, " ")
    .trim();
  if (
    (rest.match(/[?？]/g)?.length ?? 0) > 1 ||
    /(?:아니면|또는|중에서|(?:\bor\b)|\bnot\b|하지\s*(?:마|말)|승인하지|취소할|거절할|don[’']t)/iu.test(
      rest,
    )
  )
    return false;
  return /(?:해도\s*(?:돼|될|되|괜찮)|(?:설치|실행|진행|승인|허용)할까요|승인(?:을|\s*요청을)?\s*(?:해\s*줘|해\s*주|눌러|하겠|할까)|\b(?:may|can|should) I\b|\b(?:do you approve|please approve|shall I)\b)/iu.test(
    rest,
  );
}

/** Bind an affirmative answer to an already-observed tool request in the latest actual question. */
export function selectRemoteApprovalReply<T>(
  text: string,
  transcript: readonly StreamItem[] | undefined,
  destinations: readonly Destination<T>[],
): {
  destination: Destination<T>;
  permission: PendingPermission;
  action?: AgentPermissionAction;
} | null {
  if (!isAffirmativeApprovalReply(text) || !transcript) return null;
  const questionIndex = transcript.findLastIndex(
    (item) =>
      item.kind === "user_message" ||
      (item.kind === "assistant_message" && item.source !== "avatar_reaction"),
  );
  const utterance = transcript[questionIndex];
  if (utterance?.kind !== "assistant_message") return null;

  // Only a host-authored permission notification can name the pending request.
  // An assistant's text and a matching command are not authority to pick a host.
  const anchors = new Map<string, { host: string; agent: string; request: string }>();
  for (let i = questionIndex - 1; i >= 0; i--) {
    const item = transcript[i]!;
    // Avatar reactions are decorative, not a conversation boundary.
    if (item.kind === "assistant_message" && item.source === "avatar_reaction") continue;
    if (item.kind === "user_message" || item.kind === "assistant_message") break;
    if (!isAgentToolCallItem(item)) continue;
    const notice = item.payload.data.agentMessage;
    const requestId = item.payload.data.metadata?.permissionRequestId;
    if (
      notice?.event !== "permission-required" ||
      !notice.sender.serverId ||
      typeof requestId !== "string" ||
      !requestId
    )
      continue;
    const id = {
      host: notice.sender.serverId,
      agent: notice.sender.id,
      request: requestId,
    };
    anchors.set(JSON.stringify(id), id);
  }
  if (anchors.size !== 1) return null;
  const anchor = anchors.values().next().value!;

  const matching = destinations.flatMap((destination) =>
    destination.permissions.flatMap((permission) => {
      if (
        destination.lead.serverId !== anchor.host ||
        destination.lead.agentId !== anchor.agent ||
        permission.agentId !== anchor.agent ||
        permission.request.id !== anchor.request
      )
        return [];
      if (
        permission.firstSeenAt === undefined ||
        permission.firstSeenAt > utterance.timestamp.getTime()
      )
        return [];
      const command = permission.request.input?.command;
      if (
        typeof command !== "string" ||
        !asksAboutExactTool(utterance.text, command, destination.lead.title)
      )
        return [];
      // Chat approval grants this invocation, never a persistent or category-wide rule.
      const actions = permission.request.actions;
      const action = actions?.find(
        (candidate) => candidate.id === "accept" && candidate.behavior === "allow",
      );
      if (actions?.length && !action) return [];
      return [{ destination, permission, action }];
    }),
  );
  return matching.length === 1 ? matching[0]! : null;
}

export async function dispatchRemoteApprovalReply(
  approval: NonNullable<
    ReturnType<
      typeof selectRemoteApprovalReply<{
        respondToPermissionAndWait(
          agentId: string,
          requestId: string,
          response: AgentPermissionResponse,
        ): Promise<unknown>;
      }>
    >
  >,
  inFlight: Set<string>,
): Promise<void> {
  const { destination, permission, action } = approval;
  const key = JSON.stringify([
    destination.lead.serverId,
    permission.agentId,
    permission.request.id,
  ]);
  if (inFlight.has(key)) return;
  inFlight.add(key);
  try {
    await destination.client.respondToPermissionAndWait(permission.agentId, permission.request.id, {
      behavior: "allow",
      ...(action ? { selectedActionId: action.id } : {}),
    });
  } finally {
    inFlight.delete(key);
  }
}
