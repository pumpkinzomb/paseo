import { getParentAddressFromLabels } from "@getpaseo/protocol/agent-labels";
import {
  isActiveProjectAgent,
  isIndependentLead,
  PROJECT_LEAD_LINKS_KEY,
  readProjectLeadIds,
  readRemoteProjectLeads,
  REMOTE_PROJECT_LEADS_KEY,
} from "@getpaseo/protocol/project-lead-links";
import type { PendingPermission } from "@/types/shared";

type Agent = Parameters<typeof isIndependentLead>[0] & {
  metadata?: Record<string, unknown>;
  title?: string | null;
  provider?: string;
};
interface Session<T> {
  client?: T | null;
  agents: ReadonlyMap<string, Agent>;
  agentDetails?: ReadonlyMap<string, Agent>;
  pendingPermissions: ReadonlyMap<string, PendingPermission>;
  workspaces?: ReadonlyMap<
    string,
    {
      projectId: string | null;
      parentWorkspaceId?: string;
      workspaceKind?: string;
      workspacePurpose?: string;
      archivingAt?: string | null;
      background?: boolean;
    }
  >;
}

const uuid = "[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}";
export function parseNativeOwnerCardReply(text: string) {
  const match = new RegExp("^(승인|거절|approve|deny) (" + uuid + ")$", "iu").exec(text.trim());
  if (!match) return null;
  return {
    requestId: match[2]!.toLowerCase(),
    behavior: (/^(?:승인|approve)$/iu.test(match[1]!) ? "allow" : "deny") as "allow" | "deny",
  };
}

export function nativeOnceAction(permission: PendingPermission, behavior: "allow" | "deny") {
  const request = permission.request;
  if (
    request.kind !== "tool" ||
    !(
      (request.name === "edit" && request.detail?.type === "edit") ||
      (request.name === "execute" && request.detail?.type === "shell")
    )
  )
    return undefined;
  const options = request.metadata?.options;
  if (!Array.isArray(options)) return undefined;
  const expectedKind = behavior === "allow" ? "allow_once" : "reject_once";
  const exact = options.filter(
    (option) =>
      option &&
      typeof option === "object" &&
      option.kind === expectedKind &&
      typeof option.optionId === "string",
  );
  return exact.length === 1
    ? request.actions?.find(
        (action) => action.behavior === behavior && action.id === exact[0].optionId,
      )
    : undefined;
}

export function selectNativeOwnerCards<T extends { isConnected: boolean }>(
  sourceHost: string,
  managerId: string,
  sessions: Record<string, Session<T> | undefined>,
) {
  const origin = sessions[sourceHost];
  const lookup = (session: Session<T> | undefined, id: string) =>
    session?.agents.get(id) ?? session?.agentDetails?.get(id);
  const manager = lookup(origin, managerId);
  if (!manager || !isActiveProjectAgent(manager)) return [];
  const roots = [
    {
      serverId: sourceHost,
      agentId: managerId,
      workspaceId: manager.workspaceId,
      title: manager.title,
    },
    ...readProjectLeadIds(manager.metadata?.[PROJECT_LEAD_LINKS_KEY]).map((agentId) => {
      const lead = lookup(origin, agentId);
      return { serverId: sourceHost, agentId, workspaceId: lead?.workspaceId, title: lead?.title };
    }),
    ...readRemoteProjectLeads(manager.metadata?.[REMOTE_PROJECT_LEADS_KEY]),
  ];
  const visible = (agent: Agent | undefined) =>
    agent && !agent.archivedAt && !agent.internal && !agent.background;
  const cards = new Map<
    string,
    {
      serverId: string;
      workspaceId: string;
      rootAgentId: string;
      rootWorkspaceId: string;
      title: string;
      client: T;
      permission: PendingPermission;
    }
  >();
  roots.forEach((root) => {
    const target = sessions[root.serverId];
    const lead = lookup(target, root.agentId);
    const rootWorkspaceId = root.workspaceId;
    if (
      !rootWorkspaceId ||
      !target?.client?.isConnected ||
      !lead ||
      lead.workspaceId !== rootWorkspaceId ||
      !isIndependentLead(lead)
    )
      return;
    const client = target.client;
    const belongs = (id: string) => {
      const visited = new Set<string>();
      let current = id;
      const projectId = target.workspaces?.get(rootWorkspaceId)?.projectId;
      while (current !== rootWorkspaceId) {
        if (!projectId || visited.has(current) || visited.size >= 64) return false;
        visited.add(current);
        const workspace = target.workspaces?.get(current);
        if (
          !workspace?.parentWorkspaceId ||
          workspace.projectId !== projectId ||
          workspace.workspaceKind !== "worktree" ||
          workspace.workspacePurpose !== "task" ||
          workspace.archivingAt ||
          workspace.background
        )
          return false;
        current = workspace.parentWorkspaceId;
      }
      return true;
    };
    const addCards = () => {
      for (const permission of target.pendingPermissions.values()) {
        const worker = lookup(target, permission.agentId);
        const workspaceId = worker?.workspaceId;
        if (
          !workspaceId ||
          !belongs(workspaceId) ||
          worker?.provider !== "cursor" ||
          !new RegExp("^" + uuid + "$", "iu").test(permission.request.id) ||
          (!nativeOnceAction(permission, "allow") && !nativeOnceAction(permission, "deny"))
        )
          continue;
        const linkedToRoot = () => {
          const visited = new Set<string>();
          let id = permission.agentId;
          while (!visited.has(id)) {
            visited.add(id);
            const node = lookup(target, id);
            if (!node?.workspaceId || !visible(node) || !belongs(node.workspaceId)) return false;
            if (id === root.agentId) return true;
            const parent = getParentAddressFromLabels(node.labels, root.serverId);
            if (parent?.serverId !== root.serverId) break;
            id = parent.agentId;
          }
          return false;
        };
        if (
          !linkedToRoot() ||
          (root.agentId === managerId &&
            permission.agentId === managerId &&
            root.serverId === sourceHost)
        )
          continue;
        const key = JSON.stringify([
          root.serverId,
          workspaceId,
          permission.agentId,
          permission.request.id,
        ]);
        if (cards.has(key)) continue;
        cards.set(key, {
          serverId: root.serverId,
          workspaceId,
          rootAgentId: root.agentId,
          rootWorkspaceId,
          title: worker.title || root.title || permission.agentId,
          client,
          permission,
        });
      }
    };
    addCards();
  });
  return [...cards.values()];
}
