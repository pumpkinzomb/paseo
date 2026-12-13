import { expect, test, vi } from "vitest";
import { tickCoordinator, type DispatchClaim, type DispatchOutcome } from "./coordinator.js";

const scope = { projectId: "project", workflowId: "workflow" };
const claim: DispatchClaim = { scope, nodeId: "review", launchKey: "attempt" };

test("looks up an uncertain launch after restart without starting a second worker", async () => {
  let pending: DispatchClaim | null = null;
  let issued = false;
  const journal = {
    claimNext: vi.fn(async () => {
      if (issued) return null;
      issued = true;
      pending = claim;
      return claim;
    }),
    pendingClaims: vi.fn(async () => (pending ? [pending] : [])),
    settle: vi.fn(async () => {
      pending = null;
    }),
  };
  const launch = vi.fn(async () => {
    expect(pending).toEqual(claim);
    throw new Error("transport disconnected");
  });
  const lookup = vi.fn(async (): Promise<DispatchOutcome> => ({ state: "unknown" }));
  expect(await tickCoordinator(scope, { journal, runner: { launch, lookup } })).toMatchObject({
    scheduled: true,
    awaitingConfirmation: 1,
  });
  expect(await tickCoordinator(scope, { journal, runner: { launch, lookup } })).toMatchObject({
    scheduled: false,
    awaitingConfirmation: 1,
  });
  lookup.mockResolvedValueOnce({ state: "running", serverId: "home", agentId: "worker" });
  expect(await tickCoordinator(scope, { journal, runner: { launch, lookup } })).toMatchObject({
    scheduled: false,
    reconciled: 1,
  });
  expect(launch).toHaveBeenCalledTimes(1);
  expect(journal.settle).toHaveBeenCalledWith(claim, {
    state: "running",
    serverId: "home",
    agentId: "worker",
  });
});

test("does not inspect or launch work for another workflow", async () => {
  const runner = { launch: vi.fn(), lookup: vi.fn() };
  const journal = {
    pendingClaims: vi.fn(async () => [claim]),
    claimNext: vi.fn(),
    settle: vi.fn(),
  };
  await expect(
    tickCoordinator({ ...scope, workflowId: "other" }, { journal, runner }),
  ).rejects.toThrow("outside the requested scope");
  expect(runner.lookup).not.toHaveBeenCalled();
  expect(runner.launch).not.toHaveBeenCalled();
});
