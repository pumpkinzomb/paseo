import { expect, test, vi } from "vitest";
import { DelegatedOperationCustody } from "./delegated-operation-custody.js";
import {
  DelegatedOperationGrants,
  type DelegatedOperationScope,
} from "./delegated-operation-grants.js";

const owner = {};
const accepted = {};
const unrelated = {};
const scope = {
  subject: { originServerId: "macbook", originAgentId: "lead-1" },
  target: {
    destinationServerId: "mini",
    projectId: "p",
    workspaceId: "job",
    sourceWorkspaceId: "root",
  },
  action: "workspace.conversation.archive",
} satisfies DelegatedOperationScope;

test("local custody uses the authenticated Lead and exact scope and destination revocation remains authoritative", async () => {
  const destination = new DelegatedOperationGrants({
    isOwnerCurrent: (source) => source === owner,
  });
  const issuer = destination.issue(owner, scope, 5000);
  const origin = new DelegatedOperationCustody({
    serverId: "macbook",
    verifiedOwner: (source) => source === owner,
    boundAgentId: (caller) =>
      caller === accepted ? "lead-1" : caller === unrelated ? "other" : null,
  });
  const send = vi.fn(async (token: string, attested: DelegatedOperationScope) => {
    if (!destination.verify(token, attested)) throw Error("Destination denied this grant");
    return { archived: true };
  });
  expect(() => origin.adopt({}, issuer.grant, issuer.credential)).toThrow("Current owner");
  origin.adopt(owner, issuer.grant, issuer.credential);
  await expect(origin.runWithCredential({}, scope, send)).rejects.toThrow("Authenticated");
  await expect(origin.runWithCredential(unrelated, scope, send)).rejects.toThrow("No current");
  expect(send).not.toHaveBeenCalled();
  await expect(origin.runWithCredential(accepted, scope, send)).resolves.toEqual({
    archived: true,
  });
  expect(destination.revoke(owner, issuer.grant.grantId)).toBe(true);
  await expect(origin.runWithCredential(accepted, scope, send)).rejects.toThrow(
    "Destination denied",
  );
  expect(origin.forget(owner, issuer.grant.grantId)).toBe(true);
  await expect(origin.runWithCredential(accepted, scope, send)).rejects.toThrow("No current");
});
