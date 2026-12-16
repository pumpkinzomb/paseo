import { useArchiveLead } from "@/hooks/use-archive-lead";
import { useRef } from "react";
import { useHostRuntimeClient, useHostRuntimeIsConnected } from "@/runtime/host-runtime";
import { useActiveWorkspaceSelection } from "@/stores/navigation-active-workspace-store";
import {
  collectAllTabs,
  findPaneContainingTab,
  useWorkspaceLayoutStore,
} from "@/stores/workspace-layout-store";
import { buildWorkspaceTabPersistenceKey } from "@/workspace-tabs/model";
import { useWorkspaceAgentSessionActions } from "@/screens/workspace/use-workspace-agent-session-actions";
import { useWorkspaceTabMenuLabels } from "@/screens/workspace/workspace-tab-context-menu";
import { buildLeadSessionFallbackMenu } from "@/screens/workspace/workspace-tab-menu";
import { useDesktopAgentTabMenu } from "@/screens/workspace/workspace-agent-tab-menu-registry";

export function useSidebarLeadTabMenu({
  serverId,
  workspaceId,
  agentId,
  removeSession,
}: {
  serverId: string;
  workspaceId: string;
  agentId: string;
  removeSession?: () => Promise<void>;
}) {
  const active = useActiveWorkspaceSelection();
  const activeRef = useRef(active);
  activeRef.current = active;
  const key = buildWorkspaceTabPersistenceKey({ serverId, workspaceId });
  const paneId = useWorkspaceLayoutStore(
    (state) => (key ? state.layoutByWorkspace[key]?.focusedPaneId : undefined) ?? undefined,
  );
  const connected = useHostRuntimeIsConnected(serverId);
  const client = useHostRuntimeClient(serverId);
  const archiveLead = useArchiveLead(serverId, agentId, workspaceId);
  const labels = useWorkspaceTabMenuLabels();
  const session = useWorkspaceAgentSessionActions(serverId, client, connected);
  const isActiveWorkspace = () =>
    activeRef.current?.serverId === serverId && activeRef.current.workspaceId === workspaceId;
  const source = useDesktopAgentTabMenu({
    serverId,
    workspaceId,
    agentId,
    paneId: isActiveWorkspace() ? paneId : undefined,
  });
  const menuTestIDBase = `sidebar-lead-context-menu-${serverId}:${agentId}`;
  const entries =
    source?.menu.entries ??
    buildLeadSessionFallbackMenu({
      agentId,
      menuTestIDBase,
      labels,
      onCopyResumeCommand: session.handleCopyResumeCommand,
      onCopyAgentId: session.handleCopyAgentId,
      onReloadAgent: session.handleReloadAgent,
      onArchiveAgent: archiveLead,
      onDeleteAgent: removeSession,
    });
  return {
    menuTestIDBase,
    entries: entries.map((entry) => {
      if (entry.kind !== "item") return entry;
      return Object.assign({}, entry, {
        testID:
          entry.key === "delete-agent"
            ? `sidebar-lead-delete-session-${serverId}:${agentId}`
            : `${menuTestIDBase}-${entry.key}`,
        onSelect: () => {
          if (!source) {
            if (!entry.disabled) entry.onSelect();
            return;
          }
          const layout = key
            ? useWorkspaceLayoutStore.getState().layoutByWorkspace[key]
            : undefined;
          if (!layout || !isActiveWorkspace() || layout.focusedPaneId !== paneId) return;
          const fresh = source.getSnapshot();
          if (!fresh || fresh.tabId !== source.menu.tabId) return;
          if (findPaneContainingTab(layout.root, fresh.tabId)?.id !== paneId) return;
          if (
            !collectAllTabs(layout.root).some(
              (tab) =>
                tab.tabId === fresh.tabId &&
                tab.target.kind === "agent" &&
                tab.target.agentId === agentId,
            )
          )
            return;
          const action = fresh.entries.find((candidate) => candidate.key === entry.key);
          if (action?.kind === "item" && !action.disabled) action.onSelect();
        },
      });
    }),
  };
}
