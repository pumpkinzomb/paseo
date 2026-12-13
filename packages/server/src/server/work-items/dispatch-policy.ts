export type DispatchState = "queued" | "claimed" | "running" | "blocked" | "accepted";

export interface DispatchNode {
  id: string;
  dependsOn: readonly string[];
  state: DispatchState;
  notBeforeMs?: number;
}

export interface DispatchDecision {
  ready: string[];
  waiting: { id: string; prerequisites: string[] }[];
  deferred: { id: string; reason: "backoff" | "capacity" }[];
}

function validateGraph(nodes: readonly DispatchNode[]): Map<string, DispatchNode> {
  const byId = new Map(nodes.map((node) => [node.id, node]));
  if (byId.size !== nodes.length) throw new Error("Duplicate dispatch node ID");
  const active = new Set<string>();
  const visited = new Set<string>();
  function visit(id: string): void {
    if (active.has(id)) throw new Error("Cyclic work dependency");
    if (visited.has(id)) return;
    const node = byId.get(id);
    if (!node) throw new Error("Unknown work dependency");
    active.add(id);
    for (const parent of node.dependsOn) visit(parent);
    active.delete(id);
    visited.add(id);
  }
  for (const node of nodes) visit(node.id);
  return byId;
}

// Planning does not start a session or imply authority. Before execution a host
// must atomically claim the durable node, recheck prerequisites/authority and
// reconcile any prior launch. An unresolved claim occupies capacity on restart.
export function planDispatch(input: {
  nodes: readonly DispatchNode[];
  maxConcurrent: number;
  nowMs: number;
}): DispatchDecision {
  const { nodes, maxConcurrent, nowMs } = input;
  if (!Number.isSafeInteger(maxConcurrent) || maxConcurrent < 0) {
    throw new Error("Invalid dispatch concurrency");
  }
  if (!Number.isFinite(nowMs)) throw new Error("Invalid dispatch clock");
  const byId = validateGraph(nodes);
  const result: DispatchDecision = { ready: [], waiting: [], deferred: [] };
  let available =
    maxConcurrent - nodes.filter(({ state }) => state === "claimed" || state === "running").length;

  for (const node of nodes) {
    if (node.state !== "queued") continue;
    const prerequisites = [...new Set(node.dependsOn)].filter(
      (parent) => byId.get(parent)?.state !== "accepted",
    );
    if (prerequisites.length > 0) {
      result.waiting.push({ id: node.id, prerequisites });
    } else if ((node.notBeforeMs ?? nowMs) > nowMs) {
      result.deferred.push({ id: node.id, reason: "backoff" });
    } else if (available <= 0) {
      result.deferred.push({ id: node.id, reason: "capacity" });
    } else {
      available -= 1;
      result.ready.push(node.id);
    }
  }
  return result;
}
