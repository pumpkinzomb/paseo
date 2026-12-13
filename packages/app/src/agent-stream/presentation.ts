import { createAvatarReactionOrder } from "./avatar-reaction-order";
import { createCompactionPresentation } from "./compaction-presentation";
import { isTurnBoundary } from "./turn-membership";
import type { ChatDisplay } from "@/hooks/use-settings";
import type { TimelineItemTransform } from "@/plugins/timeline/model";
import { projectPluginTimelineItems } from "@/plugins/timeline/projection";
import {
  prepareToolCallHistory,
  projectToolCallDetailLevel,
  type PreparedToolCallHistory,
  type ToolCallDetailLevel,
  type ToolCallDetailProjection,
} from "@/tool-calls/detail-level/projection";
import type { AgentMessage } from "@getpaseo/protocol/agent-message";
import { legacyAgentNotificationToolCall } from "@getpaseo/protocol/paseo-tool-presentation/index";
import {
  getAssistantReply,
  getStreamItemMessageId,
  isAgentToolCallItem,
  type AgentToolCallItem,
  type StreamItem,
  type UserMessageItem,
} from "@/types/stream";
import { collapseTurns, doesHeadSupersedeReply, type TurnCollapse } from "./turn-collapse/model";
import type { ReadingRowReplacements } from "./reading-anchor";

function isTaskTimelineItem(item: StreamItem): boolean {
  return !(
    "source" in item &&
    (item.source === "native_voice" || item.source === "realtime_handoff")
  );
}

/** Gestures stay in source/audit and plugin input, never in chat/find/outline layout. */
export function isTaskChatItem(item: StreamItem): boolean {
  return (
    isTaskTimelineItem(item) &&
    !(
      item.kind === "user_message" &&
      (item.avatarGesture ||
        item.avatarAction ||
        // COMPAT(avatarAuditCache): clients0.16.2–0.16.3 lost audit in cached upserts;
        // remove after2027-05-20 once those caches are invalidated. Never classify by text.
        item.source === "avatar_gesture")
    )
  );
}

export function isVisibleTaskChatItem(
  item: StreamItem,
  serverId?: string,
  internalReportSenderKeys?: ReadonlySet<string>,
): boolean {
  if (!isTaskChatItem(item)) return false;
  // Only suppress a typed report from an agent reporting directly to this lead. Completion,
  // permission, and error records are not ordinary report bubbles.
  if (item.kind !== "tool_call" || item.payload.source !== "agent") return true;
  const message = item.payload.data.agentMessage;
  if (message?.event !== "message" || !internalReportSenderKeys) return true;
  return !internalReportSenderKeys.has(
    JSON.stringify([message.sender.serverId ?? serverId, message.sender.id]),
  );
}

interface PresentationInput {
  tail: StreamItem[];
  head: StreamItem[];
  transform: TimelineItemTransform | undefined;
  display: ChatDisplay;
  serverId?: string;
  internalReportSenderKeys?: ReadonlySet<string>;
  autoExpandReasoning?: boolean;
  /** User messages whose collapsed turn the reader opened. */
  expandedTurnHostIds: ReadonlySet<string>;
  /** User messages whose live turn rail the reader explicitly collapsed while running. */
  collapsedLiveTurnHostIds?: ReadonlySet<string>;
  isTurnActive: boolean;
  activeTurnId?: string | null;
}

export interface StreamPresentation extends ToolCallDetailProjection {
  turns: Omit<TurnCollapse, "tail">;
  readingRowReplacements: ReadingRowReplacements;
}

function groupedRowHosts(
  rows: readonly StreamItem[],
  groups: ToolCallDetailProjection["groupsByHostId"],
): ReadonlyMap<string, string> {
  const hosts = new Map<string, string>();
  for (const row of rows) {
    const group = groups.get(row.id);
    if (!group) continue;
    for (const call of group.run.calls) {
      if (call.id !== row.id) hosts.set(call.id, row.id);
    }
  }
  return hosts;
}

const NO_COLLAPSED_TURNS: StreamPresentation["turns"] = collapseTurns({
  tail: [],
  isLatestTurnOpen: false,
  expandedHostIds: new Set(),
  getGroupedCalls: () => undefined,
  previousSummaryRowsByHostId: new Map(),
});

function isLatestTurnOpenInStream(
  tail: readonly StreamItem[],
  head: readonly StreamItem[],
  isTurnActive: boolean,
  activeTurnId: string | null | undefined,
): boolean {
  const last = tail.at(-1) ?? null;
  const first = head[0] ?? null;
  const activeTurnIsAnother = Boolean(activeTurnId && last?.turnId && activeTurnId !== last.turnId);
  if (first) {
    return !isTurnBoundary(last, first) && !activeTurnIsAnother;
  }
  return isTurnActive && (last?.turnId === undefined || activeTurnId === last.turnId);
}

function hasTrailingReplySupersededByHead(
  tail: readonly StreamItem[],
  head: readonly StreamItem[],
  isLatestTurnOpen: boolean,
): boolean {
  if (!isLatestTurnOpen) return false;
  const last = tail.at(-1) ?? null;
  const lastReplyId = last && getAssistantReply(last) ? getStreamItemMessageId(last) : null;
  return lastReplyId !== null && doesHeadSupersedeReply(lastReplyId, head);
}

/** Source messages reach plugins before display projection. */
export function createStreamPresentation() {
  const orderAvatarReactions = createAvatarReactionOrder();
  const presentCompactions = createCompactionPresentation();
  const userMessageCache = new WeakMap<UserMessageItem, UserMessageItem>();
  const legacyNotificationCache = new WeakMap<AgentToolCallItem, AgentToolCallItem>();

  function presentUserMessage(item: UserMessageItem): UserMessageItem {
    const cached = userMessageCache.get(item);
    if (cached) return cached;

    // Recognize the complete voice envelope, including older messages without the
    // instruction suffix. Leave quoted examples and unrelated XML untouched.
    const spokenInput =
      /^\s*<spoken-input>([\s\S]*?)<\/spoken-input>(?:\s*<instruction>This message was spoken by the user\.[\s\S]*?<\/instruction>)?\s*$/.exec(
        item.text,
      );
    const projected = spokenInput ? { ...item, text: spokenInput[1].trim() } : item;
    userMessageCache.set(item, projected);
    return projected;
  }

  // COMPAT(agentNotificationMetadata): added in v0.18.1, remove after 2027-06-01.
  function presentLegacyNotification(item: AgentToolCallItem, message: AgentMessage): StreamItem {
    const cached = legacyNotificationCache.get(item);
    if (cached) return cached;
    const { agentMessage: _legacy, ...data } = item.payload.data;
    const presented: AgentToolCallItem = {
      ...item,
      payload: { source: "agent", data: { ...data, ...legacyAgentNotificationToolCall(message) } },
    };
    legacyNotificationCache.set(item, presented);
    return presented;
  }

  let historySource: StreamItem[] | undefined;
  let historyServerId: string | undefined;
  let historyInternalReportSenderKeys: ReadonlySet<string> | undefined;
  let historyTransform: TimelineItemTransform | undefined;
  let historyRows: StreamItem[] = [];
  let preparedTail: StreamItem[] | undefined;
  let preparedAutoExpandReasoning: boolean | undefined;
  let preparedLevel: ToolCallDetailLevel | undefined;
  let preparedHistory: PreparedToolCallHistory | null = null;
  let historyGroupHosts: ReadonlyMap<string, string> = new Map();
  let collapsedSource: StreamItem[] | undefined;
  let collapsedIsLatestTurnOpen = false;
  let collapsedExpandedHostIds: ReadonlySet<string> | undefined;
  let collapsedLiveHostIds: ReadonlySet<string> | undefined;
  let collapsedHeadSupersedes = false;
  let collapsed: TurnCollapse | undefined;

  function presentRows(item: StreamItem): StreamItem[] {
    if (isAgentToolCallItem(item)) {
      const message = item.payload.data.agentMessage;
      if (message?.event === "message") {
        return [
          {
            kind: "user_message",
            id: item.id,
            turnId: item.turnId,
            timelineCursor: item.timelineCursor,
            timestamp: item.timestamp,
            text: message.text,
            sender: message.sender,
          },
        ];
      }
      if (message) return [presentLegacyNotification(item, message)];
    }
    return [item.kind === "user_message" ? presentUserMessage(item) : item];
  }

  function presentTimeline(
    items: StreamItem[],
    input: PresentationInput,
    phase?: "complete" | "streaming",
  ): StreamItem[] {
    const isVisible = (row: StreamItem) =>
      isVisibleTaskChatItem(row, input.serverId, input.internalReportSenderKeys);
    return items.filter(isTaskTimelineItem).flatMap((item) => {
      // Plugins still receive the immutable typed audit, but cannot reintroduce its rows
      // into the ordinary chat surface by replacing their presentation.
      const projected = projectPluginTimelineItems([item], input.transform, phase);
      return isVisible(item) ? projected.filter(isVisible).flatMap(presentRows) : [];
    });
  }

  function collapse(
    projection: ToolCallDetailProjection,
    input: PresentationInput,
  ): Omit<StreamPresentation, "readingRowReplacements"> {
    if (input.display !== "collapseTurns") {
      return { ...projection, turns: NO_COLLAPSED_TURNS };
    }
    const isLatestTurnOpen = isLatestTurnOpenInStream(
      projection.tail,
      projection.head,
      input.isTurnActive,
      input.activeTurnId,
    );
    const headSupersedes = hasTrailingReplySupersededByHead(
      projection.tail,
      projection.head,
      isLatestTurnOpen,
    );
    if (
      !collapsed ||
      collapsedSource !== projection.tail ||
      collapsedIsLatestTurnOpen !== isLatestTurnOpen ||
      collapsedExpandedHostIds !== input.expandedTurnHostIds ||
      collapsedLiveHostIds !== input.collapsedLiveTurnHostIds ||
      collapsedHeadSupersedes !== headSupersedes
    ) {
      collapsed = collapseTurns({
        tail: projection.tail,
        head: projection.head,
        isLatestTurnOpen,
        expandedHostIds: input.expandedTurnHostIds,
        collapsedLiveHostIds: input.collapsedLiveTurnHostIds,
        getGroupedCalls: (itemId) => projection.groupsByHostId.get(itemId)?.run.calls,
        previousSummaryRowsByHostId:
          collapsed?.summaryRowsByHostId ?? NO_COLLAPSED_TURNS.summaryRowsByHostId,
      });
      collapsedSource = projection.tail;
      collapsedIsLatestTurnOpen = isLatestTurnOpen;
      collapsedExpandedHostIds = input.expandedTurnHostIds;
      collapsedLiveHostIds = input.collapsedLiveTurnHostIds;
      collapsedHeadSupersedes = headSupersedes;
    }
    const { tail, ...turns } = collapsed;
    if (turns.nestedItemIds.size === 0) return { ...projection, tail, turns };
    // Opening a turn reveals its raw calls; those rows must not become group hosts again.
    const withoutExpandedRows = (groups: StreamPresentation["groupsByHostId"]) => ({
      size: groups.size - [...turns.nestedItemIds].filter((id) => groups.has(id)).length,
      get: (id: string) => (turns.nestedItemIds.has(id) ? undefined : groups.get(id)),
      has: (id: string) => !turns.nestedItemIds.has(id) && groups.has(id),
    });
    return {
      ...projection,
      tail,
      turns,
      groupsByHostId: withoutExpandedRows(projection.groupsByHostId),
      historyGroupUpdatesByHostId: withoutExpandedRows(projection.historyGroupUpdatesByHostId),
    };
  }

  return (input: PresentationInput): StreamPresentation => {
    const compactions = presentCompactions(
      input.tail,
      input.head,
      input.isTurnActive,
      input.activeTurnId
    );
    const ordered = orderAvatarReactions(compactions.tail, compactions.head);
    const level: ToolCallDetailLevel = input.display === "full" ? "detailed" : "overview";
    // Retained history is not reprojected or regrouped on each live text update.
    if (
      historySource !== ordered.tail ||
      historyTransform !== input.transform ||
      historyServerId !== input.serverId ||
      historyInternalReportSenderKeys !== input.internalReportSenderKeys
    ) {
      historyRows = presentTimeline(ordered.tail, input);
      historyServerId = input.serverId;
      historyInternalReportSenderKeys = input.internalReportSenderKeys;
      historySource = ordered.tail;
      historyTransform = input.transform;
    }
    const head = presentTimeline(ordered.head, input, "streaming");
    if (
      preparedTail !== historyRows ||
      preparedLevel !== level ||
      preparedAutoExpandReasoning !== input.autoExpandReasoning
    ) {
      preparedHistory = prepareToolCallHistory(level, historyRows, input.autoExpandReasoning);
      historyGroupHosts = preparedHistory
        ? groupedRowHosts(preparedHistory.grouped.tail, preparedHistory.grouped.groupsByHostId)
        : new Map();
      preparedTail = historyRows;
      preparedLevel = level;
      preparedAutoExpandReasoning = input.autoExpandReasoning;
    }
    const projection = projectToolCallDetailLevel({
      level,
      tail: historyRows,
      head,
      preparedHistory,
      isTurnActive: input.isTurnActive,
    });
    const result = collapse(projection, input);
    // Only the trailing retained group can absorb head rows. Reuse the retained
    // index across streaming updates rather than walking the full history again.
    const last = projection.tail.at(-1);
    const liveGroupHosts = groupedRowHosts(
      last ? [last, ...projection.head] : projection.head,
      projection.groupsByHostId,
    );
    const retainedGroupHosts = historyGroupHosts;
    return {
      ...result,
      readingRowReplacements: {
        get(id) {
          if (result.turns.nestedItemIds.has(id)) return undefined;
          const groupHost = liveGroupHosts.get(id) ?? retainedGroupHosts.get(id) ?? id;
          return (
            result.turns.hostIdByHiddenRowId.get(id) ??
            result.turns.hostIdByHiddenRowId.get(groupHost) ??
            (groupHost === id ? undefined : groupHost)
          );
        },
      },
    };
  };
}
