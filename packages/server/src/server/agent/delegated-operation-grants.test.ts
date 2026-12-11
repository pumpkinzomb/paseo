import { expect, test } from "vitest";
import {
  DelegatedOperationGrants,
  type DelegatedOperationScope,
} from "./delegated-operation-grants.js";

const owner = {};
const scope = {
  subject: { originServerId: "macbook", originAgentId: "ordinary-lead-a" },
  target: {
    destinationServerId: "macmini",
    projectId: "project-a",
    workspaceId: "task-a",
    sourceWorkspaceId: "workspace-root-a",
  },
  action: "workspace.conversation.archive",
} satisfies DelegatedOperationScope;

test("an ordinary Lead may use an exact grant until owner revocation or expiry", () => {
  let now = 0;
  const grants = new DelegatedOperationGrants({
    isOwnerCurrent: (source) => source === owner,
    now: () => now,
  });
  expect(() => grants.issue({}, scope, 1000)).toThrow("Current owner approval");
  const first = grants.issue(owner, scope, 1000);
  expect(grants.verify(first.credential, scope)).toEqual(first.grant);
  expect(grants.verify(first.credential, scope)).toEqual(first.grant);
  expect(() => grants.revoke({}, first.grant.grantId)).toThrow("Current owner approval");
  expect(grants.revoke(owner, first.grant.grantId)).toBe(true);
  expect(grants.verify(first.credential, scope)).toBeNull();
  const next = grants.issue(owner, scope, 1000);
  now = 1000;
  expect(grants.verify(next.credential, scope)).toBeNull();
});

test("a grant cannot cross a Lead, origin host, destination host, project, workspace, action or agent", () => {
  const grants = new DelegatedOperationGrants({ isOwnerCurrent: (source) => source === owner });
  const { credential } = grants.issue(owner, scope, 1000);
  const changed: DelegatedOperationScope[] = [
    { ...scope, subject: { ...scope.subject, originAgentId: "unrelated-lead" } },
    { ...scope, subject: { ...scope.subject, originServerId: "unpaired" } },
    { ...scope, target: { ...scope.target, destinationServerId: "third-host" } },
    { ...scope, target: { ...scope.target, projectId: "wrong-project" } },
    { ...scope, target: { ...scope.target, workspaceId: "task-a-2" } },
    { ...scope, target: { ...scope.target, sourceWorkspaceId: "workspace-root-b" } },
    { ...scope, action: "workspace.cleanup.inspect" },
  ];
  for (const wrong of changed) expect(grants.verify(credential, wrong)).toBeNull();
  const agent = {
    ...scope,
    target: { ...scope.target, sourceWorkspaceId: undefined, agentId: "agent-1" },
    action: "agent.model.update",
  } satisfies DelegatedOperationScope;
  const model = grants.issue(owner, agent, 1000);
  expect(grants.verify(model.credential, { ...agent, action: "agent.provider.switch" })).toBeNull();
  expect(
    grants.verify(model.credential, { ...agent, target: { ...agent.target, agentId: "agent-2" } }),
  ).toBeNull();
});

test("copied metadata has no bearer, cannot alter a grant and cannot register wildcard resources", () => {
  const grants = new DelegatedOperationGrants({
    isOwnerCurrent: (source) => source === owner,
    maxGrants: 1,
  });
  const { credential, grant } = grants.issue(owner, scope, 1000);
  expect(JSON.stringify(grant)).not.toContain(credential);
  expect(grants.verify(grant.grantId, scope)).toBeNull();
  expect(() =>
    grants.issue(owner, { ...scope, target: { ...scope.target, workspaceId: "*" } }, 1000),
  ).toThrow("Invalid exact");
  expect(() => grants.issue(owner, scope, 1000)).toThrow("Too many active");
  expect(grants.verify(credential, scope)).toEqual(grant);
});
