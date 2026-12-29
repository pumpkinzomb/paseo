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
