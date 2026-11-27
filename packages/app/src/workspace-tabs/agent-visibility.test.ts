import {
  retiredDelegatedTask,
  retiredTaskTarget,
  retiredTaskReturnRoute,
} from "@/components/sidebar/task-lifecycle";
import { workspace as workspaceFixture } from "@/plugins/client-state/fixtures";
import type { DaemonClient } from "@getpaseo/client/internal/daemon-client";
import { afterEach, describe, expect, it } from "vitest";
import { useSessionStore, type Agent, type WorkspaceDescriptor } from "@/stores/session-store";
import { createWorkspaceLayoutStore } from "@/stores/workspace-layout-store";
import {
  buildWorkspaceTabSnapshot,
  createWorkspaceAgentVisibilitySelector,
  deriveWorkspaceAgentVisibility,
  shouldPruneWorkspaceAgentTab,
  workspaceAgentVisibilityEqual,
} from "@/workspace-tabs/agent-visibility";

function makeAgent(input: {
  id: string;
  cwd: string;
  workspaceId?: string;
  parentAgentId?: string | null;
  archivedAt?: Date | null;
  createdAt?: Date;
  lastActivityAt?: Date;
  background?: boolean;
}): Agent {
  const createdAt = input.createdAt ?? new Date("2026-03-04T00:00:00.000Z");
  const lastActivityAt = input.lastActivityAt ?? createdAt;
  return {
    serverId: "srv",
    id: input.id,
    provider: "codex",
    status: "idle",
    turn: { phase: "idle", cancellationRequestId: null },
    createdAt,
    updatedAt: createdAt,
    lastUserMessageAt: null,
    lastActivityAt,
    capabilities: {
      supportsStreaming: true,
      supportsSessionPersistence: true,
      supportsDynamicModes: true,
      supportsMcpServers: true,
      supportsReasoningStream: true,
      supportsToolInvocations: true,
    },
    currentModeId: null,
    availableModes: [],
    pendingPermissions: [],
    persistence: null,
    runtimeInfo: {
      provider: "codex",
      sessionId: null,
    },
    title: null,
    cwd: input.cwd,
    workspaceId: input.workspaceId,
    model: null,
    thinkingOptionId: null,
    parentAgentId: input.parentAgentId ?? null,
    labels: {},
    requiresAttention: false,
    attentionReason: null,
    attentionTimestamp: null,
    archivedAt: input.archivedAt ?? null,
    background: input.background ?? false,
  };
}

const WORKSPACE_ID = "ws-1";

describe("workspace agent visibility", () => {
  it("removes a restored pinned tab from an unrelated workspace once its owner is known", async () => {
    const values = new Map<string, string>();
    const storage = {
      getItem: async (key: string) => values.get(key) ?? null,
      setItem: async (key: string, value: string) => {
        values.set(key, value);
      },
      removeItem: async (key: string) => {
        values.delete(key);
      },
    };
    const original = createWorkspaceLayoutStore(undefined, storage);
    await original.persist.rehydrate();
    const agent = makeAgent({ id: "restored-agent", cwd: "/project-a", workspaceId: "ws-a" });
    for (const workspaceId of ["ws-a", "ws-b"]) {
      original.getState().openTab({
        workspaceKey: `srv:${workspaceId}`,
        target: { kind: "agent", agentId: agent.id },
        intent: "reveal",
        pin: true,
      });
    }
    const restored = createWorkspaceLayoutStore(undefined, storage);
    await restored.persist.rehydrate();
    const sessionAgents = new Map([[agent.id, agent]]);
    const beforeHydration = buildWorkspaceTabSnapshot({
      agentVisibility: deriveWorkspaceAgentVisibility({ sessionAgents, workspaceId: "ws-b" }),
      agentsHydrated: false,
      terminalsHydrated: true,
      knownTerminalIds: [],
      standaloneTerminalIds: [],
      hasActivePendingTerminalCreate: false,
      hasActivePendingDraftCreate: false,
    });
    restored.getState().reconcileTabs("srv:ws-b", beforeHydration);
    expect(restored.getState().pinnedAgentIdsByWorkspace["srv:ws-b"]).toEqual(new Set([agent.id]));
    for (const workspaceId of ["ws-a", "ws-b"]) {
      restored.getState().reconcileTabs(
        `srv:${workspaceId}`,
        buildWorkspaceTabSnapshot({
          agentVisibility: deriveWorkspaceAgentVisibility({ sessionAgents, workspaceId }),
          agentsHydrated: true,
          terminalsHydrated: true,
          knownTerminalIds: [],
          standaloneTerminalIds: [],
          hasActivePendingTerminalCreate: false,
          hasActivePendingDraftCreate: false,
        }),
      );
    }

    expect(
      restored
        .getState()
        .getWorkspaceTabs("srv:ws-a")
        .filter((tab) => tab.target.kind === "agent")
        .map((tab) => tab.target),
    ).toEqual([{ kind: "agent", agentId: agent.id }]);
    expect(
      restored
        .getState()
        .getWorkspaceTabs("srv:ws-b")
        .filter((tab) => tab.target.kind === "agent"),
    ).toEqual([]);
    expect(restored.getState().pinnedAgentIdsByWorkspace["srv:ws-b"]).toBeUndefined();
  });

  it("keeps a background agent active without auto-opening its tab", () => {
    const visible = makeAgent({ id: "visible", cwd: "/repo", workspaceId: WORKSPACE_ID });
    const classifier = makeAgent({
      id: "classifier",
      cwd: "/repo",
      workspaceId: WORKSPACE_ID,
      background: true,
    });
    const result = deriveWorkspaceAgentVisibility({
      workspaceId: WORKSPACE_ID,
      sessionAgents: new Map([
        [visible.id, visible],
        [classifier.id, classifier],
      ]),
    });

    expect(result.autoOpenAgentIds).toEqual(new Set([visible.id]));
    expect(result.activeAgentIds).toEqual(new Set([visible.id, classifier.id]));
    expect(
      shouldPruneWorkspaceAgentTab({
        agentId: classifier.id,
        agentsHydrated: true,
        activeAgentIds: result.activeAgentIds,
      }),
    ).toBe(false);
  });

  it("uses directory ownership before historical details when identifying foreign agents", () => {
    const own = makeAgent({ id: "own", cwd: "/repo", workspaceId: WORKSPACE_ID });
    const foreign = makeAgent({ id: "foreign", cwd: "/repo", workspaceId: "ws-2" });
    const unknown = makeAgent({ id: "unknown", cwd: "/repo" });
    const result = deriveWorkspaceAgentVisibility({
      workspaceId: WORKSPACE_ID,
      sessionAgents: new Map([
        [own.id, own],
        [foreign.id, foreign],
        [unknown.id, unknown],
      ]),
      agentDetails: new Map([
        [own.id, { ...own, workspaceId: "ws-2" }],
        [foreign.id, { ...foreign, workspaceId: WORKSPACE_ID }],
        [unknown.id, { ...unknown, workspaceId: "ws-2" }],
      ]),
    });

    expect(result.activeAgentIds).toEqual(new Set([own.id]));
    expect(result.foreignAgentIds).toEqual(new Set([foreign.id]));
  });

  it("recognizes foreign historical ownership without making archived or unknown agents foreign", () => {
    const archived = makeAgent({
      id: "archived",
      cwd: "/repo",
      workspaceId: WORKSPACE_ID,
      archivedAt: new Date("2026-03-04T00:01:00.000Z"),
    });
    const foreign = { ...archived, id: "foreign", workspaceId: "ws-2" };
    const unknown = { ...archived, id: "unknown", workspaceId: undefined };
    const result = deriveWorkspaceAgentVisibility({
      workspaceId: WORKSPACE_ID,
      sessionAgents: new Map(),
      agentDetails: new Map([
        [archived.id, archived],
        [foreign.id, foreign],
        [unknown.id, unknown],
      ]),
    });

    expect(result.activeAgentIds).toEqual(new Set());
    expect(result.foreignAgentIds).toEqual(new Set([foreign.id]));
  });

  it("keeps subagents active while excluding them from auto-open", () => {
    const parent = makeAgent({
      id: "parent-agent",
      cwd: "/repo/worktree",
      workspaceId: WORKSPACE_ID,
    });
    const child = makeAgent({
      id: "child-agent",
      cwd: "/repo/worktree",
      workspaceId: WORKSPACE_ID,
      parentAgentId: "parent-agent",
    });

    const result = deriveWorkspaceAgentVisibility({
      sessionAgents: new Map<string, Agent>([
        [parent.id, parent],
        [child.id, child],
      ]),
      workspaceId: WORKSPACE_ID,
    });

    expect(result.activeAgentIds).toEqual(new Set(["parent-agent", "child-agent"]));
    expect(result.autoOpenAgentIds).toEqual(new Set(["parent-agent"]));
    expect(result.foreignAgentIds).toEqual(new Set());
  });

  it("excludes archived subagents from active and auto-open", () => {
    const archivedChild = makeAgent({
      id: "archived-child",
      cwd: "/repo/worktree",
      workspaceId: WORKSPACE_ID,
      parentAgentId: "parent-agent",
      archivedAt: new Date("2026-03-04T00:01:00.000Z"),
    });

    const result = deriveWorkspaceAgentVisibility({
      sessionAgents: new Map<string, Agent>([[archivedChild.id, archivedChild]]),
      workspaceId: WORKSPACE_ID,
    });

    expect(result.activeAgentIds).toEqual(new Set<string>());
    expect(result.autoOpenAgentIds).toEqual(new Set<string>());
  });

  it("excludes a child from auto-open even when its snapshot arrives before the parent", () => {
    const child = makeAgent({
      id: "child-agent",
      cwd: "/repo/worktree",
      workspaceId: WORKSPACE_ID,
      parentAgentId: "parent-agent",
    });
    const parent = makeAgent({
      id: "parent-agent",
      cwd: "/repo/worktree",
      workspaceId: WORKSPACE_ID,
    });

    const result = deriveWorkspaceAgentVisibility({
      sessionAgents: new Map<string, Agent>([
        [child.id, child],
        [parent.id, parent],
      ]),
      workspaceId: WORKSPACE_ID,
    });

    expect(result.activeAgentIds).toEqual(new Set(["child-agent", "parent-agent"]));
    expect(result.autoOpenAgentIds).toEqual(new Set(["parent-agent"]));
  });

  it("auto-opens a subagent whose parent belongs to another workspace", () => {
    const parent = makeAgent({
      id: "parent-agent",
      cwd: "/repo",
      workspaceId: "ws-parent",
    });
    const child = makeAgent({
      id: "child-agent",
      cwd: "/repo/worktree",
      workspaceId: WORKSPACE_ID,
      parentAgentId: parent.id,
    });

    const result = deriveWorkspaceAgentVisibility({
      sessionAgents: new Map<string, Agent>([
        [parent.id, parent],
        [child.id, child],
      ]),
      workspaceId: WORKSPACE_ID,
    });

    expect(result.activeAgentIds).toEqual(new Set(["child-agent"]));
    expect(result.autoOpenAgentIds).toEqual(new Set(["child-agent"]));
  });

  it("excludes archived agents from the active directory", () => {
    const visible = makeAgent({
      id: "visible-agent",
      cwd: "/repo/worktree",
      workspaceId: WORKSPACE_ID,
      createdAt: new Date("2026-03-04T00:00:00.000Z"),
    });
    const archived = makeAgent({
      id: "archived-agent",
      cwd: "/repo/worktree",
      workspaceId: WORKSPACE_ID,
      archivedAt: new Date("2026-03-04T00:01:00.000Z"),
      createdAt: new Date("2026-03-04T00:01:00.000Z"),
    });
    const otherWorkspace = makeAgent({
      id: "other-workspace-agent",
      cwd: "/repo/other",
      workspaceId: "ws-other",
    });

    const sessionAgents = new Map<string, Agent>([
      [visible.id, visible],
      [archived.id, archived],
      [otherWorkspace.id, otherWorkspace],
    ]);

    const result = deriveWorkspaceAgentVisibility({
      sessionAgents,
      workspaceId: WORKSPACE_ID,
    });

    expect(result.activeAgentIds).toEqual(new Set(["visible-agent"]));
    expect(result.autoOpenAgentIds).toEqual(new Set(["visible-agent"]));
  });

  it("does not make historical details active", () => {
    const active = makeAgent({
      id: "active-agent",
      cwd: "/repo/worktree",
      workspaceId: WORKSPACE_ID,
    });
    const historicalDetail = makeAgent({
      id: "historical-agent",
      cwd: "/repo/worktree",
      workspaceId: WORKSPACE_ID,
      archivedAt: new Date("2026-03-04T00:01:00.000Z"),
    });

    const result = deriveWorkspaceAgentVisibility({
      sessionAgents: new Map([[active.id, active]]),
      agentDetails: new Map([[historicalDetail.id, historicalDetail]]),
      workspaceId: WORKSPACE_ID,
    });

    expect(result.activeAgentIds).toEqual(new Set(["active-agent"]));
  });

  it("prunes archived agent tabs so archiving on one client closes tabs on all clients", () => {
    const activeAgentIds = new Set<string>();

    expect(
      shouldPruneWorkspaceAgentTab({
        agentId: "archived-agent",
        agentsHydrated: true,
        activeAgentIds,
      }),
    ).toBe(true);
  });

  it("prunes pinned archived agent tabs because archive state is authoritative", () => {
    expect(
      shouldPruneWorkspaceAgentTab({
        agentId: "archived-agent",
        agentsHydrated: true,
        activeAgentIds: new Set<string>(),
      }),
    ).toBe(true);
  });

  it("does not prune active agent tabs", () => {
    const activeAgentIds = new Set(["active-agent"]);

    expect(
      shouldPruneWorkspaceAgentTab({
        agentId: "active-agent",
        agentsHydrated: true,
        activeAgentIds,
      }),
    ).toBe(false);
  });

  it("prunes agent tabs once agents are hydrated and the agent is missing from activeAgentIds", () => {
    expect(
      shouldPruneWorkspaceAgentTab({
        agentId: "missing-agent",
        agentsHydrated: true,
        activeAgentIds: new Set<string>(),
      }),
    ).toBe(true);
  });

  it("matches agents by workspaceId regardless of cwd", () => {
    const sessionAgents = new Map<string, Agent>([
      [
        "stamped-agent",
        makeAgent({
          id: "stamped-agent",
          cwd: "/repo/subdir",
          workspaceId: "ws-1",
        }),
      ],
    ]);

    const result = deriveWorkspaceAgentVisibility({
      sessionAgents,
      workspaceId: "ws-1",
    });

    expect(result.activeAgentIds).toEqual(new Set(["stamped-agent"]));
  });

  it("excludes a stamped agent whose workspaceId belongs to another workspace sharing the cwd", () => {
    const sessionAgents = new Map<string, Agent>([
      [
        "other-ws-agent",
        makeAgent({
          id: "other-ws-agent",
          cwd: "/repo/worktree",
          workspaceId: "ws-2",
        }),
      ],
    ]);

    const result = deriveWorkspaceAgentVisibility({
      sessionAgents,
      workspaceId: "ws-1",
    });

    expect(result.activeAgentIds).toEqual(new Set<string>());
    expect(result.foreignAgentIds).toEqual(new Set(["other-ws-agent"]));
  });

  it("excludes agents without a workspaceId", () => {
    const sessionAgents = new Map<string, Agent>([
      ["ownerless-agent", makeAgent({ id: "ownerless-agent", cwd: "/repo/worktree" })],
    ]);

    const result = deriveWorkspaceAgentVisibility({
      sessionAgents,
      workspaceId: "ws-1",
    });

    expect(result.activeAgentIds).toEqual(new Set<string>());
    expect(result.foreignAgentIds).toEqual(new Set<string>());
  });

  it("builds the tab reconciliation snapshot without callers unpacking agent visibility", () => {
    const agentVisibility = {
      activeAgentIds: new Set(["active-agent"]),
      autoOpenAgentIds: new Set(["root-agent"]),
      foreignAgentIds: new Set(["foreign-agent"]),
    };

    expect(
      buildWorkspaceTabSnapshot({
        agentVisibility,
        agentsHydrated: true,
        terminalsHydrated: true,
        knownTerminalIds: ["terminal-1", "script-terminal"],
        standaloneTerminalIds: ["terminal-1"],
        hasActivePendingTerminalCreate: false,
        hasActivePendingDraftCreate: false,
      }),
    ).toEqual({
      agentsHydrated: true,
      terminalsHydrated: true,
      activeAgentIds: agentVisibility.activeAgentIds,
      autoOpenAgentIds: agentVisibility.autoOpenAgentIds,
      foreignAgentIds: agentVisibility.foreignAgentIds,
      knownTerminalIds: ["terminal-1", "script-terminal"],
      standaloneTerminalIds: ["terminal-1"],
      hasActivePendingTerminalCreate: false,
      hasActivePendingDraftCreate: false,
    });
  });

  describe("createWorkspaceAgentVisibilitySelector", () => {
    const SERVER_ID = "srv";

    class IterationCountingMap<K, V> extends Map<K, V> {
      iterations = 0;
      override values() {
        this.iterations += 1;
        return super.values();
      }
      override entries() {
        this.iterations += 1;
        return super.entries();
      }
      override [Symbol.iterator]() {
        this.iterations += 1;
        return super[Symbol.iterator]();
      }
    }

    function seedSession(agents: Map<string, Agent>): void {
      useSessionStore.getState().initializeSession(SERVER_ID, null as unknown as DaemonClient);
      useSessionStore.getState().setAgents(SERVER_ID, agents);
    }

    function streamTick(text: string): void {
      useSessionStore.getState().setAgentStreamState(SERVER_ID, "parent-agent", {
        head: [
          {
            kind: "assistant_message",
            id: "message-1",
            text,
            timestamp: new Date("2026-03-04T00:02:00.000Z"),
          },
        ],
      });
    }

    const parent = makeAgent({ id: "parent-agent", cwd: "/repo", workspaceId: WORKSPACE_ID });
    const child = makeAgent({
      id: "child-agent",
      cwd: "/repo",
      workspaceId: WORKSPACE_ID,
      parentAgentId: parent.id,
    });
    const otherWorkspace = makeAgent({ id: "other-agent", cwd: "/other", workspaceId: "ws-2" });

    afterEach(() => {
      useSessionStore.getState().clearSession(SERVER_ID);
    });

    it("returns the cached result without walking agents when a stream tick leaves them unchanged", () => {
      const agents = new IterationCountingMap<string, Agent>([
        [parent.id, parent],
        [otherWorkspace.id, otherWorkspace],
      ]);
      seedSession(agents);
      const select = createWorkspaceAgentVisibilitySelector({
        serverId: SERVER_ID,
        workspaceId: WORKSPACE_ID,
      });
      const before = select(useSessionStore.getState());
      const iterationsAfterFirstSelect = agents.iterations;

      for (let tick = 0; tick < 100; tick += 1) {
        streamTick(`token ${tick}`);
        expect(select(useSessionStore.getState())).toBe(before);
      }

      expect(useSessionStore.getState().sessions[SERVER_ID]?.agents).toBe(agents);
      expect(agents.iterations).toBe(iterationsAfterFirstSelect);
      expect(before.activeAgentIds).toEqual(new Set([parent.id]));
    });

    it("recomputes when the agents map changes", () => {
      const agents = new Map([[parent.id, parent]]);
      seedSession(agents);
      const select = createWorkspaceAgentVisibilitySelector({
        serverId: SERVER_ID,
        workspaceId: WORKSPACE_ID,
      });
      const before = select(useSessionStore.getState());

      useSessionStore.getState().setAgents(SERVER_ID, new Map(agents).set(child.id, child));
      const after = select(useSessionStore.getState());

      expect(after).not.toBe(before);
      expect(after.activeAgentIds).toEqual(new Set([parent.id, child.id]));
      expect(after.autoOpenAgentIds).toEqual(new Set([parent.id]));
    });

    it("keeps the previous result when a changed agents map yields the same sets", () => {
      const agents = new Map([
        [parent.id, parent],
        [otherWorkspace.id, otherWorkspace],
      ]);
      seedSession(agents);
      const select = createWorkspaceAgentVisibilitySelector({
        serverId: SERVER_ID,
        workspaceId: WORKSPACE_ID,
      });
      const before = select(useSessionStore.getState());

      useSessionStore
        .getState()
        .setAgents(
          SERVER_ID,
          new Map(agents).set(otherWorkspace.id, { ...otherWorkspace, title: "Renamed" }),
        );

      expect(select(useSessionStore.getState())).toBe(before);
    });

    it("recomputes when agent details reveal a parent in another workspace", () => {
      seedSession(new Map([[child.id, child]]));
      const select = createWorkspaceAgentVisibilitySelector({
        serverId: SERVER_ID,
        workspaceId: WORKSPACE_ID,
      });
      expect(select(useSessionStore.getState()).autoOpenAgentIds).toEqual(new Set<string>());

      useSessionStore
        .getState()
        .setAgentDetails(
          SERVER_ID,
          new Map([[parent.id, { ...parent, workspaceId: "ws-parent" }]]),
        );
      const after = select(useSessionStore.getState());

      expect(after.activeAgentIds).toEqual(new Set([child.id]));
      expect(after.autoOpenAgentIds).toEqual(new Set([child.id]));
    });

    it("recomputes when only a previously unknown agent's foreign ownership becomes known", () => {
      seedSession(new Map([[parent.id, parent]]));
      const select = createWorkspaceAgentVisibilitySelector({
        serverId: SERVER_ID,
        workspaceId: WORKSPACE_ID,
      });
      const before = select(useSessionStore.getState());
      useSessionStore
        .getState()
        .setAgentDetails(SERVER_ID, new Map([[otherWorkspace.id, otherWorkspace]]));
      const after = select(useSessionStore.getState());

      expect(after).not.toBe(before);
      expect(after.activeAgentIds).toEqual(before.activeAgentIds);
      expect(after.autoOpenAgentIds).toEqual(before.autoOpenAgentIds);
      expect(after.foreignAgentIds).toEqual(new Set([otherWorkspace.id]));
    });
  });

  describe("workspaceAgentVisibilityEqual", () => {
    it("returns true for identical sets", () => {
      const a = {
        activeAgentIds: new Set(["a", "b"]),
        autoOpenAgentIds: new Set(["a"]),
        foreignAgentIds: new Set(["c"]),
      };
      const b = {
        activeAgentIds: new Set(["a", "b"]),
        autoOpenAgentIds: new Set(["a"]),
        foreignAgentIds: new Set(["c"]),
      };
      expect(workspaceAgentVisibilityEqual(a, b)).toBe(true);
    });

    it("returns false when activeAgentIds differ", () => {
      const a = {
        activeAgentIds: new Set(["a"]),
        autoOpenAgentIds: new Set(["a"]),
        foreignAgentIds: new Set<string>(),
      };
      const b = {
        activeAgentIds: new Set(["b"]),
        autoOpenAgentIds: new Set(["a"]),
        foreignAgentIds: new Set<string>(),
      };
      expect(workspaceAgentVisibilityEqual(a, b)).toBe(false);
    });

    it("returns false when autoOpenAgentIds differ", () => {
      const a = {
        activeAgentIds: new Set(["a", "b"]),
        autoOpenAgentIds: new Set(["a"]),
        foreignAgentIds: new Set<string>(),
      };
      const b = {
        activeAgentIds: new Set(["a", "b"]),
        autoOpenAgentIds: new Set(["b"]),
        foreignAgentIds: new Set<string>(),
      };
      expect(workspaceAgentVisibilityEqual(a, b)).toBe(false);
    });

    it("returns true for empty sets", () => {
      const a = {
        activeAgentIds: new Set<string>(),
        autoOpenAgentIds: new Set<string>(),
        foreignAgentIds: new Set<string>(),
      };
      const b = {
        activeAgentIds: new Set<string>(),
        autoOpenAgentIds: new Set<string>(),
        foreignAgentIds: new Set<string>(),
      };
      expect(workspaceAgentVisibilityEqual(a, b)).toBe(true);
    });
  });
});

const retiredJournal: import("@getpaseo/protocol/messages").WorkspaceTaskFinalization = {
  id: "review",
  phase: "retired",
  workspaceId: "task",
  serverId: "host",
  root: "/synthetic/task",
  rootDevice: 1,
  rootInode: 2,
  branch: "task",
  headSha: "a".repeat(40),
  sourceWorkspaceId: "source",
  repository: "repository",
  evidenceId: "capture",
  appliedRevision: "a".repeat(40),
  ownershipProof: "reviewed-legacy-intent",
  ownershipRevision: "reviewed",
  disposableRoots: [],
  lead: {
    serverId: "host",
    roomWorkspaceId: "parent",
    logicalId: "logical-a",
    anchorAgentId: "lead-a",
  },
  approvedAt: "now",
  updatedAt: "now",
};

it("accepts only full matching official task retirement evidence including legacy records", () => {
  expect(retiredDelegatedTask({ taskFinalization: retiredJournal }, "host", "task")).toBe(
    retiredJournal,
  );
  expect(
    retiredDelegatedTask(
      { workspacePurpose: "task", taskFinalization: retiredJournal },
      "host",
      "task",
    ),
  ).toBe(retiredJournal);
  for (const task of [
    { workspacePurpose: "preparation" as const, taskFinalization: retiredJournal },
    { taskFinalization: { ...retiredJournal, ownershipRevision: "" } },
    { taskFinalization: { ...retiredJournal, serverId: "foreign" } },
    { taskFinalization: { ...retiredJournal, workspaceId: "foreign" } },
    { taskFinalization: { ...retiredJournal, evidenceId: "" } },
    { taskFinalization: { ...retiredJournal, phase: "blocked" as const } },
    {
      taskFinalization: retiredJournal,
      leadAssociation: { ...retiredJournal.lead, logicalId: "different-lead" },
    },
    {
      taskFinalization: retiredJournal,
      taskCompletion: {
        task: retiredJournal,
        scopeRevision: "new",
        agentIds: [],
        state: "blocked" as const,
        attempts: 1,
        nextAttemptAt: "now",
      },
    },
  ])
    expect(retiredDelegatedTask(task, "host", "task")).toBeNull();
  expect(
    retiredDelegatedTask({ taskFinalization: retiredJournal }, "host", "task", "other-room"),
  ).toBeNull();
});

it("prunes restored retired task agent pins before directory hydration and preserves evidence files", async () => {
  const taskAgent = makeAgent({ id: "task-agent", cwd: "/deleted", workspaceId: "task" });
  const task = { ...workspaceFixture, id: "task", taskFinalization: retiredJournal };
  const parent = { ...workspaceFixture, id: "parent" };
  const session = {
    workspaces: new Map([
      ["task", task],
      ["parent", parent],
    ]),
    agents: new Map([[taskAgent.id, taskAgent]]),
    agentDetails: new Map<string, Agent>(),
  };
  expect(retiredTaskTarget(session, "host", {})).toBeNull();
  const completion = {
    task: retiredJournal,
    scopeRevision: "retired",
    agentIds: ["stored-only-agent"],
    state: "retired" as const,
    attempts: 1,
    nextAttemptAt: "now",
  };
  expect(
    retiredTaskTarget(
      { ...session, workspaces: new Map([["task", { ...task, taskCompletion: completion }]]) },
      "host",
      { agentId: "stored-only-agent" },
    ),
  ).toBe(retiredJournal);
  expect(retiredTaskTarget(session, "host", { agentId: taskAgent.id })).toBe(retiredJournal);
  expect(retiredTaskReturnRoute(session, "host", retiredJournal)).toContain("parent");
  expect(
    retiredTaskReturnRoute(
      { ...session, workspaces: new Map([["task", task]]) },
      "host",
      retiredJournal,
    ),
  ).toBe("/h/host");
  const storage = {
    getItem: async () => null,
    setItem: async () => {},
    removeItem: async () => {},
  };
  const store = createWorkspaceLayoutStore(undefined, storage);
  await store.persist.rehydrate();
  const key = "host:parent";
  store.getState().openTab({
    workspaceKey: key,
    target: { kind: "agent", agentId: taskAgent.id },
    intent: "reveal",
    pin: true,
  });
  store.getState().openTab({
    workspaceKey: key,
    target: { kind: "file", path: "kept-evidence.md" },
    intent: "reveal",
  });
  const visibility = deriveWorkspaceAgentVisibility({
    sessionAgents: session.agents,
    agentDetails: session.agentDetails,
    workspaces: session.workspaces,
    serverId: "host",
    workspaceId: "parent",
  });
  store.getState().reconcileTabs(
    key,
    buildWorkspaceTabSnapshot({
      agentVisibility: visibility,
      agentsHydrated: false,
      terminalsHydrated: false,
      standaloneTerminalIds: [],
      knownTerminalIds: [],
      hasActivePendingTerminalCreate: false,
      hasActivePendingDraftCreate: false,
    }),
  );
  expect(
    store
      .getState()
      .getWorkspaceTabs(key)
      .some((tab) => tab.target.kind === "agent"),
  ).toBe(false);
  expect(
    store
      .getState()
      .getWorkspaceTabs(key)
      .some((tab) => tab.target.kind === "file" && tab.target.path === "kept-evidence.md"),
  ).toBe(true);
  expect(store.getState().pinnedAgentIdsByWorkspace[key]?.has(taskAgent.id)).toBeFalsy();
});

it("uses validated cold archive completion inventory for secondary tabs pins and sheets, preferring current blocked facts", async () => {
  const completion = {
    task: retiredJournal,
    scopeRevision: "retired",
    agentIds: ["first", "second"],
    state: "retired" as const,
    attempts: 1,
    nextAttemptAt: "now",
  };
  const parent = {
    ...workspaceFixture,
    id: "parent",
    archivedSubSessions: [
      {
        workspaceId: "task",
        name: "Task",
        archivedAt: "now",
        agentId: "first",
        taskCompletion: completion,
      },
    ],
  };
  const session = {
    workspaces: new Map([["parent", parent]]),
    agents: new Map<string, Agent>(),
    agentDetails: new Map<string, Agent>(),
  };
  expect(retiredTaskTarget(session, "host", { agentId: "second" })).toBe(retiredJournal);
  const visibility = deriveWorkspaceAgentVisibility({
    sessionAgents: session.agents,
    workspaces: session.workspaces,
    serverId: "host",
    workspaceId: "parent",
  });
  expect(visibility.retiredAgentIds).toEqual(new Set(["first", "second"]));
  const store = createWorkspaceLayoutStore(undefined, {
    getItem: async () => null,
    setItem: async () => {},
    removeItem: async () => {},
  });
  await store.persist.rehydrate();
  const key = "host:parent";
  store.getState().openTab({
    workspaceKey: key,
    target: { kind: "agent", agentId: "second" },
    intent: "reveal",
    pin: true,
  });
  const retiredTab = store
    .getState()
    .getWorkspaceTabs(key)
    .find((tab) => tab.target.kind === "agent")!;
  store.setState({
    sheetsByWorkspace: {
      [key]: [{ tab: retiredTab, policy: { openAsTab: true }, parentTabId: null }],
    },
  });
  store.getState().reconcileTabs(
    key,
    buildWorkspaceTabSnapshot({
      agentVisibility: visibility,
      agentsHydrated: false,
      terminalsHydrated: false,
      knownTerminalIds: [],
      standaloneTerminalIds: [],
      hasActivePendingTerminalCreate: false,
      hasActivePendingDraftCreate: false,
    }),
  );
  expect(
    store
      .getState()
      .getWorkspaceTabs(key)
      .some((tab) => tab.target.kind === "agent"),
  ).toBe(false);
  expect(store.getState().pinnedAgentIdsByWorkspace[key]?.has("second")).toBeFalsy();
  expect(store.getState().sheetsByWorkspace[key]?.length ?? 0).toBe(0);
  const blocked = {
    ...workspaceFixture,
    id: "task",
    taskFinalization: { ...retiredJournal, phase: "blocked" as const },
  };
  const current = {
    ...session,
    workspaces: new Map<string, WorkspaceDescriptor>([...session.workspaces, ["task", blocked]]),
  };
  const select = createWorkspaceAgentVisibilitySelector({
    serverId: "host",
    workspaceId: "parent",
  });
  const beforeUpdate = select({ sessions: { host: current } });
  const afterUpdate = select({ sessions: { host: session } });
  expect(afterUpdate).not.toBe(beforeUpdate);
  expect(afterUpdate.retiredAgentIds).toEqual(new Set(["first", "second"]));
  expect(retiredTaskTarget(current, "host", { agentId: "second" })).toBeNull();
  expect(
    deriveWorkspaceAgentVisibility({
      sessionAgents: current.agents,
      workspaces: current.workspaces,
      serverId: "host",
      workspaceId: "parent",
    }).retiredAgentIds,
  ).toBeUndefined();
});

// Sanitized finite SDK response from the affected parent directory on .21.
import capturedParent from "@/components/sidebar/__fixtures__/captured-completed-parent.json";

it("recognizes all five captured pending approvals beside their final retired journals", () => {
  for (const raw of capturedParent.archivedSubSessions) {
    const item = raw as unknown as Parameters<typeof retiredDelegatedTask>[0];
    expect(raw.taskCompletion.task.phase).toBe("pending");
    expect(raw.taskCompletion.task.approvedAt).not.toBe(raw.taskFinalization.approvedAt);
    expect(
      retiredDelegatedTask(
        item,
        capturedParent.serverId,
        raw.workspaceId,
        capturedParent.parentWorkspaceId,
      ),
    ).toBeTruthy();
    for (const state of ["blocked", "pending", "invalidated"] as const) {
      expect(
        retiredDelegatedTask(
          { ...item, taskCompletion: { ...item.taskCompletion!, state } },
          capturedParent.serverId,
          raw.workspaceId,
        ),
      ).toBeNull();
    }
    for (const key of [
      "serverId",
      "headSha",
      "sourceWorkspaceId",
      "repository",
      "evidenceId",
      "ownershipProof",
      "ownershipRevision",
    ] as const) {
      const changed = structuredClone(item);
      Reflect.set(changed.taskCompletion!.task, key, "foreign");
      expect(retiredDelegatedTask(changed, capturedParent.serverId, raw.workspaceId)).toBeNull();
    }
    const changed = structuredClone(item);
    changed.taskCompletion!.task.lead.anchorAgentId = "foreign";
    expect(retiredDelegatedTask(changed, capturedParent.serverId, raw.workspaceId)).toBeNull();
    changed.taskCompletion!.task = { ...item.taskCompletion!.task, phase: "blocked" };
    expect(retiredDelegatedTask(changed, capturedParent.serverId, raw.workspaceId)).toBeNull();
  }
});

it("excludes only closed explicitly archived source helpers with stored creator and parent proof", () => {
  const serverId = "srv_cn7oUPP5Wfku";
  const parentId = "ae726bff-a0aa-4b5c-addc-e193df0f4e12";
  const roomId = "wks_bc71ce13bddea8b9";
  const sourceId = "wks_1c52de8f538c1cb5";
  const source: WorkspaceDescriptor = {
    ...workspaceFixture,
    ...capturedParent.source,
    workspacePurpose: "source",
  };
  const agents = new Map<string, Agent>(
    capturedParent.archivedHelpers.map((helper) => [
      helper.id,
      {
        ...makeAgent({
          id: helper.id,
          cwd: "/project/paseo",
          workspaceId: helper.workspaceId,
          archivedAt: new Date(helper.archivedAt),
        }),
        serverId,
        title: helper.title,
        status: helper.status as Agent["status"],
        labels: helper.labels,
      },
    ]),
  );
  const session = {
    agents,
    agentDetails: new Map<string, Agent>(),
    workspaces: new Map([
      [sourceId, source],
      [roomId, { ...workspaceFixture, id: roomId }],
    ]),
  };
  for (const id of agents.keys()) {
    const proof = retiredTaskTarget(session, serverId, { agentId: id });
    expect(proof).toEqual({ lead: source.leadAssociation });
    expect(retiredTaskTarget(session, serverId, { agentId: id, workspaceId: sourceId })).toEqual(
      proof,
    );
    expect(
      shouldPruneWorkspaceAgentTab({
        agentId: id,
        agentsHydrated: true,
        activeAgentIds: new Set(),
      }),
    ).toBe(true);
    expect(retiredTaskReturnRoute(session, serverId, proof!)).toContain(parentId);
  }
  expect(retiredTaskTarget(session, serverId, { workspaceId: sourceId })).toBeNull();
  const visibility = deriveWorkspaceAgentVisibility({
    sessionAgents: agents,
    workspaceId: sourceId,
    serverId,
    workspaces: session.workspaces,
  });
  expect(visibility.retiredAgentIds?.size).toBe(3);
  expect(visibility.activeAgentIds.size).toBe(0);
  source.creatorAgent = { serverId, agentId: "unrelated" };
  for (const id of agents.keys())
    expect(retiredTaskTarget(session, serverId, { agentId: id })).toBeNull();
  source.creatorAgent.agentId = parentId;
  for (const agent of agents.values()) {
    agent.archivedAt = null;
    expect(retiredTaskTarget(session, serverId, { agentId: agent.id })).toBeNull();
  }
});
