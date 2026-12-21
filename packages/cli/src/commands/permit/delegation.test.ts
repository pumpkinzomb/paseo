import { describe, expect, it, vi } from "vitest";
import { answerMemoryLookup, issueAndAdopt } from "./delegation.js";

type OwnerClient = Parameters<typeof issueAndAdopt>[0];
type Issue = Parameters<typeof issueAndAdopt>[1];
const scope: Issue["scope"] = {
  action: "agent.model.update",
  subject: { originServerId: "origin", originAgentId: "lead" },
  target: { destinationServerId: "destination", projectId: "p", workspaceId: "w", agentId: "a" },
};
const issue: Issue = { kind: "issue", scope, durationMs: 60000 };
const grantId = "22222222-2222-4222-8222-222222222222";
const credential = "x".repeat(43);
function fixture(actualScope = scope, serverId = "destination", failRevoke = false) {
  const grant = { grantId, scope: actualScope, expiresAt: Date.now() + 59000 };
  const call = vi.fn(async (op: { kind: string }) => {
    if (op.kind === "issue")
      return { requestId: "test", error: null, result: { grant, credential } };
    if (failRevoke) throw Error(credential);
    return { requestId: "test", error: null, result: { removed: true } };
  });
  const owner = {
    getLastServerInfoMessage: () => ({ serverId }),
    manageDelegatedOperation: call,
  } as unknown as OwnerClient;
  return { call, owner, grant };
}

describe("owner CLI issue and adopt", () => {
  it("returns only the id and expiry after adopted custody", async () => {
    const f = fixture();
    const adopt = vi.fn(async () => {});
    await expect(issueAndAdopt(f.owner, issue, adopt)).resolves.toEqual({
      grantId,
      expiresAt: f.grant.expiresAt,
    });
    expect(adopt).toHaveBeenCalledWith({ kind: "adopt", grant: f.grant, credential });
  });

  it("sends nothing if the selected destination does not match", async () => {
    const f = fixture(scope, "wrong");
    await expect(issueAndAdopt(f.owner, issue, vi.fn())).rejects.toThrow("does not match");
    expect(f.call).not.toHaveBeenCalled();
  });

  it("revokes when returned scope differs, before giving the origin any credential", async () => {
    const f = fixture({ ...scope, target: { ...scope.target, workspaceId: "other" } });
    const adopt = vi.fn();
    await expect(issueAndAdopt(f.owner, issue, adopt)).rejects.toThrow("not active");
    expect(adopt).not.toHaveBeenCalled();
    expect(f.call).toHaveBeenLastCalledWith({ kind: "revoke", grantId });
  });

  it("revokes on a failed handoff without exposing raw transport errors", async () => {
    const f = fixture(scope, "destination", true);
    await expect(
      issueAndAdopt(f.owner, issue, async () => {
        throw Error(credential);
      }),
    ).rejects.toThrow(`Revoke grant ${grantId} on this destination`);
    expect(f.call).toHaveBeenLastCalledWith({ kind: "revoke", grantId });
  });
});

it("memory bridge binds the server, forwards only results and cannot fan out or write", async () => {
  const linked = { hits: [], more: false, unavailable: [] };
  const manageOwnerMemory = vi.fn(async () => ({ entries: ["private"], linked }));
  const client = {
    getLastServerInfoMessage: () => ({ serverId: "mini" }),
    manageOwnerMemory,
  } as unknown as OwnerClient;
  const id = "22222222-2222-4222-8222-222222222222";
  const search = { query: "render", page: 0, automatic: true };
  await expect(
    answerMemoryLookup(client, JSON.stringify({ id, serverId: "other", search })),
  ).rejects.toThrow();
  await expect(
    answerMemoryLookup(
      client,
      JSON.stringify({ id, serverId: "mini", search: { ...search, kind: "save" } }),
    ),
  ).rejects.toThrow();
  expect(
    await answerMemoryLookup(client, JSON.stringify({ id, serverId: "mini", search })),
  ).toEqual({ id, result: linked });
  expect(manageOwnerMemory.mock.calls).toEqual([[{ kind: "read", localOnly: true, search }]]);
});
