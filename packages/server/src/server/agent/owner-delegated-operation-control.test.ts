import { expect, test, vi } from "vitest";
import { OwnerDelegatedOperationControl } from "./owner-delegated-operation-control.js";
import type { DelegatedOperationScope } from "./delegated-operation-grants.js";

const owner = {};
const boundAgent = {};
const scope = {
  subject: { originServerId: "origin", originAgentId: "ordinary-lead" },
  target: {
    destinationServerId: "destination",
    projectId: "p-a",
    workspaceId: "w-task",
    sourceWorkspaceId: "w-root",
  },
  action: "workspace.conversation.archive",
} satisfies DelegatedOperationScope;

test("an authenticated owner enrolls exact destination and origin custody without creating a project role", async () => {
  let currentOwner = true;
  const options = {
    verifiedOwner: (source: unknown) => currentOwner && source === owner,
    registeredTarget: vi.fn(
      async (target: DelegatedOperationScope["target"]) => target.workspaceId === "w-task",
    ),
    registeredLead: vi.fn(async (id: string) => id === "ordinary-lead"),
    boundAgentId: (source: unknown) => (source === boundAgent ? "ordinary-lead" : null),
  };
  const origin = new OwnerDelegatedOperationControl({ ...options, serverId: "origin" });
  const destination = new OwnerDelegatedOperationControl({ ...options, serverId: "destination" });
  await expect(destination.issue({ principalId: "owner" }, scope, 5000)).rejects.toThrow(
    "Current authenticated",
  );
  await expect(
    destination.issue(
      owner,
      { ...scope, target: { ...scope.target, workspaceId: "missing" } },
      5000,
    ),
  ).rejects.toThrow("exact registered");
  const { grant, credential } = await destination.issue(owner, scope, 5000);
  await expect(
    origin.adopt(
      owner,
      {
        ...grant,
        scope: { ...scope, subject: { ...scope.subject, originAgentId: "unregistered" } },
      },
      credential,
    ),
  ).rejects.toThrow("not registered");
  await expect(origin.adopt(owner, grant, credential)).resolves.toEqual({
    grantId: grant.grantId,
    expiresAt: grant.expiresAt,
  });
  const send = async (secret: string, target: DelegatedOperationScope) => {
    if (!destination.permits(secret, target)) throw Error("Destination refused");
    return { archived: true };
  };
  await expect(origin.runForBoundAgent(boundAgent, scope, send)).resolves.toEqual({
    archived: true,
  });
  currentOwner = false;
  await expect(destination.issue(owner, scope, 5000)).rejects.toThrow("Current authenticated");
  currentOwner = true;
  expect(destination.revoke(owner, grant.grantId)).toBe(true);
  await expect(origin.runForBoundAgent(boundAgent, scope, send)).rejects.toThrow(
    "Destination refused",
  );
});
