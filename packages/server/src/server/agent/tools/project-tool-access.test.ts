import { inheritsProjectReview, projectReviewLabels } from "../project-worker-delegation.js";
import { expect, test } from "vitest";
import type { AgentPermissionRequest } from "../agent-sdk-types.js";
import { markBoundedCodexProjectPlan } from "../runtime-mcp-config.js";
import {
  createProjectToolAccess,
  delegatedToolDecision,
  ownsArchiveDescendant,
} from "./project-tool-access.js";

function fixture() {
  const agent = {
    lifecycle: "idle",
    id: "a",
    workspaceId: "w",
    session: {},
    labels: {} as Record<string, string>,
  };
  const grants = { p: true };
  const deps = {
    serverId: "local",
    callerAgentId: agent.id,
    agentCallerBound: true,
    agentManager: { getAgent: () => ({ ...agent }) },
    workspaceRegistry: {
      get: async (id: string) => ({
        projectId: id === "other" ? "q" : "p",
        archivedAt: null,
        untrustedSource: id === "unsafe",
      }),
    },
    projectRegistry: { get: async () => ({ archivedAt: null }) },
    daemonConfigStore: { get: () => ({ projectWorkerDelegation: grants }) },
  };
  const access = createProjectToolAccess(
    deps as unknown as Parameters<typeof createProjectToolAccess>[0],
    null,
  );
  return { agent, access, grants };
}

const target = { id: "b", workspaceId: "second" };

test("changing work roles in a live catalog does not change project access", async () => {
  const { agent, access, grants } = fixture();
  for (const parent of ["remote", "", "local"]) {
    agent.labels = parent ? { "paseo.parent-agent-id": parent } : { "paseo.role": "assistant" };
    expect(await access.canManage(target, "archive")).toBe(true);
    expect(await access.canManage(target, "review")).toBe(true);
  }
  grants.p = false;
  expect(await access.canManage(target, "review")).toBe(false);
  expect(await access.canManage(target, "archive")).toBe(true);
});

test("self, untrusted, unrelated and stale requests are excluded", async () => {
  const { agent, access } = fixture();
  expect(await access.canManage(agent, "review")).toBe(false);
  for (const workspaceId of ["unsafe", "other"]) {
    expect(await access.canManage({ ...target, workspaceId }, "archive")).toBe(false);
  }
  const pending = access.canManage(target, "review");
  agent.session = {};
  expect(await pending).toBe(false);
  agent.lifecycle = "closed";
  expect(await access.isCurrent()).toBe(false);
});

test("delegation follows the original bounded request and mode", () => {
  const plan = { kind: "plan", name: "CodexPlanApproval" } as AgentPermissionRequest;
  markBoundedCodexProjectPlan(plan, "project-write");
  expect(delegatedToolDecision(plan, "project-write", "allow")).toEqual({ behavior: "allow" });
  expect(delegatedToolDecision({ ...plan }, "project-write", "allow")).toBeUndefined();
  expect(delegatedToolDecision(plan, "agent", "allow")).toBeUndefined();
});

test("direct local archive survives project and workspace retirement without granting review", async () => {
  const { agent, access } = fixture();
  const worker = {
    ...target,
    workspaceId: "other",
    labels: { "paseo.parent-agent-id": agent.id, "paseo.parent-server-id": "local" },
  };
  expect(await access.canManage(worker, "archive")).toBe(true);
  expect(await access.canManage(worker, "review")).toBe(false);
  expect(
    await access.canManage({ ...worker, workspaceId: undefined, background: true }, "archive"),
  ).toBe(true);
  expect(
    await access.canManage(
      { ...worker, labels: { "paseo.parent-agent-id": "different" } },
      "archive",
    ),
  ).toBe(false);
  expect(
    await access.canManage(
      { ...worker, labels: { ...worker.labels, "paseo.parent-server-id": "remote" } },
      "archive",
    ),
  ).toBe(false);
  agent.lifecycle = "closed";
  expect(await access.canManage(worker, "archive")).toBe(false);
});

test("only an automatic parent passes the project reviewer preference", () => {
  const cursor = { provider: "cursor", currentModeId: "agent" };
  expect(projectReviewLabels(cursor, "project-write")).toEqual({
    "paseo.project-auto-review": "true",
  });
  expect(projectReviewLabels(cursor, "project-write", "auto")).toEqual({});
  expect(
    projectReviewLabels(
      { ...cursor, effectiveOptions: { cursor_approval_mode: "manual" } },
      "project-write",
    ),
  ).toEqual({});
  expect(inheritsProjectReview({ provider: "claude", currentModeId: "auto" })).toBe(true);
  expect(inheritsProjectReview({ provider: "codex", currentModeId: "auto-review" })).toBe(true);
  expect(inheritsProjectReview({ provider: "codex", currentModeId: "auto" })).toBe(false);
  expect(inheritsProjectReview({ provider: "claude", currentModeId: "default" })).toBe(false);
  expect(
    inheritsProjectReview({
      provider: "codex",
      currentModeId: "project-write",
      labels: { "paseo.project-auto-review": "true" },
    }),
  ).toBe(true);
});

test("remote archive follows stored links, distinguishes hosts and stops at cycles", async () => {
  const parent = (agentId: string, serverId = "local") => ({
    "paseo.parent-agent-id": agentId,
    "paseo.parent-server-id": serverId,
  });
  const child = { id: "child", labels: parent("mid") };
  let labels = parent("lead", "book");
  const deps = {
    serverId: "local",
    agentManager: { getAgent: () => undefined },
    agentStorage: {
      get: async (id: string) => (id === "mid" ? { labels, archivedAt: "yesterday" } : undefined),
    },
  } as unknown as Parameters<typeof ownsArchiveDescendant>[0];
  const check = (serverId: string) =>
    ownsArchiveDescendant(deps, { serverId, agentId: "lead" }, child);
  expect(await check("book")).toBe(true);
  expect(await check("other")).toBe(false);
  labels = parent("child");
  expect(await check("book")).toBe(false);
});
