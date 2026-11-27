import { prepareLeadOwnedRunsForInstalledUpdate } from "./installed-update-agents.js";
import { parseStoredAgentRecord } from "./agent/agent-storage.js";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { expect, test, onTestFinished } from "vitest";
import { MutableDaemonConfigSchema } from "@getpaseo/protocol/messages";
import { DaemonConfigStore } from "./daemon-config-store.js";
import { loadPersistedConfig } from "./persisted-config.js";
import {
  createIdleRuntimeCleanup,
  type RuntimeCleanupCandidate,
} from "./agent/idle-runtime-cleanup/index.js";
import { createTestLogger } from "../test-utils/test-logger.js";

import { fanOutReconciledWorkspaceUpdates, connectIdleRuntimeCleanupConfig } from "./bootstrap.js";

test("reconciliation emits workspace updates when observer sync fails", async () => {
  const emittedWorkspaceIds: string[][] = [];
  const syncFailure = new Error("workspace observer unavailable");

  await fanOutReconciledWorkspaceUpdates({
    sessions: [
      {
        syncWorkspaceGitObserversForExternalWorkspaceIds: async () => {
          throw syncFailure;
        },
        emitWorkspaceUpdatesForExternalWorkspaceIds: async (workspaceIds) => {
          emittedWorkspaceIds.push(Array.from(workspaceIds));
        },
      },
    ],
    workspaceIds: ["ws-reclassified"],
    logger: { warn: () => {} },
  });

  expect(emittedWorkspaceIds).toEqual([["ws-reclassified"]]);
});

test("reconciliation isolates workspace update failures between sessions", async () => {
  const emittedWorkspaceIds: string[][] = [];
  const warnings: unknown[] = [];

  await fanOutReconciledWorkspaceUpdates({
    sessions: [
      {
        syncWorkspaceGitObserversForExternalWorkspaceIds: async () => {},
        emitWorkspaceUpdatesForExternalWorkspaceIds: async () => {
          throw new Error("session closed");
        },
      },
      {
        syncWorkspaceGitObserversForExternalWorkspaceIds: async () => {},
        emitWorkspaceUpdatesForExternalWorkspaceIds: async (workspaceIds) => {
          emittedWorkspaceIds.push(Array.from(workspaceIds));
        },
      },
    ],
    workspaceIds: ["ws-reclassified"],
    logger: {
      warn: (context) => {
        warnings.push(context);
      },
    },
  });

  expect(emittedWorkspaceIds).toEqual([["ws-reclassified"]]);
  expect(warnings).toHaveLength(1);
});

// Exercise bootstrap's actual live-config binding with the real collector and store.

function liveCleanupHost() {
  const home = mkdtempSync(path.join(tmpdir(), "paseo-live-cleanup-"));
  writeFileSync(path.join(home, "config.json"), JSON.stringify({ version: 1 }));
  const store = new DaemonConfigStore(
    home,
    MutableDaemonConfigSchema.parse({
      relay: { enabled: true },
      mcp: { injectIntoAgents: false },
      idleRuntimeCleanup: true,
    }),
    undefined,
    {
      reloadSource: {
        resolve: (persisted) => ({
          mutable: MutableDaemonConfigSchema.parse({
            relay: { enabled: true },
            mcp: { injectIntoAgents: false },
            idleRuntimeCleanup: persisted.agents?.idleRuntimeCleanup ?? true,
          }),
          overrideControlledPaths: [],
        }),
      },
    },
  );
  let minutes = 61;
  let closed = false;
  let protectedCaller = false;
  const runtime: RuntimeCleanupCandidate = {
    identity: {},
    agentId: "agent",
    provider: "test",
    sessionId: "session",
    parentAgentId: undefined,
    lastActivityAt: 0,
    isEligible: () => !closed,
    closeIfEligible: async (eligible) => {
      if (!eligible()) return false;
      closed = true;
      return true;
    },
  };
  const cleanup = createIdleRuntimeCleanup({
    enabled: true,
    now: () => minutes * 60_000,
    runtimes: () => [runtime],
    isProtected: () => protectedCaller,
    logger: createTestLogger(),
    schedule: () => () => {},
  });
  const unsubscribe = connectIdleRuntimeCleanupConfig(store, cleanup);
  onTestFinished(async () => {
    unsubscribe();
    await cleanup.close();
    rmSync(home, { recursive: true, force: true });
  });
  return {
    home,
    store,
    cleanup,
    unsubscribe,
    protect: (value: boolean) => {
      protectedCaller = value;
    },
    sweep: (at = minutes) => {
      minutes = at;
      return cleanup.sweep();
    },
  };
}

test("bootstrap's host toggle prevents collection live, persists, and leaves other hosts enabled", async () => {
  const host = liveCleanupHost();
  const other = liveCleanupHost();
  await host.store.patch({ idleRuntimeCleanup: false });
  expect(loadPersistedConfig(host.home).agents?.idleRuntimeCleanup).toBe(false);
  expect((await host.sweep()).collected).toEqual([]);
  expect((await other.sweep()).collected).toHaveLength(1);
  await host.store.patch({ idleRuntimeCleanup: true });
  host.protect(true);
  expect((await host.sweep()).collected).toEqual([]);
  host.protect(false);
  expect((await host.sweep(62)).collected).toEqual([]);
  expect((await host.sweep(122)).collected).toHaveLength(1);
});

test("bootstrap's config-file reload binding disables and enables eligible collection live", async () => {
  const host = liveCleanupHost();
  for (const enabled of [false, true]) {
    writeFileSync(
      path.join(host.home, "config.json"),
      JSON.stringify({ version: 1, agents: { idleRuntimeCleanup: enabled } }),
    );
    expect(await host.store.reload()).toEqual({
      appliedPaths: ["agents.idleRuntimeCleanup"],
      restartRequiredPaths: [],
      overrideControlledPaths: [],
    });
    expect((await host.sweep()).collected).toHaveLength(enabled ? 1 : 0);
  }
});

test.each([false, true])(
  "failed config apply restores prior idle cleanup behavior (previous: %s)",
  async (previous) => {
    const host = liveCleanupHost();
    await host.store.patch({ idleRuntimeCleanup: previous });
    const persistedBefore = loadPersistedConfig(host.home);
    const refuse = host.store.onApply(() => {
      throw new Error("Another live owner refused");
    });
    await expect(host.store.patch({ idleRuntimeCleanup: !previous })).rejects.toThrow(
      "Another live owner refused",
    );
    expect(host.store.get().idleRuntimeCleanup).toBe(previous);
    expect(loadPersistedConfig(host.home)).toEqual(persistedBefore);
    expect((await host.sweep()).collected).toHaveLength(previous ? 1 : 0);
    refuse();
  },
);

test("disposing bootstrap's binding stops configuration delivery", async () => {
  const host = liveCleanupHost();
  host.unsubscribe();
  await host.store.patch({ idleRuntimeCleanup: false });
  expect((await host.sweep()).collected).toHaveLength(1);
});

function installedLeadFixture() {
  const events: string[] = [];
  const records = new Map(
    ["lead", "child"].map((id) => [
      id,
      parseStoredAgentRecord({
        id,
        provider: "codex",
        cwd: process.cwd(),
        createdAt: new Date().toISOString(),
        updatedAt: new Date().toISOString(),
        persistence: { provider: "codex", sessionId: `native-${id}` },
        labels:
          id === "lead"
            ? { "paseo.role": "assistant" }
            : {
                "paseo.parent-agent-id": "lead",
                "paseo.parent-server-id": "host",
              },
      }),
    ]),
  );
  const live = new Map(
    [...records].map(([id, record]) => [
      id,
      {
        id,
        lifecycle: "running",
        persistence: record.persistence,
        updatedAt: new Date(),
        activeTurnId: `turn-${id}`,
        pendingPermissions: new Map(id === "child" ? [["permission", {}]] : []),
        owner: undefined as unknown,
        internal: false,
      },
    ]),
  );
  const localProposals = new Set<string>();
  const manager = {
    hasSyntheticLeadPlanForInstalledUpdate: (id: string) => localProposals.has(id),
    hasBackgroundDrainForInstalledUpdate: () => false,
    drainAgentBackgroundForInstalledUpdate: async () => {},
    listAgents: () => [...live.values()].map((agent) => Object.assign({}, agent)),
    getAgent: (id: string) => live.get(id) ?? null,
    cancelAgentRunForInstalledUpdate: async (
      id: string,
      _assertCurrent: () => void,
      options: { allowSyntheticLeadPlan?: boolean },
    ) => {
      expect(options.allowSyntheticLeadPlan).toBe(id === "child");
      if (live.get(id)?.lifecycle === "running")
        expect(records.get("lead")?.resumeOnStartup).toBe(true);
      events.push(`cancel:${id}`);
      const agent = live.get(id)!;
      agent.lifecycle = "idle";
      agent.pendingPermissions.clear();
      return { status: "settled" as const };
    },
  } as unknown as Parameters<typeof prepareLeadOwnedRunsForInstalledUpdate>[0]["manager"];
  const ports = {
    serverId: "host",
    manager,
    getStored: async (id: string) => records.get(id),
    checkpointLeads: async (ids: readonly string[]) => {
      events.push(`checkpoint:${ids.join(",")}`);
      for (const id of ids) records.get(id)!.resumeOnStartup = true;
    },
  };
  return { ports, live, records, events, localProposals };
}

test("verified installed preparation checkpoints the lead and normally stops child approval before lead", async () => {
  const f = installedLeadFixture();
  const result = await prepareLeadOwnedRunsForInstalledUpdate(f.ports, () => {});
  expect(result).toEqual({ leaders: ["lead"], stopped: ["child", "lead"] });
  expect(f.events).toEqual([
    "checkpoint:lead",
    "cancel:child",
    "checkpoint:lead",
    "cancel:lead",
    "checkpoint:lead",
  ]);
  expect(f.live.get("child")?.pendingPermissions.size).toBe(0);
  expect([...f.records.keys()]).toEqual(["lead", "child"]);
  expect(f.records.get("child")?.resumeOnStartup).not.toBe(true);
});

test("idle local proposal in a verified child does not schedule lead restart", async () => {
  const f = installedLeadFixture();
  for (const id of ["lead", "child"]) {
    f.live.get(id)!.lifecycle = "idle";
    f.localProposals.add(id);
  }
  expect(await prepareLeadOwnedRunsForInstalledUpdate(f.ports, () => {})).toEqual({
    leaders: [],
    stopped: ["child"],
  });
  expect(f.events).toEqual(["cancel:child"]);
  expect(f.records.get("lead")?.resumeOnStartup).not.toBe(true);
});

test("idle managed child drains separately after foreground cancellation without scheduling a restart", async () => {
  const f = installedLeadFixture();
  f.live.get("lead")!.lifecycle = "idle";
  f.live.get("child")!.lifecycle = "idle";
  f.ports.manager.hasBackgroundDrainForInstalledUpdate = (id) => id === "child";
  f.ports.manager.drainAgentBackgroundForInstalledUpdate = async (id) => {
    f.events.push(`background:${id}`);
  };
  expect(await prepareLeadOwnedRunsForInstalledUpdate(f.ports, () => {})).toEqual({
    leaders: [],
    stopped: [],
  });
  expect(f.events).toEqual(["background:child"]);
  expect(f.records.get("lead")?.resumeOnStartup).not.toBe(true);
  f.events.length = 0;
  f.records.get("child")!.labels["paseo.parent-server-id"] = "foreign";
  await prepareLeadOwnedRunsForInstalledUpdate(f.ports, () => {});
  expect(f.events).toEqual([]);
});

test("installed update cannot interrupt work without a durable lead checkpoint", async () => {
  const f = installedLeadFixture();
  f.ports.checkpointLeads = async () => {
    throw new Error("checkpoint failed");
  };
  await expect(prepareLeadOwnedRunsForInstalledUpdate(f.ports, () => {})).rejects.toThrow(
    "checkpoint failed",
  );
  expect(f.events).toEqual([]);
  expect(f.live.get("child")?.pendingPermissions.size).toBe(1);
});

test("foreign parentage and external ownership never grant update interruption", async () => {
  const f = installedLeadFixture();
  f.live.get("lead")!.lifecycle = "idle";
  f.records.get("child")!.labels["paseo.parent-server-id"] = "foreign";
  expect(await prepareLeadOwnedRunsForInstalledUpdate(f.ports, () => {})).toEqual({
    leaders: [],
    stopped: [],
  });
  expect(f.events).toEqual([]);
  f.records.get("child")!.labels["paseo.parent-server-id"] = "host";
  f.live.get("child")!.owner = { type: "external" };
  await prepareLeadOwnedRunsForInstalledUpdate(f.ports, () => {});
  expect(f.events).toEqual([]);
});

test("changed runs and unacknowledged interruption remain blockers with lead recovery retained", async () => {
  const f = installedLeadFixture();
  const checkpoint = f.ports.checkpointLeads;
  f.ports.checkpointLeads = async (ids) => {
    await checkpoint(ids);
    f.live.get("child")!.activeTurnId = "new-turn";
  };
  await expect(prepareLeadOwnedRunsForInstalledUpdate(f.ports, () => {})).rejects.toThrow(
    "active run changed",
  );
  expect(f.events).toEqual(["checkpoint:lead"]);
  const g = installedLeadFixture();
  g.ports.manager.cancelAgentRunForInstalledUpdate = async () => ({ status: "refused" });
  await expect(prepareLeadOwnedRunsForInstalledUpdate(g.ports, () => {})).rejects.toThrow(
    "not acknowledged",
  );
  expect(g.records.get("lead")?.resumeOnStartup).toBe(true);
  expect(g.live.get("child")?.pendingPermissions.size).toBe(1);
});

test("expired update cannot cancel another lead after the first child cancellation returns", async () => {
  const f = installedLeadFixture();
  let active = true;
  let finish!: () => void;
  let started!: () => void;
  const childStarted = new Promise<void>((resolve) => (started = resolve));
  const cancel = f.ports.manager.cancelAgentRunForInstalledUpdate;
  f.ports.manager.cancelAgentRunForInstalledUpdate = async (id, assertCurrent, options) => {
    const settled = await cancel(id, assertCurrent, options);
    started();
    await new Promise<void>((resolve) => (finish = resolve));
    return settled;
  };
  const pending = prepareLeadOwnedRunsForInstalledUpdate(f.ports, () => {
    if (!active) throw new Error("expired lease");
  });
  const rejection = expect(pending).rejects.toThrow("expired lease");
  await childStarted;
  active = false;
  finish();
  await rejection;
  expect(f.events).toEqual(["checkpoint:lead", "cancel:child"]);
  expect(f.live.get("lead")?.lifecycle).toBe("running");
});
