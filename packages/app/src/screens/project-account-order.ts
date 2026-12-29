interface Pool {
  order: string[];
  enabled?: boolean;
}
export function updatePool(
  previous: Pool | null | undefined,
  current: Pool | null | undefined,
  change: { enabled: boolean } | { order: string[] },
): Pool {
  if (
    !previous ||
    !current ||
    current.order.length < 2 ||
    previous.enabled !== current.enabled ||
    JSON.stringify(previous.order) !== JSON.stringify(current.order)
  )
    throw new Error("Account pool changed");
  if ("enabled" in change) return { ...current, enabled: change.enabled };
  const order = change.order;
  if (
    order.length !== current.order.length ||
    new Set(order).size !== order.length ||
    order.some((id) => !current.order.includes(id))
  )
    throw new Error("Invalid account priority");
  return { ...current, order };
}
export function moveAccount(order: string[], id: string, index: number) {
  if (!order.includes(id) || !Number.isInteger(index) || index < 0 || index >= order.length)
    throw new Error("Invalid account position");
  const next = order.filter((p) => p !== id);
  next.splice(index, 0, id);
  return next;
}
interface AgentInfo {
  id: string;
  archivedAt?: Date | null;
  provider: string;
  accountProfileId?: string;
  updatedAt: Date;
  workspaceId?: string;
}
export function latestAccountAgent(
  agents: Iterable<AgentInfo>,
  workspaces: ReadonlyMap<string, { projectId: string | null }>,
  projectId: string,
  provider: string,
  id: string,
) {
  let match: AgentInfo | undefined;
  for (const a of agents) {
    if (
      a.archivedAt ||
      !a.workspaceId ||
      a.provider !== provider ||
      a.accountProfileId !== id ||
      workspaces.get(a.workspaceId)?.projectId !== projectId
    )
      continue;
    if (!match || a.updatedAt > match.updatedAt) match = a;
  }
  return match?.id;
}
