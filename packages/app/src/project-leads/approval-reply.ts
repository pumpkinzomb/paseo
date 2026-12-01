import type {
  AgentPermissionAction,
  AgentPermissionResponse,
} from "@getpaseo/protocol/agent-types";
import type { StreamItem } from "@/types/stream";
import type { PendingPermission } from "@/types/shared";
import type { RemoteProjectLead } from "@getpaseo/protocol/project-lead-links";

type Destination<T> = { lead: RemoteProjectLead; client: T; permissions: PendingPermission[] };

export function isAffirmativeApprovalReply(text: string): boolean {
  const reply = text
    .normalize("NFC")
    .trim()
    .toLowerCase()
    .replace(/[.,!。！]+$/u, "")
    .trim();
  return (
    /^(?:응+|ㅇㅇ|웅|네|예|넵|그래|좋아|오케이|ㅇㅋ|알겠어|okay|ok|yes|yep|sure)(?:[,. ]+(?:그렇게\s*)?(?:해\s*줘|해|하세요|해도\s*돼|진행해(?:\s*줘)?|설치해(?:\s*줘)?|실행해(?:\s*줘)?|승인해(?:\s*줘)?|go ahead|proceed))?$/u.test(
      reply,
    ) ||
    /^(?:그렇게\s*)?(?:해\s*줘|해|하세요|해도\s*돼|진행해(?:\s*줘)?|설치해(?:\s*줘)?|실행해(?:\s*줘)?|승인해(?:\s*줘)?|go ahead|proceed)$/u.test(
      reply,
    )
  );
}

function asksAboutExactTool(text: string, command: string): boolean {
  const tool = command.trim();
  if (!tool) return false;
  // The actual command must be quoted in full. A prefix can name another command
  // with additional flags or more shell operations.
  const exact = ["`" + tool + "`", '"' + tool + '"'].find((quote) => text.includes(quote));
  if (!exact) return false;
  const rest = text.replace(exact, " ").normalize("NFC").replace(/\s+/g, " ").trim();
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
  const utterance = transcript.findLast(
    (item) =>
      item.kind === "user_message" ||
      (item.kind === "assistant_message" && item.source !== "avatar_reaction"),
  );
  if (utterance?.kind !== "assistant_message") return null;

  const matching = destinations.flatMap((destination) =>
    destination.permissions.flatMap((permission) => {
      if (
        permission.firstSeenAt === undefined ||
        permission.firstSeenAt > utterance.timestamp.getTime()
      )
        return [];
      const command = permission.request.input?.command;
      if (typeof command !== "string" || !asksAboutExactTool(utterance.text, command)) return [];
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
