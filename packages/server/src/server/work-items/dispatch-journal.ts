import { randomUUID } from "node:crypto";
import {
  sameDispatchScope,
  type DispatchClaim,
  type DispatchJournal,
  type DispatchScope,
} from "./coordinator.js";
import { planDispatch, type DispatchNode } from "./dispatch-policy.js";

export interface WorkflowWorker {
  title: string;
  provider: string;
  prompt: string;
}

interface FailedAttempt {
  claim: DispatchClaim;
  agent: { serverId: string; agentId: string };
  reason: string;
}

export interface WorkflowNode extends DispatchNode {
  failedAttempts?: FailedAttempt[];
  worker?: WorkflowWorker;
  review?: string;
  claim?: DispatchClaim;
  launchStarted?: boolean;
  agent?: { serverId: string; agentId: string };
  blocker?: string;
}

export interface WorkflowRecord {
  scope: DispatchScope;
  maxConcurrent: number;
  paused: boolean;
  nodes: WorkflowNode[];
}

export interface WorkflowPersistence {
  read(): Promise<WorkflowRecord[]>;
  write(records: readonly WorkflowRecord[]): Promise<void>;
}

export interface WorkflowJournal extends DispatchJournal {
  create(input: {
    scope: DispatchScope;
    maxConcurrent: number;
    nodes: readonly Pick<WorkflowNode, "id" | "dependsOn" | "worker">[];
  }): Promise<WorkflowRecord>;
  get(scope: DispatchScope): Promise<WorkflowRecord | null>;
  setPaused(scope: DispatchScope, paused: boolean): Promise<boolean>;
  // Caller must verify authorization and evidence from the referenced
  // attempt. Offset, idle state, or a worker's final text is not acceptance.
  accept(
    scope: DispatchScope,
    nodeId: string,
    launchKey: string,
    review?: string,
  ): Promise<boolean>;
  block(scope: DispatchScope, nodeId: string, launchKey: string, reason: string): Promise<boolean>;
  retry(scope: DispatchScope, nodeId: string, launchKey: string): Promise<boolean>;
  abandon(
    scope: DispatchScope,
    nodeId: string,
    launchKey: string,
    reason: string,
  ): Promise<boolean>;
}

/** One journal instance owns workflow mutations for this daemon. */
export function createWorkflowJournal(
  persistence: WorkflowPersistence,
  { maxActive = 4 }: { maxActive?: number } = {},
): WorkflowJournal {
  if (!Number.isSafeInteger(maxActive) || maxActive < 1) {
    throw new Error("Invalid host workflow limit");
  }
  let tail = Promise.resolve();
  function serialize<T>(body: (records: WorkflowRecord[]) => Promise<T>): Promise<T> {
    const operation = tail.then(async () => body(await persistence.read()));
    tail = operation.then(
      () => undefined,
      () => undefined,
    );
    return operation;
  }

  function find(records: WorkflowRecord[], scope: DispatchScope): WorkflowRecord | undefined {
    return records.find((record) => sameDispatchScope(record.scope, scope));
  }

  return {
    create(input) {
      return serialize(async (records) => {
        if (find(records, input.scope)) throw new Error("Workflow already exists");
        if (
          !Number.isSafeInteger(input.maxConcurrent) ||
          input.maxConcurrent < 1 ||
          input.maxConcurrent > 100
        ) {
          throw new Error("Invalid workflow concurrency");
        }
        if (!input.nodes.length || input.nodes.length > 100) {
          throw new Error("A workflow must contain 1 to 100 steps");
        }
        const record: WorkflowRecord = {
          scope: { ...input.scope },
          maxConcurrent: input.maxConcurrent,
          paused: false,
          nodes: input.nodes.map(({ id, dependsOn, worker }) => ({
            id,
            dependsOn: [...dependsOn],
            state: "queued",
            ...(worker ? { worker: { ...worker } } : {}),
          })),
        };
        planDispatch({ ...record, nowMs: Date.now() });
        await persistence.write([...records, record]);
        return structuredClone(record);
      });
    },

    get(scope) {
      return serialize(async (records) => structuredClone(find(records, scope) ?? null));
    },

    setPaused(scope, paused) {
      return serialize(async (records) => {
        const record = find(records, scope);
        if (!record) return false;
        if (record.paused !== paused) {
          record.paused = paused;
          await persistence.write(records);
        }
        return true;
      });
    },

    pendingClaims(scope) {
      return serialize(async (records) =>
        (find(records, scope)?.nodes ?? []).flatMap((node) =>
          node.state === "claimed" && node.claim && node.launchStarted !== false
            ? [structuredClone(node.claim)]
            : [],
        ),
      );
    },

    claimNext(scope) {
      return serialize(async (records) => {
        const record = find(records, scope);
        if (!record || record.paused) return null;
        const reserved = record.nodes.find(
          (node) => node.state === "claimed" && node.launchStarted === false && node.claim,
        );
        if (reserved?.claim) return structuredClone(reserved.claim);
        // All opt-in plans on this host share a ceiling. Ordinary conversations
        // are neither counted nor stopped by this scheduler.
        const active = records.reduce(
          (sum, item) =>
            sum +
            item.nodes.filter(({ state }) => state === "claimed" || state === "running").length,
          0,
        );
        if (active >= maxActive) return null;
        const [next] = planDispatch({ ...record, nowMs: Date.now() }).ready;
        const node = record.nodes.find(({ id }) => id === next);
        if (!node) return null;
        const claim = { scope: { ...scope }, nodeId: node.id, launchKey: randomUUID() };
        node.state = "claimed";
        node.claim = claim;
        node.launchStarted = false;
        await persistence.write(records);
        return structuredClone(claim);
      });
    },

    beginLaunch(claim) {
      return serialize(async (records) => {
        const record = find(records, claim.scope);
        if (!record || record.paused) return false;
        const node = record.nodes.find(({ id }) => id === claim.nodeId);
        if (
          node?.state !== "claimed" ||
          node.launchStarted !== false ||
          node.claim?.launchKey !== claim.launchKey
        ) {
          return false;
        }
        node.launchStarted = true;
        await persistence.write(records);
        return true;
      });
    },

    settle(claim, outcome) {
      return serialize(async (records) => {
        const node = find(records, claim.scope)?.nodes.find(({ id }) => id === claim.nodeId);
        if (
          node?.state !== "claimed" ||
          node.launchStarted === false ||
          node.claim?.launchKey !== claim.launchKey
        )
          return;
        node.state = outcome.state;
        if (outcome.state === "blocked") {
          node.blocker = outcome.reason;
        } else {
          node.agent = { serverId: outcome.serverId, agentId: outcome.agentId };
        }
        await persistence.write(records);
      });
    },

    block(scope, nodeId, launchKey, reason) {
      return serialize(async (records) => {
        const node = find(records, scope)?.nodes.find(({ id }) => id === nodeId);
        if (!node || node.claim?.launchKey !== launchKey) return false;
        if (node.state === "blocked") return true;
        if (node.state !== "running" || !node.agent) return false;
        node.state = "blocked";
        node.blocker = reason;
        await persistence.write(records);
        return true;
      });
    },

    abandon(scope, nodeId, launchKey, reason) {
      return serialize(async (records) => {
        const node = find(records, scope)?.nodes.find(({ id }) => id === nodeId);
        if (!node || node.claim?.launchKey !== launchKey || node.agent) return false;
        if (node.state === "blocked") return true;
        if (node.state !== "claimed") return false;
        // The caller is abandoning an orchestration decision, not deleting
        // or stopping any worker that may still emerge. No retry is allowed.
        node.state = "blocked";
        node.blocker = reason;
        await persistence.write(records);
        return true;
      });
    },

    retry(scope, nodeId, launchKey) {
      return serialize(async (records) => {
        const node = find(records, scope)?.nodes.find(({ id }) => id === nodeId);
        if (!node) return false;
        // A retry request may be delivered twice. It never resets an attempt
        // that has already been claimed by a newer launch.
        if (node.failedAttempts?.some(({ claim }) => claim.launchKey === launchKey)) return true;
        if (
          node.state !== "blocked" ||
          node.claim?.launchKey !== launchKey ||
          !node.agent ||
          !node.blocker ||
          (node.failedAttempts?.length ?? 0) >= 2
        ) {
          return false;
        }
        node.failedAttempts = [
          ...(node.failedAttempts ?? []),
          { claim: node.claim, agent: node.agent, reason: node.blocker },
        ];
        node.state = "queued";
        delete node.claim;
        delete node.launchStarted;
        delete node.agent;
        delete node.blocker;
        await persistence.write(records);
        return true;
      });
    },

    accept(scope, nodeId, launchKey, review) {
      return serialize(async (records) => {
        const node = find(records, scope)?.nodes.find(({ id }) => id === nodeId);
        if (!node || node.claim?.launchKey !== launchKey) return false;
        if (node.state === "accepted") return true;
        if (node.state !== "running" || !node.agent) return false;
        node.state = "accepted";
        if (review) node.review = review;
        await persistence.write(records);
        return true;
      });
    },
  };
}
