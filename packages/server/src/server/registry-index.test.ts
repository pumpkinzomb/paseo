import { createTempDir, removeTempDir } from "../test-utils/temp-dir.js";
import path from "node:path";
import { registryRevision } from "./registry-revision.js";
import { expect, test, vi } from "vitest";
import { createTestLogger } from "../test-utils/test-logger.js";
import { AgentStorage, parseStoredAgentRecord } from "./agent/agent-storage.js";
import {
  createPersistedWorkspaceRecord,
  FileBackedWorkspaceRegistry,
} from "./workspace-registry.js";
import { openDaemonDatabase } from "./database/index.js";
import { agentStorageSchema, workspaceRegistrySchema, RegistryIndex } from "./registry-index.js";

test("file-only rollback, upgrade, provider handover and an unavailable index preserve records", async () => {
  const dir = await createTempDir("neko-registry-", { cleanup: "manual" });
  const logger = createTestLogger();
  const open = () =>
    openDaemonDatabase({
      path: path.join(dir, "registry.db"),
      modules: [agentStorageSchema, workspaceRegistrySchema],
      logger,
    });
  let db = open();
  try {
    const stamp = "2026-01-01T00:00:00.000Z";
    const root = path.join(dir, "agents");
    const legacy = new AgentStorage(root, logger);
    const first = parseStoredAgentRecord({
      id: "a",
      cwd: dir,
      provider: "codex",
      createdAt: stamp,
      updatedAt: stamp,
      labels: {},
      persistence: { provider: "codex", sessionId: "one", nativeHandle: "external" },
    });
    await legacy.upsert(first);
    const registryIndex = new RegistryIndex(db, logger);
    const upgraded = new AgentStorage(root, logger, { registryIndex });
    expect((await upgraded.listByProviderSession("codex", "external")).map((r) => r.id)).toEqual([
      "a",
    ]);
    expect(registryIndex.bySession("codex", "one", false)).toEqual(["a"]);
    const agentRead = vi.spyOn(registryIndex, "readAgentRevision");
    const warm = new AgentStorage(root, logger, { registryIndex });
    expect((await warm.listByProviderSession("codex", "one")).map((r) => r.id)).toEqual(["a"]);
    expect(agentRead.mock.results.some((result) => result.value?.id === "a")).toBe(true);
    agentRead.mockRestore();
    db.write((sql) =>
      sql.exec(
        "CREATE TEMP TRIGGER unexpected_mapping_delete BEFORE DELETE ON neko_idx_agent_provider_sessions BEGIN SELECT RAISE(ABORT,'unchanged provider mapping'); END;",
      ),
    );
    db.write((sql) =>
      sql.exec(
        "CREATE TEMP TRIGGER unexpected_provider_update BEFORE UPDATE OF provider,cwd ON neko_idx_agents BEGIN SELECT RAISE(ABORT,'unchanged provider'); END;",
      ),
    );
    await upgraded.upsert({ ...first, title: "Renamed" });
    expect(registryIndex.bySession("codex", "one", false)).toEqual(["a"]);
    expect(
      db.read(
        (sql) =>
          sql.get<{ title: string }>("SELECT title FROM neko_idx_agents WHERE id='a'")?.title,
      ),
    ).toBe("Renamed");
    db.write((sql) => sql.exec("DROP TRIGGER unexpected_mapping_delete"));
    db.write((sql) => sql.exec("DROP TRIGGER unexpected_provider_update"));

    const second = {
      ...first,
      provider: "claude",
      persistence: { provider: "claude", sessionId: "two" },
      previousSessions: [{ provider: "codex", sessionId: "one" }],
    };
    await upgraded.upsert(second);
    expect(registryIndex.bySession("codex", "one", false)).toEqual([]);
    expect(registryIndex.bySession(["codex"], "one", true)).toEqual(["a"]);
    expect(registryIndex.bySession("claude", "two", false)).toEqual(["a"]);
    const file = path.join(dir, "workspaces.json");
    const registry = new FileBackedWorkspaceRegistry(file, logger, { registryIndex });
    const ws = createPersistedWorkspaceRecord({
      workspaceId: "w",
      projectId: null,
      cwd: dir,
      kind: "local_checkout",
      displayName: "Neko",
      createdAt: stamp,
      updatedAt: stamp,
    });
    await registry.upsert({ ...ws, parentWorkspaceId: "parent", archivedAt: stamp });
    expect((await registry.listArchivedChildren("parent")).map((r) => r.workspaceId)).toEqual([
      "w",
    ]);
    await registry.upsert(ws);
    expect(await registry.listArchivedChildren("parent")).toEqual([]);
    expect(
      db.read((sql) =>
        sql.get<{ workspace_id: string }>("SELECT workspace_id FROM neko_idx_workspaces"),
      )?.workspace_id,
    ).toBe("w");
    const loadedWorkspace = new FileBackedWorkspaceRegistry(file, logger, { registryIndex });
    await loadedWorkspace.initialize();
    const revision = await registryRevision(file);
    expect(revision).toBeTruthy();
    expect(registryIndex.readWorkspaceRevision(revision!)).toMatchObject([
      { workspaceId: "w", displayName: "Neko" },
    ]);
    const workspaceRead = vi.spyOn(registryIndex, "readWorkspaceRevision");
    const warmWorkspace = new FileBackedWorkspaceRegistry(file, logger, { registryIndex });
    expect((await warmWorkspace.listAll()).map((r) => r.workspaceId)).toEqual(["w"]);
    expect(workspaceRead.mock.results[0]?.value).toHaveLength(1);
    workspaceRead.mockRestore();
    db.close();
    const rollback = new AgentStorage(root, logger);
    expect((await rollback.listByProviderSession("claude", "two"))[0]?.id).toBe("a");
    await rollback.remove("a");
    await new FileBackedWorkspaceRegistry(file, logger).upsert({ ...ws, displayName: "Changed" });
    db = open();
    const reindex = new RegistryIndex(db, logger);
    const after = new AgentStorage(root, logger, { registryIndex: reindex });
    await after.initialize();
    expect(reindex.bySession("claude", "two", false)).toEqual([]);
    await new FileBackedWorkspaceRegistry(file, logger, { registryIndex: reindex }).initialize();
    expect(
      db.read((sql) =>
        sql.get<{ record_json: string }>("SELECT record_json FROM neko_idx_workspaces"),
      )?.record_json,
    ).toContain("Changed");
    await after.upsert(first);
    await after.remove("a");
    expect(reindex.bySession("codex", "one", false)).toEqual([]);
    db.close();
    await after.upsert({ ...first, id: "b" });
    expect((await after.listByProviderSession("codex", "one"))[0]?.id).toBe("b");
  } finally {
    db.close();
    await removeTempDir(dir);
  }
});

test("a rebuilt registry retains the profile binding across restart and drops stale sessions", async () => {
  const dir = await createTempDir("neko-registry-profile-", { cleanup: "manual" });
  const logger = createTestLogger();
  const open = () =>
    openDaemonDatabase({
      path: path.join(dir, "registry.db"),
      modules: [agentStorageSchema, workspaceRegistrySchema],
      logger,
    });
  let db = open();
  try {
    const stamp = "2026-01-01T00:00:00.000Z";
    const count = 1024;
    const records = new Map(
      Array.from({ length: count }, (_, i) => {
        const id = "lead-" + i;
        const record = parseStoredAgentRecord({
          id,
          cwd: dir,
          provider: "claude",
          createdAt: stamp,
          updatedAt: stamp,
          labels: {},
          accountPoolBinding: { id: i % 2 ? "home" : "work", identity: "c".repeat(64) },
          persistence: { provider: "claude", sessionId: "s-" + i },
        });
        return [id, record] as const;
      }),
    );
    const versions = new Map([...records.keys()].map((id) => [id, "revision-" + id]));
    const index = new RegistryIndex(db, logger);
    index.reconcileAgents(records, versions);
    expect(index.bySession("claude", "s-1001", false)).toEqual(["lead-1001"]);
    db.close();
    db = open();
    const restored = new RegistryIndex(db, logger);
    expect(
      parseStoredAgentRecord(
        JSON.parse(restored.readAgentRevision("revision-lead-1001")!.record_json),
      ).accountPoolBinding?.id,
    ).toBe("home");
    records.delete("lead-1001");
    versions.delete("lead-1001");
    restored.reconcileAgents(records, versions);
    expect(restored.bySession("claude", "s-1001", false)).toEqual([]);
    expect(restored.readAgentRevision("revision-lead-1001")).toBeFalsy();
    expect(
      parseStoredAgentRecord(
        JSON.parse(restored.readAgentRevision("revision-lead-1000")!.record_json),
      ).accountPoolBinding?.id,
    ).toBe("work");
  } finally {
    db.close();
    await removeTempDir(dir);
  }
});
