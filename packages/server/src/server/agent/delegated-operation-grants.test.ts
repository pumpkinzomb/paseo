import { expect, test } from "vitest";
import {
  DelegatedOperationGrants,
  type DelegatedOperationScope,
  workspaceTaskScopes,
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

test("project task issuance is all-or-nothing and every capability expires together", () => {
  let now = 1;
  const grants = new DelegatedOperationGrants({
    isOwnerCurrent: (source) => source === owner,
    now: () => now,
    maxGrants: 4,
  });
  const scopes = workspaceTaskScopes(
    {
      ...scope,
      target: { ...scope.target, sourceWorkspaceId: undefined },
      action: "workspace.files.read",
    },
    "test",
    true,
  );
  const old = grants.issue(owner, scope, 2000);
  expect(() => grants.issueBatch(owner, scopes, 1000)).toThrow("Too many active");
  expect(grants.verify(old.credential, scope)).toEqual(old.grant);
  grants.revoke(owner, old.grant.grantId);
  expect(() => grants.issueBatch({}, scopes, 1000)).toThrow("Current owner approval");
  const issued = grants.issueBatch(owner, scopes, 1000);
  expect(issued.map(({ grant }) => grant.scope.action)).toEqual([
    "workspace.files.read", "workspace.files.edit", "workspace.script.start", "workspace.task.observe",
  ]);
  now = 1000;
  for (const { grant, credential } of issued) {
    expect(grant.expiresAt).toBe(1001);
    expect(grants.verify(credential, grant.scope)).toEqual(grant);
    expect(
      grants.verify(credential, {
        ...grant.scope,
        subject: { ...grant.scope.subject, originAgentId: "unlinked-lead" },
      }),
    ).toBeNull();
  }
  now = 1001;
  for (const { grant, credential } of issued)
    expect(grants.verify(credential, grant.scope)).toBeNull();
});
