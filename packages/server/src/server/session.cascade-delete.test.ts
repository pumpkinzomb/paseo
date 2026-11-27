import { expect, it, vi } from "vitest";
import type { AgentRecordDeletePlan } from "@getpaseo/protocol/messages";
import { CascadeDeletePartialError, type CascadeDeleteScope } from "./agent/cascade-delete.js";
import { Session } from "./session.js";

function fixture() {
  const source = {};
  const otherSource = {};
  const target = { id: "root", workspaceId: "workspace", labels: {} };
  const base = {
    workspaceId: "workspace",
    archivedAt: null,
    internal: false,
    independentlyOwned: false,
  };
  const scope: CascadeDeleteScope = {
    roots: ["root"],
    nodes: [
      { ...base, parentId: "root", id: "child", identity: "child", active: true },
      { ...base, parentId: null, id: "root", identity: "root", active: true },
    ],
  };
  const inspect = vi.fn(async () => scope);
  const execute = vi.fn(async () => ["child", "root"]);
  const emit = vi.fn();
  const handler = Object.create(Session.prototype);
  Object.assign(handler, {
    cascadeDeletePlans: new Map(),
    agentManager: { inspectCascadeDelete: inspect, executeCascadeDelete: execute },
    agentStorage: { get: async (id: string) => (id === target.id ? target : null) },
    emitForSource: emit,
  });
  const prepare = async (ws?: string) => {
    await Reflect.get(handler, "handleAgentRecordDeletePrepare").call(
      handler,
      {
        type: "agent.record.delete.prepare.request",
        requestId: "prepare",
        agentId: "root",
        expectedWorkspaceId: ws,
      },
      source,
    );
    return emit.mock.lastCall?.[0].payload as {
      plan: AgentRecordDeletePlan | null;
      error: string | null;
    };
  };
  const apply = async (token: string, owner: object = source, agentId = "root") => {
    await Reflect.get(handler, "handleAgentRecordDeleteCascade").call(
      handler,
      {
        type: "agent.record.delete.cascade.request",
        requestId: "apply",
        agentId,
        deletePlanToken: token,
      },
      owner,
    );
    return emit.mock.lastCall?.[0].payload as { agentIds: string[]; error: string | null };
  };
  return { prepare, apply, inspect, execute, otherSource, scope };
}

it("cascade RPC previews without deleting; active child count excludes parent and token is bound to source and agent", async () => {
  const f = fixture();
  const result = await f.prepare("workspace");
  expect(result).toMatchObject({
    plan: {
      agentIds: ["child", "root"],
      descendantCount: 1,
      activeDescendantCount: 1,
      runningAgentIds: ["child"],
    },
    error: null,
  });
  expect(f.execute).not.toHaveBeenCalled();
  const token = result.plan!.token;
  expect(await f.apply(token, f.otherSource)).toMatchObject({
    agentIds: [],
    error: expect.stringContaining("expired or changed"),
  });
  expect(await f.apply(token, undefined, "child")).toMatchObject({
    agentIds: [],
    error: expect.stringContaining("expired or changed"),
  });
  expect(f.execute).not.toHaveBeenCalled();
  expect(await f.apply(token)).toMatchObject({ agentIds: ["child", "root"], error: null });
  expect(f.execute).toHaveBeenCalledExactlyOnceWith(["root"], f.scope);
  expect(await f.apply(token)).toMatchObject({
    agentIds: [],
    error: expect.stringContaining("expired or changed"),
  });
});

it("cascade RPC rejects an old tab workspace before issuing a plan and reports partial affected IDs", async () => {
  const f = fixture();
  expect(await f.prepare("moved")).toMatchObject({
    plan: null,
    error: expect.stringContaining("moved"),
  });
  expect(f.inspect).not.toHaveBeenCalled();
  const { plan } = await f.prepare("workspace");
  f.execute.mockRejectedValueOnce(
    new CascadeDeletePartialError(["child"], new Error("synthetic IO")),
  );
  expect(await f.apply(plan!.token)).toMatchObject({
    agentIds: ["child"],
    error: expect.stringContaining("partially completed"),
  });
});
