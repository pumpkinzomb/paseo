import { getPaseoToolLeafName } from "@getpaseo/protocol/tool-name-normalization";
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
  finalizeActiveThoughts,
  getIncomingAgentMessage,
  isAgentToolCallItem,
  type AgentToolCallItem,
  type StreamItem,
  type UserMessageItem,
} from "@/types/stream";
import { collapseTurns, type TurnCollapse } from "./turn-collapse/model";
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

const delegationTools = new Set(["create_agent", "send_agent_prompt", "get_agent_activity"]);
function isRoutineDelegation(data: AgentToolCallItem["payload"]["data"]) {
  if (
    data.agentMessage ||
    data.error != null ||
    (data.status !== "completed" && data.status !== "running")
  )
    return false;
  const leaf =
    getPaseoToolLeafName(data.name, data.mcp) ??
    (!data.mcp && data.name.startsWith("paseo_") ? data.name.slice(6) : "");
  return delegationTools.has(leaf);
}

// Coordinator check-ins and task maintenance are private inputs. Their actionable
// assistant replies and permission events are independent timeline records.
function isPrivateReviewSender(id?: string) {
  return id === "task-completion-maintenance" || id === "neko:personal-review";
}
// Match typed sender and turn only. A human follow-up must not inherit the label.
export function coordinatorReplyIds(tail: readonly StreamItem[], head: readonly StreamItem[] = []) {
  const pending = new Set<string>();
  const replies = new Set<string>();
  for (const items of [tail, head])
    for (const item of items) {
      if (item.kind === "user_message") {
        if (item.sender?.id === "neko:personal-review" && item.turnId) pending.add(item.turnId);
        else pending.clear();
      } else if (isAgentToolCallItem(item)) {
        const message = item.payload.data.agentMessage;
        if (
          item.turnId &&
          message?.event === "message" &&
          message.sender.id === "neko:personal-review"
        )
          pending.add(item.turnId);
      } else if (
        item.kind === "assistant_message" &&
        item.turnId &&
        pending.has(item.turnId) &&
        item.text.trim()
      ) {
        replies.add(item.id);
        pending.delete(item.turnId);
      }
    }
  return replies;
}
export function isVisibleTaskChatItem(
  item: StreamItem,
  serverId?: string,
  internalReportSenderKeys?: ReadonlySet<string>,
): boolean {
  if (!isTaskChatItem(item)) return false;
  // Old hosts queued one internal review per workspace. Keep the original audit
  // available, but do not render maintenance as a question from the user.
  if (item.kind === "user_message" && isPrivateReviewSender(item.sender?.id)) return false;
  // Only suppress a typed report from an agent reporting directly to this lead. Completion,
  // permission, and error records are not ordinary report bubbles.
  if (item.kind !== "tool_call" || item.payload.source !== "agent") return true;
  if (isRoutineDelegation(item.payload.data)) return false;
  const message = item.payload.data.agentMessage;
  if (message?.event !== "message") return true;
  if (isPrivateReviewSender(message.sender.id)) return false;
  if (!internalReportSenderKeys) return true;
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
  /** User messages whose turn ended with a tool call or group open and stays as it ran. */
  unfoldedTurnHostIds?: ReadonlySet<string>;
  isTurnActive: boolean;
  activeTurnId?: string | null;
  hasPendingPermission?: boolean;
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

const NO_HOSTS: ReadonlySet<string> = new Set();

const NO_COLLAPSED_TURNS: StreamPresentation["turns"] = collapseTurns({
  tail: [],
  isLatestTurnOpen: false,
  expandedHostIds: NO_HOSTS,
  unfoldedHostIds: NO_HOSTS,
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

function resolveThoughtActivity(input: PresentationInput) {
  const latest = input.head.at(-1) ?? input.tail.at(-1);
  const thoughtTurn = latest?.kind === "thought" ? latest.turnId : undefined;
  const identified = thoughtTurn !== undefined && input.activeTurnId !== undefined;
  const replaced = identified && thoughtTurn !== input.activeTurnId;
  const active = input.isTurnActive && !replaced;
  const streaming = active && !input.hasPendingPermission;
  // Cache restore puts the former live head in history. A directory-only
  // completion still has to reach plugins before they project those rows.
  const retained = input.tail.at(-1);
  const cachedThinking = retained?.kind === "thought" && retained.status === "loading";
  const historyIsLatest = input.head.length === 0;
  const keepLatest = streaming && cachedThinking && historyIsLatest;
  return { active, streaming, activeHistoryThought: keepLatest ? retained : undefined };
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
  let historyThought: StreamItem | undefined;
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
  let collapsedUnfoldedHostIds: ReadonlySet<string> | undefined;
  let collapsed: TurnCollapse | undefined;

  function presentRows(item: StreamItem): StreamItem[] {
    if (isAgentToolCallItem(item)) {
      const message = getIncomingAgentMessage(item);
      if (message) {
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
      const legacy = item.payload.data.agentMessage;
      if (legacy) return [presentLegacyNotification(item, legacy)];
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
    if (
      !collapsed ||
      collapsedSource !== projection.tail ||
      collapsedIsLatestTurnOpen !== isLatestTurnOpen ||
      collapsedExpandedHostIds !== input.expandedTurnHostIds ||
      collapsedUnfoldedHostIds !== (input.unfoldedTurnHostIds ?? NO_HOSTS)
    ) {
      collapsed = collapseTurns({
        tail: projection.tail,
        isLatestTurnOpen,
        expandedHostIds: input.expandedTurnHostIds,
        unfoldedHostIds: input.unfoldedTurnHostIds ?? NO_HOSTS,
        getGroupedCalls: (itemId) => projection.groupsByHostId.get(itemId)?.run.calls,
        previousSummaryRowsByHostId:
          collapsed?.summaryRowsByHostId ?? NO_COLLAPSED_TURNS.summaryRowsByHostId,
      });
      collapsedSource = projection.tail;
      collapsedIsLatestTurnOpen = isLatestTurnOpen;
      collapsedExpandedHostIds = input.expandedTurnHostIds;
      collapsedUnfoldedHostIds = input.unfoldedTurnHostIds ?? NO_HOSTS;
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
      input.activeTurnId,
    );
    const { active, streaming, activeHistoryThought } = resolveThoughtActivity(input);
    const ordered = orderAvatarReactions(compactions.tail, compactions.head);
    const level: ToolCallDetailLevel = input.display === "full" ? "detailed" : "overview";
    // Retained history is not reprojected or regrouped on each live text update.
    if (
      historyThought !== activeHistoryThought ||
      historySource !== ordered.tail ||
      historyTransform !== input.transform ||
      historyServerId !== input.serverId ||
      historyInternalReportSenderKeys !== input.internalReportSenderKeys
    ) {
      historyRows = presentTimeline(
        finalizeActiveThoughts(ordered.tail, activeHistoryThought),
        input,
      );
      historyServerId = input.serverId;
      historyInternalReportSenderKeys = input.internalReportSenderKeys;
      historySource = ordered.tail;
      historyTransform = input.transform;
      historyThought = activeHistoryThought;
    }
    const head = presentTimeline(
      streaming ? ordered.head : finalizeActiveThoughts(ordered.head),
      input,
      "streaming",
    );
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
      isTurnActive: active,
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
