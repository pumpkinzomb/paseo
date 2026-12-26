import { retiredDelegatedTask as isRetiredDelegatedTask } from "@/components/sidebar/task-lifecycle";
import Archive from "lucide-react-native/icons/archive";
import Trash2 from "lucide-react-native/icons/trash";
import { ToolbarButton } from "@/components/ui/pane-content-toolbar";
import { DensityIcon } from "@/components/ui/density-icon";
import { useDeleteWorkspaceSessions } from "@/hooks/use-delete-workspace-sessions";
import { useDeleteSessionRecord } from "@/hooks/use-delete-session-record";
import {
  ContextMenu,
  ContextMenuContent,
  ContextMenuItem,
  ContextMenuTrigger,
} from "@/components/ui/context-menu";
import { usePendingArchiveAgentIds } from "@/hooks/use-archive-agent";
import { useArchiveSubagent } from "@/subagents";
import { WorkspaceTabContextMenuContent } from "@/screens/workspace/workspace-tab-context-menu";
import { useSidebarLeadTabMenu } from "./use-sidebar-lead-tab-menu";
import { openWorkspaceTargetAtLocation } from "@/workspace-tabs/open-beside";
import { navigateToWorkspace } from "@/stores/navigation-active-workspace-store";
import { useCallback, useMemo, type ComponentProps, type ReactNode } from "react";
import { Text, View } from "react-native";
import { StyleSheet } from "react-native-unistyles";
import { useTranslation } from "react-i18next";
import { useShallow } from "zustand/shallow";
import type { AssistantConversation } from "@getpaseo/protocol/messages";
import { getParentAddressFromLabels } from "@getpaseo/protocol/agent-labels";
import {
  useSessionStore,
  selectAgentTurnPresentation,
  type Agent,
  type WorkspaceDescriptor,
} from "@/stores/session-store";
import {
  selectLeadWork,
  selectRoomPromotedLeads,
  type LeadWorkIdentity,
} from "@/default-assistant/room-leads";
import { useRoomLeads } from "@/default-assistant/use-room-leads";
import { navigateAssistantConversation } from "@/default-assistant/conversation-navigation";
import { useAgentDescriptor } from "@/agent-presentation";
import { PressHighlight } from "@/components/ui/press-highlight";
import { StatusIcon } from "@/components/status-icon";
import { StatusRing } from "@/components/status-ring";
import { sidebarMetrics, SIDEBAR_NESTING } from "./sidebar-metrics";
import { TreeChevron } from "@/components/tree-primitives";
import {
  useWorkspaceLayoutStore,
  collectAllTabs,
  findPaneById,
} from "@/stores/workspace-layout-store";
import { buildWorkspaceTabPersistenceKey } from "@/workspace-tabs/model";
import { useActiveWorkspaceSelection } from "@/stores/navigation-active-workspace-store";
import { useSidebarCollapsedSectionsStore } from "@/stores/sidebar-collapsed-sections-store";
import {
  aggregateSidebarStateBuckets,
  deriveSidebarStateBucket,
} from "@/utils/sidebar-agent-state";
import { navigateToAgent } from "@/utils/navigate-to-agent";
import { SidebarSubSessionGroup } from "./sidebar-sub-session-group";
import { useSidebarRoomWork } from "./sidebar-room-work-context";
import { SidebarOwnershipReviewRow } from "./sidebar-ownership-review-row";
import { partitionRoomWork, leadCollapseKey } from "./sidebar-sub-sessions";
import type {
  SidebarWorkspaceEntry,
  SidebarWorkspacePlacement,
} from "@/hooks/use-sidebar-workspaces-list";

type Archived = NonNullable<WorkspaceDescriptor["archivedSubSessions"]>[number];
const EMPTY_ARCHIVED: readonly Archived[] = [];
const EMPTY_PLACEMENTS: readonly SidebarWorkspacePlacement[] = [];
const EMPTY_ENTRIES = new Map<string, SidebarWorkspaceEntry>();
const noRow = () => null;

type SidebarLeadTarget =
  | { kind: "conversation"; conversation: AssistantConversation }
  | { kind: "promoted"; agent: Agent; identity: LeadWorkIdentity };

function sidebarLeadIdentity(target: SidebarLeadTarget): LeadWorkIdentity {
  return target.kind === "conversation" ? target.conversation : target.identity;
}

function promotedSidebarLead(agent: Agent): SidebarLeadTarget {
  return {
    kind: "promoted",
    agent,
    identity: { logicalId: `promoted:${agent.id}`, segments: [{ agentId: agent.id }] },
  };
}

function useOrderedLeads(
  serverId: string,
  workspaceId: string,
  query: ReturnType<typeof useRoomLeads>,
) {
  const key = buildWorkspaceTabPersistenceKey({ serverId, workspaceId });
  const layout = useWorkspaceLayoutStore((state) =>
    key ? state.layoutByWorkspace[key] : undefined,
  );
  const order = layout
    ? collectAllTabs(layout.root).map((tab) =>
        tab.target.kind === "agent" ? tab.target.agentId : "",
      )
    : [];
  return [...(query.data ?? [])].sort((a, b) => {
    const ai = order.indexOf(a.segments[0]!.agentId),
      bi = order.indexOf(b.segments[0]!.agentId);
    return (ai < 0 ? Infinity : ai) - (bi < 0 ? Infinity : bi);
  });
}

export function SidebarRoomLeads({
  leadsOnly = false,
  serverId,
  workspaceId,
  parentName = "",
  archivedSubSessions = EMPTY_ARCHIVED,
}: {
  serverId: string;
  workspaceId: string;
  leadsOnly?: boolean;
  parentName?: string;
  archivedSubSessions?: readonly Archived[];
}) {
  const promotedLeads = useSessionStore(
    useShallow((state) => {
      const session = state.sessions[serverId];
      if (!session) return [];
      const roster = new Map([...session.agentDetails, ...session.agents]);
      return selectRoomPromotedLeads([...roster.values()], serverId, workspaceId);
    }),
  );
  const promotedIds = useMemo(() => new Set(promotedLeads.map((lead) => lead.id)), [promotedLeads]);
  const query = useRoomLeads(serverId, workspaceId);
  const roomWork = useSidebarRoomWork(`${serverId}:${workspaceId}`);
  const placements = roomWork?.subSessions ?? EMPTY_PLACEMENTS;
  const entries = roomWork?.workspaceEntriesByKey ?? EMPTY_ENTRIES;
  const renderRow = roomWork?.renderRow ?? noRow;
  const leads = useOrderedLeads(serverId, workspaceId, query);
  const canonicalIds = new Set(
    leads.flatMap((lead) => lead.segments.map((segment) => segment.agentId)),
  );
  const targets: SidebarLeadTarget[] = [
    ...leads.map((conversation) => ({ kind: "conversation" as const, conversation })),
    ...promotedLeads.filter((agent) => !canonicalIds.has(agent.id)).map(promotedSidebarLead),
  ];
  const assistantTree =
    query.available ||
    promotedLeads.length > 0 ||
    placements.some(
      (item) => entries.get(item.workspaceKey)?.leadAssociation?.roomWorkspaceId === workspaceId,
    ) ||
    archivedSubSessions.some((item) => item.leadAssociation?.roomWorkspaceId === workspaceId);
  const evidenceIds = useSessionStore(
    useShallow((state) => {
      if (!assistantTree || placements.length === 0) return [];
      const session = state.sessions[serverId],
        ids = new Set(placements.map((item) => item.workspaceId)),
        found = new Set<string>();
      for (const agents of [session?.agents, session?.agentDetails])
        for (const agent of agents?.values() ?? [])
          if (!agent.background && agent.workspaceId && ids.has(agent.workspaceId))
            found.add(agent.workspaceId);
      return [...found];
    }),
  );
  const retiredDirectoryIds = useSessionStore(
    useShallow((state) => {
      const ids: string[] = [];
      for (const workspace of state.sessions[serverId]?.workspaces.values() ?? []) {
        if (isRetiredDelegatedTask(workspace, serverId, workspace.id, workspaceId))
          ids.push(workspace.id);
        for (const item of workspace.archivedSubSessions ?? [])
          if (
            isRetiredDelegatedTask(
              item,
              serverId,
              item.workspaceId,
              workspaceId,
              state.sessions[serverId]?.workspaces.get(item.workspaceId),
            )
          )
            ids.push(item.workspaceId);
      }
      return ids;
    }),
  );
  const directorySourceIds = useSessionStore(
    useShallow((state) => {
      if (!assistantTree) return [];
      const workspaces = state.sessions[serverId]?.workspaces;
      return placements
        .filter((item) => workspaces?.get(item.workspaceId)?.workspacePurpose === "source")
        .map((item) => item.workspaceId);
    }),
  );
  const workspaceWork = placements
    .filter((item) => {
      const entry = entries.get(item.workspaceKey);
      // A placement may outlive its row while sidebar filters or directory data change.
      if (!entry) return false;
      const official =
        useSessionStore.getState().sessions[serverId]?.workspaces.get(item.workspaceId) ?? entry;
      if (
        retiredDirectoryIds.includes(item.workspaceId) ||
        (official && isRetiredDelegatedTask(official, serverId, item.workspaceId, workspaceId))
      )
        return false;
      if (
        assistantTree &&
        (entry.workspacePurpose === "source" || directorySourceIds.includes(item.workspaceId))
      )
        return false;
      return (
        !assistantTree ||
        entry?.sessionCount !== 0 ||
        entry.workspacePurpose === "planned" ||
        !entry.workspacePurpose ||
        evidenceIds.includes(item.workspaceId)
      );
    })
    .map((placement) => ({
      placement,
      creatorAgent: entries.get(placement.workspaceKey)?.creatorAgent,
      leadAssociation: entries.get(placement.workspaceKey)?.leadAssociation,
    }));
  const delegatedWork = workspaceWork;
  const unclassified = assistantTree
    ? delegatedWork.filter((item) => {
        const entry = entries.get(item.placement.workspaceKey);
        return (
          !(entry?.sessionCount ?? 0) &&
          !evidenceIds.includes(item.placement.workspaceId) &&
          !(entry?.workspacePurpose === "planned" && entry.sessionCount === 0)
        );
      })
    : [];
  const partition = partitionRoomWork(
    serverId,
    targets.map(sidebarLeadIdentity),
    delegatedWork.filter((item) => !unclassified.includes(item)),
    workspaceId,
  );
  const recoveryItems = [...partition.unassigned, ...unclassified];
  const renderRoomRow = useCallback(
    (placement: SidebarWorkspacePlacement, ownershipUnresolved = false) => {
      const entry = entries.get(placement.workspaceKey);
      return assistantTree &&
        entry &&
        !(entry.sessionCount ?? 0) &&
        !evidenceIds.includes(entry.workspaceId) ? (
        <RoomWorkspaceRow
          key={placement.workspaceKey}
          entry={entry}
          roomWorkspaceId={workspaceId}
          ownershipUnresolved={ownershipUnresolved}
        />
      ) : (
        renderRow(placement)
      );
    },
    [assistantTree, entries, evidenceIds, workspaceId, renderRow],
  );
  const { refetch } = query;
  const retry = useCallback(() => {
    void refetch();
  }, [refetch]);
  // The assistant room sidebar only classifies current work. Archived
  // records remain in the Archive surface, with their persisted association.
  // A missing historical worker ID is not evidence of a missing lead.
  const recoveryRows = assistantTree
    ? recoveryItems.flatMap(({ placement }) => {
        const row = renderRoomRow(placement, true);
        if (row == null || typeof row === "boolean" || row === "") return [];
        return (
          <SidebarOwnershipReviewRow key={placement.workspaceKey} id={placement.workspaceKey}>
            {row}
          </SidebarOwnershipReviewRow>
        );
      })
    : [];
  const legacyRecovery =
    partition.unassigned.length > 0 || archivedSubSessions.length > 0 ? (
      <SidebarSubSessionGroup
        serverId={serverId}
        parentKey={`${serverId}:${workspaceId}`}
        parentName={parentName}
        subSessions={partition.unassigned.map((item) => item.placement)}
        archivedSubSessions={archivedSubSessions}
        workspaceEntriesByKey={entries}
        renderRow={renderRow}
        strictWorkspaceScope
        allowBulkDeletion={false}
      />
    ) : null;
  const recovery = assistantTree
    ? recoveryRows.length > 0 && (
        <View testID={`sidebar-room-recovery-${serverId}:${workspaceId}`}>{recoveryRows}</View>
      )
    : legacyRecovery;
  return (
    <>
      <SidebarLeadGroup
        query={query}
        hasPromotedLeads={promotedLeads.length > 0}
        retry={retry}
        serverId={serverId}
        workspaceId={workspaceId}
      >
        {targets.map((target) => {
          const { logicalId } = sidebarLeadIdentity(target);
          return (
            <LeadRow
              key={logicalId}
              serverId={serverId}
              workspaceId={workspaceId}
              target={target}
              leadsOnly={leadsOnly}
              promotedIds={promotedIds}
              subSessions={(partition.byLead.get(logicalId) ?? []).map((item) => item.placement)}
              archivedSubSessions={archivedSubSessions}
              workspaceEntriesByKey={entries}
              renderRow={renderRoomRow}
            />
          );
        })}
      </SidebarLeadGroup>
      {!leadsOnly && recovery}
    </>
  );
}

function SidebarLeadGroup({
  query,
  hasPromotedLeads,
  retry,
  serverId,
  workspaceId,
  children,
}: {
  query: ReturnType<typeof useRoomLeads>;
  hasPromotedLeads: boolean;
  retry: () => void;
  serverId: string;
  workspaceId: string;
  children: ReactNode;
}) {
  if (!query.available && !hasPromotedLeads) return null;
  return (
    <View style={styles.group} testID={`sidebar-room-leads-${serverId}:${workspaceId}`}>
      {query.available ? <RoomLeadLoadState query={query} retry={retry} /> : null}
      {children}
    </View>
  );
}

function RoomLeadLoadState({
  query,
  retry,
}: {
  query: ReturnType<typeof useRoomLeads>;
  retry: () => void;
}) {
  const { t } = useTranslation();
  return (
    <>
      {query.isError ? (
        <>
          <Text style={styles.name}>{query.error.message}</Text>
          <PressHighlight onPress={retry}>
            <Text style={styles.name}>{t("common.actions.retry")}</Text>
          </PressHighlight>
        </>
      ) : null}
      {!query.connected && !query.data ? (
        <Text style={styles.name}>{t("workspace.terminal.hostDisconnected")}</Text>
      ) : null}
      {query.connected && query.isPending ? (
        <Text style={styles.name}>{t("common.loading")}</Text>
      ) : null}
    </>
  );
}

function RoomWorkspaceRow({
  entry,
  roomWorkspaceId,
  ownershipUnresolved,
}: {
  entry: SidebarWorkspaceEntry;
  roomWorkspaceId: string;
  ownershipUnresolved: boolean;
}) {
  const { t } = useTranslation();
  const open = useCallback(() => {
    openWorkspaceTargetAtLocation({
      workspaceKey: entry.workspaceKey,
      target: { kind: "files" },
      location: "main",
    });
    navigateToWorkspace({ serverId: entry.serverId, workspaceId: entry.workspaceId });
  }, [entry.workspaceKey, entry.serverId, entry.workspaceId]);
  const options = useMemo(
    () => ({
      historyScope: {
        roomWorkspaceId,
        leadAssociation: entry.leadAssociation,
        itemKind: "planned" as const,
      },
    }),
    [roomWorkspaceId, entry.leadAssociation],
  );
  const deletion = useDeleteWorkspaceSessions(
    entry.serverId,
    entry.workspaceId,
    undefined,
    options,
  );
  return (
    <View style={styles.row}>
      <PressHighlight
        style={styles.title}
        onPress={open}
        accessibilityRole="button"
        testID={`sidebar-room-workspace-${entry.workspaceId}`}
      >
        <Text style={styles.name} numberOfLines={1}>
          {entry.name}
        </Text>
        {!ownershipUnresolved ? (
          <Text style={styles.count}>
            {t(
              entry.workspacePurpose === "planned" && entry.sessionCount === 0
                ? "sidebar.workspace.subSessions.notStarted"
                : "sidebar.workspace.subSessions.needsReview",
            )}
          </Text>
        ) : null}
      </PressHighlight>
      {entry.workspacePurpose === "planned" && entry.sessionCount === 0 && deletion.remove ? (
        <ToolbarButton
          label={t("workspaceSessionDeletion.historyMenu")}
          onPress={deletion.remove}
          disabled={deletion.pending}
          testID={`sidebar-planned-remove-${entry.workspaceId}`}
        >
          <DensityIcon icon={Trash2} size="sm" color="foregroundMuted" />
        </ToolbarButton>
      ) : null}
    </View>
  );
}

type WorkProps = Pick<
  ComponentProps<typeof SidebarSubSessionGroup>,
  "subSessions" | "archivedSubSessions" | "workspaceEntriesByKey" | "renderRow"
>;
function leadLocation(target: SidebarLeadTarget, workspaceId: string) {
  const agentWorkspaceId =
    target.kind === "promoted"
      ? target.agent.workspaceId
      : target.conversation.segments[0]?.workspaceId;
  const selectionWorkspaceId =
    target.kind === "promoted" ? (agentWorkspaceId ?? workspaceId) : workspaceId;
  return { agentWorkspaceId, selectionWorkspaceId };
}

function LeadRow({
  leadsOnly,
  serverId,
  workspaceId,
  target,
  promotedIds,
  subSessions: allSubSessions,
  archivedSubSessions: allArchivedSubSessions = EMPTY_ARCHIVED,
  workspaceEntriesByKey,
  renderRow,
}: {
  serverId: string;
  workspaceId: string;
  leadsOnly: boolean;
  target: SidebarLeadTarget;
  promotedIds: ReadonlySet<string>;
} & WorkProps) {
  const { t } = useTranslation();
  const identity = sidebarLeadIdentity(target);
  const conversation = target.kind === "conversation" ? target.conversation : undefined;
  const agentId = identity.segments[0]!.agentId;
  const { agentWorkspaceId, selectionWorkspaceId } = leadLocation(target, workspaceId);
  const removeSession = useDeleteSessionRecord(
    serverId,
    agentId,
    undefined,
    agentWorkspaceId ?? undefined,
  );
  const leadMenu = useSidebarLeadTabMenu({
    serverId,
    workspaceId: agentWorkspaceId ?? workspaceId,
    agentId,
    removeSession,
  });
  const descriptor = useAgentDescriptor({ kind: "agent", agentId }, { serverId, conversation });
  const collapseKey = leadCollapseKey(serverId, workspaceId, identity.logicalId);
  const collapsed = useSidebarCollapsedSectionsStore((state) =>
    state.collapsedWorkspaceGroupKeys.has(collapseKey),
  );
  const toggle = useCallback(
    () => useSidebarCollapsedSectionsStore.getState().toggleWorkspaceGroupCollapsed(collapseKey),
    [collapseKey],
  );
  const key = buildWorkspaceTabPersistenceKey({ serverId, workspaceId: selectionWorkspaceId });
  const activeWorkspace = useActiveWorkspaceSelection();
  const tabSelected = useWorkspaceLayoutStore((state) => {
    const layout = key ? state.layoutByWorkspace[key] : undefined;
    const pane = layout ? findPaneById(layout.root, layout.focusedPaneId) : null;
    return (layout ? collectAllTabs(layout.root) : []).some(
      (tab) =>
        tab.tabId === pane?.focusedTabId &&
        tab.target.kind === "agent" &&
        tab.target.agentId === agentId,
    );
  });
  const selected =
    tabSelected &&
    activeWorkspace?.serverId === serverId &&
    activeWorkspace?.workspaceId === selectionWorkspaceId;
  const open = useCallback(() => {
    if (conversation) {
      navigateAssistantConversation({ serverId, conversation });
      return;
    }
    navigateToAgent({ serverId, agentId, workspaceId: agentWorkspaceId, pin: true });
  }, [serverId, conversation, agentId, agentWorkspaceId]);
  const accessibilityState = useMemo(() => ({ selected }), [selected]);
  const expandedState = useMemo(() => ({ expanded: !collapsed }), [collapsed]);
  const associations = useMemo(
    () =>
      new Map(
        [...workspaceEntriesByKey.values()]
          .filter((item) => item.serverId === serverId && item.leadAssociation)
          .map((item) => [item.workspaceId, item.leadAssociation!]),
      ),
    [workspaceEntriesByKey, serverId],
  );
  const sourceWorkspaceIds = useMemo(
    () =>
      new Set(
        [...workspaceEntriesByKey.values()]
          .filter((item) => item.serverId === serverId && item.workspacePurpose === "source")
          .map((item) => item.workspaceId),
      ),
    [workspaceEntriesByKey, serverId],
  );
  const allChildren = useSessionStore(
    useShallow((state) =>
      selectLeadWork(state.sessions[serverId]?.agents.values() ?? [], serverId, identity, {
        roomWorkspaceId: workspaceId,
        associations,
        sourceWorkspaceIds,
      }),
    ),
  );
  const retiredInventoryIds = useSessionStore(
    useShallow((state) => {
      const ids: string[] = [];
      for (const entry of state.sessions[serverId]?.workspaces.values() ?? []) {
        if (isRetiredDelegatedTask(entry, serverId, entry.id, workspaceId)) ids.push(entry.id);
        for (const item of entry.archivedSubSessions ?? [])
          if (
            isRetiredDelegatedTask(
              item,
              serverId,
              item.workspaceId,
              workspaceId,
              state.sessions[serverId]?.workspaces.get(item.workspaceId),
            )
          )
            ids.push(item.workspaceId);
      }
      return ids;
    }),
  );
  const retiredWorkspaceIds = new Set([
    ...retiredInventoryIds,
    ...allArchivedSubSessions
      .filter((item) =>
        isRetiredDelegatedTask(
          item,
          serverId,
          item.workspaceId,
          workspaceId,
          useSessionStore.getState().sessions[serverId]?.workspaces.get(item.workspaceId) ??
            workspaceEntriesByKey.get(`${serverId}:${item.workspaceId}`),
        ),
      )
      .map((item) => item.workspaceId),
    ...[...workspaceEntriesByKey.values()]
      .filter(
        (item) =>
          item.serverId === serverId &&
          isRetiredDelegatedTask(
            item,
            serverId,
            item.workspaceId,
            workspaceId,
            useSessionStore.getState().sessions[serverId]?.workspaces.get(item.workspaceId) ??
              workspaceEntriesByKey.get(`${serverId}:${item.workspaceId}`),
          ),
      )
      .map((item) => item.workspaceId),
  ]);
  const subSessions = allSubSessions.filter((item) => !retiredWorkspaceIds.has(item.workspaceId));
  const children = allChildren.filter(
    (agent) =>
      !promotedIds.has(agent.id) &&
      (!agent.workspaceId || !retiredWorkspaceIds.has(agent.workspaceId)),
  );
  const buckets = useSessionStore(
    useShallow((state) =>
      children.map((agent) =>
        agent.archivedAt || (agent.workspaceId && retiredWorkspaceIds.has(agent.workspaceId))
          ? "done"
          : deriveSidebarStateBucket({
              status: selectAgentTurnPresentation(state.sessions[serverId], agent.id).isActive
                ? "running"
                : agent.status,
              backgroundWork: agent.backgroundWork,
              pendingPermissionCount: agent.pendingPermissions.length,
              requiresAttention: agent.requiresAttention,
              attentionReason: agent.attentionReason,
            }),
      ),
    ),
  );
  // A task folder and a session are different: a shared folder can contain several named
  // staff, and an individual's task folder can still be useful beside their conversation.
  // Preserve the existing workspace projection, but never let it consume explicit children.
  const representedWorkspaceIds = new Set(subSessions.map((item) => item.workspaceId));
  const leadAgentIds = new Set(identity.segments.map((lead) => lead.agentId));
  const namedChildren = new Set(
    children
      .filter((agent) => {
        const parent = getParentAddressFromLabels(agent.labels, serverId);
        return parent?.serverId === serverId && leadAgentIds.has(parent.agentId);
      })
      .map(({ id }) => id),
  );
  const direct = children.filter(
    (agent) =>
      namedChildren.has(agent.id) ||
      !agent.workspaceId ||
      !representedWorkspaceIds.has(agent.workspaceId),
  );
  const directWorkspaceIds = new Set(
    direct.flatMap((agent) => (agent.workspaceId ? [agent.workspaceId] : [])),
  );
  const directRows = (done: boolean) =>
    direct
      .filter((agent) => {
        // Idle, open nonarchived staff are waiting for work, not completed workspaces.
        if (agent.status === "idle" && namedChildren.has(agent.id)) return !done;
        return (buckets[children.indexOf(agent)] === "done") === done;
      })
      .map((agent) => (
        <LeadWorkRow key={agent.id} agent={agent} serverId={serverId} completed={done} />
      ));
  const delegatedBuckets = [
    ...buckets,
    ...subSessions.map(
      (item) => workspaceEntriesByKey.get(item.workspaceKey)?.statusBucket ?? "done",
    ),
  ];
  const workBucket = aggregateSidebarStateBuckets(delegatedBuckets);
  const count =
    direct.length + subSessions.filter((item) => !directWorkspaceIds.has(item.workspaceId)).length;
  return (
    <>
      <View style={[styles.row, selected && styles.selected]}>
        {!leadsOnly && (
          <PressHighlight
            onPress={toggle}
            accessibilityRole="button"
            accessibilityLabel={descriptor.label}
            accessibilityState={expandedState}
            aria-expanded={!collapsed}
            testID={`sidebar-lead-toggle-${serverId}:${agentId}`}
            style={styles.chevron}
          >
            <TreeChevron expanded={!collapsed} />
          </PressHighlight>
        )}
        <ContextMenu>
          <ContextMenuTrigger
            onPress={open}
            accessibilityRole="button"
            accessibilityLabel={descriptor.tooltip}
            accessibilityState={accessibilityState}
            aria-selected={selected}
            testID={`sidebar-lead-${serverId}:${agentId}`}
            style={styles.title}
          >
            {descriptor.statusBucket !== "done" ? (
              <View
                testID={`sidebar-lead-status-${agentId}:${descriptor.statusBucket ?? "loading"}`}
              >
                {descriptor.statusBucket === null ? (
                  <StatusRing />
                ) : (
                  <StatusIcon
                    standalone
                    statusBucket={descriptor.statusBucket}
                    backdrop="surfaceSidebar"
                  >
                    {null}
                  </StatusIcon>
                )}
              </View>
            ) : null}
            <Text style={styles.name} numberOfLines={1}>
              {descriptor.label}
            </Text>
          </ContextMenuTrigger>
          <WorkspaceTabContextMenuContent
            entries={leadMenu.entries}
            testID={leadMenu.menuTestIDBase}
          />
        </ContextMenu>
        {count ? (
          <View
            accessibilityLabel={t("sidebar.workspace.subSessions.delegatedCount", { count })}
            testID={`sidebar-lead-work-status-${agentId}:${workBucket}`}
            style={styles.workStatus}
          >
            <Text style={styles.count}>{count}</Text>
            {workBucket !== "done" ? (
              <StatusIcon standalone statusBucket={workBucket} backdrop="surfaceSidebar">
                {null}
              </StatusIcon>
            ) : null}
          </View>
        ) : null}
      </View>
      {!leadsOnly && !collapsed ? (
        <SidebarSubSessionGroup
          serverId={serverId}
          parentKey={`${serverId}:${workspaceId}`}
          groupKey={`${serverId}:${workspaceId}:lead:${identity.logicalId}`}
          parentName={descriptor.label}
          subSessions={subSessions}
          workspaceEntriesByKey={workspaceEntriesByKey}
          renderRow={renderRow}
          activeAgentRows={directRows(false)}
          doneAgentRows={directRows(true)}
          strictWorkspaceScope
          assistantSessionTree
        />
      ) : null}
    </>
  );
}

function LeadWorkRow({
  agent,
  serverId,
  completed,
}: {
  agent: Agent;
  serverId: string;
  completed: boolean;
}) {
  const { t } = useTranslation();
  const { id: agentId, workspaceId } = agent;
  const activeWorkspace = useActiveWorkspaceSelection();
  const key = workspaceId ? buildWorkspaceTabPersistenceKey({ serverId, workspaceId }) : null;
  const selected = useWorkspaceLayoutStore((state) => {
    if (
      !key ||
      activeWorkspace?.serverId !== serverId ||
      activeWorkspace?.workspaceId !== workspaceId
    )
      return false;
    const layout = state.layoutByWorkspace[key];
    const pane = layout ? findPaneById(layout.root, layout.focusedPaneId) : null;
    return (layout ? collectAllTabs(layout.root) : []).some(
      (tab) =>
        tab.tabId === pane?.focusedTabId &&
        tab.target.kind === "agent" &&
        tab.target.agentId === agentId,
    );
  });
  const archiveSubagent = useArchiveSubagent();
  const pendingArchive = usePendingArchiveAgentIds(serverId).has(agentId);
  const archive = useCallback(
    () => archiveSubagent({ serverId, agentId }),
    [archiveSubagent, serverId, agentId],
  );
  const remove = useDeleteSessionRecord(
    serverId,
    completed ? agentId : undefined,
    undefined,
    workspaceId ?? undefined,
  );
  const open = useCallback(
    () => navigateToAgent({ serverId, agentId, workspaceId, pin: true }),
    [serverId, agentId, workspaceId],
  );
  const label = agent.title || agentId;
  const canArchive = !agent.archivedAt;
  const deleteLabel = t("sessionRecordDeletion.title");
  const archiveLabel = t("subagents.archiveAction", { label });
  const accessibilityState = useMemo(() => ({ selected }), [selected]);
  return (
    <View style={[styles.row, selected && styles.selected]}>
      <ContextMenu>
        <ContextMenuTrigger
          onPress={open}
          accessibilityRole="button"
          accessibilityState={accessibilityState}
          aria-selected={selected}
          enabled={canArchive || Boolean(remove)}
          style={styles.title}
          testID={`sidebar-lead-work-${serverId}:${agentId}`}
        >
          <Text style={styles.name} numberOfLines={1}>
            {label}
          </Text>
        </ContextMenuTrigger>
        <ContextMenuContent testID={`sidebar-lead-work-menu-${serverId}:${agentId}`}>
          {canArchive ? (
            <ContextMenuItem disabled={pendingArchive} onSelect={archive}>
              {t("subagents.archiveTooltip")}
            </ContextMenuItem>
          ) : null}
          {remove ? (
            <ContextMenuItem
              destructive
              onSelect={remove}
              testID={`sidebar-lead-work-menu-delete-${serverId}:${agentId}`}
            >
              {deleteLabel}
            </ContextMenuItem>
          ) : null}
        </ContextMenuContent>
      </ContextMenu>
      {canArchive ? (
        <ToolbarButton
          label={archiveLabel}
          disabled={pendingArchive}
          onPress={archive}
          testID={`sidebar-lead-work-archive-${serverId}:${agentId}`}
        >
          <DensityIcon icon={Archive} size="sm" color="foregroundMuted" />
        </ToolbarButton>
      ) : null}
      {remove ? (
        <ToolbarButton
          label={t("sessionRecordDeletion.title")}
          onPress={remove}
          testID={`sidebar-lead-work-delete-${serverId}:${agent.id}`}
        >
          <DensityIcon icon={Trash2} size="sm" color="foregroundMuted" />
        </ToolbarButton>
      ) : null}
    </View>
  );
}

const styles = StyleSheet.create((theme) => {
  const metrics = sidebarMetrics(theme.fontSize.base);
  return {
    group: { paddingLeft: SIDEBAR_NESTING },
    row: {
      flexDirection: "row",
      alignItems: "center",
      gap: theme.spacing[2],
      minHeight: metrics.rowHeight,
      paddingHorizontal: theme.spacing[2],
      marginBottom: metrics.itemGap,
      borderRadius: theme.borderRadius.lg,
    },
    title: {
      flex: 1,
      minWidth: 0,
      flexDirection: "row",
      alignItems: "center",
      gap: theme.spacing[2],
      minHeight: metrics.rowHeight,
    },
    chevron: { justifyContent: "center", alignItems: "center", minHeight: metrics.rowHeight },
    selected: { backgroundColor: theme.colors.surfaceSidebarSelected },
    name: {
      flexShrink: 1,
      minWidth: 0,
      color: theme.colors.foreground,
      fontSize: theme.fontSize.base,
    },
    workStatus: {
      flexDirection: "row",
      alignItems: "center",
      gap: theme.spacing[1],
      flexShrink: 0,
    },
    count: { color: theme.colors.foregroundMuted, fontSize: theme.fontSize.sm },
  };
});
