import {
  collectAllPanes,
  collectAllTabs,
  type WorkspaceLayout,
} from "@/stores/workspace-layout-actions";
import type { AvatarAgent } from "./model";

/** Existing workspace panes supply context; another host/workspace's last agent never does. */
export function preferredAvatarConversation(layout: WorkspaceLayout | undefined): string | null {
  if (!layout) return null;
  const tabs = new Map(collectAllTabs(layout.root).map((tab) => [tab.tabId, tab]));
  const panes = collectAllPanes(layout.root).filter((pane) => !pane.hidden);
  const agentInPane = (tabId: string | null) => {
    const target = tabId ? tabs.get(tabId)?.target : undefined;
    return target?.kind === "agent" ? target.agentId : null;
  };
  const focused = panes.find((pane) => pane.id === layout.focusedPaneId);
  const current = agentInPane(focused?.focusedTabId ?? null);
  if (current) return current;
  const visible = new Set(
    panes.flatMap((pane) => {
      const id = agentInPane(pane.focusedTabId);
      return id ? [id] : [];
    }),
  );
  return visible.size === 1 ? [...visible][0] : null;
}

export function avatarConversationOptions(input: {
  serverId: string;
  workspaceId: string;
  agents: Iterable<AvatarAgent>;
  observed?: AvatarAgent;
  validatedLogicalAnchor: boolean;
}) {
  const candidates = new Map<string, AvatarAgent>();
  const belongs = (agent: AvatarAgent) =>
    agent.serverId === input.serverId &&
    agent.workspaceId === input.workspaceId &&
    !agent.background;
  for (const agent of input.agents) {
    if (belongs(agent) && !agent.archivedAt) candidates.set(agent.id, agent);
  }
  const observed = input.observed;
  // An archived provider anchor can still be the open tab of a live logical conversation.
  // Only authoritative conversation validation admits it, never a generic history lookup.
  if (observed && belongs(observed) && (!observed.archivedAt || input.validatedLogicalAnchor))
    candidates.set(observed.id, observed);
  return [...candidates.values()].map((agent) => ({
    id: agent.id,
    value: agent.id,
    label: agent.title ? `${agent.title} · ${agent.id.slice(-6)}` : agent.id,
  }));
}
