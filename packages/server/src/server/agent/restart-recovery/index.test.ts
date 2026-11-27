import { expect, test } from "vitest";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { AgentStorage, parseStoredAgentRecord, type StoredAgentRecord } from "../agent-storage.js";
import { createTestLogger } from "../../../test-utils/test-logger.js";
import { createRestartRecovery } from "./index.js";
import { createUpdateQuiescence, UpdateAdmissionFence } from "../../update-quiescence.js";

test("recovery saves intent before normalization, clears before dispatch, and resumes each agent independently", async () => {
  const root = await mkdtemp(join(tmpdir(), "restart-recovery-"));
  try {
    const storage = new AgentStorage(root, createTestLogger());
    for (const [id, lastStatus] of [
      ["broken", "running"],
      ["stuck", "running"],
      ["working", "running"],
      ["idle", "idle"],
      ["initializing", "initializing"],
    ] as const) {
      await storage.upsert(
        parseStoredAgentRecord({
          id,
          lastStatus,
          provider: "codex",
          cwd: root,
          createdAt: new Date().toISOString(),
          updatedAt: new Date().toISOString(),
        }),
      );
    }
    const dispatched: string[] = [];
    const recovery = createRestartRecovery({
      storage,
      settings: () => ({ enabled: true, prompt: "Continue verbatim.\n" }),
      eligible: async () => true,
      dispatch: async (id, prompt) => {
        expect((await storage.get(id))?.resumeOnStartup).toBe(false);
        if (id === "broken") throw new Error("unavailable");
        if (id === "stuck") return new Promise(() => {});
        dispatched.push(id + prompt);
      },
      report: () => {},
    });
    await recovery.prepareStartup();
    expect((await storage.get("working"))?.resumeOnStartup).toBe(true);
    expect((await storage.get("working"))?.lastStatus).toBe("closed");
    recovery.resumePending();
    const running = new AbortController().signal;
    await recovery.waitForResume("broken", running);
    await recovery.waitForResume("working", running);
    await recovery.waitForResume("idle", running);
    expect(dispatched).toEqual(["workingContinue verbatim.\n"]);
    const stopped = new AbortController();
    stopped.abort();
    await expect(recovery.waitForResume("stuck", stopped.signal)).rejects.toBeDefined();
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("opt-out consumes pending recovery and excludes archived, private, owned and archived-workspace agents", async () => {
  const root = await mkdtemp(join(tmpdir(), "restart-recovery-"));
  try {
    const storage = new AgentStorage(root, createTestLogger());
    for (const extra of [
      { id: "running" },
      { id: "archived", archivedAt: "today" },
      { id: "private", internal: true },
      {
        id: "owned",
        owner: { kind: "daemon", daemonId: "hub", executionId: "run" },
      },
      { id: "workspace", workspaceId: "archived" },
    ]) {
      await storage.upsert(
        parseStoredAgentRecord({
          lastStatus: "running",
          provider: "codex",
          cwd: root,
          createdAt: new Date().toISOString(),
          updatedAt: new Date().toISOString(),
          ...extra,
        }),
      );
    }
    let enabled = true;
    const dispatched: string[] = [];
    const recovery = createRestartRecovery({
      storage,
      settings: () => ({ enabled, prompt: "Resume working." }),
      eligible: async (record) => record.workspaceId !== "archived",
      dispatch: async (id) => {
        dispatched.push(id);
      },
      report: () => {},
    });
    await recovery.captureRunningAgents();
    expect((await storage.get("running"))?.resumeOnStartup).toBe(true);
    enabled = false;
    await recovery.prepareStartup();
    enabled = true;
    recovery.resumePending();
    expect(dispatched).toEqual([]);
    expect((await storage.listAll()).every((record) => !record.resumeOnStartup)).toBe(true);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("installed-update checkpoint resumes the lead even after child and lead runs became idle", async () => {
  const root = await mkdtemp(join(tmpdir(), "restart-recovery-installed-"));
  try {
    const storage = new AgentStorage(root, createTestLogger());
    for (const id of ["lead", "child"])
      await storage.upsert(
        parseStoredAgentRecord({
          id,
          provider: "codex",
          cwd: root,
          lastStatus: "idle",
          createdAt: new Date().toISOString(),
          updatedAt: new Date().toISOString(),
          persistence: { provider: "codex", sessionId: `native-${id}` },
          labels:
            id === "lead" ? { "paseo.role": "assistant" } : { "paseo.parent-agent-id": "lead" },
        }),
      );
    const dispatched: string[] = [];
    let concurrentTitleChange = true;
    const deps = {
      storage,
      settings: () => ({ enabled: true, prompt: "Resume lead work." }),
      eligible: async (record: StoredAgentRecord) => {
        if (concurrentTitleChange) {
          concurrentTitleChange = false;
          await storage.upsert({ ...record, title: "latest retained title" });
        }
        return true;
      },
      dispatch: async (id: string) => {
        dispatched.push(id);
      },
      report: () => {},
    };
    const digest = "a".repeat(64);
    const first = createRestartRecovery(deps);
    first.beginInstalledUpdate(digest);
    await first.checkpointLeadsForInstalledUpdate(["lead"]);
    expect((await storage.get("lead"))?.title).toBe("latest retained title");
    expect((await storage.get("lead"))?.resumeOnStartupUpdateDigest).toBeUndefined();
    first.abandonInstalledUpdate();
    await first.sealInstalledUpdateLeads();
    expect((await storage.get("lead"))?.resumeOnStartupUpdateDigest).toBeUndefined();
    const failedPrepareRestart = createRestartRecovery(deps);
    await failedPrepareRestart.prepareStartup();
    failedPrepareRestart.resumePending();
    await failedPrepareRestart.finishInstalledCandidates(digest, async () => {});
    expect(dispatched).toEqual([]);

    first.beginInstalledUpdate(digest);
    await expect(first.checkpointLeadsForInstalledUpdate(["child"])).rejects.toThrow(
      "verified resumable",
    );
    await first.checkpointLeadsForInstalledUpdate(["lead"]);
    await first.sealInstalledUpdateLeads();
    expect((await storage.get("lead"))?.resumeOnStartupUpdateDigest).toBe(digest);
    expect((await storage.get("lead"))?.resumeOnStartup).toBeFalsy();
    const unrelated = createRestartRecovery(deps);
    await unrelated.prepareStartup();
    unrelated.resumePending();
    expect(unrelated.hasInstalledCandidates()).toBe(true);
    await unrelated.finishInstalledCandidates("b".repeat(64), async () => {});
    expect(dispatched).toEqual([]);
    expect((await storage.get("lead"))?.resumeOnStartupUpdateDigest).toBeUndefined();

    first.beginInstalledUpdate(digest);
    await first.checkpointLeadsForInstalledUpdate(["lead"]);
    await first.sealInstalledUpdateLeads();
    const restarted = createRestartRecovery(deps);
    await restarted.prepareStartup();
    restarted.resumePending();
    expect(dispatched).toEqual([]);
    await restarted.finishInstalledCandidates(digest, async () => {});
    await restarted.finishInstalledCandidates(digest, async () => {});
    expect(dispatched).toEqual(["lead"]);
    expect((await storage.get("lead"))?.resumeOnStartupUpdateDigest).toBeUndefined();

    const disabled = createRestartRecovery({
      ...deps,
      settings: () => ({ enabled: false, prompt: "" }),
    });
    disabled.beginInstalledUpdate(digest);
    await expect(disabled.checkpointLeadsForInstalledUpdate(["lead"])).rejects.toThrow(
      "must be enabled",
    );
    first.beginInstalledUpdate(digest);
    await first.checkpointLeadsForInstalledUpdate(["lead"]);
    storage.beginDelete("lead");
    await expect(first.sealInstalledUpdateLeads()).rejects.toThrow("being deleted");
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test.each(["prepare", "commit"] as const)(
  "an actual %s veto never marks the lead's next normal startup",
  async (failure) => {
    const root = await mkdtemp(join(tmpdir(), "restart-recovery-update-veto-"));
    try {
      const storage = new AgentStorage(root, createTestLogger());
      const now = new Date().toISOString();
      await storage.upsert(
        parseStoredAgentRecord({
          id: "lead",
          provider: "codex",
          cwd: root,
          lastStatus: "idle",
          createdAt: now,
          updatedAt: now,
          persistence: { provider: "codex", sessionId: "thread" },
          labels: { "paseo.role": "assistant" },
        }),
      );
      let dispatches = 0;
      const deps = {
        storage,
        settings: () => ({ enabled: true, prompt: "Resume." }),
        eligible: async () => true,
        dispatch: async () => {
          dispatches++;
        },
        report: () => {},
      };
      const digest = "b".repeat(64);
      const first = createRestartRecovery(deps);
      let blocked = failure === "prepare";
      let stops = 0;
      const q = createUpdateQuiescence({
        identity: () => "verified-daemon",
        fence: new UpdateAdmissionFence(),
        missingIngressCoverage: () => [],
        blockers: () => (blocked ? ["pending operation"] : []),
        runtimes: () => [],
        prepareDaemon: async (_assertCurrent, ticket) => {
          first.beginInstalledUpdate(ticket.candidateDigest);
          await first.checkpointLeadsForInstalledUpdate(["lead"]);
        },
        releaseDaemonPreparation: () => first.abandonInstalledUpdate(),
        stop: async () => {
          stops++;
          await first.sealInstalledUpdateLeads();
        },
      });
      const binding = {
        mode: "daemon",
        daemonIdentity: "verified-daemon",
        candidateDigest: digest,
      } as const;
      if (failure === "prepare")
        await expect(q.prepare(binding)).rejects.toThrow("pending operation");
      else {
        const ticket = await q.prepare(binding);
        // Recheck breaks after the durable hold step; the graceful stop callback is not executed.
        await expect(
          q.commitToShutdown(ticket, async () => {
            blocked = true;
          }),
        ).rejects.toThrow("pending operation");
      }
      expect(stops).toBe(0);
      q.dispose();
      expect((await storage.get("lead"))?.resumeOnStartupUpdateDigest).toBeUndefined();
      const restarted = createRestartRecovery(deps);
      await restarted.prepareStartup();
      restarted.resumePending();
      await restarted.finishInstalledCandidates(digest, async () => {});
      expect(dispatches).toBe(0);
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  },
);
