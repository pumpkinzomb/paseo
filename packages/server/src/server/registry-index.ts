// Adapted from Paseo 0.23 agent-storage-table and workspace-registry-table.
// Keep the JSON files authoritative during rollout. A restart reconciles edits made by older builds.
import type { StoredAgentRecord } from "./agent/agent-storage.js";
import type { PersistedWorkspaceRecord } from "./workspace-registry.js";
import type { DaemonDatabase, SchemaModule, WriteSql } from "./database/index.js";
import type { Logger } from "pino";
/** The ids one persisted session is listed by. An empty native handle is not one of them. */
export function providerSessionHandles(persistence: {
  sessionId: string;
  nativeHandle?: unknown;
}): { handle: string; isSessionId: boolean }[] {
  const { sessionId, nativeHandle } = persistence;
  const handles = [{ handle: sessionId, isSessionId: true }];
  if (typeof nativeHandle === "string" && nativeHandle !== "") {
    handles.push({ handle: nativeHandle, isSessionId: false });
  }
  return handles;
}

/** Keys the database can order stored neko_idx_agents by. */
export type AgentOrderKey = "created_at" | "updated_at" | "archived_at";

// The sort value in milliseconds, so it equals what `Date.parse` reads from the record.
const millisecondsSql = (seconds: string) => `CAST(round(ifnull(${seconds}, 0) * 1000) AS INTEGER)`;
const secondsSql = (column: string) => `unixepoch(${column}, 'subsec')`;
const UPDATED_AT = secondsSql("updated_at");
const LAST_ACTIVITY_AT = secondsSql("last_activity_at");
const ORDER_EXPRESSIONS: Record<AgentOrderKey, string> = {
  created_at: millisecondsSql(secondsSql("created_at")),
  // The later of the two, as `resolveStoredAgentUpdatedAt` picks. The history index repeats this
  // expression, and SQLite only uses it for an identical one.
  updated_at: millisecondsSql(
    `max(ifnull(${UPDATED_AT}, ${LAST_ACTIVITY_AT}), ifnull(${LAST_ACTIVITY_AT}, ${UPDATED_AT}))`,
  ),
  archived_at: millisecondsSql(secondsSql("archived_at")),
};

const SCHEMA_V1 = `
CREATE TABLE IF NOT EXISTS neko_idx_agents (
  id TEXT PRIMARY KEY,
  provider TEXT NOT NULL,
  cwd TEXT NOT NULL,
  workspace_id TEXT,
  title TEXT,
  last_status TEXT NOT NULL,
  internal INTEGER NOT NULL DEFAULT 0,
  background INTEGER NOT NULL DEFAULT 0,
  owner_daemon_id TEXT,
  owner_execution_id TEXT,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  last_activity_at TEXT,
  last_user_message_at TEXT,
  archived_at TEXT,
  record_json TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS neko_idx_agent_provider_sessions (
  agent_id TEXT NOT NULL REFERENCES neko_idx_agents(id) ON DELETE CASCADE,
  provider TEXT NOT NULL,
  session_id TEXT NOT NULL,
  is_current INTEGER NOT NULL, -- 1 = current persistence, 0 = previousSessions
  is_session_id INTEGER NOT NULL, -- 1 = the handle's sessionId, 0 = only its nativeHandle
  PRIMARY KEY (agent_id, provider, session_id, is_current)
);

CREATE TABLE IF NOT EXISTS neko_idx_agent_storage_meta (
  key TEXT PRIMARY KEY,
  value TEXT NOT NULL
);

CREATE INDEX IF NOT EXISTS neko_lookup_agents_active
  ON neko_idx_agents (id)
  WHERE archived_at IS NULL;

CREATE INDEX IF NOT EXISTS neko_lookup_agents_workspace_archived
  ON neko_idx_agents (workspace_id, archived_at, id)
  WHERE workspace_id IS NOT NULL;

CREATE INDEX IF NOT EXISTS neko_lookup_agents_missing_workspace
  ON neko_idx_agents (id)
  WHERE workspace_id IS NULL;

-- SQLite reads the table for any column the index lacks, the ones its WHERE fixes included.
CREATE INDEX IF NOT EXISTS neko_lookup_agents_workspace_prompt
  ON neko_idx_agents (workspace_id, last_user_message_at DESC, id, internal, background)
  WHERE workspace_id IS NOT NULL
    AND internal = 0
    AND background = 0
    AND last_user_message_at IS NOT NULL;

CREATE INDEX IF NOT EXISTS neko_lookup_agents_daemon_execution
  ON neko_idx_agents (owner_daemon_id, owner_execution_id)
  WHERE owner_daemon_id IS NOT NULL
    AND owner_execution_id IS NOT NULL;

CREATE INDEX IF NOT EXISTS neko_lookup_agents_holding_sessions
  ON neko_idx_agents (id, provider, archived_at, internal, background)
  WHERE (archived_at IS NULL OR internal = 1 OR background = 1);

CREATE INDEX IF NOT EXISTS neko_lookup_agents_title
  ON neko_idx_agents (title)
  WHERE title IS NOT NULL;

CREATE INDEX IF NOT EXISTS neko_lookup_agents_archived_mid_turn
  ON neko_idx_agents (id)
  WHERE archived_at IS NOT NULL
    AND last_status IN ('initializing', 'running');

CREATE INDEX IF NOT EXISTS neko_lookup_agent_provider_sessions_lookup
  ON neko_idx_agent_provider_sessions (provider, session_id, is_current);
`;

// An older daemon can read and write a database with this index, so it is not a breaking step.
const SCHEMA_V2 = `
CREATE INDEX IF NOT EXISTS neko_lookup_agents_history
  ON neko_idx_agents (${ORDER_EXPRESSIONS.updated_at})
  WHERE internal = 0;
`;

export const agentStorageSchema: SchemaModule = {
  name: "neko_idx_agents",
  migrations: [
    { up: (sql) => sql.exec(SCHEMA_V1) },
    { up: (sql) => sql.exec(SCHEMA_V2) },
    {
      up: (sql) =>
        sql.exec(
          "CREATE INDEX IF NOT EXISTS neko_agent_revision_id ON neko_idx_agent_storage_meta(value)",
        ),
    },
  ],
};

const WORKSPACE_V1 = `
CREATE TABLE IF NOT EXISTS neko_idx_workspaces (
  workspace_id TEXT PRIMARY KEY,
  project_id TEXT,
  background INTEGER NOT NULL DEFAULT 0,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  archived_at TEXT,
  record_json TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS neko_idx_workspace_registry_meta (
  key TEXT PRIMARY KEY,
  value TEXT NOT NULL
);

CREATE INDEX IF NOT EXISTS neko_lookup_workspaces_active
  ON neko_idx_workspaces (workspace_id)
  WHERE archived_at IS NULL;

CREATE INDEX IF NOT EXISTS neko_lookup_workspaces_archived_all
  ON neko_idx_workspaces (archived_at DESC, workspace_id ASC)
  WHERE archived_at IS NOT NULL;

CREATE INDEX IF NOT EXISTS neko_lookup_workspaces_archived_visibility
  ON neko_idx_workspaces (background, archived_at DESC, workspace_id ASC)
  WHERE archived_at IS NOT NULL;

CREATE INDEX IF NOT EXISTS neko_lookup_workspaces_untrusted
  ON neko_idx_workspaces (workspace_id)
  WHERE json_extract(record_json, '$.untrustedSource') IS NOT NULL;

CREATE INDEX IF NOT EXISTS neko_lookup_archived_parent
  ON neko_idx_workspaces (json_extract(record_json, '$.parentWorkspaceId'))
  WHERE archived_at IS NOT NULL;

CREATE INDEX IF NOT EXISTS neko_lookup_workspaces_labeled
  ON neko_idx_workspaces (workspace_id)
  WHERE json_extract(record_json, '$.labels') IS NOT NULL;

CREATE INDEX IF NOT EXISTS neko_lookup_workspaces_legacy_cwd_lower
  ON neko_idx_workspaces (LOWER(json_extract(record_json, '$.cwd')));

CREATE INDEX IF NOT EXISTS neko_lookup_workspaces_legacy_worktree_root_lower
  ON neko_idx_workspaces (LOWER(json_extract(record_json, '$.worktreeRoot')));
`;

export const workspaceRegistrySchema: SchemaModule = {
  name: "neko_idx_workspaces",
  migrations: [{ up: (sql) => sql.exec(WORKSPACE_V1) }],
};

function parseIndexRecord(value: string): StoredAgentRecord | null {
  try {
    const result = JSON.parse(value);
    return result && typeof result === "object" && !Array.isArray(result) ? result : null;
  } catch {
    return null;
  }
}

function upsertAgent(sql: WriteSql, record: StoredAgentRecord, json: string): boolean {
  const owner = record.owner?.kind === "daemon" ? record.owner : null;
  const columns = [
    record.id,
    record.provider,
    record.cwd,
    record.workspaceId || null,
    record.title ?? null,
    // The schema's default, which reading the record back applies too.
    record.lastStatus,
    record.internal ? 1 : 0,
    record.background ? 1 : 0,
    owner?.daemonId ?? null,
    owner?.executionId ?? null,
    record.createdAt,
    record.updatedAt,
    record.lastActivityAt ?? null,
    record.lastUserMessageAt ?? null,
    record.archivedAt || null,
    json,
  ];
  const { changes } = sql.run(
    "INSERT INTO neko_idx_agents (id, provider, cwd, workspace_id, title, last_status, internal, " +
      "background, owner_daemon_id, owner_execution_id, created_at, updated_at, " +
      "last_activity_at, last_user_message_at, archived_at, record_json) " +
      "VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?) " +
      "ON CONFLICT (id) DO UPDATE SET provider = excluded.provider, cwd = excluded.cwd, " +
      "workspace_id = excluded.workspace_id, title = excluded.title, " +
      "last_status = excluded.last_status, internal = excluded.internal, " +
      "background = excluded.background, owner_daemon_id = excluded.owner_daemon_id, " +
      "owner_execution_id = excluded.owner_execution_id, created_at = excluded.created_at, " +
      "updated_at = excluded.updated_at, last_activity_at = excluded.last_activity_at, " +
      "last_user_message_at = excluded.last_user_message_at, " +
      "archived_at = excluded.archived_at, record_json = excluded.record_json",
    ...columns,
  );
  return changes > 0;
}

function replaceProviderSessions(sql: WriteSql, record: StoredAgentRecord): void {
  sql.run("DELETE FROM neko_idx_agent_provider_sessions WHERE agent_id = ?", record.id);
  const handles = [
    ...(record.persistence ? [{ handle: record.persistence, isCurrent: 1 }] : []),
    ...(record.previousSessions ?? []).map((handle) => ({ handle, isCurrent: 0 })),
  ];
  for (const { handle, isCurrent } of handles) {
    for (const { handle: sessionId, isSessionId } of providerSessionHandles(handle)) {
      sql.run(
        "INSERT INTO neko_idx_agent_provider_sessions " +
          "(agent_id, provider, session_id, is_current, is_session_id) VALUES (?, ?, ?, ?, ?) " +
          "ON CONFLICT DO UPDATE SET is_session_id = max(is_session_id, excluded.is_session_id)",
        record.id,
        handle.provider,
        sessionId,
        isCurrent,
        isSessionId ? 1 : 0,
      );
    }
  }
}

function upsertRows(sql: WriteSql, records: readonly PersistedWorkspaceRecord[]): void {
  for (const record of records) {
    sql.run(
      "INSERT INTO neko_idx_workspaces " +
        "(workspace_id, project_id, background, created_at, updated_at, archived_at, record_json) " +
        "VALUES (?, ?, ?, ?, ?, ?, ?) " +
        "ON CONFLICT (workspace_id) DO UPDATE SET project_id = excluded.project_id, " +
        "background = excluded.background, created_at = excluded.created_at, " +
        "updated_at = excluded.updated_at, archived_at = excluded.archived_at, " +
        "record_json = excluded.record_json WHERE record_json <> excluded.record_json",
      record.workspaceId,
      record.projectId,
      record.background ? 1 : 0,
      record.createdAt,
      record.updatedAt,
      record.archivedAt,
      JSON.stringify(record),
    );
  }
}

export class RegistryIndex {
  private healthy = true;
  private ready = false;
  private prior?: Map<string, PersistedWorkspaceRecord>;
  constructor(
    private db: DaemonDatabase,
    private logger: Logger,
  ) {}
  private attempt<T>(fn: () => T): T | undefined {
    if (!this.healthy) return;
    try {
      return fn();
    } catch (err) {
      this.healthy = false;
      this.logger.warn(
        { err },
        "Registry index unavailable until restart; continuing with file-backed records",
      );
      return;
    }
  }
  readAgentRevision(revision: string) {
    return this.attempt(() =>
      this.db.read((sql) =>
        sql.get<{ id: string; record_json: string }>(
          "SELECT a.id,a.record_json FROM neko_idx_agent_storage_meta AS m JOIN neko_idx_agents AS a ON a.id=m.value WHERE m.key=?",
          revision,
        ),
      ),
    );
  }

  readWorkspaceRevision(revision: string) {
    return this.attempt(() =>
      this.db.read((sql) => {
        const meta = sql.get<{ value: string }>(
          "SELECT value FROM neko_idx_workspace_registry_meta WHERE key=?",
          revision,
        );
        if (!meta) return undefined;
        const rows = sql.all<{ record_json: string }>(
          "SELECT w.record_json FROM neko_idx_workspaces w JOIN json_each(?) j ON w.workspace_id=j.value ORDER BY j.key",
          meta.value,
        );
        if (rows.length !== JSON.parse(meta.value).length) return undefined;
        return rows.map((row) => JSON.parse(row.record_json) as unknown);
      }),
    );
  }

  reconcileAgents(
    records: ReadonlyMap<string, StoredAgentRecord>,
    revisions?: ReadonlyMap<string, string>,
  ) {
    this.attempt(() =>
      this.db.write((sql) => {
        for (const row of sql.all<{ id: string }>("SELECT id FROM neko_idx_agents"))
          if (!records.has(row.id)) sql.run("DELETE FROM neko_idx_agents WHERE id=?", row.id);
        for (const record of records.values()) this.writeAgent(sql, record);
        const live = new Set(revisions?.values());
        for (const row of sql.all<{ key: string }>("SELECT key FROM neko_idx_agent_storage_meta")) {
          if (!live.has(row.key))
            sql.run("DELETE FROM neko_idx_agent_storage_meta WHERE key=?", row.key);
        }
        for (const [id, key] of revisions ?? [])
          sql.run(
            "INSERT INTO neko_idx_agent_storage_meta(key,value) VALUES(?,?) ON CONFLICT(key) DO UPDATE SET value=excluded.value WHERE value<>excluded.value",
            key,
            id,
          );
      }),
    );
    this.ready = this.healthy;
  }
  private writeAgent(sql: WriteSql, record: StoredAgentRecord) {
    const json = JSON.stringify(record);
    const prior = sql.get<{ record_json: string }>(
      "SELECT record_json FROM neko_idx_agents WHERE id=?",
      record.id,
    )?.record_json;
    if (prior === json) return;
    // The durable JSON stays authoritative. Compare only the inputs that generate
    // provider mappings, retaining the old rows across status and title changes.
    const previous = prior ? parseIndexRecord(prior) : null;
    const mappingChanged =
      !previous ||
      JSON.stringify(previous.persistence) !== JSON.stringify(record.persistence) ||
      JSON.stringify(previous.previousSessions) !== JSON.stringify(record.previousSessions);
    if (
      previous &&
      previous.provider === record.provider &&
      previous.cwd === record.cwd &&
      previous.workspaceId === record.workspaceId &&
      previous.internal === record.internal &&
      previous.background === record.background &&
      previous.createdAt === record.createdAt &&
      previous.archivedAt === record.archivedAt &&
      JSON.stringify(previous.owner) === JSON.stringify(record.owner)
    ) {
      sql.run(
        "UPDATE neko_idx_agents SET title=?, last_status=?, updated_at=?, last_activity_at=?, last_user_message_at=?, record_json=? WHERE id=?",
        record.title ?? null,
        record.lastStatus,
        record.updatedAt,
        record.lastActivityAt ?? null,
        record.lastUserMessageAt ?? null,
        json,
        record.id,
      );
    } else {
      upsertAgent(sql, record, json);
    }
    if (mappingChanged) replaceProviderSessions(sql, record);
  }
  saveAgent(record: StoredAgentRecord) {
    this.attempt(() =>
      this.db.write((sql) => {
        sql.run("DELETE FROM neko_idx_agent_storage_meta WHERE value=?", record.id);
        this.writeAgent(sql, record);
      }),
    );
  }
  removeAgent(id: string) {
    this.attempt(() =>
      this.db.write((sql) => {
        sql.run("DELETE FROM neko_idx_agent_storage_meta WHERE value=?", id);
        sql.run("DELETE FROM neko_idx_agents WHERE id=?", id);
      }),
    );
  }
  bySession(provider: string | readonly string[], handle: string, previous: boolean) {
    if (!this.ready) return undefined;
    return this.attempt(() =>
      this.db.read((sql) =>
        sql
          .all<{ id: string }>(
            "SELECT id FROM neko_idx_agents WHERE id IN (SELECT agent_id FROM neko_idx_agent_provider_sessions WHERE provider IN (SELECT value FROM json_each(?)) AND session_id=? AND (?=1 OR is_current=1)) ORDER BY rowid",
            JSON.stringify(typeof provider === "string" ? [provider] : provider),
            handle,
            previous ? 1 : 0,
          )
          .map((r) => r.id),
      ),
    );
  }
  archivedChildren(parentId: string) {
    if (!this.prior) return undefined;
    return this.attempt(() =>
      this.db.read((sql) =>
        sql
          .all<{ workspace_id: string }>(
            "SELECT workspace_id FROM neko_idx_workspaces WHERE archived_at IS NOT NULL AND json_extract(record_json, '$.parentWorkspaceId')=? ORDER BY rowid",
            parentId,
          )
          .flatMap((row) => this.prior?.get(row.workspace_id) ?? []),
      ),
    );
  }
  syncWorkspaces(rows: Iterable<PersistedWorkspaceRecord>, revision?: string) {
    this.attempt(() => {
      const next = new Map(Array.from(rows, (r) => [r.workspaceId, r] as const));
      this.db.write((sql) => {
        const ids =
          this.prior?.keys() ??
          sql
            .all<{ workspace_id: string }>("SELECT workspace_id FROM neko_idx_workspaces")
            .map((r) => r.workspace_id);
        for (const id of ids)
          if (!next.has(id)) sql.run("DELETE FROM neko_idx_workspaces WHERE workspace_id=?", id);
        const changed = Array.from(next.values()).filter(
          (row) => this.prior?.get(row.workspaceId) !== row,
        );
        upsertRows(sql, changed);
        sql.run("DELETE FROM neko_idx_workspace_registry_meta");
        if (revision)
          sql.run(
            "INSERT INTO neko_idx_workspace_registry_meta(key,value) VALUES(?,?)",
            revision,
            JSON.stringify([...next.keys()]),
          );
      });
      this.prior = next;
    });
  }
}
