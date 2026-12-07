import { useCallback, useState } from "react";
import { useActionHandler } from "@/actions";
import { getHostRuntimeStore } from "@/runtime/host-runtime";
import { useWorkspace } from "@/stores/session-store-hooks";
import { LeadCreationSheet } from "./lead-creation-sheet";
import type { LeadCreationTarget } from "./lead-creation";

const LEAD_ACTION = "paseo/workspace.lead.new";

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
  const open = useCallback(() => {
    if (!workspace) return { handled: false } as const;
    const host = getHostRuntimeStore().getHosts().find((entry) => entry.serverId === serverId);
    setTarget({
      serverId,
      hostLabel: host?.label ?? serverId,
      workspaceId,
      workspaceLabel: workspace.title ?? workspace.name,
      cwd: workspace.workspaceDirectory,
    });
  }, [serverId, workspace, workspaceId]);
  useActionHandler(LEAD_ACTION, open, { enabled: Boolean(workspace) && !target });
  return target?.serverId === serverId && target.workspaceId === workspaceId ? (
    <LeadCreationSheet target={target} onClose={close} />
  ) : null;
}
