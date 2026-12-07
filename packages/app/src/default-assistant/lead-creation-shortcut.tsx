import { useCallback, useState } from "react";
import { useKeyboardActionHandler } from "@/hooks/use-keyboard-action-handler";
import { getHostRuntimeStore } from "@/runtime/host-runtime";
import { useWorkspace } from "@/stores/session-store-hooks";
import { LeadCreationSheet } from "./lead-creation-sheet";
import type { LeadCreationTarget } from "./lead-creation";

const ACTIONS = ["workspace.lead.new"] as const;

interface WorkspaceLeadShortcutProps {
  active: boolean;
  serverId: string;
  workspaceId: string;
}

export function WorkspaceLeadShortcut({
  active,
  serverId,
  workspaceId,
}: WorkspaceLeadShortcutProps) {
  return active ? (
    <FocusedWorkspaceLeadShortcut
      key={`${serverId}:${workspaceId}`}
      serverId={serverId}
      workspaceId={workspaceId}
    />
  ) : null;
}

function FocusedWorkspaceLeadShortcut({
  serverId,
  workspaceId,
}: Omit<WorkspaceLeadShortcutProps, "active">) {
  const workspace = useWorkspace(serverId, workspaceId);
  const [target, setTarget] = useState<LeadCreationTarget | null>(null);
  const close = useCallback(() => setTarget(null), []);
  useKeyboardActionHandler({
    handlerId: `workspace-lead:${serverId}:${workspaceId}`,
    actions: ACTIONS,
    enabled: Boolean(workspace) && !target,
    priority: 10,
    handle: () => {
      if (!workspace) return false;
      const host = getHostRuntimeStore()
        .getHosts()
        .find((entry) => entry.serverId === serverId);
      setTarget({
        serverId,
        hostLabel: host?.label ?? serverId,
        workspaceId,
        workspaceLabel: workspace.title ?? workspace.name,
        cwd: workspace.workspaceDirectory,
      });
      return true;
    },
  });
  return target?.serverId === serverId && target.workspaceId === workspaceId ? (
    <LeadCreationSheet target={target} onClose={close} />
  ) : null;
}
