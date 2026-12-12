import { randomUUID } from "node:crypto";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, test, vi } from "vitest";
import { verifyRemoteWorkspaceTaskProof } from "./remote-workspace-task-proof.js";
import { OwnerDelegatedOperationControl } from "./owner-delegated-operation-control.js";
import { ProjectLeadReports } from "./project-lead-reports.js";
import type { AgentStorage } from "./agent-storage.js";
import type { WorkspaceRegistry } from "../workspace-registry.js";
import type { DelegatedOperationScope } from "./delegated-operation-grants.js";

test("requires a task-only owner bearer and an exact admitted remote Lead link", async () => {
  const directory = await mkdtemp(join(tmpdir(), "paseo-task-proof-"));
  const owner = {};
  const manager = {};
  let route = true;
  let pin = "approved-physical-root";
  const source = { serverId: "book", conduit: "approved-daemon-route" };
  const target = { destinationServerId: "mini", projectId: "p", workspaceId: "w" };
  const readScope = {
    action: "workspace.files.read",
    subject: { originAgentId: "manager", originServerId: "book" },
    target,
  } satisfies DelegatedOperationScope;
  const observeScope = { ...readScope, action: "workspace.task.observe" } as const;
  const opts = {
    verifiedOwner: (candidate: object) => candidate === owner,
    boundAgentId: (candidate: object) => candidate === manager ? "manager" : null,
    registeredTarget: async () => true,
    captureWorkspaceTarget: async () => pin,
    registeredLead: async () => true,
  };
  const book = new OwnerDelegatedOperationControl({ ...opts, serverId: "book" });
  const mini = new OwnerDelegatedOperationControl({ ...opts, serverId: "mini" });
  const reports = new ProjectLeadReports(join(directory, "reports.json"), {
    agents: {
      get: async (id) => ["lead", "other"].includes(id) ? {
        id, workspaceId: "w", labels: { "paseo.role": "assistant" },
      } as Awaited<ReturnType<AgentStorage["get"]>> : null,
      listAll: async () => [],
    },
    workspaces: {
      get: async () => ({ projectId: "p", archivedAt: null }) as Awaited<ReturnType<WorkspaceRegistry["get"]>>,
    },
    hosts: { directory: vi.fn(), use: vi.fn() },
    admit: vi.fn(),
    attention: vi.fn(),
    now: Date.now,
  });
  try {
    const bindingId = randomUUID();
    const sync = {
      bindingId, coordinatorId: "manager", subordinateId: "lead", workspaceId: "w",
      workerReports: true as const, acknowledgedReportIds: [],
    };
    const verify = (credential: string, scope: DelegatedOperationScope, leadAgentId = "lead", connection = source) =>
      verifyRemoteWorkspaceTaskProof({
        localServerId: "mini", connection, reports,
        assertProtectedRouteCurrent: () => { if (!route) throw Error("Route closed"); },
        verifyRemoteWorkspaceTask: (...args) => mini.verifyRemoteWorkspaceTask(...args),
      }, { credential, scope, bindingId, leadAgentId });
    await expect(mini.issue(owner, observeScope, 60_000)).rejects.toThrow("exact registered");
    const direct = await mini.issue(owner, readScope, 60_000);
    const { grants } = await mini.issueWorkspaceTask(owner, readScope, undefined, 60_000, true);
    const observed = grants.find(({ grant }) => grant.scope.action === "workspace.task.observe")!;
    await expect(book.adopt(owner, observed.grant, observed.credential)).rejects.toThrow("not registered");
    await expect(book.adoptWorkspaceTask(owner, readScope, undefined, grants)).rejects.toThrow("exact task");
    await book.adoptWorkspaceTask(owner, readScope, undefined, grants, true);
    await expect(verify(observed.credential, observeScope)).rejects.toThrow("exact remote");
    await reports.synchronize(source, sync, () => true);
    await expect(verify(direct.credential, observeScope)).rejects.toThrow("exact remote");
    await expect(verify(observed.credential, observeScope, "other")).rejects.toThrow("exact remote");
    await expect(verify(observed.credential, observeScope, "lead", { ...source, conduit: "different-route" })).rejects.toThrow("exact remote");
    const run = () => book.runForBoundAgent(manager, { action: observeScope.action, target }, verify);
    const proof = await run();
    expect(proof).toEqual({
      managerServerId: "book", managerAgentId: "manager", leadServerId: "mini",
      leadAgentId: "lead", leadWorkspaceId: "w", projectId: "p", bindingId,
    });
    expect(JSON.stringify(proof)).not.toContain(observed.credential);
    pin = "different-physical-root";
    await expect(run()).rejects.toThrow("exact remote");
    pin = "approved-physical-root";
    route = false;
    await expect(run()).rejects.toThrow("Route closed");
    route = true;
    await reports.synchronize(source, { ...sync, bindingId: randomUUID() }, () => true);
    await expect(run()).rejects.toThrow("exact remote");
    await reports.synchronize(source, sync, () => true);
    mini.revoke(owner, observed.grant.grantId);
    await expect(run()).rejects.toThrow("exact remote");
  } finally {
    await reports.close();
    await rm(directory, { recursive: true, force: true });
  }
});
