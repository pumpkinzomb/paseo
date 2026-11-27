/** Exact Paseo record ownership for parent-session deletion. Provider-native history is separate. */
export interface CascadeDeleteNode {
  id: string;
  parentId: string | null;
  workspaceId: string | null;
  identity: string;
  archivedAt: string | null;
  internal: boolean;
  active: boolean;
  independentlyOwned: boolean;
}

export interface CascadeDeleteScope {
  roots: string[];
  /** Postorder: descendants before their owning parents. */
  nodes: CascadeDeleteNode[];
}

export class CascadeDeletePartialError extends Error {
  constructor(
    readonly removedAgentIds: string[],
    cause: unknown,
  ) {
    super("Deletion was partially completed. Refresh the view before trying again.", { cause });
  }
}

export function planCascadeDelete(
  requestedRoots: readonly string[],
  inventory: readonly CascadeDeleteNode[],
): CascadeDeleteScope {
  const roots = [...new Set(requestedRoots)].sort();
  if (roots.length === 0) throw new Error("Conversation no longer exists.");
  const rootIds = new Set(roots);
  const byId = new Map(inventory.map((node) => [node.id, node]));
  const children = new Map<string, CascadeDeleteNode[]>();
  for (const node of inventory) {
    if (!node.parentId) continue;
    const siblings = children.get(node.parentId) ?? [];
    siblings.push(node);
    children.set(node.parentId, siblings);
  }
  const visited = new Set<string>();
  const walking = new Set<string>();
  const nodes: CascadeDeleteNode[] = [];
  const visit = (id: string) => {
    if (walking.has(id)) throw new Error("Attached subagent ownership has a cycle.");
    if (visited.has(id)) return;
    const node = byId.get(id);
    if (!node) throw new Error("Conversation records changed. Review Delete again.");
    if (node.independentlyOwned)
      throw new Error(
        "An attached conversation is independently owned and cannot be deleted here.",
      );
    if (rootIds.has(id) && node.internal) throw new Error("Conversation is not a public session.");
    walking.add(id);
    for (const child of (children.get(id) ?? []).sort((a, b) => a.id.localeCompare(b.id))) {
      visit(child.id);
    }
    walking.delete(id);
    visited.add(id);
    nodes.push(node);
  };
  for (const root of roots) visit(root);
  return { roots, nodes };
}
