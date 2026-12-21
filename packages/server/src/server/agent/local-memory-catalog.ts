import {
  ledgerMigration,
  recordInference,
  readInference,
  projectInferenceMigration,
  storeConclusion,
  getConclusion,
  type Conclusion,
} from "./synthesis-ledger.js";

import type { Inference } from "./memory-synthesis.js";
import type { Embedder } from "./local-embeddings.js";
import { crossRank, boundedRecall, similarity, type VectorInput } from "./memory-vectors.js";
import { createHash, randomUUID } from "node:crypto";
import type { OwnerMemorySnapshot } from "@getpaseo/protocol/messages";
import type { DaemonDatabase, SchemaModule, WriteSql } from "../database/index.js";

export const localMemorySchema: SchemaModule = {
  name: "local_memory",
  migrations: [
    {
      up(sql) {
        sql.exec(`
        CREATE TABLE local_memory_profile (
          singleton INTEGER PRIMARY KEY CHECK (singleton = 1),
          user_id TEXT NOT NULL, device_id TEXT NOT NULL
        );
        CREATE TABLE local_memory_records (
          id TEXT PRIMARY KEY, user_id TEXT NOT NULL, device_id TEXT NOT NULL,
          kind TEXT NOT NULL, project_id TEXT NOT NULL, locator TEXT NOT NULL,
          version INTEGER NOT NULL, updated_at INTEGER NOT NULL,
          source TEXT, fingerprint TEXT, deleted_at INTEGER,
          UNIQUE(user_id, kind, project_id, locator)
        );
      `);
        sql.run("INSERT INTO local_memory_profile VALUES (1, ?, ?)", randomUUID(), randomUUID());
      },
    },
    {
      up(sql) {
        sql.exec(
          "ALTER TABLE local_memory_records ADD COLUMN vector BLOB; ALTER TABLE local_memory_records ADD COLUMN model TEXT;",
        );
      },
    },
    ledgerMigration,
    projectInferenceMigration,
  ],
};

interface Profile {
  user_id: string;
  device_id: string;
}
interface Item {
  project: string;
  locator: string;
  source: string;
  updated: number;
  fingerprint: string;
}
interface Row {
  id: string;
  project_id: string;
  locator: string;
  fingerprint: string | null;
}
type Kind = "personal" | "project";
function digest(value: unknown) {
  return createHash("sha256").update(JSON.stringify(value)).digest("hex");
}

// Local change metadata and derived vectors. The validated stores remain authoritative, including
// authorization and opt-out. Never use this table as a source of prompt text.
export class LocalMemoryCatalog {
  constructor(
    private readonly db: DaemonDatabase,
    private readonly warn: () => void,
    private readonly model?: Embedder,
  ) {}

  inference(entry: OwnerMemorySnapshot["entries"][number]) {
    try {
      return readInference(this.db, digest(entry.key.toLowerCase()), digest(entry));
    } catch {
      this.warn();
      return undefined;
    }
  }
  rememberInference(entry: OwnerMemorySnapshot["entries"][number], inference: Inference) {
    try {
      recordInference(
        this.db,
        digest(entry.key.toLowerCase()),
        digest(entry),
        entry.text,
        inference,
      );
    } catch {
      this.warn();
    }
  }
  saveConclusion(project: string, agent: string, value: Conclusion) {
    try {
      storeConclusion(this.db, project, agent, value);
    } catch {
      this.warn();
    }
  }
  conclusion(project: string, agent: string) {
    try {
      return getConclusion(this.db, project, agent);
    } catch {
      this.warn();
      return undefined;
    }
  }
  previousInference(entry: OwnerMemorySnapshot["entries"][number]) {
    if (!this.inference(entry)) return;
    return this.db.read(
      (sql) =>
        sql.get<{ observation: string }>(
          `
      SELECT i.observation FROM local_memory_inferences i JOIN local_memory_records r
      ON i.record_id=r.id AND i.version<r.version
      WHERE r.kind='personal' AND r.locator=? AND r.fingerprint=? AND r.deleted_at IS NULL
      AND r.user_id=(SELECT user_id FROM local_memory_profile WHERE singleton=1)
      ORDER BY i.version DESC LIMIT 1`,
          digest(entry.key.toLowerCase()),
          digest(entry),
        )?.observation,
    );
  }
  close() {
    this.model?.close?.();
  }
  recallPersonal(query: string, snapshot: OwnerMemorySnapshot) {
    return this.recall(
      null,
      query,
      snapshot.entries.map((entry) => ({
        locator: digest(entry.key.toLowerCase()),
        text: entry.text,
        expectedFingerprint: digest(entry),
        title: entry.key,
        updated: Date.parse(entry.updatedAt),
      })),
    );
  }
  async recall(project: string | null, query: string, items: VectorInput[]) {
    if (!this.model) return;
    const work = similarity(this.db, this.model, project, query, items).catch(() => {
      this.warn();
      return undefined;
    });
    const limit = project === null ? 2200 : 3000;
    const start = performance.now();
    const base = await boundedRecall(work, limit);
    const remaining = Math.min(1000, limit - (performance.now() - start));
    if (!base || remaining < 50 || !this.model.rerank || items.length < 4) return base;
    const refined = crossRank(this.model, items, query, base).catch(() => base);
    return (await boundedRecall(refined, remaining)) ?? base;
  }

  personal(snapshot: OwnerMemorySnapshot) {
    if (snapshot.enabled && snapshot.entries.length) this.model?.warm?.();
    return this.sync(
      "personal",
      snapshot.entries.map((entry) => ({
        project: "",
        locator: digest(entry.key.toLowerCase()),
        source: entry.source.kind,
        updated: Date.parse(entry.updatedAt),
        fingerprint: digest(entry),
      })),
    );
  }

  private checkedProjectWarmup = false;
  projects(entries: { project: string; id: string; approvedAt: number }[]) {
    if (entries.length && !this.checkedProjectWarmup) {
      this.model?.warm?.();
      this.checkedProjectWarmup = true;
    }
    return this.sync(
      "project",
      entries.map((entry) => ({
        project: entry.project,
        locator: entry.id,
        source: "retrospective",
        updated: entry.approvedAt,
        fingerprint: digest(entry),
      })),
    );
  }

  private sync(kind: Kind, entries: Item[]) {
    try {
      this.db.write((sql) => {
        const profile = sql.get<Profile>("SELECT * FROM local_memory_profile WHERE singleton=1");
        if (!profile) throw new Error("Missing local memory profile");
        reconcile(sql, profile, kind, entries);
      });
      return true;
    } catch {
      this.warn();
      return false;
    }
  }
}

function reconcile(sql: WriteSql, profile: Profile, kind: Kind, entries: Item[]) {
  const rows = sql.all<Row>(
    "SELECT id, project_id, locator, fingerprint FROM local_memory_records WHERE user_id=? AND kind=?",
    profile.user_id,
    kind,
  );
  const byKey = new Map(rows.map((row) => [JSON.stringify([row.project_id, row.locator]), row]));
  for (const item of entries) {
    const key = JSON.stringify([item.project, item.locator]);
    const old = byKey.get(key);
    byKey.delete(key);
    if (old?.fingerprint === item.fingerprint) continue;
    sql.run(
      `INSERT INTO local_memory_records
      (id,user_id,device_id,kind,project_id,locator,version,updated_at,source,fingerprint)
      VALUES (?,?,?,?,?,?,1,?,?,?)
      ON CONFLICT(id) DO UPDATE SET version=version+1, device_id=excluded.device_id,
      updated_at=excluded.updated_at, source=excluded.source, fingerprint=excluded.fingerprint,
      deleted_at=NULL, vector=NULL, model=NULL`,
      old?.id ?? randomUUID(),
      profile.user_id,
      profile.device_id,
      kind,
      item.project,
      item.locator,
      item.updated,
      item.source,
      item.fingerprint,
    );
  }
  const now = Date.now();
  for (const row of byKey.values()) {
    if (row.fingerprint === null) continue;
    sql.run(
      `UPDATE local_memory_records SET version=version+1, updated_at=?, deleted_at=?,
      fingerprint=NULL, source=NULL, vector=NULL, model=NULL WHERE id=?`,
      now,
      now,
      row.id,
    );
  }
}
