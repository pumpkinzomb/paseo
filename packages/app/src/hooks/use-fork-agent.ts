import { useRouter } from "expo-router";
import { useTranslation } from "react-i18next";
import type {
  AgentForkContextOptions,
  DaemonClient,
} from "@getpaseo/client/internal/daemon-client";
import type { WorkspaceComposerAttachment } from "@/attachments/types";
import type { AssistantForkTarget } from "@/components/assistant-fork-menu";
import type { ToastApi } from "@/components/toast-host";
import type { AgentScreenAgent } from "@/hooks/use-agent-screen-state-machine";
import {
  forkLeadRole,
  forkRoleLabels,
  forkRoleMetadata,
  type ForkPresentationRole,
} from "./fork-agent-role";
import { useStableEvent } from "@/hooks/use-stable-event";
import { useHostFeature } from "@/runtime/host-features";
import { assertUserBranchBoundary } from "@/agent-stream/user-message-branch";
import { useDraftStore } from "@/stores/draft-store";
import { buildDraftStoreKey, generateDraftId } from "@/stores/draft-keys";
import { navigateToWorkspace } from "@/stores/navigation-active-workspace-store";
import { useSessionStore } from "@/stores/session-store";
import {
  buildDraftWorkspaceAttachmentScopeKey,
  useWorkspaceAttachmentsStore,
} from "@/attachments/workspace-attachments-store";
import { useWorkspaceDraftSubmissionStore } from "@/stores/workspace-draft-submission-store";
import { resolveOpenCodeRetryModel } from "@/provider-selection/resolve-agent-form";
import { generateMessageId } from "@/types/stream";
import { toErrorMessage } from "@/utils/error-messages";
import { buildNewWorkspaceRoute } from "@/utils/host-routes";
import type { WorkspaceDraftTabSetup, WorkspaceTabTarget } from "@/workspace-tabs/model";

/**
 * The subset of an agent record that a fork needs in order to seed the new
 * draft. Kept structural so both `AgentScreenAgent` (the agent-stream view's
 * live context) and the session store's `Agent` record satisfy it without a
 * projection step.
 */
export type ForkAgentSource = Pick<
  AgentScreenAgent,
  | "provider"
  | "cwd"
  | "currentModeId"
  | "model"
  | "thinkingOptionId"
  | "runtimeInfo"
  | "options"
  | "projectPlacement"
>;

/**
 * Boundary marking where the forked context should stop. Omit it entirely to
 * fork the whole timeline *up to now* — including a partially streamed
 * in-flight turn. `selectForkContextRows` projects the full timeline when
 * neither field is present, which is what makes mid-run forking work.
 */
export type ForkAgentBoundary = Pick<
  AgentForkContextOptions,
  "boundaryCursor" | "boundaryMessageId"
>;

export interface ForkAgentRequest {
  agentId: string;
  agent: ForkAgentSource;
  workspaceId?: string;
  target: AssistantForkTarget;
  boundary?: ForkAgentBoundary & { boundaryMode?: "before_user_message" };
  draftText?: string;
  reroll?: true;
}

export interface UseForkAgentInput {
  serverId: string;
  toast?: ToastApi | null;
  /** Read-only surfaces (provider subagent panes) must never fork. */
  readOnly?: boolean;
}

function buildChatHistoryAttachment(input: {
  draftId: string;
  serverId: string;
  agentId: string;
  payload: Awaited<ReturnType<DaemonClient["buildAgentForkContext"]>>;
  missingAttachmentMessage: string;
}): WorkspaceComposerAttachment {
  if (!input.payload.attachment) {
    throw new Error(input.missingAttachmentMessage);
  }
  return {
    kind: "chat_history",
    id: `chat_history:${input.draftId}`,
    attachment: input.payload.attachment,
    source: {
      serverId: input.serverId,
      agentId: input.agentId,
      boundaryMessageId: input.payload.boundaryMessageId,
      boundaryCursor: input.payload.boundaryCursor,
      itemCount: input.payload.itemCount,
    },
  };
}

function buildForkDraftSetup(
  agent: ForkAgentSource,
  role: ForkPresentationRole | undefined,
): WorkspaceDraftTabSetup | undefined {
  if (!agent.provider) {
    return undefined;
  }

  return {
    provider: agent.provider,
    cwd: agent.cwd,
    ...(role ? { forkRole: role } : {}),
    modeId: role === "lead" ? null : (agent.currentModeId ?? agent.runtimeInfo?.modeId ?? null),
    model: agent.model ?? agent.runtimeInfo?.model ?? null,
    thinkingOptionId: agent.thinkingOptionId ?? agent.runtimeInfo?.thinkingOptionId ?? null,
    providerOptions: role ? {} : { ...agent.options },
  };
}

function buildForkDraftTabTarget(
  setup: WorkspaceDraftTabSetup | undefined,
  draftId: string,
): WorkspaceTabTarget {
  return setup ? { kind: "draft", draftId, setup } : { kind: "draft", draftId };
}

async function resolveRetrySetup(
  client: DaemonClient,
  setup: WorkspaceDraftTabSetup | undefined,
  latestModel?: string | null,
) {
  if (!setup || setup.provider !== "opencode") return setup;
  const model = latestModel?.trim() || setup.model;
  if (model !== "opencode/glm-5.3") return { ...setup, model };
  const catalog = await client.listProviderModels("opencode");
  if (catalog.error) throw new Error(catalog.error);
  return { ...setup, model: resolveOpenCodeRetryModel(model, catalog.models ?? []) };
}

async function rerollPlainConversation({
  client,
  serverId,
  agentId,
  workspaceId,
  draftSetup,
  role,
  boundary,
  draftText,
  unavailable,
  failed,
}: {
  client: DaemonClient;
  serverId: string;
  agentId: string;
  workspaceId?: string;
  draftSetup?: WorkspaceDraftTabSetup;
  role?: ForkPresentationRole;
  boundary: ForkAgentRequest["boundary"];
  draftText?: string;
  unavailable: string;
  failed: string;
}) {
  if (
    !workspaceId ||
    !draftSetup ||
    boundary?.boundaryMode !== "before_user_message" ||
    !boundary?.boundaryMessageId ||
    !boundary.boundaryCursor ||
    !draftText?.trim() ||
    client.getLastServerInfoMessage()?.features?.agentBranchReroll !== true
  )
    throw new Error(unavailable);
  const payload = await client.buildAgentForkContext(agentId, {
    ...boundary,
    replaceOriginal: "after_reply",
  });
  assertUserBranchBoundary(
    {
      boundaryMessageId: boundary.boundaryMessageId,
      boundaryCursor: boundary.boundaryCursor,
    },
    payload,
  );
  if (!payload.replacementReceipt) throw new Error(failed);
  const successor = await client.createAgent({
    provider: draftSetup.provider,
    cwd: draftSetup.cwd,
    ...(draftSetup.model ? { model: draftSetup.model } : {}),
    workspaceId,
    ...forkRoleLabels(role),
    ...forkRoleMetadata(role),
    initialPrompt: draftText,
    clientMessageId: generateMessageId(),
    conversationReplacementReceipt: payload.replacementReceipt,
    ...(payload.attachment ? { attachments: [payload.attachment] } : {}),
  });
  navigateToWorkspace({
    serverId,
    workspaceId,
    target: { kind: "agent", agentId: successor.id },
  });
  return payload.itemCount > 0;
}

async function prepareConversationForkDraft(input: {
  agentId: string;
  serverId: string;
  client: DaemonClient;
  boundary: ForkAgentRequest["boundary"];
  strictBoundary: boolean;
  supportsReplacement: boolean;
  failed: string;
}) {
  const { agentId, serverId, client, boundary, strictBoundary, supportsReplacement, failed } =
    input;
  const draftId = generateDraftId();
  const replaceOriginal =
    strictBoundary &&
    supportsReplacement &&
    client.getLastServerInfoMessage()?.localCredentialAuth === true;
  const payload = await client.buildAgentForkContext(agentId, {
    ...boundary,
    ...(replaceOriginal ? { replaceOriginal: true } : {}),
  });
  if (strictBoundary && boundary?.boundaryMessageId && boundary.boundaryCursor) {
    assertUserBranchBoundary(
      {
        boundaryMessageId: boundary.boundaryMessageId,
        boundaryCursor: boundary.boundaryCursor,
      },
      payload,
    );
  }
  const emptyStrictPrefix = strictBoundary && payload.itemCount === 0;
  const attachment = emptyStrictPrefix
    ? null
    : buildChatHistoryAttachment({
        draftId,
        serverId,
        agentId,
        payload,
        missingAttachmentMessage: failed,
      });
  if (attachment)
    useWorkspaceAttachmentsStore.getState().setWorkspaceAttachments({
      scopeKey: buildDraftWorkspaceAttachmentScopeKey(draftId),
      attachments: [attachment],
    });
  return { draftId, replacementReceipt: payload.replacementReceipt };
}

async function openForkTabDraft(input: {
  workspaceId: ForkAgentRequest["workspaceId"];
  prepareForkDraft: () => ReturnType<typeof prepareConversationForkDraft>;
  draftSetup: ReturnType<typeof buildForkDraftSetup>;
  strictBoundary: boolean;
  draftText?: string;
  serverId: string;
  agentId: string;
  missingWorkspace: string;
}) {
  const {
    workspaceId,
    prepareForkDraft,
    draftSetup,
    strictBoundary,
    draftText,
    serverId,
    agentId,
    missingWorkspace,
  } = input;
  if (!workspaceId) {
    throw new Error(missingWorkspace);
  }
  const { draftId, replacementReceipt } = await prepareForkDraft();
  if (strictBoundary && draftText !== undefined) {
    useDraftStore.getState().editDraftText({
      draftKey: buildDraftStoreKey({ serverId, agentId, draftId }),
      text: draftText,
    });
  }
  navigateToWorkspace({
    serverId,
    workspaceId,
    target: buildForkDraftTabTarget(
      draftSetup && replacementReceipt
        ? { ...draftSetup, conversationReplacementReceipt: replacementReceipt }
        : draftSetup,
      draftId,
    ),
  });
}

export function resolveForkNewWorkspace(input: {
  serverId: string;
  agent: ForkAgentSource;
  draftId: string;
  /** The host can create a workspace with no project. */
  hostCreatesWithNoProject: boolean;
}): { sourceDirectory: string | undefined; route: ReturnType<typeof buildNewWorkspaceRoute> } {
  const { agent } = input;
  // The fork starts where the agent is: with no project when its workspace has none.
  if (agent.projectPlacement === null) {
    return {
      sourceDirectory: undefined,
      route: buildNewWorkspaceRoute({
        serverId: input.serverId,
        draftId: input.draftId,
        noProject: input.hostCreatesWithNoProject,
      }),
    };
  }
  const sourceDirectory =
    agent.projectPlacement?.checkout?.cwd?.trim() || agent.cwd.trim() || undefined;
  return {
    sourceDirectory,
    route: buildNewWorkspaceRoute({
      serverId: input.serverId,
      sourceDirectory,
      displayName: agent.projectPlacement?.projectName,
      projectId: agent.projectPlacement?.projectKey,
      draftId: input.draftId,
    }),
  };
}
async function openForkWorkspaceDraft(input: {
  hostCreatesWithNoProject: boolean;
  prepareForkDraft: () => ReturnType<typeof prepareConversationForkDraft>;
  draftSetup: ReturnType<typeof buildForkDraftSetup>;
  agent: ForkAgentRequest["agent"];
  serverId: string;
  push: ReturnType<typeof useRouter>["push"];
}) {
  const { prepareForkDraft, draftSetup, agent, serverId, push } = input;
  const { draftId } = await prepareForkDraft();
  const { sourceDirectory, route } = resolveForkNewWorkspace({
    agent,
    serverId,
    draftId,
    hostCreatesWithNoProject: input.hostCreatesWithNoProject,
  });
  if (draftSetup) {
    useWorkspaceDraftSubmissionStore.getState().setDraftSetup({
      draftId,
      setup: draftSetup,
      sourceDirectory,
    });
  }
  push(route);
}

/**
 * Shared fork driver behind both turn-footer fork affordances: the completed
 * turn's footer (which supplies a boundary pinned to that turn) and the
 * in-flight turn's footer next to the progress loader (which omits the boundary
 * so the fork captures the still-streaming response).
 */
export function useForkAgent(
  input: UseForkAgentInput,
): (request: ForkAgentRequest) => Promise<void> {
  const { serverId, toast, readOnly = false } = input;
  const { t } = useTranslation();
  const router = useRouter();
  const client = useSessionStore((state) => state.sessions[serverId]?.client ?? null);
  const supportsAgentForkContext = useHostFeature(serverId, "agentForkContext") && !readOnly;

  const hostCreatesWithNoProject = useHostFeature(serverId, "projectlessWorkspaces");
  const supportsReplacement = useHostFeature(serverId, "conversationReplacement");
  const supportsUserBranch = useHostFeature(serverId, "agentForkContextBeforeUserMessage");
  return useStableEvent(
    async ({ agentId, agent, workspaceId, target, boundary, draftText, reroll }) => {
      try {
        if (!supportsAgentForkContext) {
          toast?.error(t("message.actions.forkUnavailable"));
          return;
        }
        if (!client) {
          throw new Error(t("workspace.terminal.hostDisconnected"));
        }
        const strictBoundary = boundary?.boundaryMode === "before_user_message";
        if (
          strictBoundary &&
          (!supportsUserBranch ||
            target !== "tab" ||
            !boundary.boundaryMessageId ||
            !boundary.boundaryCursor)
        ) {
          throw new Error(t("message.actions.forkUnavailable"));
        }
        const source = (await client.fetchAgent(agentId))?.agent;
        const role = forkLeadRole(source);
        const draftSetup = buildForkDraftSetup(agent, role);
        if (reroll) {
          const inherited = await rerollPlainConversation({
            client,
            serverId,
            agentId,
            workspaceId,
            draftSetup: await resolveRetrySetup(client, draftSetup, source?.model),
            role,
            boundary,
            draftText,
            unavailable: t("message.actions.forkUnavailable"),
            failed: t("message.actions.forkFailed"),
          });
          if (inherited) toast?.show(t("message.actions.historyAttached"));
          return;
        }
        const prepareForkDraft = () =>
          prepareConversationForkDraft({
            agentId,
            serverId,
            client,
            boundary,
            strictBoundary,
            supportsReplacement,
            failed: t("message.actions.forkFailed"),
          });

        if (target === "tab") {
          await openForkTabDraft({
            workspaceId,
            prepareForkDraft,
            draftSetup,
            strictBoundary,
            draftText,
            serverId,
            agentId,
            missingWorkspace: t("message.actions.forkMissingWorkspace"),
          });
          return;
        }

        await openForkWorkspaceDraft({
          hostCreatesWithNoProject,
          prepareForkDraft,
          draftSetup,
          agent,
          serverId,
          push: router.push,
        });
      } catch (error) {
        toast?.error(toErrorMessage(error) || t("message.actions.forkFailed"));
      }
    },
  );
}
