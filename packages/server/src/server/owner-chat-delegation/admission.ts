import type { DelegatedOperationScope } from "../agent/delegated-operation-grants.js";
import { parseOwnerChatDelegationIntent, type OwnerChatDelegationIntent } from "./intent.js";

type ChatOrigin = Readonly<{
  serverId: string;
  agentId: string;
  trustedOwnerCurrent(): boolean;
}>;

type ChatInput = Readonly<{
  text: string;
  messageId?: string;
  sourceAgentId?: string;
  sourceAgentServerId?: string;
  containsFiles: boolean;
}>;

type ResolveTarget = (
  intent: OwnerChatDelegationIntent,
) => Promise<DelegatedOperationScope["target"] | null>;

export async function admitOwnerChatDelegation(input: {
  message: ChatInput;
  origin: ChatOrigin;
  resolveTarget: ResolveTarget;
  grantExact: (content: {
    scope: DelegatedOperationScope;
    ownerMessageId: string;
    stillAuthorized(): boolean;
  }) => Promise<{ expiresAt: number }>;
}): Promise<{ expiresAt: number } | null> {
  const { message, origin } = input;
  if (message.sourceAgentId || message.sourceAgentServerId || message.containsFiles) return null;
  const intent = parseOwnerChatDelegationIntent(message.text);
  if (!intent) return null;

  const stillAuthorized = () => origin.trustedOwnerCurrent();
  if (!message.messageId || !stillAuthorized()) {
    throw Error("위임은 인증된 계정의 채팅에서 직접 요청해야 해.");
  }
  const target = await input.resolveTarget(intent);
  if (!target)
    throw Error("위임 대상이 한 개로 확인되지 않았어. 호스트, 프로젝트, 작업 이름을 확인해 줘.");
  if (!stillAuthorized()) throw Error("대상을 확인하는 동안 소유자 연결이 끊겼어.");
  return input.grantExact({
    scope: {
      action: intent.action,
      subject: { originServerId: origin.serverId, originAgentId: origin.agentId },
      target,
    },
    ownerMessageId: message.messageId,
    stillAuthorized,
  });
}
