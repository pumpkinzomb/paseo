import { View } from "react-native";
import { StyleSheet } from "react-native-unistyles";
import { ProjectLeadsTrack } from "@/project-leads/track";
import { SessionCoordinationRoleButton } from "@/project-leads/session-coordination-role-button";
import type { AgentAddress } from "@getpaseo/protocol/addresses";
import { isAgentBusy, isAgentTurnRunning } from "@getpaseo/protocol/agent-state-bucket";
import { memo, useCallback, useMemo, useRef, type ReactElement } from "react";
import { BackgroundWorkTrack, createHostBackgroundWorkModel } from "@/background-work";
import { WorkspaceDiffStatPill } from "@/composer/diff-stat-pill";
import { AgentTaskList } from "@/composer/task-list";
import { ComposerTrackBar } from "@/composer/tracks";
import { useIsCompactFormFactor } from "@/constants/layout";
import { usePaneContext } from "@/panels/pane-context";
import { useSettings } from "@/hooks/use-settings";
import { PluginComposerPillItems, PluginComposerPills } from "@/plugins";
import { AgentHeartbeatsTrack } from "@/schedules/agent-heartbeats-track";
import { selectAgentTurnPresentation, useSessionStore } from "@/stores/session-store";
import {
  useArchiveFinishedSubagents,
  useArchiveSubagent,
  useDetachSubagent,
  useSubagentSheetTab,
  useSubagentsForParent,
} from "@/subagents";
import { ParentAgentPill } from "@/subagents/parent";
import { SubagentsTrack } from "@/subagents/track";
import { isInOtherWorkspace } from "@/subagents/workspace-meta";
import type { TodoEntry } from "@/types/stream";
import { navigateToAgent } from "@/utils/navigate-to-agent";
import { buildWorkspaceTabPersistenceKey, type WorkspaceTabTarget } from "@/workspace-tabs/model";
import { openPreferredWorkspaceTarget } from "@/workspace-tabs/open-beside";
import { openComposerChanges } from "@/workspace-tabs/open-supporting-view";

interface AgentTrackScope {
  serverId: string;
  workspaceId: string;
  agentId: string;
}

/** The roster belongs to the parent conversation, even when a sheet has no composer. */
export function AgentSubagentsTrack({
  serverId,
  workspaceId,
  agentId,
  readOnly = false,
}: AgentTrackScope & { readOnly?: boolean }): ReactElement | null {
  const subagentRows = useSubagentsForParent({ serverId, parentAgentId: agentId });
  const archiveFinishedSubagents = useArchiveFinishedSubagents({
    serverId,
    parentAgentId: agentId,
    rows: subagentRows,
  });
  const { tabId } = usePaneContext();
  const openInSidePane = useSettings((settings) => settings.openInSidePane);
  const workspaceKey = buildWorkspaceTabPersistenceKey({ serverId, workspaceId });
  const canDetachSubagents = useSessionStore(
    (state) => state.sessions[serverId]?.serverInfo?.features?.agentDetach === true,
  );
  const archiveSubagent = useArchiveSubagent();
  const detachSubagent = useDetachSubagent();
  const openSubagentTarget = useCallback(
    (target: WorkspaceTabTarget) => {
      openPreferredWorkspaceTarget({
        workspaceKey,
        target,
        source: "subagents",
        preferences: openInSidePane,
        parentTabId: tabId,
      });
    },
    [openInSidePane, tabId, workspaceKey],
  );
  const handleOpenSubagent = useCallback(
    ({ serverId: targetServerId, agentId: subagentId }: AgentAddress) => {
      const session = useSessionStore.getState().sessions[targetServerId];
      const agent = session?.agents.get(subagentId) ?? session?.agentDetails.get(subagentId);
      // A subagent in another workspace lives in that workspace's tabs.
      if (
        isInOtherWorkspace({
          serverId,
          workspaceId,
          rowServerId: targetServerId,
          rowWorkspaceId: agent?.workspaceId,
        })
      ) {
        navigateToAgent({ serverId: targetServerId, agentId: subagentId });
        return;
      }
      openSubagentTarget({ kind: "agent", agentId: subagentId });
    },
    [openSubagentTarget, serverId, workspaceId],
  );
  const handleOpenProviderSubagent = useCallback(
    (ownerAgentId: string, subagentId: string) => {
      openSubagentTarget({
        kind: "provider_subagent",
        parentAgentId: ownerAgentId,
        subagentId,
      });
    },
    [openSubagentTarget],
  );
  const sheetTabFor = useSubagentSheetTab(workspaceKey, tabId);
  const roster = (
    <SubagentsTrack
      serverId={serverId}
      workspaceId={workspaceId}
      rows={subagentRows}
      showName={readOnly}
      onOpenSubagent={handleOpenSubagent}
      onOpenProviderSubagent={handleOpenProviderSubagent}
      sheetTabFor={sheetTabFor}
      onArchiveSubagent={readOnly ? undefined : archiveSubagent}
      onArchiveFinished={readOnly ? undefined : archiveFinishedSubagents.archiveFinished}
      archiveFinishedStatus={readOnly ? undefined : archiveFinishedSubagents.status}
      onDetachSubagent={!readOnly && canDetachSubagents ? detachSubagent : undefined}
    />
  );
  if (!readOnly) return roster;
  return subagentRows.length > 0 ? <View style={styles.previewRoster}>{roster}</View> : null;
}

/** The active pane's context as a row of pills above the composer. */
export const AgentTracks = memo(function AgentTracks({
  serverId,
  workspaceId,
  agentId,
  parentAgentId,
}: AgentTrackScope & { parentAgentId: string | null }): ReactElement {
  const tasks = useSessionStore((state): TodoEntry[] | undefined =>
    state.sessions[serverId]?.agentTasks.get(agentId),
  );
  const backgroundWorkSummary = useSessionStore((state) => {
    const session = state.sessions[serverId];
    const agent = session?.agents.get(agentId) ?? session?.agentDetails.get(agentId);
    return agent?.backgroundWork;
  });
  // The same turn state the tab reads, so a follow-up being sent turns both marks to running.
  const backgroundWorkBucket = useSessionStore((state) => {
    const session = state.sessions[serverId];
    const agent = session?.agents.get(agentId) ?? session?.agentDetails.get(agentId);
    const turnRunning =
      selectAgentTurnPresentation(session, agentId).isActive ||
      isAgentTurnRunning({ status: agent?.status });
    if (turnRunning) return "running";
    return agent && isAgentBusy(agent) ? "waiting" : null;
  });
  const backgroundModel = useMemo(
    () => createHostBackgroundWorkModel(serverId, agentId),
    [serverId, agentId],
  );
  const isCompact = useIsCompactFormFactor();
  const openInSidePane = useSettings((settings) => settings.openInSidePane);
  const workspaceKey = buildWorkspaceTabPersistenceKey({ serverId, workspaceId });
  const trackViewportRef = useRef<View | null>(null);
  const handleOpenChanges = useCallback(() => {
    if (!workspaceKey) {
      return;
    }
    openComposerChanges({
      isCompact,
      workspaceKey,
      preferences: openInSidePane,
    });
  }, [isCompact, openInSidePane, workspaceKey]);

  return (
    <ComposerTrackBar trackViewportRef={trackViewportRef}>
      <BackgroundWorkTrack
        model={backgroundModel}
        summary={backgroundWorkSummary}
        bucket={backgroundWorkBucket}
      />
      <AgentHeartbeatsTrack serverId={serverId} agentId={agentId} />
      {parentAgentId ? <ParentAgentPill serverId={serverId} parentAgentId={parentAgentId} /> : null}
      <ProjectLeadsTrack serverId={serverId} agentId={agentId} />
      <SessionCoordinationRoleButton serverId={serverId} agentId={agentId} />
      <AgentTaskList tasks={tasks} />
      <AgentSubagentsTrack serverId={serverId} workspaceId={workspaceId} agentId={agentId} />
      <PluginComposerPillItems
        serverId={serverId}
        workspaceId={workspaceId}
        agentId={agentId}
        fallbackAnchorRef={trackViewportRef}
      />
      <PluginComposerPills
        serverId={serverId}
        workspaceId={workspaceId}
        agentId={agentId}
        compact={isCompact}
      />
      <WorkspaceDiffStatPill
        serverId={serverId}
        workspaceId={workspaceId}
        onPress={handleOpenChanges}
      />
    </ComposerTrackBar>
  );
});

const styles = StyleSheet.create((theme) => ({
  previewRoster: {
    alignItems: "flex-start",
    paddingHorizontal: theme.spacing[3],
    paddingVertical: theme.spacing[1],
  },
}));
