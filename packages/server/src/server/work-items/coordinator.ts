// This entry point only sees explicitly registered orchestration scopes. It
// never enumerates ordinary sessions or makes them part of a workflow.
export interface DispatchScope {
  projectId: string;
  workflowId: string;
  ownerAgentId?: string;
  workspaceId?: string;
}

export interface DispatchClaim {
  scope: DispatchScope;
  nodeId: string;
  launchKey: string;
}

export type DispatchOutcome =
  | { state: "running"; serverId: string; agentId: string }
  | { state: "blocked"; reason: string }
  | { state: "unknown" };

export interface DispatchJournal {
  // The implementation must persist a unique claim before returning, in the
  // same transaction as checks for capacity and accepted prerequisites.
  claimNext(scope: DispatchScope): Promise<DispatchClaim | null>;
  // Durable send fence. Only one caller can proceed from reservation to a
  // provider call; a never-sent reservation can be recovered after restart.
  beginLaunch?(claim: DispatchClaim): Promise<boolean>;
  pendingClaims(scope: DispatchScope): Promise<readonly DispatchClaim[]>;
  // Compare-and-set by launch key: stale acknowledgments must not mutate a
  // newer attempt; a duplicate acknowledgment should be harmless.
  settle(
    claim: DispatchClaim,
    outcome: Exclude<DispatchOutcome, { state: "unknown" }>,
  ): Promise<void>;
}

export interface DispatchRunner {
  // Delegate to the existing authorized launch path. A timeout is not proof
  // of absence, and only an explicit rejection is a known blocked outcome.
  launch(claim: DispatchClaim): Promise<DispatchOutcome>;
  lookup(claim: DispatchClaim): Promise<DispatchOutcome>;
}

export interface CoordinatorTick {
  reconciled: number;
  scheduled: boolean;
  awaitingConfirmation: number;
}

export function sameDispatchScope(left: DispatchScope, right: DispatchScope): boolean {
  return (
    left.projectId === right.projectId &&
    left.workflowId === right.workflowId &&
    left.ownerAgentId === right.ownerAgentId &&
    left.workspaceId === right.workspaceId
  );
}

async function observe(operation: () => Promise<DispatchOutcome>): Promise<DispatchOutcome> {
  try {
    return await operation();
  } catch {
    return { state: "unknown" };
  }
}

// Bounded tick for an already authorized workflow. Reconcile uncertain claims
// without replaying their launch. Unknowns stay in the journal and continue
// counting toward that workflow's concurrency limit.
export async function tickCoordinator(
  scope: DispatchScope,
  ports: { journal: DispatchJournal; runner: DispatchRunner },
): Promise<CoordinatorTick> {
  const result: CoordinatorTick = { reconciled: 0, scheduled: false, awaitingConfirmation: 0 };
  const { journal, runner } = ports;
  const pending = await journal.pendingClaims(scope);
  if (pending.some((claim) => !sameDispatchScope(scope, claim.scope))) {
    throw new Error("Dispatch journal returned a claim outside the requested scope");
  }
  for (const claim of pending) {
    const outcome = await observe(() => runner.lookup(claim));
    if (outcome.state === "unknown") {
      result.awaitingConfirmation += 1;
      continue;
    }
    await journal.settle(claim, outcome);
    result.reconciled += 1;
  }

  const claim = await journal.claimNext(scope);
  if (!claim) return result;
  if (!sameDispatchScope(scope, claim.scope)) {
    throw new Error("Dispatch journal returned a claim outside the requested scope");
  }
  if (journal.beginLaunch && !(await journal.beginLaunch(claim))) return result;
  result.scheduled = true;
  const outcome = await observe(() => runner.launch(claim));
  if (outcome.state === "unknown") {
    result.awaitingConfirmation += 1;
  } else {
    await journal.settle(claim, outcome);
  }
  return result;
}
