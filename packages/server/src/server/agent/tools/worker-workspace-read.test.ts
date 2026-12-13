import { expect, test } from "vitest";
import type { DelegatedOperationScope } from "../delegated-operation-grants.js";
import { OwnerDelegatedOperationControl } from "../owner-delegated-operation-control.js";
import { WorkerWorkspaceReads, workerWorkspaceReads } from "./worker-workspace-read.js";

const binding = {
  workerId: "worker",
  workerWorkspaceId: "assistant-snapshot",
  leadId: "lead",
  leadWorkspaceId: "lead-home",
  projectId: "gauntlet",
  workspaceId: "gauntlet-original",
};

test("assigned worker can only resolve its exact original workspace, not its stale snapshot or a sibling", () => {
  let now = 0;
  const daemon = {};
  const separateDaemon = {};
  const reads = workerWorkspaceReads(daemon);
  reads.bind(binding);
  expect(workerWorkspaceReads(daemon).find("worker", binding)).toMatchObject(binding);
  expect(reads.find("worker", { ...binding, workspaceId: "assistant-snapshot" })).toBeNull();
  expect(reads.find("worker", { ...binding, projectId: "other" })).toBeNull();
  expect(reads.find("other-worker", binding)).toBeNull();
  expect(workerWorkspaceReads(separateDaemon).find("worker", binding)).toBeNull();
  expect(() => reads.bind({ ...binding, workspaceId: "other" })).toThrow();

  const expiring = new WorkerWorkspaceReads(() => now);
  expiring.bind(binding);
  now = 8 * 60 * 60 * 1000;
  expect(expiring.find("worker", binding)).toBeNull();
  reads.unbind("worker");
  expect(reads.find("worker", binding)).toBeNull();
});

test("assigned original-workspace read reuses an exact current Lead grant, and revocation or writes do not inherit", async () => {
  const owner = {};
  const control = new OwnerDelegatedOperationControl({
    serverId: "local",
    verifiedOwner: (source: object) => source === owner,
    registeredTarget: async (target) => target.workspaceId === "gauntlet-original",
    registeredLead: async (id) => id === "lead",
    captureWorkspaceTarget: async () => "current trusted root pin",
    boundAgentId: (id: string) => id === "lead" ? id : null,
  });
  const scope = {
    action: "workspace.files.read",
    subject: { originServerId: "local", originAgentId: "lead" },
    target: { destinationServerId: "local", projectId: binding.projectId, workspaceId: binding.workspaceId },
  } satisfies DelegatedOperationScope;
  const ownerGrant = await control.issue(owner, scope, 30000);
  await control.adopt(owner, ownerGrant.grant, ownerGrant.credential);
  const reads = workerWorkspaceReads(control);
  reads.bind(binding);
  const read = (workerId: string) => {
    const assignment = reads.find(workerId, scope.target);
    if (!assignment) return Promise.reject(Error("No exact worker read assignment"));
    return control.runForBoundAgent(assignment.leadId, scope, async (credential, allowed) => {
      if (control.workspaceGrantPin(credential, allowed, "workspace.files.read") === null)
        throw Error("No current exact read grant");
      return "matches current original, not old snapshot";
    });
  };
  await expect(read("worker")).resolves.toBe("matches current original, not old snapshot");
  await expect(read("unrelated-worker")).rejects.toThrow("No exact worker read assignment");
  await expect(control.runForBoundAgent("lead", { ...scope, action: "workspace.files.edit" }, async () => {
    throw Error("write callback should not run");
  })).rejects.toThrow("No current owner grant");
  expect(control.revoke(owner, ownerGrant.grant.grantId)).toBe(true);
  await expect(read("worker")).rejects.toThrow();
});
