import { useRef, useState } from "react";
import { View } from "react-native";
import Pencil from "lucide-react-native/icons/pencil";
import RotateCw from "lucide-react-native/icons/rotate-cw";
import { ToolbarButton } from "@/components/ui/pane-content-toolbar";
import { DensityIcon } from "@/components/ui/density-icon";
import { useStableEvent } from "@/hooks/use-stable-event";
import { useTranslation } from "react-i18next";
import { StyleSheet } from "react-native-unistyles";
import type { DaemonClient } from "@getpaseo/client/internal/daemon-client";
import type { AgentCapabilityFlags } from "@getpaseo/protocol/agent-types";
import type { AssistantMessageItem } from "@/types/stream";
import { LatestAssistantEditButton } from "./latest-assistant-edit-button";
import { LatestAssistantOmitButton } from "./latest-assistant-omit-button";
import { LatestAssistantRerollButton } from "./latest-assistant-reroll-button";
import type { PlainAssistantTurnIssue } from "./plain-assistant-turn";
import type { LaterAnswerContext } from "./later-answer-context";
import { buildNativeRerollTarget } from "./native-answer-reroll-target";

interface Props {
  active: boolean;
  latest: boolean;
  tail: boolean;
  laterContext?: LaterAnswerContext | null;
  writable: boolean;
  ready: boolean;
  waiting: boolean;
  plainTurnIssue: PlainAssistantTurnIssue | null;
  item: AssistantMessageItem;
  client: DaemonClient | null;
  serverId: string;
  agentId: string;
  capabilities?: AgentCapabilityFlags;
  provider?: string;
  model?: string | null;
  runtimeModel?: string | null;
  editSupported: boolean;
  omitSupported: boolean;
  rerollSupported: boolean;
  branchRerollSupported?: boolean;
  localOwner?: boolean;
  branchReroll?: () => Promise<void>;
}

const ignoreUnavailableAction = () => {};

function BlockedAnswerActions({
  edit,
  reroll,
  reason,
}: {
  edit: boolean;
  reroll: boolean;
  reason: string;
}) {
  const { t } = useTranslation();
  const editLabel = t("rewind.actions.editAnswer");
  const rerollLabel = t("rewind.actions.reroll");
  return (
    <View style={styles.actions} testID="latest-assistant-answer-actions">
      {edit ? (
        <ToolbarButton
          style={styles.inlineButton}
          label={editLabel}
          tooltip={`${editLabel}: ${reason}`}
          accessibilityHint={reason}
          tooltipSide="top"
          onPress={ignoreUnavailableAction}
          disabled
          focusableDisabled
        >
          <DensityIcon icon={Pencil} size="sm" color="foregroundMuted" />
        </ToolbarButton>
      ) : null}
      {reroll ? (
        <ToolbarButton
          style={styles.inlineButton}
          label={rerollLabel}
          tooltip={`${rerollLabel}: ${reason}`}
          accessibilityHint={reason}
          tooltipSide="top"
          onPress={ignoreUnavailableAction}
          disabled
          focusableDisabled
        >
          <DensityIcon icon={RotateCw} size="sm" color="foregroundMuted" />
        </ToolbarButton>
      ) : null}
    </View>
  );
}

function supportedActions(props: Props) {
  const { capabilities } = props;
  const postTool =
    (props.plainTurnIssue === "toolActivity" || props.plainTurnIssue === "retainedContext") &&
    Boolean(props.editSupported && capabilities?.supportsEditLatestPostToolAnswer);
  const canOmit =
    !postTool && Boolean(props.omitSupported && capabilities?.supportsOmitLatestAssistantResponse);
  const canEdit =
    postTool || Boolean(props.editSupported && capabilities?.supportsOmitLatestAssistantResponse);
  const canReroll = Boolean(
    props.branchReroll ||
    (props.rerollSupported &&
      capabilities?.supportsSampleLatestAssistantAlternative &&
      (capabilities.supportsOmitLatestAssistantResponse ||
        capabilities.supportsAdoptNativeAssistantAlternative) &&
      props.provider &&
      (props.runtimeModel ?? props.model)),
  );
  return { canEdit, canReroll, canOmit, postTool };
}

function answerActionUnavailableReason(props: Props, postTool: boolean) {
  if (props.waiting) return "rewind.answerActions.waiting";
  if (!props.ready || !props.client) return "rewind.answerActions.loading";
  if (!props.tail)
    return props.laterContext
      ? (`rewind.answerActions.${props.laterContext}` as const)
      : "rewind.answerActions.notLast";
  if (props.plainTurnIssue === "toolActivity")
    return postTool ? null : "rewind.answerActions.toolActivity";
  if (props.plainTurnIssue === "retainedContext" && postTool) return null;
  if (props.plainTurnIssue) return "rewind.answerActions.unsupportedContext";
  return null;
}

export function LatestAssistantAnswerActions(props: Props) {
  const { t } = useTranslation();
  if (!props.active || !props.latest || !props.writable) return null;
  const { client, item } = props;
  const { messageId, timelineCursor: boundary } = item;
  const { canEdit, canReroll, canOmit, postTool } = supportedActions(props);
  const showReroll = canReroll || props.branchRerollSupported;
  if (!canEdit && !showReroll && !canOmit) return null;

  const unavailable = answerActionUnavailableReason(props, postTool);
  if (!messageId && props.branchReroll && !unavailable && boundary)
    return <BranchRerollButton reroll={props.branchReroll} />;
  if (unavailable || !client || !messageId || !boundary)
    return canEdit || showReroll ? (
      <BlockedAnswerActions
        edit={canEdit}
        reroll={Boolean(showReroll)}
        reason={t(unavailable ?? branchReason(props))}
      />
    ) : null;

  return (
    <ReadyAnswerActions
      {...props}
      client={client}
      messageId={messageId}
      boundary={boundary}
      canEdit={canEdit}
      canReroll={canReroll}
      canOmit={canOmit}
      postTool={postTool}
    />
  );
}

function branchReason(props: Props) {
  return props.branchRerollSupported && !props.localOwner
    ? "rewind.answerActions.rerollLocal"
    : "rewind.answerActions.unsupportedContext";
}

function ReadyAnswerActions(
  props: Props &
    ReturnType<typeof supportedActions> & {
      client: DaemonClient;
      messageId: string;
      boundary: { epoch: string; seq: number };
    },
) {
  const { t } = useTranslation();
  const {
    client,
    item,
    agentId,
    serverId,
    messageId,
    boundary,
    canEdit,
    canReroll,
    canOmit,
    postTool,
  } = props;
  const target = buildNativeRerollTarget({
    applicable: true,
    hostSupported:
      canReroll && (!postTool || !!props.capabilities?.supportsSampleLatestPostToolAnswer),
    providerSupported: canReroll,
    provider: props.provider,
    configuredModel: props.model,
    runtimeModel: props.runtimeModel,
    messageId,
    boundary,
  });
  return (
    <View style={styles.block} testID="latest-assistant-answer-actions">
      <View style={styles.actions}>
        {canEdit ? (
          <LatestAssistantEditButton
            key={JSON.stringify([serverId, agentId, messageId, boundary.epoch, boundary.seq])}
            client={client}
            agentId={agentId}
            serverId={serverId}
            messageId={messageId}
            boundary={boundary}
            text={item.text}
            allowPostTool={postTool ? true : undefined}
          />
        ) : null}
        {canOmit ? (
          <LatestAssistantOmitButton
            client={client}
            agentId={agentId}
            serverId={serverId}
            messageId={messageId}
            boundary={boundary}
          />
        ) : null}
        {props.branchReroll ? <BranchRerollButton reroll={props.branchReroll} /> : null}
        {!props.branchReroll && target ? (
          <LatestAssistantRerollButton
            key={target.identity}
            client={client}
            agentId={agentId}
            serverId={serverId}
            {...target}
            preservesToolActions={postTool}
          />
        ) : null}
        {!canReroll && props.branchRerollSupported ? (
          <BlockedAnswerActions edit={false} reroll reason={t(branchReason(props))} />
        ) : null}
        {postTool && canReroll && !target ? (
          <BlockedAnswerActions
            edit={false}
            reroll
            reason={t(
              props.plainTurnIssue === "retainedContext"
                ? "rewind.answerActions.unsupportedContext"
                : "rewind.answerActions.toolActivity",
            )}
          />
        ) : null}
      </View>
    </View>
  );
}

function BranchRerollButton({ reroll }: { reroll: () => Promise<void> }) {
  const { t } = useTranslation();
  const running = useRef(false);
  const [busy, setBusy] = useState(false);
  const press = useStableEvent(async () => {
    if (running.current) return;
    running.current = true;
    setBusy(true);
    try {
      await reroll();
    } finally {
      running.current = false;
      setBusy(false);
    }
  });
  return (
    <ToolbarButton
      style={styles.inlineButton}
      label={t("rewind.actions.reroll")}
      disabled={busy}
      onPress={press}
      testID="branch-reroll-answer"
    >
      <DensityIcon icon={RotateCw} size="sm" color="foregroundMuted" />
    </ToolbarButton>
  );
}

const styles = StyleSheet.create(() => ({
  inlineButton: { width: 22, height: 22 },
  block: { alignItems: "flex-start", gap: 2 },
  actions: { flexDirection: "row", alignItems: "center", gap: 4 },
}));
