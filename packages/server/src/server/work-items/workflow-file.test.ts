import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, test } from "vitest";
import { tickCoordinator, type DispatchClaim, type DispatchOutcome } from "./coordinator.js";
import { createWorkflowJournal } from "./dispatch-journal.js";
import { createWorkflowFile } from "./workflow-file.js";

test("reconciles a lost launch acknowledgment and starts the dependent step only after review", async () => {
  const home = await mkdtemp(join(tmpdir(), "paseo-coordinator-"));
  try {
    const scope = { projectId: "project", workflowId: "workflow" };
    const open = () => createWorkflowJournal(createWorkflowFile(home));
    let journal = open();
    await journal.create({
      scope,
      maxConcurrent: 2,
      nodes: [
        { id: "a", dependsOn: [] },
        { id: "b", dependsOn: [] },
        { id: "join", dependsOn: ["a", "b"] },
      ],
    });
    const launches: string[] = [];
    let lookupAvailable = false;
    const runner = {
      async launch({ nodeId }: { nodeId: string }): Promise<DispatchOutcome> {
        launches.push(nodeId);
        if (nodeId === "a") throw new Error("acknowledgment lost");
        return { state: "running", serverId: "host", agentId: nodeId };
      },
      async lookup({ nodeId }: { nodeId: string }): Promise<DispatchOutcome> {
        return lookupAvailable
          ? { state: "running", serverId: "host", agentId: nodeId }
          : { state: "unknown" };
      },
    };
    const tick = () => tickCoordinator(scope, { journal, runner });
    await tick();
    await tick();
    expect(launches).toEqual(["a", "b"]);

    journal = open();
    expect(await tick()).toMatchObject({ scheduled: false, awaitingConfirmation: 1 });
    lookupAvailable = true;
    expect(await tick()).toMatchObject({ scheduled: false, reconciled: 1 });
    const record = await journal.get(scope);
    const first = record?.nodes.find(({ id }) => id === "a")?.claim;
    const second = record?.nodes.find(({ id }) => id === "b")?.claim;
    if (!first || !second) throw new Error("expected persisted claims");
    expect(await journal.accept(scope, "a", "wrong-attempt")).toBe(false);
    expect(await journal.accept(scope, "a", first.launchKey)).toBe(true);
    expect(await tick()).toMatchObject({ scheduled: false });
    expect(await journal.accept(scope, "b", second.launchKey)).toBe(true);
    expect(await tick()).toMatchObject({ scheduled: true });
    expect(launches).toEqual(["a", "b", "join"]);
  } finally {
    await rm(home, { force: true, recursive: true });
  }
});

test("the journal does not retry an unknown launch and caps explicit retries after failure", async () => {
  const home = await mkdtemp(join(tmpdir(), "paseo-workflow-retry-"));
  try {
    const scope = { projectId: "project", workflowId: "retry" };
    const open = () => createWorkflowJournal(createWorkflowFile(home));
    await open().create({ scope, maxConcurrent: 1, nodes: [{ id: "step", dependsOn: [] }] });
    for (let index = 0; index < 3; index++) {
      const journal = open();
      const claim = await journal.claimNext(scope);
      if (!claim) throw new Error("expected a new attempt");
      expect(await journal.retry(scope, "step", claim.launchKey)).toBe(false);
      expect(await journal.beginLaunch?.(claim)).toBe(true);
      await journal.settle(claim, { state: "running", serverId: "host", agentId: "agent" });
      expect(await journal.block(scope, "step", claim.launchKey, "failed")).toBe(true);
      expect(await journal.retry(scope, "step", claim.launchKey)).toBe(index < 2);
    }
    const journal = open();
    expect(await journal.claimNext(scope)).toBeNull();
    expect((await journal.get(scope))?.nodes[0]?.failedAttempts).toHaveLength(2);
  } finally {
    await rm(home, { force: true, recursive: true });
  }
});

test("abandoning an uncertain claim releases capacity without accepting a late launch result", async () => {
  const home = await mkdtemp(join(tmpdir(), "paseo-workflow-abandon-"));
  try {
    const journal = createWorkflowJournal(createWorkflowFile(home), { maxActive: 1 });
    const first = { projectId: "project", workflowId: "first" };
    const second = { ...first, workflowId: "second" };
    for (const scope of [first, second]) {
      await journal.create({ scope, maxConcurrent: 1, nodes: [{ id: "step", dependsOn: [] }] });
    }
    const claim = await journal.claimNext(first);
    if (!claim) throw new Error("expected reserved capacity");
    expect(await journal.claimNext(second)).toBeNull();
    expect(await journal.beginLaunch?.(claim)).toBe(true);
    expect(await journal.abandon(first, "step", claim.launchKey, "Acknowledgment unknown")).toBe(
      true,
    );
    await journal.settle(claim, { state: "running", serverId: "host", agentId: "late-worker" });
    expect(await journal.retry(first, "step", claim.launchKey)).toBe(false);
    expect(await journal.accept(first, "step", claim.launchKey)).toBe(false);
    expect((await journal.get(first))?.nodes[0]).toMatchObject({ state: "blocked" });
    expect(await journal.claimNext(second)).not.toBeNull();
  } finally {
    await rm(home, { force: true, recursive: true });
  }
});

test("recovers a reservation saved before dispatch without issuing the same launch twice", async () => {
  const home = await mkdtemp(join(tmpdir(), "paseo-workflow-reservation-"));
  try {
    const scope = { projectId: "project", workflowId: "recover-never-sent" };
    const open = () => createWorkflowJournal(createWorkflowFile(home));
    const first = open();
    await first.create({ scope, maxConcurrent: 2, nodes: [{ id: "step", dependsOn: [] }] });
    const reserved = await first.claimNext(scope);
    if (!reserved) throw new Error("expected a reservation");
    expect(await first.pendingClaims(scope)).toEqual([]);

    const journal = open();
    const sends: string[] = [];
    const runner = {
      async launch(claim: DispatchClaim): Promise<DispatchOutcome> {
        sends.push(claim.launchKey);
        throw new Error("response lost");
      },
      async lookup(claim: DispatchClaim): Promise<DispatchOutcome> {
        return sends.includes(claim.launchKey)
          ? { state: "running", serverId: "host", agentId: claim.launchKey }
          : { state: "unknown" };
      },
    };
    await Promise.all([
      tickCoordinator(scope, { journal, runner }),
      tickCoordinator(scope, { journal, runner }),
    ]);
    await tickCoordinator(scope, { journal: open(), runner });
    expect(sends).toEqual([reserved.launchKey]);
    expect((await open().get(scope))?.nodes[0]?.agent?.agentId).toBe(reserved.launchKey);
  } finally {
    await rm(home, { force: true, recursive: true });
  }
});
