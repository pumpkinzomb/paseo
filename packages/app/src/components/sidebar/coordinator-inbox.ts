import type { DaemonClient } from "@getpaseo/client/internal/daemon-client";
import { callPluginRpc } from "@getpaseo/plugin/client/host";
import {
  gmailAccessRpc,
  gmailDiagnosticRpc,
  gmailChangeRpc,
  type GmailGrant,
  type GmailWakeOptions,
} from "../../../../../plugins/external-connections/shared/gmail-rpc";
import { validateAssistantConversation } from "@/default-assistant/conversation-model";

type Client = Pick<DaemonClient, "invokePluginRpc" | "getDefaultAssistantConversation">;
const invoke = (client: Client) => (method: string, input: unknown) =>
  client.invokePluginRpc("external-connections", method, input);

export async function resolveCoordinator(client: Client, anchor: string) {
  const { conversation, error } = await client.getDefaultAssistantConversation({ agentId: anchor });
  if (
    error ||
    !conversation ||
    conversation.archivedAt ||
    conversation.segments[0]?.agentId !== anchor
  )
    throw Error("Coordinator unavailable");
  validateAssistantConversation(conversation);
  return conversation;
}

export async function readInbox(client: Client, agentId: string) {
  const rpc = invoke(client);
  const [access, diagnosis] = await Promise.all([
    callPluginRpc(gmailAccessRpc, rpc, {}),
    callPluginRpc(gmailDiagnosticRpc, rpc, { agentId, verify: false }),
  ]);
  return {
    agentId,
    grant: access.grants.find((row) => row.agentId === agentId),
    stage:
      diagnosis.stage === "ready" && diagnosis.route !== "both" && diagnosis.route !== "paseo-tool"
        ? ("reload-needed" as const)
        : diagnosis.stage,
    failed: access.state === "check-failed",
  };
}
export type Inbox = Awaited<ReturnType<typeof readInbox>>;
export type Change = "allow" | "revoke" | "digest" | "urgent";

function changeWake(
  grant: GmailGrant,
  change: "digest" | "urgent",
  timezone: string,
): GmailWakeOptions {
  const previous = grant.wake;
  const digest = previous?.digest ?? null;
  const toggled = digest ? null : { time: "09:00", timezone };
  const urgent = Boolean(previous?.reviewNew || previous?.urgentLabel);
  return {
    digest: change === "digest" ? toggled : digest,
    urgentLabel: change === "urgent" && urgent ? null : (previous?.urgentLabel ?? null),
    reviewNew: change === "urgent" ? !urgent : Boolean(previous?.reviewNew),
    ...(previous?.recommendations ? { recommendations: previous.recommendations } : {}),
  };
}

export async function changeInbox(
  client: Client,
  anchor: string,
  shown: Inbox,
  change: Change,
  timezone: string,
) {
  const { activeAgentId: agentId } = await resolveCoordinator(client, anchor);
  if (agentId !== shown.agentId) throw Error("Coordinator changed");
  const before = await readInbox(client, agentId);
  validateChange(shown, before, change);
  const wake =
    before.grant && (change === "digest" || change === "urgent")
      ? changeWake(before.grant, change, timezone)
      : undefined;
  if (wake && (before.stage !== "ready" || before.failed)) {
    const enabling = change === "digest" ? Boolean(wake.digest) : Boolean(wake.reviewNew);
    if (enabling) throw Error("Gmail review unavailable");
  }
  const input = gmailChangeRpc.input.parse({
    agentId,
    allowed: change !== "revoke",
    ...(wake ? { wake } : {}),
  });
  await callPluginRpc(gmailChangeRpc, invoke(client), input);
}

function validateChange(shown: Inbox, before: Inbox, change: Change) {
  if (
    JSON.stringify(before.grant?.wake) !== JSON.stringify(shown.grant?.wake) ||
    Boolean(before.grant) !== Boolean(shown.grant)
  )
    throw Error("Gmail settings changed");
  if (change === "allow" && (before.grant || before.stage !== "agent-not-granted" || before.failed))
    throw Error("Gmail unavailable");
  if (change !== "allow" && !before.grant) throw Error("Gmail not connected");
}
